// Shared scene + engine adapters. Plain ESM so Bun (bench.ts) and the browser (determinism.html) run the same code.
export const DT = 1 / 60, SUBSTEPS = 4, HASH_TICKS = [60, 300, 600];

// Same layout as box3d/shim.c: W*W footprint, 10 layers, spacing 1.5, odd layers shifted 0.5.
export function layout(n) {
  let w = 1; while (w * w * 10 < n) w++;
  const pos = [];
  for (let i = 0; i < n; i++) {
    const layer = Math.floor(i / (w * w)), r = i % (w * w), off = layer & 1 ? 0.5 : 0;
    pos.push([1.5 * (r % w) - 0.75 * w + off, 1 + 1.5 * layer, 1.5 * Math.floor(r / w) - 0.75 * w + off]);
  }
  return { half: 0.75 * w + 20, pos };
}

// FNV-1a over the u32 bits of the f32 columns, same as stateHash in docs/kiln-cubes.html.
export function fnv(cols) {
  const u = new Uint32Array(cols.buffer, cols.byteOffset, cols.length);
  let h = 0x811c9dc5;
  for (let i = 0; i < u.length; i++) { h ^= u[i]; h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}

// Box3D: bytes of a standalone wasm built from box3d/shim.c. Columns live in the wasm's own linear memory.
export async function box3d(bytes) {
  const mod = await WebAssembly.compile(bytes);
  let mem;
  const stub = (m, name) => name === "clock_time_get"
    ? (_id, _prec, out) => { new BigInt64Array(mem.buffer, out, 1)[0] = 0n; return 0; }
    : () => 0;
  const imports = {};
  for (const { module: m, name } of WebAssembly.Module.imports(mod)) (imports[m] ??= {})[name] = stub(m, name);
  const { exports: e } = await WebAssembly.instantiate(mod, imports);
  mem = e.memory;
  e._initialize?.();
  let n = 0, ptr = 0;
  return {
    create(count) { n = count; e.world_create(n); ptr = e.cols_alloc(7 * n); },
    step() { e.world_step(DT, SUBSTEPS); },
    sync() { e.world_sync(ptr); return new Float32Array(mem.buffer, ptr, 7 * n); },
    resting() { return e.world_resting(); },
    destroy() { e.world_destroy(); },
  };
}

// Rapier: R is an initialised @dimforge/rapier3d-*-compat module. Columns are a JS Float32Array
// (stand-in for Kiln's columns, which live in a different wasm memory than Rapier's).
export function rapier(R) {
  let world, bodies, cols, n = 0;
  return {
    create(count) {
      n = count;
      const { half, pos } = layout(n);
      world = new R.World({ x: 0, y: -9.81, z: 0 });
      world.timestep = DT;
      const g = world.createRigidBody(R.RigidBodyDesc.fixed().setTranslation(0, -0.5, 0));
      world.createCollider(R.ColliderDesc.cuboid(half, 0.5, half).setDensity(1).setFriction(0.6).setRestitution(0), g);
      bodies = pos.map(([x, y, z]) => {
        const b = world.createRigidBody(R.RigidBodyDesc.dynamic().setTranslation(x, y, z));
        world.createCollider(R.ColliderDesc.cuboid(0.5, 0.5, 0.5).setDensity(1).setFriction(0.6).setRestitution(0), b);
        return b;
      });
      cols = new Float32Array(7 * n);
    },
    step() { world.step(); },
    sync() {
      for (let i = 0; i < n; i++) {
        const b = bodies[i], t = b.translation(), q = b.rotation();
        cols[i] = t.x; cols[n + i] = t.y; cols[2 * n + i] = t.z;
        cols[3 * n + i] = q.x; cols[4 * n + i] = q.y; cols[5 * n + i] = q.z; cols[6 * n + i] = q.w;
      }
      return cols;
    },
    resting() {
      let c = 0;
      for (const b of bodies) {
        const v = b.linvel(), a = b.angvel();
        if (v.x * v.x + v.y * v.y + v.z * v.z < 0.01 && a.x * a.x + a.y * a.y + a.z * a.z < 0.01) c++;
      }
      return c;
    },
    destroy() { world.free(); },
  };
}

// Runs `ticks` steps; hashes the synced columns every tick. Returns hashes at HASH_TICKS, chain600 (a hash over
// every tick hash 1..600), per-step timings, and sanity numbers.
export function run(engine, n, ticks, now = () => performance.now()) {
  engine.create(n);
  const stepMs = [], syncMs = [], hashes = {};
  let chain = 0x811c9dc5, chain600, cols;
  for (let t = 1; t <= ticks; t++) {
    const a = now(); engine.step(); const b = now(); cols = engine.sync(); const c = now();
    stepMs.push(b - a); syncMs.push(c - b);
    const h = fnv(cols);
    chain = Math.imul(chain ^ h, 0x01000193) >>> 0;
    if (HASH_TICKS.includes(t)) hashes[t] = h.toString(16).padStart(8, "0");
    if (t === 600) chain600 = chain.toString(16).padStart(8, "0");
  }
  let minY = Infinity;
  for (let i = 0; i < n; i++) minY = Math.min(minY, cols[n + i]);
  const resting = engine.resting();
  engine.destroy();
  return { hashes, chain600, stepMs, syncMs, resting, minY };
}

export const VARIANTS = {
  "box3d-simd": { kind: "box3d", wasm: "box3d/box3d-simd.wasm" },
  "box3d-scalar": { kind: "box3d", wasm: "box3d/box3d-scalar.wasm" },
  "rapier-compat": { kind: "rapier", pkg: "@dimforge/rapier3d-compat" },
  "rapier-simd-compat": { kind: "rapier", pkg: "@dimforge/rapier3d-simd-compat" },
  "rapier-deterministic-compat": { kind: "rapier", pkg: "@dimforge/rapier3d-deterministic-compat" },
};
