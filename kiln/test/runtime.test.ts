// runtime/: input latching, the session's record writer, recording and replay, and the hashes the pages show.
import { test, expect } from "bun:test";
import { compile } from "../src/compile";
import { parse } from "../src/parse";
import { load } from "../src/host";
import { hash, snapshot } from "../src/snapshot";
import { meta } from "../runtime/meta";
import { Session, resolve } from "../runtime/session";
import { makeInput } from "../runtime/input";
import { columnsHash, lifeHash, hex } from "../runtime/hash";
import { rng } from "../runner/cubes";

const root = new URL("../", import.meta.url).pathname;
async function game(file: string) {
  const src = await Bun.file(root + file).text(), c = compile(src, { dir: root + file.replace(/[^/]+$/, "") });
  expect(c.errors).toEqual([]);
  return { bytes: c.bytes!, m: meta(parse(src), c), c };
}
const cubes = await game("examples/cubes.kiln"), asteroids = await game("examples/asteroids/asteroids.kiln");

test("metadata keeps entity references in integer columns", () => {
  const src = "component Lead { speed:f32 last:Entity }";
  const c = compile(src);
  expect(c.errors).toEqual([]);
  expect(meta(parse(src), c).kinds).toEqual(["f32", "i32"]);
});

test("metadata lays out an array component as its length, then its elements", () => {
  const src = "enum Item { A | B }\ncomponent Bag Item[2]";
  const c = compile(src);
  expect(c.errors).toEqual([]);
  expect(meta(parse(src), c).kinds).toEqual(["i32", "i32", "i32"]);
});

test("input: an edge latches between ticks and reaches one record; held and axes are sampled", () => {
  const input = makeInput({ brake: ["Space"], burst: ["KeyB", "touch:burst"], wind: { neg: ["KeyA"], pos: ["KeyD"], axis: 0 } },
    { edges: ["burst"], point: "ui-point", click: "ui-click" });
  expect(input.bound).toEqual(new Set(["Space", "KeyB", "touch:burst", "KeyA", "KeyD"]));
  input.press("KeyB"); input.release("KeyB");                 // a tap between two frames
  input.press("Space");
  const r = input.take();
  expect(r).toEqual({ brake: true, burst: true, wind: 0, "ui-click": false, "ui-point": [-1, -1] });
  input.clearEdges(r);
  expect(r.burst).toBe(false);                                // the frame's later ticks
  expect(input.take()).toMatchObject({ brake: true, burst: false });   // taken once
  input.press("KeyB"); input.press("KeyB");                   // key repeat: still one press
  expect(input.take().burst).toBe(true);
  expect(input.take().burst).toBe(false);                     // held, not pressed again
  input.release("KeyB"); input.press("touch:burst");
  expect(input.take().burst).toBe(true);                      // any bound code
  input.press("KeyD"); input.press("KeyA");
  expect(input.take().wind).toBe(0);                          // both sides: they cancel
  input.release("KeyA");
  expect(input.take().wind).toBe(1);
  input.release("KeyD"); input.axis("wind", -0.4);
  expect(input.take().wind).toBe(-0.4);                       // no key down: the touch axis
  input.press("KeyD");
  expect(input.take().wind).toBe(1);                          // keys win over touch
  input.releaseAll();
  expect(input.take()).toMatchObject({ brake: false, wind: 0 }); // focus loss: nothing stuck, touch axis cleared
  input.pointer(10, 20); input.click(); input.pointer(30, 40);
  expect(input.take()).toMatchObject({ "ui-click": true, "ui-point": [10, 20] });   // the click keeps its point
  expect(input.take()).toMatchObject({ "ui-click": false, "ui-point": [30, 40] });
});

test("input takes buttons, edges and axes from the supplied gamepad snapshot", () => {
  const input = makeInput({
    dash: ["pad:0"], shoot: ["pad:1"], steer: { neg: [], pos: [], axis: 0 },
  }, { edges: ["dash"] });
  const buttons = [true, true].map(pressed => ({ pressed, touched: pressed, value: +pressed }));
  const pad = { buttons, axes: [-0.5, 0] };
  expect(input.take(pad)).toEqual({ dash: true, shoot: true, steer: -0.5 });
  expect(input.take(pad)).toEqual({ dash: false, shoot: true, steer: -0.5 });
  expect(input.take(null)).toEqual({ dash: false, shoot: false, steer: 0 });
  expect(input.take(pad).dash).toBe(true);
});

test("session: the record bytes match the cubes Pad layout, sticky resolve keeps held/axis/point", async () => {
  const s = await Session.open(cubes.bytes, cubes.m, { entities: 10, init: "none", per_tick: ["steer", "tick"], viewport: [800, 600] });
  s.write({ brake: true, burst: true, wind: 0.5, drift: -1, "ui-point": [12, 34], ui_click: true });
  const dv = new DataView(s.record().buffer);
  expect(s.record().length).toBe(32);
  expect([dv.getUint32(0, true), dv.getUint32(4, true), dv.getFloat32(8, true), dv.getFloat32(12, true), dv.getFloat32(16, true), dv.getFloat32(20, true),
    dv.getFloat32(24, true), dv.getFloat32(28, true)]).toEqual([1, 3, 0.5, -1, 12, 34, 800, 600]);
  s.write({ burst: true }, false);                            // edges off: a held key's later ticks
  expect(new DataView(s.record().buffer).getUint32(4, true)).toBe(0);
  expect(() => s.write({ jump: true })).toThrow(/unknown input action "jump"/);
  const find = (k: string) => s.action(k);
  const a = resolve(s.actions.values(), {}, { wind: 0.25, burst: true, ui_point: [1, 2] }, find);
  expect(a).toMatchObject({ brake: false, burst: true, wind: 0.25, "ui-point": [1, 2], "ui-click": false });
  expect(resolve(s.actions.values(), a, {}, find)).toMatchObject({ burst: false, wind: 0.25, "ui-point": [1, 2] });
});

test("session: a recording replays to the same hash in a fresh session (cubes from a snapshot, asteroids from reset)", async () => {
  const open = (n: number) => Session.open(cubes.bytes, cubes.m, { entities: n, init: "cubes", seed: 5, per_tick: ["steer", "tick"] });
  const live = await open(500), r = rng(3);
  for (let t = 0; t < 30; t++) live.step({ wind: r() * 2 - 1, burst: r() < 0.1 });
  const rec = live.startRecording();
  for (let t = 0; t < 120; t++) live.step({ wind: r() * 2 - 1, drift: r() * 2 - 1, brake: r() < 0.3, burst: r() < 0.05 });
  live.stopRecording();
  live.step({ wind: 1 });                                     // not recorded
  expect(rec.ticks.length).toBe(120);
  const again = (await open(1)).replay(rec);                  // restore brings n = 500 back
  expect(again.n).toBe(500);
  const fresh = await open(500);
  fresh.replay({ snap: rec.snap, input: rec.input, ticks: rec.ticks });
  expect(again.hash()).toBe(fresh.hash());
  live.restore(rec.snap); live.replay({ input: rec.input, ticks: rec.ticks });
  expect(live.hash()).toBe(again.hash());

  const ast = (seed: number) => Session.open(asteroids.bytes, asteroids.m, { entities: 128, seed, init: "reset", per_tick: ["tick"] });
  const a = await ast(99), ar = rng(8);
  a.rec = [];
  for (let t = 0; t < 600; t++) a.step({ thrust: ar() < 0.5, fire: ar() < 0.1, turn: ar() * 2 - 1 });
  expect(a.rec.length).toBe(600);
  expect(a.rec[0].length).toBe(12);                           // no UI: the Pad only
  const b = (await ast(99)).replay({ input: a.inputLayout, ticks: a.rec });
  expect(b.hash()).toBe(a.hash());
  const L = asteroids.m;
  expect(lifeHash(b.sim.u32, L.life!, L.columns.length, L.max)).toBe(lifeHash(a.sim.u32, L.life!, L.columns.length, L.max));
  expect(hex(b.hash())).not.toBe(hex((await ast(98)).replay({ input: a.inputLayout, ticks: a.rec }).hash()));
});

test("hashes: hash() is the snapshot's; columnsHash and lifeHash are the pages' FNV-1a; save strings round-trip", async () => {
  const s = await Session.open(cubes.bytes, cubes.m, { entities: 300, init: "cubes", seed: 2 });
  for (let t = 0; t < 10; t++) s.step({ wind: 0.3 });
  expect(s.hash()).toBe(hash(s.sim));
  let h = 0x811c9dc5;                                         // the cubes page's stateHash: 8 columns, entries 0..n
  for (let k = 0; k < 8; k++) for (let i = 0; i < 300; i++) { h ^= s.sim.u32[k * s.cap + i]; h = Math.imul(h, 0x01000193); }
  expect(columnsHash(s.sim.u32, s.cap, 8, 300)).toBe(h >>> 0);
  expect(s.columnsHash()).toBe(columnsHash(s.sim.u32, s.cap, 12, 300));
  const save = s.save(), before = s.hash();
  expect(save.startsWith("kiln-save:")).toBe(true);
  expect(snapshot(s.sim)).toEqual(s.snapshot());
  for (let t = 0; t < 10; t++) s.step({ drift: -1 });
  expect(s.hash()).not.toBe(before);
  s.restore(save);
  expect(s.hash()).toBe(before);
  expect(() => s.restore("not a save")).toThrow(/K203/);

  const a = await Session.open(asteroids.bytes, asteroids.m, { entities: 128, seed: 4, init: "reset", per_tick: ["tick"] });
  a.step({ fire: true });
  const L = asteroids.c.memory!.life!, u32 = a.sim.u32;      // the asteroids page's stateHash, written out
  let g = 0x811c9dc5;
  const mix = (v: number) => { g ^= v; g = Math.imul(g, 0x01000193); };
  const count = u32[L.count / 4], free = u32[L.free / 4];
  for (let k = 0; k < 4; k++) mix(u32[L.at / 4 + k]);
  for (let i = 0; i < count; i++) mix(u32[L.mask / 4 + i]);
  for (let i = 0; i < free; i++) mix(u32[L.freeList / 4 + i]);
  for (let k = 0; k < asteroids.m.columns.length; k++) for (let i = 0; i < count; i++) mix(u32[k * asteroids.m.max + i]);
  expect(lifeHash(u32, L, asteroids.m.columns.length, asteroids.m.max)).toBe(g >>> 0);
});

test("load: a physics program links Box3D through host.ts; the session's snapshot carries the world", async () => {
  const p = await game("examples/physics/cubes-physics.kiln");
  const s = new Session(await load(p.bytes), p.m, { entities: 50, init: "none", per_tick: ["tick"] });
  expect(s.sim.physics).toBeDefined();
  for (let t = 0; t < 5; t++) s.step({ burst: t === 2 });
  const rec = s.startRecording();
  for (let t = 0; t < 40; t++) s.step({ wind: 0.5, scatter: t === 10 });
  const again = new Session(await load(p.bytes), p.m, { entities: 50, init: "none", per_tick: ["tick"] }).replay(rec);
  expect(again.hash()).toBe(s.hash());
});

test("replay: a recording from other input actions is refused before the first tick", async () => {
  const src = (acts: string) => `const MAX-ENTITIES 1
input Pad { ${acts} }
resource X i32
: tick ( World -- World ) +Pad +X  Pad.left? [ X.get 1 i- X.set ] when  Pad.right? [ X.get 1 i+ X.set ] when ;
export tick`;
  const open = async (acts: string) => {
    const c = compile(src(acts));
    expect(c.errors).toEqual([]);
    return Session.open(c.bytes!, meta(parse(src(acts)), c), { entities: 1 });
  };
  const x = (s: Session) => s.sim.i32[s.m.resources!["X"].at / 4];
  const a = await open("left:held right:held wind:axis"), rec = a.startRecording();
  a.step({ left: true });
  expect(x(a)).toBe(-1);
  expect(x((await open("left:held right:held wind:axis")).replay(rec))).toBe(-1);
  expect(x((await open("wind:axis left:held right:held")).replay({ input: rec.input, ticks: rec.ticks }))).toBe(-1); // same places
  const b = await open("right:held left:held wind:axis"), before = b.hash();
  expect(() => b.replay(rec)).toThrow(/K203.*Pad\.left:held at 0 bit 1/);
  expect(() => b.replay({ ticks: rec.ticks } as any)).toThrow(/K203/);
  expect(() => b.replay({ input: b.inputLayout, ticks: [rec.ticks[0], rec.ticks[0].slice(4)] })).toThrow(/truncated/);
  expect([b.hash(), b.tick, x(b)]).toEqual([before, 0, 0]);
  // hot reload onto other actions ends the recording; onto the same ones it goes on
  a.rebind(a.sim, a.m); expect(a.rec).toBe(rec.ticks);
  a.rebind(b.sim, b.m); expect(a.rec).toBeNull();
});
