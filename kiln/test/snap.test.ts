import { test, expect } from "bun:test";
import { compile, MAX } from "../src/compile";
import { runTests } from "../src/cli";
import { load, snapshot, restore, hash, save, type Sim } from "../src/host";

const root = new URL("../", import.meta.url).pathname;
const cubesSrc = await Bun.file(root + "examples/cubes.kiln").text();
const html = await Bun.file(root + "../docs/kiln-cubes.html").text();
const ref = new Function(`${html.slice(html.indexOf("// <emitter>"), html.indexOf("// </emitter>"))}; return { makeRng, spawn };`)();
const STEP = 1 / 60;

// ---- cubes: spawn like the reference page, random Pad + pointer input ----
async function cubes(n: number, maxEntities?: number) {
  const c = compile(cubesSrc, { maxEntities });
  expect(c.errors).toEqual([]);
  const sim = await load(c.bytes!);
  const f32 = new Float32Array(sim.memory.buffer), u32 = new Uint32Array(sim.memory.buffer);
  ref.spawn({ f32, MAX: sim.layout.max }, 0, n, ref.makeRng(1234), 40);
  const ui = c.memory!.ui!, at = c.memory!.input / 4;
  f32[ui.viewport / 4] = 960; f32[ui.viewport / 4 + 1] = 540;
  sim.exports.draw(n); // n lives in the state block once an export has been called with it
  // the Burst button's box from last tick: (id, x, y, w, h), the 8th box
  const button = () => { const o = (ui.prev + 16) / 4 + 7 * 5; return [1, 2, 3, 4].map(k => f32[o + k]); };
  const input = (r: () => number) => {
    const [x, y, w, h] = button(), onButton = r() < 0.5;
    return [r() < 0.2 ? 1 : 0, (r() < 0.02 ? 1 : 0) | (r() < 0.1 ? 2 : 0), r() * 2 - 1, r() * 2 - 1,
      onButton ? x + w / 2 : r() * 960, onButton ? y + h / 2 : r() * 540];
  };
  const step = (rec: number[]) => {
    u32[at] = rec[0]; u32[at + 1] = rec[1]; f32[at + 2] = rec[2]; f32[at + 3] = rec[3]; f32[at + 4] = rec[4]; f32[at + 5] = rec[5];
    sim.exports.steer(n, STEP); sim.exports.tick(n, STEP);
  };
  return { c, sim, f32, step, input };
}

// GGRS SyncTestSession: every tick, roll back k = 1..8 ticks, re-simulate the same inputs, compare hashes
function syncTest(sim: Sim, ticks: number, input: (t: number) => unknown, step: (rec: any) => void) {
  const snaps: Uint8Array[] = [], inputs: unknown[] = [], hashes: number[] = [];
  let rollbacks = 0;
  for (let t = 0; t < ticks; t++) {
    snaps[t] = snapshot(sim);
    inputs[t] = input(t);
    step(inputs[t]);
    hashes[t] = hash(sim);
    const k = (t % 8) + 1, from = t + 1 - k;
    if (from < 0) continue;
    restore(sim, snaps[from]);
    for (let s = from; s <= t; s++) { step(inputs[s]); expect(hash(sim)).toBe(hashes[s]); }
    rollbacks++;
  }
  return rollbacks;
}

test("snapshot layout: cubes keeps its ABI; n, UI boxes and columns 0..n are the state", async () => {
  const { c, sim, step, input } = await cubes(2000);
  const L = c.memory!.snapshot;
  expect(L.max).toBe(MAX);
  expect(L.state.slots).toEqual(["n:i32"]); // no handlers, no scenes
  expect(L.ui).toEqual(c.memory!.ui!.state);
  expect(WebAssembly.Module.exports(new WebAssembly.Module(c.bytes!)).map(e => e.name)).toEqual(["memory", "tick", "draw", "steer", "invariants"]); // invariants: the swarm's check (src/contracts.ts)
  const r = ref.makeRng(5);
  for (let t = 0; t < 10; t++) step(input(r));
  const bytes = snapshot(sim);
  const uiBytes = L.ui![1] - L.ui![0];
  expect(bytes.length).toBe(16 + 4 + uiBytes + 12 * 2000 * 4);
  console.log(JSON.stringify({ cubes: { n: 2000, snapshotBytes: bytes.length, stateBlock: 4, uiBytes, columnBytes: 12 * 2000 * 4 } }));
});

test("rollback (GGRS sync test): cubes, random Pad input and clicks on the Burst button, k = 1..8", async () => {
  const { sim, step, input } = await cubes(2000);
  const r = ref.makeRng(77);
  expect(syncTest(sim, 240, () => input(r), step)).toBe(240);
});

test("rollback: a Kiln Rng handler's state is in the snapshot; leaving it out is caught", async () => {
  const sim = await load(root + "examples/lang/rng.kiln", { maxEntities: 1024 });
  expect(sim.layout.state.slots).toEqual(["n:i32", "seeded@Headless.s:i32", "seeded@Other.s:i32"]);
  const n = 64, tick = () => sim.exports.tick(n);
  expect(syncTest(sim, 120, () => 0, tick)).toBe(120);

  // negative control: a snapshot whose Rng state is swapped for a later one re-simulates differently
  const a = snapshot(sim);
  tick(); const h1 = hash(sim);
  const b = snapshot(sim);
  const bad = a.slice(); bad.set(b.subarray(16 + 4, 16 + 8), 16 + 4); // the Headless seed slot
  restore(sim, bad); tick();
  expect(hash(sim)).not.toBe(h1);
  restore(sim, a); tick();
  expect(hash(sim)).toBe(h1);
});

// ---- scenes ----
const scenesPath = root + "examples/scenes/scenes.kiln";
const TITLE = 0, PLAY = 1, OVER = 2;
async function scenes() {
  const c = compile(await Bun.file(scenesPath).text(), { dir: root + "examples/scenes" });
  expect(c.errors).toEqual([]);
  const sim = await load(c.bytes!);
  const f32 = new Float32Array(sim.memory.buffer), u32 = new Uint32Array(sim.memory.buffer), i32 = new Int32Array(sim.memory.buffer);
  const ui = c.memory!.ui!, at = c.memory!.input / 4, L = sim.layout;
  f32[ui.viewport / 4] = 800; f32[ui.viewport / 4 + 1] = 600;
  const slot = (name: string) => i32[L.state.at / 4 + L.state.slots.indexOf(name)];
  const col = (name: string) => L.columns.indexOf(name) * L.max;
  // last tick's boxes, by text order in the tree: the button is the last box
  const lastBox = () => { const k = u32[ui.prev / 4] - 1, o = (ui.prev + 16) / 4 + k * 5; return [1, 2, 3, 4].map(j => f32[o + j]); };
  // Pad: held bits (none), edge bits (start = bit 0, ui-click = bit 1), steer, ui-point x y
  const tick = (o: { start?: boolean; click?: boolean; steer?: number; x?: number; y?: number } = {}) => {
    u32[at + 1] = (o.start ? 1 : 0) | (o.click ? 2 : 0); f32[at + 2] = o.steer ?? 0; f32[at + 3] = o.x ?? -1; f32[at + 4] = o.y ?? -1;
    sim.exports.tick(1); sim.exports.draw(1);
  };
  const clickButton = () => { tick(); const [x, y, w, h] = lastBox(); tick({ click: true, x: x + w / 2, y: y + h / 2 }); };
  return { c, sim, tick, clickButton, scene: () => slot("scene:i32"), score: () => i32[col("Game.score")], timer: () => i32[col("Game.timer")], f32, col };
}

test("scenes.kiln: Kiln tests cover every transition", async () => {
  const rs = await runTests(compile(await Bun.file(scenesPath).text(), { tests: true, dir: root + "examples/scenes" }));
  expect(rs.filter(r => r.status !== "pass")).toEqual([]);
  expect(rs.length).toBe(12);
});

test("scenes: title -> start -> play -> hit -> game over -> title, with scripted input", async () => {
  const s = await scenes();
  expect(s.sim.layout.state.slots).toEqual(["n:i32", "scene:i32", "scene.next:i32", "seeded@Game.s:i32"]);
  expect(WebAssembly.Module.exports(new WebAssembly.Module(s.c.bytes!)).map(e => e.name)).toEqual(["memory", "tick", "draw"]);
  s.tick(); s.tick();
  expect(s.scene()).toBe(TITLE);
  s.clickButton();                       // the Start button, hit-tested against last tick's boxes
  expect(s.scene()).toBe(PLAY);          // applied at the end of the click's tick
  expect([s.timer(), s.score()]).toEqual([0, 0]);
  // dodge: the first rock falls at x = 0; slide right and it misses, the player scores
  for (let t = 0; t < 130; t++) s.tick({ steer: t < 30 ? 1 : 0 });
  expect(s.scene()).toBe(PLAY);
  expect(s.score()).toBe(1);
  expect(s.timer()).toBe(130);
  // stand under the next rock until it hits
  let t = 0;
  for (; s.scene() === PLAY && t < 2000; t++) { const rx = s.f32[s.col("Rock.x")], px = s.f32[s.col("Player")]; s.tick({ steer: Math.sign(rx - px) }); }
  expect(s.scene()).toBe(OVER);
  const final = s.score();
  s.tick(); s.tick();
  expect(s.scene()).toBe(OVER);
  expect(s.score()).toBe(final);         // GameOver does not run the play systems
  s.clickButton();                       // the Title button
  expect(s.scene()).toBe(TITLE);
  s.tick({ start: true });               // the start key works as well as the button
  expect(s.scene()).toBe(PLAY);
  expect([s.timer(), s.score()]).toEqual([0, 0]); // a new game
});

test("rollback: scenes with random input across scene changes", async () => {
  const s = await scenes();
  const r = ref.makeRng(3);
  const seen = new Set<number>();
  const rec = () => ({ start: r() < 0.05, click: r() < 0.05, steer: r() * 2 - 1, x: r() * 800, y: r() * 600 });
  expect(syncTest(s.sim, 900, () => rec(), (o) => { s.tick(o); seen.add(s.scene()); }, )).toBe(900);
  expect([...seen].sort()).toEqual([TITLE, PLAY, OVER]);
});

test("save files: a save from one instance loads into another and both continue identically", async () => {
  const a = await scenes(), b = await scenes();
  a.tick({ start: true });
  for (let t = 0; t < 50; t++) a.tick({ steer: Math.sin(t / 7) });
  const text = save(a.sim);
  expect(text).toMatch(/^kiln-save:[A-Za-z0-9+/=]+$/);
  expect(hash(b.sim)).not.toBe(hash(a.sim));
  restore(b.sim, text);
  expect(hash(b.sim)).toBe(hash(a.sim));
  expect(b.scene()).toBe(PLAY);
  for (let t = 0; t < 300; t++) for (const s of [a, b]) s.tick({ steer: Math.cos(t / 5), start: t % 97 === 0 });
  expect(hash(b.sim)).toBe(hash(a.sim));
  expect(snapshot(b.sim)).toEqual(snapshot(a.sim));

  // a different build fails loudly; so do corrupt bytes
  const cube = await cubes(10);
  const err = (f: () => void) => { try { f(); } catch (e) { return JSON.parse((e as Error).message); } };
  expect(err(() => restore(cube.sim, text))).toMatchObject({ error: "K203 snapshot-mismatch", found: { layout: a.sim.layout.hash } });
  expect(err(() => restore(b.sim, snapshot(a.sim).subarray(0, 40)))).toMatchObject({ error: "K203 snapshot-mismatch" });
  expect(err(() => restore(b.sim, "hello"))).toMatchObject({ error: "K203 snapshot-mismatch" });
});

test("capacity: MAX-ENTITIES / maxEntities shrink memory; snapshots move between capacities", async () => {
  const big = await cubes(2000), small = await cubes(2000, 4096);
  const pages = small.c.memory!.pages;
  expect(big.c.memory!.pages).toBe(327);   // 323 + 4 for the fx burst list (src/fx.ts)
  expect(pages).toBeLessThan(16);                          // 4 of them the fixed-size fx burst list
  console.log(JSON.stringify({ cubesAt4096: { pages, bytes: pages * 65536 }, cubesDefault: { pages: 327, bytes: 327 * 65536 } }));
  // same state, same hash: the hash covers values, not addresses
  expect(hash(small.sim)).toBe(hash(big.sim));
  const r1 = ref.makeRng(11), r2 = ref.makeRng(11);
  for (let t = 0; t < 120; t++) { big.step(big.input(r1)); small.step(small.input(r2)); }
  expect(hash(small.sim)).toBe(hash(big.sim));
  restore(small.sim, snapshot(big.sim)); // across capacities
  expect(snapshot(small.sim)).toEqual(snapshot(big.sim));
  // too many entities for the build
  const tiny = await load(compile(cubesSrc, { maxEntities: 100 }).bytes!);
  expect(() => restore(tiny, snapshot(big.sim))).toThrow(/MAX-ENTITIES 2000/);
  // the scenes example sets its own: const MAX-ENTITIES 16
  const s = await scenes();
  expect(s.sim.layout.max).toBe(16);
  console.log(JSON.stringify({ scenes: { pages: s.c.memory!.pages, snapshotBytes: snapshot(s.sim).length } }));
  expect(compile(`const MAX-ENTITIES 0`).errors[0]).toMatchObject({ error: "K100 syntax", at: { token: "0" } });
});

test("scene declaration errors", () => {
  const base = `component A f32  : a ( World -- World ) ;  : b ( x:f32 -- f32 ) x ;`;
  expect(compile(base + ` scene S tick b ;`).errors[0]).toMatchObject({ error: "K101 stack-mismatch", at: { token: "b" } });
  expect(compile(base + ` scene S tick a ;  : tick ( World -- World ) ;`).errors[0]).toMatchObject({ error: "K100 syntax", at: { token: "tick" } });
  expect(compile(base + ` scene S tick nope ;`).errors[0]).toMatchObject({ error: "K110 unknown-word", at: { token: "nope" } });
  expect(compile(base + ` scene S draw a ;`).errors[0]).toMatchObject({ error: "K100 syntax" });
  expect(compile(base + ` scene S tick a ;  : g ( -- ) 3 Scene.go ;`).errors[0]).toMatchObject({ error: "K101 stack-mismatch", at: { token: "Scene.go" } });
  expect(compile(base + ` scene S tick a ;  : g ( -- ) S Scene.go ;`).errors[0]).toMatchObject({ error: "K102 missing-need", fix: "add +Scene to the signature of g" });
});
