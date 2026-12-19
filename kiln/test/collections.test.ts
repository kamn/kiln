// Arrays (T[N]), data tables (T[]), strings and Tiled import: src/arrays.ts, src/data.ts.
import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compile } from "../src/compile";
import { runTests } from "../src/cli";
import { load, snapshot, restore, hash } from "../src/host";
import { open, reload } from "../src/reload";
import { generate, mutate } from "../src/mutate";

const root = new URL("../", import.meta.url).pathname;
const tmp = mkdtempSync(join(tmpdir(), "kiln-collections-"));
const files = (fs: Record<string, string>) => { for (const [k, v] of Object.entries(fs)) writeFileSync(join(tmp, k), v); return tmp; };
const run = async (src: string, opts: { dir?: string; contracts?: boolean } = {}) => {
  const c = compile(src, { tests: true, ...opts });
  if (c.errors.length) throw new Error(JSON.stringify(c.errors[0]));
  return Object.fromEntries((await runTests(c)).map(r => [r.test, r]));
};
const err = (src: string, dir?: string) => compile(src, { dir }).errors[0];

const OPS = `
record Item { id:i32 w:f32 }
: three ( -- i32[4] )  [ 1 2 3 ] i32[4] ;
: add ( a:i32[4] x:i32 -- i32[4] ) !Full  a x push ;
: add-or-keep ( a:i32[4] x:i32 -- i32[4] )  [ a x push ] Full [ a ] catch ;
: take-last ( a:i32[4] -- i32[4] i32 ) !Empty  a pop ;
: weighted ( a:i32[4] -- i32 )  0 a [ :> x :> i  x i i* i+ ] each-in ;
: inv ( -- Item[3] )  [ 1 0.5 Item  2 1.5 Item ] Item[3] ;
test literal     { }  [ three ]  =>  { [ 1 2 3 ] i32[4] } ;
test empty       { }  [ i32[4] ]  =>  { [ ] i32[4] } ;
test len         { three }  [ len ]  =>  { 3 } ;
test cap         { three }  [ cap ]  =>  { 4 } ;
test at          { three 1 }  [ at ]  =>  { 2 } ;
test at-record   { inv 1 at }  [ .w ]  =>  { 1.5 } ;
test set         { three 0 42 }  [ set ]  =>  { [ 42 2 3 ] i32[4] } ;
test set-record  { inv 0 9 2.5 Item }  [ set ]  =>  { [ 9 2.5 Item  2 1.5 Item ] Item[3] } ;
test push        { three 9 }  [ add-or-keep ]  =>  { [ 1 2 3 9 ] i32[4] } ;
test push-full   { [ 1 2 3 4 ] i32[4] 9 }  [ add-or-keep ]  =>  { [ 1 2 3 4 ] i32[4] } ;
test pop         { three }  [ [ take-last ] Empty [ 0 ] catch ]  =>  { [ 1 2 ] i32[4] 3 } ;
test pop-empty   { i32[4] }  [ [ take-last ] Empty [ drop i32[4] -1 ] catch ]  =>  { i32[4] -1 } ;
test clear       { three }  [ clear ]  =>  { i32[4] } ;
test each-in     { three }  [ weighted ]  =>  { 8 } ;
test find        { three }  [ [ 2 i> ] find ]  =>  { 2 } ;
test find-bind   { three }  [ [ 2 i> ] find :> k  k 10 i* ]  =>  { 20 } ;
test find-none   { three }  [ [ 5 i> ] find ]  =>  { -1 } ;
test count       { three }  [ [ 2 imod 1 i= ] count ]  =>  { 2 } ;
test index-of    { three 3 }  [ index-of ]  =>  { 2 } ;
test index-none  { three 7 }  [ index-of ]  =>  { -1 } ;
test index-past  { three 0 }  [ index-of ]  =>  { -1 } ;
test index-rec   { inv 2 1.5 Item }  [ index-of ]  =>  { 1 } ;
test sum         { three }  [ sum ]  =>  { 6 } ;
test sum-f32     { [ 0.5 0.25 ] f32[8] }  [ sum ]  =>  { 0.75 } ;
test swap-remove { three 0 }  [ swap-remove ]  =>  { [ 3 2 ] i32[4] } ;
test remove-last { three 2 }  [ swap-remove ]  =>  { [ 1 2 ] i32[4] } ;
test value-copy  { three :> a  a 0 7 set drop }  [ a ]  =>  { [ 1 2 3 ] i32[4] } ;
test at-past     { three 3 }  [ at ]  =>  { 0 } ;
test at-neg      { three -1 }  [ at ]  =>  { 0 } ;
test set-past    { three 3 7 }  [ set ]  =>  { three } ;
test remove-past { i32[4] 0 }  [ swap-remove ]  =>  { i32[4] } ;
`;

test("every array op, with bounds faults (K204), Full and Empty", async () => {
  for (const contracts of [true, false]) { // K204 is checked in debug and release builds alike
    const r = await run(OPS, { contracts });
    const passing = Object.values(r).filter(t => t.status === "pass").map(t => t.test);
    expect(passing.length).toBe(27);
    expect(r["at-past"]).toEqual({ test: "at-past", status: "fail", error: "K204 out-of-range", word: "test at-past", op: "at", index: 3, len: 3, at: { line: 36, col: 33 } } as any);
    expect(r["at-neg"]).toMatchObject({ error: "K204 out-of-range", op: "at", index: -1, len: 3 });
    expect(r["set-past"]).toMatchObject({ error: "K204 out-of-range", op: "set", index: 3, len: 3 });
    expect(r["remove-past"]).toMatchObject({ error: "K204 out-of-range", op: "swap-remove", index: 0, len: 0 });
  }
  const c = compile(OPS);
  expect(new Set(c.ranges!.map(s => s.op))).toEqual(new Set(["at", "set", "swap-remove"])); // one site per at/set/swap-remove token
});

test("array type errors are precise", () => {
  expect(err(`: f ( a:i32[4] -- i32[4] )  a 1 push ;`)).toMatchObject({ error: "K103 unhandled-fail", word: "f" });
  expect(err(`: f ( a:i32[4] -- i32[4] )  a 1.0 push ;`)).toMatchObject({ error: "K101 stack-mismatch", expected: ["i32[4]", "i32"], found: ["i32[4]", "f32"] });
  expect(err(`: f ( -- i32 )  1 2 at ;`).fix).toContain("at takes an array (T[N]) or a data table (T[])");
  expect(err(`: f ( -- i32[2] )  [ 1 2 3 ] i32[2] ;`).fix).toContain("i32[2] holds 2 elements but the literal pushes 3");
  expect(err(`: f ( -- f32[2] )  [ 1 ] f32[2] ;`).fix).toContain("every element of f32[2] must be f32");
  expect(err(`component Big v3[100]`)).toMatchObject({ error: "K100 syntax" });
  expect(err(`: f ( a:i32[4] -- i32 )  a.len ;`).fix).toContain("has no fields; use len");
  expect(err(`: f ( a:i32[4] -- i32 )  a [ drop 1 ] count ;`)).toMatchObject({ error: "K101 stack-mismatch" });
  expect(err(`: f ( a:i32[4] -- i32 )  a [ drop ] each-in ;`).fix).toContain("an each-in quotation gets ( ..a i32 i32 )");
  expect(err(`data t i32[] { 1 2 }\n: f ( -- i32[] )  t 0 5 set ;`).fix).toContain("read-only");
  expect(err(`data t i32[] { 1 2 }\ncomponent C { rows:i32[] }`).fix).toContain("can't be state");
  expect(err(`: f ( -- i32 )  each-in ;`)).toMatchObject({ error: "K100 syntax" });
  expect(err(`prop p given a:i32[4] { a } [ len ] ;`)).toMatchObject({ error: "K100 syntax" });
  // a word you define keeps its name: cubes.kiln has its own push
  expect(compile(`: push ( a:f32 b:f32 -- f32 )  a b f+ ;\n: g ( -- f32 )  1.0 2.0 push ;`).errors).toEqual([]);
});

const INV = (cap: number) => `
const MAX-ENTITIES 8
component Inv i32[${cap}]
component Pos v2
system fill ( e:Entity v:Inv -- Inv )  [ v e push ] Full [ v ] catch ;
system move ( p:Pos v:Inv -- Pos )  p  p.x v len i>f f+  >>x ;
: tick ( World -- World )  [ fill ] each  [ move ] each ;
export tick
`;

test("arrays in components: columns, snapshot, restore and hash", async () => {
  const c = compile(INV(4));
  expect(c.memory!.columns).toEqual(["Inv.len", "Inv.0", "Inv.1", "Inv.2", "Inv.3", "Pos.x", "Pos.y"]);
  const sim = await load(c.bytes!), col = (name: string, i: number) => new Int32Array(sim.memory.buffer)[sim.layout.columns.indexOf(name) * 8 + i];
  sim.exports.tick(3); sim.exports.tick(3);
  expect([col("Inv.len", 2), col("Inv.0", 2), col("Inv.1", 2), col("Inv.2", 2)]).toEqual([2, 2, 2, 0]);
  const snap = snapshot(sim), h = hash(sim);
  sim.exports.tick(3);
  expect(hash(sim)).not.toBe(h); // the array contents are in the hash
  restore(sim, snap);
  expect(hash(sim)).toBe(h);
  expect(col("Inv.len", 1)).toBe(2);
  for (let t = 0; t < 5; t++) sim.exports.tick(3);
  expect([col("Inv.len", 1), col("Inv.3", 1)]).toEqual([4, 1]); // full at 4: the push is dropped by the catch
});

test("hot reload of a capacity change keeps a prefix and reports it", async () => {
  const s = await open(INV(4));
  for (let t = 0; t < 3; t++) s.sim.exports.tick(3); // every entity holds 3 elements
  const shrink = await reload(s, INV(2));
  if (!shrink.ok) throw new Error();
  expect(shrink.report.removed).toEqual(["Inv.2", "Inv.3"]);
  expect(shrink.report.converted).toEqual([{ name: "Inv.len", from: "len:4", to: "len:2", lossless: false, detail: "3 entities held more than 2 elements" }]);
  expect(shrink.report.warnings).toEqual(["Inv shrank from 4 to 2 elements; 3 entities kept their first 2"]);
  const view = () => new Int32Array(s.sim.memory.buffer), col = (name: string, i: number) => view()[s.sim.layout.columns.indexOf(name) * 8 + i];
  expect([col("Inv.len", 1), col("Inv.0", 1), col("Inv.1", 1)]).toEqual([2, 1, 1]);
  const grow = await reload(s, INV(6));
  if (!grow.ok) throw new Error();
  expect(grow.report).toMatchObject({ added: ["Inv.2", "Inv.3", "Inv.4", "Inv.5"], converted: [{ name: "Inv.len", from: "len:2", to: "len:6", lossless: true }], warnings: [] });
  s.sim.exports.tick(3);
  expect([col("Inv.len", 1), col("Inv.2", 1), col("Inv.3", 1)]).toEqual([3, 1, 0]); // a new element column starts at 0, and push goes on from len
});

test("data tables: literal, JSON and CSV rows, strings", async () => {
  const dir = files({
    "path.json": `[\n  { "x": 1.0, "y": 2.0 },\n  [3, 4]\n]\n`,
    "items.csv": `name,kind,price\n"Sword, short",Weapon,10\nPotion,Food,3\n`,
  });
  const src = `
record Wave { count:i32 delay:f32 }
enum Kind { Weapon | Food }
record Item { name:Str kind:Kind price:i32 }
data waves Wave[] { 3 0.5  5 0.25  8 0.125 }
data path  v2[]   "path.json"
data items Item[] "items.csv"
data names Str[]  { "Ada" "Bo" }
test waves-len  { waves }  [ len ]  =>  { 3 } ;
test wave-1     { waves 1 at }  [ .delay ]  =>  { 0.25 } ;
test path-1     { path 1 at }  [ .y ]  =>  { 4.0 } ;
test price      { items 0 at }  [ .price ]  =>  { 10 } ;
test food       { items [ .kind { Weapon [ false ] Food [ true ] } match ] find }  [ ]  =>  { 1 } ;
test name       { items 1 at .name }  [ ]  =>  { 2u Str } ;
test same-str   { names 0 at  items 0 at .name }  [ i= ]  =>  { false } ;
test sum-each   { 0 waves [ :> w drop  w.count i+ ] each-in }  [ ]  =>  { 16 } ;
test index      { path 3.0 4.0 v2 }  [ index-of ]  =>  { 1 } ;
test past       { path 2 }  [ at .x ]  =>  { 0.0 } ;
`;
  const r = await run(src, { dir });
  expect(Object.values(r).filter(t => t.status !== "pass").map(t => t.test)).toEqual(["past"]);
  expect(r.past).toMatchObject({ error: "K204 out-of-range", op: "at", index: 2, len: 2 });
  const c = compile(src, { dir });
  expect(c.data).toEqual([{ name: "waves", type: "Wave[]", rows: 3 }, { name: "path", type: "v2[]", rows: 2, path: "path.json" }, { name: "items", type: "Item[]", rows: 2, path: "items.csv" }, { name: "names", type: "Str[]", rows: 2 }]);
  expect(c.strings).toEqual(["Sword, short", "Potion", "Ada", "Bo"]);
  expect(c.memory!.snapshot.columns).toEqual([]); // tables are not state
});

test("malformed data is K114 with the data file's line", () => {
  const dir = files({ "bad.json": `[\n  { "x": 1, "y": 2 },\n  { "x": 1, "z": 2 }\n]\n`, "syntax.json": `[\n  { "x": 1 "y": 2 }\n]\n`, "bad.csv": `x,y\n1,2\n3,oops\n`, "head.csv": `x\n1\n` });
  const at = (src: string) => { const e = err(src, dir); return [e.error, e.message, e.data]; };
  expect(at(`data p v2[] "bad.json"`)).toEqual(["K114 bad-data", "data p: v2 has no field z", { file: "bad.json", line: 3 }]);
  expect(at(`data p v2[] "syntax.json"`)).toEqual(["K114 bad-data", "data p: bad JSON: expected , or }", { file: "syntax.json", line: 2 }]);
  expect(at(`data p v2[] "bad.csv"`)).toEqual(["K114 bad-data", `data p: y = "oops" is not an f32`, { file: "bad.csv", line: 3 }]);
  expect(at(`data p v2[] "head.csv"`)).toEqual(["K114 bad-data", "data p: the header is x; v2 needs x,y", { file: "head.csv", line: 1 }]);
  expect(at(`data p v2[] "none.json"`)).toEqual(["K114 bad-data", "data p: no file none.json", { file: "none.json", line: 0 }]);
  expect(at(`data p v2[] {\n 1.0 2.0\n 3.0 4 }`)).toEqual(["K114 bad-data", "data p: y = 4 is not an f32", { file: "(inline)", line: 3 }]);
  expect(at(`data p v2[] { 1.0 2.0 3.0 }`)).toEqual(["K114 bad-data", "data p: 3 values do not make whole rows of 2 (x y)", { file: "(inline)", line: 1 }]);
  expect(at(`enum K { A | B }\ndata p K[] { A C }`)[1]).toBe("data p: K = C is not a variant of A|B");
  expect(err(`data p i32[4] { 1 }`)).toMatchObject({ error: "K100 syntax" });
});

test("Tiled import: a tile layer as an i32 grid with width/height consts, an object layer as records", async () => {
  const dir = root + "examples/collections", src = await Bun.file(dir + "/walker.kiln").text();
  const c = compile(src, { dir });
  expect(c.errors).toEqual([]);
  expect(c.data).toEqual([
    { name: "ground", type: "i32[]", rows: 96, path: "levels/meadow.tmj" },
    { name: "spawns", type: "Spawn[]", rows: 5, path: "levels/meadow.tmj" },
    { name: "path", type: "v2[]", rows: 5, path: "levels/path.json" },
  ]);
  expect(c.strings).toEqual(["copper", "silver", "gold", "blue slime", "green slime"]);
  const r = await run(src + `
test grid-consts { }  [ ground-width ground-height ]  =>  { 12 8 } ;
test row-2-is-path { ground 2 12 i* 5 i+ at }  [ ]  =>  { 3 } ;
test slime       { spawns 3 at }  [ :> s  s.pos.x s.pos.y s.kind s.name s.hp ]  =>  { 88.0 120.0 Slime 4u Str 3 } ;
`, { dir });
  expect(Object.values(r).filter(t => t.status !== "pass")).toEqual([]);
  // errors point into the map
  const tmj = JSON.parse(await Bun.file(dir + "/levels/meadow.tmj").text());
  delete tmj.layers[1].objects[2].x;
  const bad = files({ "m.tmj": JSON.stringify(tmj, null, 1) });
  const e = err(`enum Kind { Coin | Slime }\nrecord S { pos:v2 kind:Kind }\ndata s S[] tiled "m.tmj" "spawns"`, bad);
  expect(e).toMatchObject({ error: "K114 bad-data", message: "data s: object 3 has no x for field pos", data: { file: "m.tmj" } });
  const lines = JSON.stringify(tmj, null, 1).split("\n"), line = (e.data as any).line;
  expect(lines[line - 1].trim()).toBe("{");                                        // the line the object starts on
  expect(lines.slice(line, line + 20).join("\n").split("}")[0]).toContain('"id": 3');
  expect(err(`data g f32[] tiled "m.tmj" "ground"`, bad)).toMatchObject({ error: "K114 bad-data", message: "data g: ground is a tile layer; its table type must be i32[]" });
  expect(err(`data g i32[] tiled "m.tmj" "trees"`, bad)).toMatchObject({ message: "data g: no layer named trees", fix: "layers in m.tmj: ground, spawns" });
});

test("hot reload picks up a changed data file", async () => {
  const dir = files({ "start.json": `[ { "x": 5.0, "y": 6.0 } ]` });
  const src = `component Pos v2\ndata start v2[] "start.json"\nsystem place ( -- Pos )  start 0 at :> p  p.x p.y Pos ;\nexport place\n`;
  const s = await open(src, { dir }), x = () => new Float32Array(s.sim.memory.buffer)[0];
  s.sim.exports.place(1);
  expect(x()).toBe(5);
  files({ "start.json": `[ { "x": 7.0, "y": 6.0 } ]` });
  const r = await reload(s, src);
  expect(r.ok && r.report.identical).toBe(true); // data is code, not state: the layout is unchanged
  expect(x()).toBe(5);
  s.sim.exports.place(1);
  expect(x()).toBe(7);
});

test("the walker example is deterministic over a long run, and a snapshot replays it", async () => {
  const path = root + "examples/collections/walker.kiln";
  const play = async (ticks: number, at?: number) => {
    const sim = await load(path), hs: number[] = [];
    sim.exports.reset(16);
    let snap: Uint8Array | undefined;
    for (let t = 1; t <= ticks; t++) { sim.exports.tick(16, 1 / 60); hs.push(hash(sim)); if (t === at) snap = snapshot(sim); }
    return { sim, hs, snap };
  };
  const a = await play(6000, 3000), b = await play(6000);
  expect(a.hs).toEqual(b.hs);
  const L = a.sim.layout, i32 = new Int32Array(a.sim.memory.buffer), col = (n: string) => i32[L.columns.indexOf(n) * L.max];
  expect(col("Bag.len")).toBe(4);                  // five pickups, a bag of four
  expect(new Set(a.hs).size).toBeGreaterThan(600);  // it keeps walking (one lap of the path is about 650 ticks)
  const c = await load(path);
  restore(c, a.snap!);
  for (let t = 3001; t <= 6000; t++) c.exports.tick(16, 1 / 60);
  expect(hash(c)).toBe(a.hs.at(-1)!);
});

test("kiln mutate on arrays and data: literals inside [ ... ] T[N], clear, data skipped with a reason", async () => {
  const src = `enum K { A | B }
data t i32[] { 1 2 }
: f ( -- K[2] )  [ A ] K[2] ;
: g ( a:i32[4] -- i32[4] )  a clear ;
: h ( -- i32 )  t 1 at ;
test f-it { } [ f ] => { [ A ] K[2] } ;
test g-it { [ 1 ] i32[4] } [ g ] => { i32[4] } ;
test h-it { } [ h ] => { 2 } ;
`;
  const { mutants, skipped } = generate(src);
  expect(mutants.map(m => `${m.word} ${m.operator} ${m.original} -> ${m.mutant}`)).toEqual(["f variant A -> B", "g drop-call clear -> (removed)", "h literal 1 -> -1", "h literal 1 -> 2"]);
  expect(skipped).toEqual(["data t: a table is constant data, not code; its values are not mutated (the words that read it are)"]);
  const r = await mutate(src);
  expect(r.results.map(m => m.status)).toEqual(["killed", "killed", "killed", "killed"]); // h 1 -> -1 and 2 trap with K204: a failed test
  const w = await mutate(await Bun.file(root + "examples/collections/walker.kiln").text(), { dir: root + "examples/collections" });
  expect(w.survived).toBe(2); // the two reset literals: reset takes World, which Kiln tests can't build
  expect(w.diagnostics).toEqual([]);
});

test("arrays as resource fields: state slots, reset per test, and a capacity change on hot reload", async () => {
  const src = (cap: number) => `resource Log { seen:i32[${cap}] total:i32 }
: note ( x:i32 -- ) +Log  [ Log.seen x push ] Full [ Log.seen ] catch  Log.set-seen  Log.total x i+ Log.set-total ;
: tick ( World -- World ) +Log  5 note  7 note  9 note ;
export tick
test note-two { 5 note 7 note } [ Log.seen Log.total ] => { [ 5 7 ] i32[${cap}] 12 } ;
test fresh    { } [ Log.seen len ] => { 0 } ;
`;
  expect(Object.values(await run(src(4))).map(t => t.status)).toEqual(["pass", "pass"]);
  expect(compile(src(4)).memory!.snapshot.state.slots).toEqual(["n:i32", "Log.seen.len:i32", "Log.seen.0:i32", "Log.seen.1:i32", "Log.seen.2:i32", "Log.seen.3:i32", "Log.total:i32"]);
  expect(err(`data t i32[] { 1 }\nresource R { rows:i32[] }`).fix).toContain("can't be state");
  const s = await open(src(4));
  s.sim.exports.tick(0);
  const r = await reload(s, src(2));
  if (!r.ok) throw new Error();
  expect(r.report.slots.removed).toEqual(["Log.seen.2:i32", "Log.seen.3:i32"]);
  expect(r.report.converted).toEqual([{ name: "Log.seen.len:i32", from: "len:4", to: "len:2", lossless: false, detail: "held 3 elements" }]);
  const at = s.sim.layout.state.at / 4, i32 = new Int32Array(s.sim.memory.buffer);
  expect([i32[at + 1], i32[at + 2], i32[at + 3], i32[at + 4]]).toEqual([2, 5, 7, 21]); // len cut to 2, a prefix kept, total kept
});
