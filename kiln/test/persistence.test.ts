// Cross-build saves and the exact hot-reload path used by the editor.
import { expect, test } from "bun:test";
import { build, open, reload, type Build } from "../src/reload";
import { migrate } from "../src/migrate";
import { load, restore, snapshot } from "../src/host";

const hp = (type: string, extra = "") => `
${extra}
component Hp ${type}
system heal ( h:Hp -- Hp )  ${type === "f32" ? "37.0" : "37"} Hp ;
: tick ( World -- World ) [ heal ] each ;
export tick
`;
function built(src: string): Build {
  const r = build(src, { maxEntities: 8 });
  if (!r.build) throw Error(JSON.stringify(r.errors));
  return r.build;
}

test("migration and direct restore reject damaged source frames before copying state", async () => {
  const b = built(hp("i32"));
  const sim = await load(b.compiled.bytes!);
  sim.exports.tick(1);
  const saved = snapshot(sim);
  expect(saved.length).toBe(24);
  const badWord = (at: number, value: number) => {
    const bytes = saved.slice();
    new DataView(bytes.buffer).setUint32(at, value, true);
    return bytes;
  };
  const short = badWord(12, 4).slice(0, -4);
  const offset = new Uint8Array(saved.length + 10);
  offset.set(saved, 5);
  expect(migrate(offset.subarray(5, -5), b.meta, b.meta).snapshot).toEqual(saved);
  for (const bad of [saved.slice(0, 8), saved.slice(0, -4), short, badWord(0, 0), badWord(4, 99),
    badWord(8, 0), badWord(12, 4), badWord(16, 9), badWord(16, 0), new Uint8Array([...saved, 1])]) {
    expect(() => restore(sim, bad)).toThrow(/K203/);
    expect(() => migrate(bad, b.meta, b.meta)).toThrow(/K203/);
    expect(snapshot(sim)).toEqual(saved);
  }
  expect(() => migrate(saved, b.meta, b.meta, short)).toThrow(/K203/);
});

test("direct restore checks logical types and a separate Entity or refinement cannot disable conversions", async () => {
  for (const extra of ["", "component Target Entity", "refine Age i32 [ 0 i>= ]\ncomponent Target Age"]) {
    const a = built(hp("i32", extra)), b = built(hp("f32", extra));
    const old = await load(a.compiled.bytes!), next = await load(b.compiled.bytes!);
    old.exports.tick(1);
    const before = snapshot(next);
    expect(() => restore(next, snapshot(old))).toThrow(/K203/);
    expect(snapshot(next)).toEqual(before);
    const m = migrate(snapshot(old), a.meta, b.meta, before);
    expect(m.report.identical).toBe(false);
    expect(m.report.converted).toEqual([{ name: "Hp", from: "i32", to: "f32", lossless: true }]);
    restore(next, m.snapshot);
    expect(next.f32[next.layout.columns.indexOf("Hp") * next.layout.max]).toBe(37);
  }
});

test("invalid array lengths, enum tags, booleans and event counts are rejected by both readers", async () => {
  const b = built(`enum Mood { Awake | Asleep }
resource Bag { xs:i32[2] mood:Mood open:bool }
component List i32[2]
event Hit { ready:bool } cap 1
: tick ( World -- World ) +Hit true Hit.emit ;
export tick`);
  const sim = await load(b.compiled.bytes!);
  sim.exports.tick(1);
  const saved = snapshot(sim), L = sim.layout;
  const queue = 16 + L.state.bytes;
  for (const at of [20, 32, 36, queue, queue + 8, queue + 12]) {
    const bad = saved.slice();
    new DataView(bad.buffer).setUint32(at, 3, true);
    expect(() => restore(sim, bad)).toThrow(/K203/);
    expect(() => migrate(bad, b.meta, b.meta)).toThrow(/K203/);
    expect(snapshot(sim)).toEqual(saved);
  }
});

test("reordered event fields cannot change the meaning of a pending record", async () => {
  const before = "event Award { who:i32 amount:i32 } cap 2\n: tick ( World -- World ) +Award 1 37 Award.emit ; export tick";
  const after = before.replace("who:i32 amount:i32", "amount:i32 who:i32");
  const s = await open(before), next = await open(after);
  s.sim.exports.tick(1);
  const saved = snapshot(s.sim);
  expect(() => restore(next.sim, saved)).toThrow(/K203/);
  expect(await reload(s, after)).toMatchObject({ ok: true, report: { identical: false, events: { reset: ["Award"] } } });
  expect(s.sim.u32[s.sim.layout.events!.range[0] / 4]).toBe(0);
});

test("an unchanged save round-trips duplicate legacy names, but a changed schema cannot guess which field to keep", async () => {
  const src = "resource Run { x:i32 7 y:i32 11 }";
  const s = await open(src);
  // The parser now rejects duplicate names. Reproduce an older build's
  // ambiguous slot metadata while keeping its original snapshot and hash.
  const legacy = structuredClone(s.build.meta);
  legacy.layout.state.slots[2] = legacy.layout.state.slots[1];
  const before = snapshot(s.sim);
  expect(migrate(before, legacy, legacy)).toMatchObject({ snapshot: before, report: { identical: true } });
  expect(snapshot(s.sim)).toEqual(before);
  s.build.meta = legacy;
  expect(await reload(s, "resource Run { x:i32 }")).toMatchObject({ ok: false, errors: [{ error: "K203 snapshot-mismatch" }] });
  expect(snapshot(s.sim)).toEqual(before);
  const named = await open("resource n i32 42");
  expect((await reload(named, "resource n i32 42\nresource Extra bool")).ok).toBe(true);
  expect(named.sim.i32[named.build.compiled.memory!.resources!.n.at / 4]).toBe(42);
});

test("resource enums migrate by variant name, including when the enum is the entire resource", async () => {
  const src = (variants: string) => `enum Mode { ${variants} }
resource State { mode:Mode }
resource Last Mode
: tick ( World -- World ) +State +Last  Active State.set-mode  Active Last.set ;
export tick`;
  const a = await open(src("Idle | Active"));
  a.sim.exports.tick(1);
  const other = await open(src("Active | Idle"));
  expect(() => restore(other.sim, snapshot(a.sim))).toThrow(/K203/);
  const r = await reload(a, other.source);
  expect(r).toMatchObject({ ok: true, report: { identical: false, warnings: [] } });
  const layout = a.build.compiled.memory!.resources!;
  expect(a.sim.i32[layout["State.mode"].at / 4]).toBe(0);
  expect(a.sim.i32[layout.Last.at / 4]).toBe(0);
  const before = snapshot(a.sim);
  const removed = built("enum Mode { Idle | Stopped }\nresource State { mode:Mode }\nresource Last Mode");
  expect(() => migrate(before, a.build.meta, removed.meta)).toThrow(/K203/);
  expect(await reload(a, "enum Mode { Idle | Stopped }\nresource State { mode:Mode }\nresource Last Mode"))
    .toMatchObject({ ok: false, errors: [{ error: "K203 snapshot-mismatch" }] });
  expect(snapshot(a.sim)).toEqual(before);
});

test("growing or shrinking a pool keeps fitting live slots, markers and free-list order", async () => {
  const src = await Bun.file(new URL("../examples/hierarchy/tank.kiln", import.meta.url)).text();
  const sized = (n: number) => src.replace("MAX-ENTITIES 16", "MAX-ENTITIES " + n);
  const s = await open(src);
  s.sim.exports.reset(3);
  const original = snapshot(s.sim);
  for (const cap of [32, 3, 16]) {
    expect(await reload(s, sized(cap))).toMatchObject({ ok: true, report: { warnings: [] } });
    const m = s.build.compiled.memory!.life!;
    expect(s.sim.i32[m.live / 4]).toBe(3);
    expect(s.sim.i32[m.mask / 4 + 2] & m.bits.Muzzle).toBe(m.bits.Muzzle);
  }
  expect(snapshot(s.sim)).toEqual(original);
  expect(await reload(s, sized(2))).toMatchObject({ ok: false, errors: [{ error: "K203 snapshot-mismatch" }] });
  expect(snapshot(s.sim)).toEqual(original);
  s.sim.exports.destroy(3);
  const empty = snapshot(s.sim);
  for (const cap of [32, 16]) expect((await reload(s, sized(cap))).ok).toBe(true);
  expect(snapshot(s.sim)).toEqual(empty);
  const corrupt = empty.slice(), at = 16 + s.sim.layout.state.bytes + 16 + 16 * 4;
  new DataView(corrupt.buffer).setUint32(at, 9, true);
  expect(() => restore(s.sim, corrupt)).toThrow(/K203/);
  expect(() => migrate(corrupt, s.build.meta, s.build.meta)).toThrow(/K203/);
  expect(snapshot(s.sim)).toEqual(empty);
});

test("an unchanged tank keeps its marker on hot reload and markers follow their names when reordered", async () => {
  const src = await Bun.file(new URL("../examples/hierarchy/tank.kiln", import.meta.url)).text();
  const s = await open(src);
  s.sim.exports.reset(3);
  const mask = (i: number) => s.sim.u32[s.build.compiled.memory!.life!.mask / 4 + i];
  const has = (i: number, name: string) => !!(mask(i) & s.build.compiled.memory!.life!.bits[name]);
  expect(has(2, "Muzzle")).toBe(true);
  const before = snapshot(s.sim);
  expect(await reload(s, src)).toMatchObject({ ok: true, report: { identical: true } });
  expect(snapshot(s.sim)).toEqual(before);
  const marked = src.replace("component Muzzle { }", "").replace("component Pos", "component Muzzle { }\ncomponent Pos")
    .replace("component Turret", "component Mid { }\ncomponent Turret");
  expect(await reload(s, marked)).toMatchObject({ ok: true, report: { identical: false } });
  expect(() => restore(s.sim, before)).toThrow(/K203/);
  for (const [i, name] of ["Hull", "Turret", "Muzzle"].entries()) {
    expect(has(i, name)).toBe(true);
    expect(has(i, "Mid")).toBe(false);
  }
  s.sim.exports.destroy(3);
  expect(s.sim.i32[s.build.compiled.memory!.life!.live / 4]).toBe(0);
});

test("a scene reorder cannot silently switch game modes on direct restore", async () => {
  const src = (x: string, y: string) =>
    `: idle ( World -- World ) ; scene ${x} tick idle ; scene ${y} tick idle ;`;
  const first = await open(src("Play", "Title")), second = await open(src("Title", "Play"));
  expect(() => restore(second.sim, snapshot(first.sim))).toThrow(/K203/);
  const r = await reload(first, second.source);
  expect(r).toMatchObject({ ok: true, report: { scene: { from: "Play", to: "Play" } } });
});
