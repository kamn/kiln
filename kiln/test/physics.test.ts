// Box3D behind `extern handler box3d for Physics`: build and link, settle, burst, determinism, rollback, cost.
import { test, expect } from "bun:test";
import { compile } from "../src/compile";
import { runTests } from "../src/cli";
import { load, snapshot, restore, hash, type Sim } from "../src/host";
import { build, swap } from "../src/reload";
import { payloadBytes } from "../src/snapshot";

const root = new URL("../", import.meta.url).pathname;
const file = root + "examples/physics/cubes-physics.kiln";
const src = await Bun.file(file).text();
const html = await Bun.file(root + "../docs/kiln-physics.html").text();
const page = new Function(`${html.slice(html.indexOf("// <host>"), html.indexOf("// </host>"))}; return { spawn, makeRng, randomInput };`)();
const built = compile(src, { dir: root + "examples/physics" });
const N = 1000;

async function pile(n = N) {
  const sim = await load(built.bytes!);
  const L = sim.layout, f32 = new Float32Array(sim.memory.buffer), u32 = new Uint32Array(sim.memory.buffer);
  const cols = Object.fromEntries(L.columns.map((c, k) => [c, k]));
  page.spawn(f32, L.max, cols, 0, n);
  const at = built.memory!.input / 4;
  const step = (p: { burst?: boolean; scatter?: boolean; wind?: number; drift?: number } = {}) => {
    u32[at] = 0; u32[at + 1] = (p.burst ? 1 : 0) | (p.scatter ? 4 : 0); f32[at + 2] = p.wind ?? 0; f32[at + 3] = p.drift ?? 0; f32[at + 4] = -1; f32[at + 5] = -1;
    sim.exports.tick(n);
  };
  const ys = () => Array.from(f32.subarray(cols["Pos.y"] * L.max, cols["Pos.y"] * L.max + n));
  return { sim, step, ys, f32, cols, max: L.max };
}

test("builds, links, and its Kiln tests pass with the extern stubbed", async () => {
  expect(built.errors).toEqual([]);
  const mod = new WebAssembly.Module(built.bytes!);
  expect(WebAssembly.Module.imports(mod).map(i => `${i.module}.${i.name}:${i.kind}`))
    .toEqual(["env.memory:memory", "Physics.box:function", "Physics.ground:function", "Physics.impulse:function", "Physics.step:function", "Physics.sync:function"]);
  expect(WebAssembly.Module.exports(mod).map(e => e.name)).toEqual(["memory", "tick", "draw"]);
  const rs = await runTests(compile(src, { tests: true, dir: root + "examples/physics" }));
  expect(rs.map(r => r.status)).toEqual(Array(8).fill("pass"));   // wind words + the random-burst section and kick ranges
  const { sim } = await pile(10);
  expect(sim.physics).toBeDefined();
  expect(sim.layout.state.at + sim.layout.state.bytes).toBeLessThan(sim.physics!.base); // Kiln below Box3D
});

test("extern errors are one-line JSON with K codes", async () => {
  const bad = compile(src.replace("extern handler box3d for Physics", "extern handler box3d for Fizzics"));
  expect(bad.errors[0].error).toBe("K110 unknown-word");
  const stubbed = compile(src + "\ntest makes-a-body { 0.0 0.0 0.0 Pos 0 Body } [ make-body ] => { 1 Body } ;\n", { tests: true, dir: root + "examples/physics" });
  expect(stubbed.errors).toEqual([]);
  expect((await runTests(stubbed)).at(-1)).toMatchObject({ test: "makes-a-body", status: "fail", error: "K210 extern-in-test", port: "Physics.box" }); // one failed test, not a crashed run
});

test("after 300 ticks the cubes rest on the ground, stacked, and none fell through", async () => {
  const { sim, step, ys } = await pile();
  for (let t = 0; t < 300; t++) step();
  const y = ys();
  expect(sim.physics!.exports.kiln_bodies()).toBe(N);
  expect(Math.min(...y)).toBeGreaterThan(0.45);                  // a cube's centre, half extent 0.5, on the ground at 0
  expect(y.filter(v => v > 1.2).length).toBeGreaterThan(50);    // cubes on top of cubes
  expect(Math.max(...y)).toBeLessThan(12);
  expect(sim.physics!.exports.kiln_resting()).toBeGreaterThan(N * 0.95);
});

test("physics save and reload preserve the complete world and reject corrupt blocks before a write", async () => {
  const { sim, step } = await pile(10);
  step();
  const saved = snapshot(sim), opts = { dir: root + "examples/physics" };
  const old = build(src, opts).build!;
  const { sim: other } = await swap(sim, old.meta, old);
  expect(hash(other)).toBe(hash(sim));
  step();
  other.exports.tick(10);
  expect(hash(other)).toBe(hash(sim));
  const expected = hash(other), broken = saved.slice();
  broken[16 + payloadBytes(sim.layout, 10) + 8] ^= 1;
  expect(() => restore(other, broken)).toThrow(/K203/);
  expect(hash(other)).toBe(expected);
  // A Node Buffer slice may start anywhere in a larger underlying allocation.
  const backing = Buffer.alloc(saved.length + 6);
  backing.set(saved, 3);
  restore(other, backing.subarray(3, -3));
  expect(Buffer.compare(snapshot(other), saved)).toBe(0);
  const shifted = build(src.replace(/^component /m, "component First i32\ncomponent "), opts).build!;
  await expect(swap(other, old.meta, shifted)).rejects.toThrow(/K203/);
});

test("a burst throws every cube up", async () => {
  const { step, ys } = await pile();
  for (let t = 0; t < 300; t++) step();
  const before = ys();
  step({ burst: true });
  for (let t = 0; t < 10; t++) step();
  const after = ys(), mean = (a: number[]) => a.reduce((s, v) => s + v, 0) / a.length;
  expect(mean(after) - mean(before)).toBeGreaterThan(0.9);       // 7 m/s up, 11 ticks later: 7 t - g t^2 / 2 = 1.1 m
  expect(after.filter((v, i) => v > before[i] + 0.5).length).toBeGreaterThan(N * 0.9);
});

// the same cubes and the same seeded input (bursts, wind, drift) in two fresh module pairs
async function run(ticks: number) {
  const { sim, step } = await pile();
  const next = page.randomInput(page.makeRng(7));
  for (let t = 0; t < ticks; t++) step(next(t));
  return hash(sim); // Kiln's columns 0..n and Box3D's whole world
}

test("two fresh runs give identical hashes", async () => {
  const [a, b] = [await run(300), await run(300)];
  expect(a).toBe(b);
  expect(await run(299)).not.toBe(a);
});

test("snapshot and restore include Box3D's world: rollback re-simulates bit for bit", async () => {
  const { sim, step } = await pile();
  const next = page.randomInput(page.makeRng(7)), inputs = Array.from({ length: 240 }, (_, t) => next(t));
  for (let t = 0; t < 120; t++) step(inputs[t]);
  const snap = snapshot(sim);
  for (let t = 120; t < 240; t++) step(inputs[t]);
  const h = hash(sim);
  restore(sim, snap);
  for (let t = 120; t < 240; t++) step(inputs[t]);
  expect(hash(sim)).toBe(h);

  const fresh = await pile();             // and into a fresh module pair
  restore(fresh.sim, snap);
  for (let t = 120; t < 240; t++) fresh.step(inputs[t]);
  expect(hash(fresh.sim)).toBe(h);
});

test("cost at 1k cubes: Box3D step and the pose sync", async () => {
  const { sim, step } = await pile();
  step(); // makes the bodies
  const e = sim.physics!.exports, stepMs: number[] = [], syncMs: number[] = [];
  for (let t = 0; t < 600; t++) {
    const a = performance.now(); e.step(); const b = performance.now(); e.sync(N); const c = performance.now();
    stepMs.push(b - a); syncMs.push(c - b);
  }
  const q = (xs: number[], p: number) => +[...xs].sort((x, y) => x - y)[Math.floor(p * xs.length)].toFixed(4);
  const busy = stepMs.slice(0, 120); // the first two seconds, while the pile settles
  console.log(JSON.stringify({ n: N, stepMs: { median: q(stepMs, 0.5), p95: q(stepMs, 0.95), settlingMedian: q(busy, 0.5) }, syncMs: { median: q(syncMs, 0.5), p95: q(syncMs, 0.95) }, snapshotBytes: snapshot(sim).length }));
  expect(q(syncMs, 0.5)).toBeLessThan(0.5);
});

// random burst: a seeded Kiln generator picks a section of the pile and kicks each cube in it differently
test("a random burst kicks one random section, and replays identically", async () => {
  const kick = async () => {
    const p = await pile();
    for (let t = 0; t < 300; t++) p.step();            // let the pile settle
    const before = p.ys();
    p.step({ scatter: true });
    for (let t = 0; t < 10; t++) p.step();
    const after = p.ys(), moved = after.filter((y, i) => y - before[i] > 0.3).length;
    return { moved, hash: hash(p.sim) };
  };
  const a = await kick(), b = await kick();
  expect(a.moved).toBeGreaterThan(5);                  // the section's cubes flew up...
  expect(a.moved).toBeLessThan(N * 0.6);               // ...but not the whole pile
  expect(b).toEqual(a);                                // and the same press replays bit for bit
});
