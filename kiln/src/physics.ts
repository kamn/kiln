// Links a Kiln module that declares `extern handler <name> for Physics` to Box3D, built from
// physics/box3d/kiln.c into physics/box3d/box3d-kiln.wasm.
//
// One shared memory: both modules import the same WebAssembly.Memory (env.memory). Kiln's layout starts at
// address 0; Box3D's data, stack and heap start at its kiln_base() (16 MB), so they cannot overlap. The
// host wires Box3D's exports to the Kiln module's "Physics" imports, so a port call such as Physics.step is
// a wasm-to-wasm call. Physics.sync writes poses straight into Kiln's Pos and Rot columns, so there is
// no per-body JavaScript and no copy: kiln_bind tells Box3D where those columns are, once, at link time.
//
// Box3D's whole world is the byte range [kiln_base(), kiln_heap_top()): C statics, the malloc heap and the
// allocator's own state. The stack pointer is a wasm global, but it is back at its start between calls,
// and physicsState checks that. So a snapshot is that range, and restoring it puts the world back exactly.
//
// No imports and no Node APIs: runtime/load.ts links with it, and the runtime bundle carries it into
// docs/kiln-physics.html, so Bun and the page run the same linker.

export const PHYSICS_PAGES = 2560; // 160 MB, fixed: build-kiln.sh sets INITIAL_MEMORY and turns growth off

export type Physics = {
  exports: Record<string, any>; memory: WebAssembly.Memory; base: number; sp: number;
  binding: { pos: number; rot: number; body: number; max: number; alive?: number };
};
type Layout = { max: number; columns: string[]; state: { at: number; bytes: number }; life?: [number, number] };

// Box3D's original ports. A program that imports only these gets the original world, byte for byte; any other
// port (shapes, remove, queries, joints, movers) makes kiln.c allocate its extended state at link time.
const BASIC = ["box", "ground", "impulse", "step", "sync"];
function aliveOffset(life: Layout["life"], ports: string[]) {
  return life ? life[0] + 16 : ports.some(p => !BASIC.includes(p)) ? 0 : undefined;
}

// Box3D's saved statics contain the binding to Kiln memory. Restoring them
// after a bound column moved would write to an unrelated column on sync.
export function worldBinding({ columns, max, life }: Pick<Layout, "columns" | "max" | "life">, ports: string[]) {
  if (!ports.length) return;
  return JSON.stringify([max, columns.indexOf("Pos.x"), columns.indexOf("Rot.angle"), columns.indexOf("Body"), aliveOffset(life, ports)]);
}

export const PORTS = "box sphere capsule fixed-box remove clear ground impulse step sync ray overlap-sphere overlap-box hinge-joint distance-joint mover walk contacts contact kinematic-box velocity spin move-to hinge-limits hinge-motor distance-spring distance-limits remove-joint mover-body mover-tune point hull fixed-mesh";
const linkError = (fix: string, extra: object = {}): never => { throw new Error(JSON.stringify({ error: "K211 extern-link", ...extra, fix })); };

// kiln: the compiled Kiln module; box3d: box3d-kiln.wasm; layout: the Kiln module's kiln.snapshot section
export async function linkPhysics(kiln: WebAssembly.Module, box3d: WebAssembly.Module, layout: Layout) {
  const memory = new WebAssembly.Memory({ initial: PHYSICS_PAGES, maximum: PHYSICS_PAGES });
  const wasi = { // Box3D only reads the clock for its profiler and never prints in a release build
    clock_time_get: (_id: number, _precision: bigint, out: number) => { new BigInt64Array(memory.buffer, out, 1)[0] = 0n; return 0; },
    fd_write: () => 0,
  };
  const b = await WebAssembly.instantiate(box3d, { env: { memory }, wasi_snapshot_preview1: wasi });
  const e = b.exports as Record<string, any>;
  e._initialize();
  const base = e.kiln_base(), end = layout.state.at + layout.state.bytes; // the state block is placed last
  if (end > base) linkError(`lower MAX-ENTITIES: Box3D lives at ${base} and up, and this Kiln layout ends at ${end}`, { kilnEnd: end, physicsBase: base });

  const imports: Record<string, Record<string, unknown>> = { env: { memory }, Physics: {} };
  for (const { module, name } of WebAssembly.Module.imports(kiln)) {
    if (module === "env" && name === "memory") continue;
    if (module !== "Physics") linkError(`only extern handlers for Physics can be linked; ${module}.${name} has no module to come from`, { port: `${module}.${name}` });
    if (typeof e[name] !== "function") linkError(`Box3D has no export for Physics.${name}; its ports are ${PORTS}`, { port: `Physics.${name}` });
    imports.Physics[name] = e[name];
  }
  const instance = await WebAssembly.instantiate(kiln, imports as WebAssembly.Imports);

  // where sync writes: Pos.x .y .z and Rot.angle .axis.x .y .z are consecutive columns, Body is one column
  const col = (names: string[]) => {
    const k = layout.columns.indexOf(names[0]);
    if (k < 0 || names.some((c, j) => layout.columns[k + j] !== c))
      linkError("declare component Pos v3, component Rot { angle:f32 axis:v3 } and component Body i32: Physics.sync writes those columns", { missing: names });
    return k * layout.max * 4;
  };
  // Keep the checked offsets so ahead-of-time builds can use exactly the same binding.
  const binding: Physics["binding"] = {
    pos: col(["Pos.x", "Pos.y", "Pos.z"]), rot: col(["Rot.angle", "Rot.axis.x", "Rot.axis.y", "Rot.axis.z"]),
    body: col(["Body"]), max: layout.max,
  };
  e.kiln_bind(binding.pos, binding.rot, binding.body, binding.max);
  // extended state, for a program with a lifecycle or any port beyond the basic five: sync skips dead entities
  // (the lifecycle mask follows its 16-byte header, src/life.ts) and records each body's owner, and step
  // destroys the bodies of entities that despawned
  const alive = aliveOffset(layout.life, Object.keys(imports.Physics));
  if (alive !== undefined) {
    binding.alive = alive;
    e.kiln_ext(binding.alive);
  }
  const physics: Physics = { exports: e, memory, base, sp: e.kiln_stack(), binding };
  return { instance, memory, physics };
}

// Box3D's world: [base, heap top) minus its stack, [kiln_stack_end, sp), which is dead between export calls
// (Box3D's stack sits between its data and its heap). Two views: data + statics, then the heap.
export function physicsRanges(p: Physics): [Uint8Array, Uint8Array] {
  if (p.exports.kiln_stack() !== p.sp)
    throw new Error(JSON.stringify({ error: "K212 extern-snapshot", fix: "snapshot between export calls, not from inside a port call: Box3D's stack is in use" }));
  const buf = p.memory.buffer, low = p.exports.kiln_stack_end();
  return [new Uint8Array(buf, p.base, low - p.base), new Uint8Array(buf, p.sp, p.exports.kiln_heap_top() - p.sp)];
}

// the world as one array (a copy), for hashing it
export function physicsState(p: Physics): Uint8Array {
  const [a, b] = physicsRanges(p), out = new Uint8Array(a.length + b.length);
  out.set(a); out.set(b, a.length);
  return out;
}

// Snapshot encoding of the world: u32 heap length | BLOCKS, u32 bytes that follow, a bitmap of its 256-byte blocks
// (statics, then heap) with a bit per block that has a nonzero byte, then those blocks. Box3D zeroes the memory it
// frees and the scratch a step used (physics/box3d/kiln.c), so the zero blocks are everything not in use: about half
// the heap. kiln_nonzero (in Box3D's wasm) finds them at memory speed. PAGED (1 KB pages) is the format before
// BLOCKS; raw (neither bit) the one before that.
const PAGED = 0x80000000, BLOCKS = 0x40000000, BLOCK = 256;
export function encodeWorld(p: Physics): Uint8Array[] {
  const rs = physicsRanges(p), out: Uint8Array[] = [], u8 = new Uint8Array(p.memory.buffer), scratch = p.exports.kiln_stack_end();
  const nbs = rs.map(r => Math.ceil(r.length / BLOCK)), map = new Uint32Array(Math.ceil((nbs[0] + nbs[1]) / 32));
  let bit = 0;
  rs.forEach((r, ri) => {
    p.exports.kiln_nonzero(r.byteOffset, r.length, BLOCK, scratch); // a byte per block, written into the dead stack
    const any = u8.subarray(scratch, scratch + nbs[ri]);
    let run = -1;                                        // consecutive stored blocks go in as one view
    for (let b = 0; b < nbs[ri]; b++, bit++) {
      if (any[b]) { map[bit >> 5] |= 1 << (bit & 31); if (run < 0) run = b * BLOCK; }
      else if (run >= 0) { out.push(r.subarray(run, b * BLOCK)); run = -1; }
    }
    if (run >= 0) out.push(r.subarray(run));
  });
  const body = map.byteLength + out.reduce((n, pg) => n + pg.length, 0);
  return [new Uint8Array(new Uint32Array([(rs[1].length | BLOCKS) >>> 0, body]).buffer), new Uint8Array(map.buffer), ...out];
}
// bytes of an encoded world, from its first two words
export const worldBytes = (h: DataView, at: number) => h.getUint32(at, true) & (PAGED | BLOCKS) ? 8 + h.getUint32(at + 4, true) : 4 + h.getUint32(at, true);

// put an encoded world back: copy the stored blocks and zero the rest of the statics and the heap, up to the higher
// of the two tops. An older snapshot holds the raw range [base, heap top), stack included: copied as it is.
export function decodeWorld(p: Physics, bytes: Uint8Array): boolean {
  if (bytes.length < 8) return false;
  const h = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), head = h.getUint32(0, true);
  const u8 = new Uint8Array(p.memory.buffer), top = p.exports.kiln_heap_top();
  if (worldBytes(h, 0) !== bytes.length || ((head & PAGED) && (head & BLOCKS))) return false;
  if (!(head & (PAGED | BLOCKS))) {
    if (head < p.sp - p.base || head > u8.length - p.base) return false;
    u8.set(bytes.subarray(4), p.base);
    if (top > p.base + bytes.length - 4) u8.fill(0, p.base + bytes.length - 4, top);
    return true;
  }
  const B = head & BLOCKS ? BLOCK : 1024, low = p.exports.kiln_stack_end(), heap = (head & ~(PAGED | BLOCKS)) >>> 0, statics = low - p.base;
  if (heap > u8.length - p.sp) return false;
  const ns = Math.ceil(statics / B), n = ns + Math.ceil(heap / B);
  let at = 8 + Math.ceil(n / 32) * 4;
  if (at > bytes.length) return false;
  // Use relative byte offsets even for a Node Buffer slice. Check the bitmap
  // and final partial blocks in full before writing any part of the world.
  const set = (i: number) => !!(bytes[8 + (i >> 3)] & (1 << (i & 7)));
  let expected = at;
  for (let i = 0; i < n; i++) if (set(i)) expected += Math.min(B, i < ns ? statics - i * B : heap - (i - ns) * B);
  if (expected !== bytes.length) return false;
  for (let i = n; i < (at - 8) * 8; i++) if (set(i)) return false;
  for (let i = 0; i < n;) { // runs of stored / unstored blocks
    const keep = set(i), first = i < ns;
    let j = i + 1;
    while (j < (first ? ns : n) && set(j) === keep) j++;
    const lo = first ? i * B : (i - ns) * B, len = Math.min(j * B - i * B, (first ? statics : heap) - lo), dst = (first ? p.base : p.sp) + lo;
    if (keep) { u8.set(bytes.subarray(at, at + len), dst); at += len; } else u8.fill(0, dst, dst + len);
    i = j;
  }
  if (top > p.sp + heap) u8.fill(0, p.sp + heap, top);
  return true;
}
