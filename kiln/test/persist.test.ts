import { test, expect } from "bun:test";
import { compile } from "../src/compile";
import { program } from "../src/modules";
import { bind } from "../runtime/bind";
import { meta } from "../runtime/meta";
import { Session } from "../runtime/session";
import { resourceStore } from "../runtime/persist";
import { saveSlots } from "../runtime/storage";

function memory() {
  const rows = new Map<string, string>();
  let writes = 0;
  return {
    rows, get writes() { return writes; },
    get length() { return rows.size; },
    key(i: number) { return [...rows.keys()][i] ?? null; },
    getItem(k: string) { return rows.get(k) ?? null; },
    setItem(k: string, v: string) { rows.set(k, v); writes++; },
    removeItem(k: string) { rows.delete(k); },
  };
}
const source = `
enum Mode { Idle | Active }
resource Run persist { score:i32 lives:i32 3 mode:Mode loud:bool true }
resource Bonus persist i32 7
resource Percent persist f32 0.5
resource High persist u32
resource Private { count:i32 }
: tick ( World -- World ) +Run +Bonus +Private
  Run.score 1 i+ Run.set-score Bonus.get 1 i+ Bonus.set
  Private.count 1 i+ Private.set-count ;
export tick
`;
async function start(backend: ReturnType<typeof memory>, src = source, name = "test") {
  const c = compile(src);
  expect(c.errors).toEqual([]);
  const s = await Session.open(c.bytes!, meta(program(src), c));
  const k = bind(s.sim, s.m), errors: string[] = [];
  const store = resourceStore(k.resources, s.m, name, { backend, warn: message => errors.push(message) });
  return { s, r: k.resources, store, errors, saved: store.load() };
}

test("named fields and bare scalars round-trip by game name, including false, zero, u32 and enum names", async () => {
  const backend = memory(), a = await start(backend);
  expect(a.saved).toBe(false);
  a.s.step();
  Object.assign(a.r, { "Run.mode": "Active", "Run.loud": false, Percent: 0, High: 4294967295 });
  a.store.flush();
  expect(JSON.parse(backend.getItem("kiln.test.Run")!)).toMatchObject({ score: 1, lives: 3, mode: "Active", loud: false });
  expect(backend.rows.has("kiln.test.Private")).toBe(false);
  expect(backend.writes).toBe(4);
  a.store.flush();
  expect(backend.writes).toBe(4);
  const b = await start(backend, source.replace("Idle | Active", "Active | Idle"));
  expect(b.saved).toBe(true);
  expect(b.r).toMatchObject({ "Run.score": 1, "Run.mode": "Active", "Run.loud": false, Bonus: 8, Percent: 0, High: 4294967295, "Private.count": 0 });
  const other = await start(backend, source, "another");
  expect(other.saved).toBe(false);
  expect(other.r.Bonus).toBe(7);
});

test("a bare non-persistent resource sharing a prefix with a saved name stays temporary", async () => {
  const backend = memory(), src = "resource Run persist i32\nresource Runs i32 3\n: tick ( World -- World ) ; export tick";
  const a = await start(backend, src);
  Object.assign(a.r, { Run: 9, Runs: 21 });
  a.store.flush();
  expect(JSON.parse(backend.getItem("kiln.test.Run")!)).toEqual({ value: 9 });
  expect((await start(backend, src)).r).toMatchObject({ Run: 9, Runs: 3 });
});

test("legacy JSON keeps removed fields, inherits new defaults, and repairs empty scalar entries", async () => {
  const backend = memory();
  backend.setItem("kiln.test.Run", '{"score":37,"removed":9}');
  backend.setItem("kiln.test.Bonus", "{}");
  const a = await start(backend);
  expect(a.r).toMatchObject({ "Run.score": 37, "Run.lives": 3, Bonus: 7 });
  a.s.step();
  a.store.flush();
  expect(JSON.parse(backend.getItem("kiln.test.Run")!)).toMatchObject({ score: 38, lives: 3, removed: 9 });
  expect((await start(backend)).r.Bonus).toBe(8);
  expect(a.errors).toEqual([]);
});

const structured = `const LANES 4
enum Mode { Idle | Active }
record Level { id:u32 }
record Pilot { at:v2 level:Level mode:Mode alive:bool hp:i32[LANES] }
resource Run persist { waves:i32 1 roster:Pilot[LANES] }
resource Best persist Pilot
resource Recent persist Level
resource Health persist i32[LANES]
resource Plain i32
: tick ( World -- World ) +Run Run.waves 1 i+ Run.set-waves ;
export tick`;
const pilot = { at: { x: 1.5, y: -2 }, level: { id: 0xffffffff }, mode: "Active", alive: false, hp: [3, 0, -5] };

test("nested preferences round-trip bare values, arrays, bool, enum and u32 without spurious writes", async () => {
  const db = memory(), a = await start(db, structured);
  a.r["Run.roster"] = [pilot, { ...pilot, alive: true, hp: [] }];
  a.r.Best = pilot;
  a.r.Recent = pilot.level;
  a.r.Health = [5, 6, 7, 8];
  const copy = a.r.Best;
  copy.hp[0] = 9;
  expect(a.r.Best).toEqual(pilot);
  for (const bad of [{ ...pilot, mode: "Missing" }, { ...pilot, at: { x: 3 } }, { ...pilot, hp: [5, 3.5] },
    { ...pilot, alive: 1 }, { ...pilot, level: { id: -1 } }, { ...pilot, hp: [1, 2, 3, 4, 5] }]) {
    expect(() => { a.r["Run.roster"] = [pilot, bad]; }).toThrow(/invalid/);
    expect(a.r["Run.roster"][1].hp).toEqual([]);
  }
  a.store.flush();
  expect(db.writes).toBe(4);
  a.store.flush();
  expect(db.writes).toBe(4);
  expect(JSON.parse(db.getItem("kiln.test.Best")!)).toEqual({ value: pilot, $caps: { "Best.hp": 4 } });
  expect(JSON.parse(db.getItem("kiln.test.Health")!)).toEqual({ value: [5, 6, 7, 8], $caps: { Health: 4 } });
  const next = structured.replace("LANES 4", "LANES 5").replace("Idle | Active", "Active | Idle")
    .replace("at:v2 level:Level mode:Mode", "mode:Mode coins:i32 level:Level at:v2");
  const b = await start(db, next);
  expect(b.errors).toEqual([]);
  expect(b.saved).toBe(true);
  expect(b.r.Best).toEqual({ ...pilot, coins: 0 });
  expect(b.r.Recent).toEqual(pilot.level);
  expect(b.r["Run.roster"]).toEqual([{ ...pilot, coins: 0 }, { ...pilot, coins: 0, alive: true, hp: [] }]);
  expect(b.r.Health).toEqual([5, 6, 7, 8]);
  b.store.flush();
  expect(db.writes).toBe(4);
});

test("capacity reductions keep the prefix, back up the original and retain unknown nested fields on changes", async () => {
  const db = memory(), old = { waves: 8, roster: [{ ...pilot, future: 4 }, pilot, pilot], legacy: 3 };
  db.setItem("kiln.test.Run", JSON.stringify(old));
  const a = await start(db, structured.replace("LANES 4", "LANES 2"));
  expect(a.r["Run.roster"]).toEqual(Array(2).fill({ ...pilot, hp: [3, 0] }));
  a.store.flush();
  expect(db.writes).toBe(1);
  a.s.step();
  a.store.flush();
  expect(JSON.parse(db.getItem("kiln.test.Run.bak")!)).toEqual(old);
  expect(JSON.parse(db.getItem("kiln.test.Run")!)).toEqual({ waves: 9, legacy: 3, $caps: { "Run.roster": 2 },
    roster: [{ ...pilot, future: 4, hp: [3, 0] }, { ...pilot, hp: [3, 0] }] });
  a.r["Run.roster"] = [];
  a.store.flush();
  expect((await start(db, structured)).r["Run.roster"]).toEqual([]);
});

test("a malformed nested field prevents partial publication or replacement of its whole resource", async () => {
  for (const bad of [null, {}, { wrong: 3 }, { ...pilot, at: 5 }, { ...pilot, at: { x: 1 } }, { ...pilot, hp: [9, false] }, { ...pilot, mode: "Gone" }]) {
    const db = memory(), raw = JSON.stringify({ waves: 99, roster: [pilot, bad] });
    db.setItem("kiln.test.Run", raw);
    const a = await start(db, structured);
    expect(a.errors).toHaveLength(1);
    expect(a.saved).toBe(false);
    expect(a.r["Run.waves"]).toBe(1);
    expect(a.r["Run.roster"]).toEqual([]);
    a.r.Health = [1, 2];
    a.s.step();
    a.store.flush();
    expect(db.getItem("kiln.test.Run")).toBe(raw);
    expect(JSON.parse(db.getItem("kiln.test.Health")!)).toEqual({ value: [1, 2], $caps: { Health: 4 } });
  }
});

test("invalid saves don't partially load or get replaced, independent resources keep working", async () => {
  for (const value of ["null", "{", "[]", '{"score":32,"loud":0}', '{"score":1.5}', '{"score":2147483648}',
    '{"score":39,"mode":"Retired"}', '{"score":2,"lives":"a"}', '{"unrelated":4}']) {
    const backend = memory();
    backend.setItem("kiln.test.Run", value);
    const a = await start(backend);
    expect(a.saved).toBe(false);
    expect(a.r["Run.score"]).toBe(0);
    expect(a.errors.length).toBe(1);
    a.s.step();
    a.store.flush();
    expect(backend.getItem("kiln.test.Run")).toBe(value);
    expect((await start(backend)).r.Bonus).toBe(8);
  }
});

test("blocked reads are never mistaken for first launch and failed writes stay dirty", async () => {
  const backend = memory(), getItem = backend.getItem, setItem = backend.setItem;
  backend.getItem = () => { throw Error("denied"); };
  const a = await start(backend);
  backend.getItem = getItem;
  a.s.step();
  a.store.flush();
  expect(backend.writes).toBe(0);
  const b = await start(backend);
  backend.setItem = () => { throw Error("quota"); };
  b.s.step();
  b.store.flush();
  expect(backend.writes).toBe(0);
  expect(b.errors.length).toBeGreaterThan(0);
  backend.setItem = setItem;
  b.store.flush();
  expect((await start(backend)).r["Run.score"]).toBe(1);
});

test("a damaged slot cannot change the world or tick and an older valid slot still works", async () => {
  const backend = memory(), { s } = await start(backend);
  const slots = saveSlots(s, "test", backend);
  s.step();
  slots.save();
  const raw = backend.getItem("kiln:test:auto")!;
  const { checksum, ...old } = JSON.parse(raw);
  expect(typeof checksum).toBe("number");
  s.step();
  const live = s.snapshot();
  for (const damaged of ["null", "{", "[]", JSON.stringify({ ...old, data: "kiln-save:%%%" }),
    JSON.stringify({ ...old, checksum, tick: 3 }), JSON.stringify({ ...old, checksum, data: s.save() })]) {
    backend.setItem("kiln:test:auto", damaged);
    expect(() => slots.load()).toThrow(/K203/);
    expect(s.tick).toBe(2);
    expect(s.snapshot()).toEqual(live);
    expect(backend.getItem("kiln:test:auto")).toBe(damaged);
  }
  backend.setItem("kiln:test:auto", JSON.stringify(old));
  expect(slots.load()).toBe(true);
  expect(s.tick).toBe(1);
  expect(() => s.restore("kiln-save:???")).toThrow(/K203/);
});

test("a longer table takes its new slots from reset; a list, a drawn-down table and a save without capacities keep their length", async () => {
  const src = (n: number) => `
use std.array
const N ${n}
record Bag { slots:i32[N] }
resource Save persist { tree:i32[N] bag:Bag list:i32[N] deck:i32[N] }
: reset ( World -- World ) +Save  i32[N] 7 fill Save.set-tree  i32[N] 5 fill Bag Save.set-bag  i32[N] 9 fill Save.set-deck ;
: tick ( World -- World ) ;
export reset tick
`;
  const backend = memory(), a = await start(backend, src(2));
  Object.assign(a.r, { "Save.tree": [1, 2], "Save.bag": { slots: [3, 4] }, "Save.list": [6, 6], "Save.deck": [9] });
  a.store.flush();
  const saved = backend.getItem("kiln.test.Save")!;
  const b = await start(backend, src(4));
  expect(b.r).toMatchObject({ "Save.tree": [1, 2, 7, 7], "Save.bag": { slots: [3, 4, 5, 5] }, "Save.list": [6, 6], "Save.deck": [9] });
  // What was filled is saved, and does not fill again.
  b.r["Save.tree"] = [1, 2, 8, 7]; b.store.flush();
  expect((await start(backend, src(4))).r["Save.tree"]).toEqual([1, 2, 8, 7]);
  const { $caps, ...old } = JSON.parse(saved);
  expect($caps).toEqual({ "Save.tree": 2, "Save.bag.slots": 2, "Save.list": 2, "Save.deck": 2 });
  backend.setItem("kiln.test.Save", JSON.stringify(old));
  expect((await start(backend, src(4))).r["Save.tree"]).toEqual([1, 2]);
});
