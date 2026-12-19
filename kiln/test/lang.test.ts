import { test, expect } from "bun:test";
import { compile } from "../src/compile";
import { runTests } from "../src/cli";
import { runProps } from "../src/prop";

const root = new URL("../", import.meta.url).pathname;
const src = (f: string) => Bun.file(root + "examples/lang/" + f).text();
const errs = (s: string) => compile(s).errors;
const MAX = 262144;
const kilnTests = async (s: string) => {
  const c = compile(s, { tests: true });
  expect(c.errors).toEqual([]);
  return runTests(c);
};
const allPass = async (s: string) => {
  const rs = await kilnTests(s);
  expect(rs.filter(r => r.status !== "pass")).toEqual([]);
  return rs;
};
const instance = async (s: string) => {
  const c = compile(s);
  expect(c.errors).toEqual([]);
  expect(WebAssembly.validate(c.bytes!)).toBe(true);
  const { instance } = await WebAssembly.instantiate(c.bytes!);
  const ex = instance.exports as any;
  return { c, ex, i32: new Int32Array(ex.memory.buffer), f32: new Float32Array(ex.memory.buffer), u32: new Uint32Array(ex.memory.buffer) };
};
const xorshift = (seed: number) => { let s = seed; return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return Math.fround((s >>> 8) / 2 ** 24); }; };

// ---- records ----
test("records: constructor, reads, writes, nesting (Kiln tests)", async () => {
  expect((await allPass(await src("records.kiln"))).length).toBe(5);
});

test("records as component types: flat columns, updated by a system", async () => {
  const { c, ex, i32, f32 } = await instance(await src("records.kiln"));
  expect(c.memory!.columns).toEqual(["Last.hit.a", "Last.hit.b", "Last.at.x", "Last.at.y"]);
  for (let e = 0; e < 3; e++) { i32[e] = 10 * e; f32[MAX + e] = 0.5; f32[2 * MAX + e] = e; }
  ex.tick(3); ex.tick(3);
  expect([...i32.subarray(0, 3)]).toEqual([2, 12, 22]);
  expect([...f32.subarray(MAX, MAX + 3)]).toEqual([0.5, 0.5, 0.5]); // other fields untouched
  expect([...f32.subarray(2 * MAX, 2 * MAX + 3)]).toEqual([0, 1, 2]);
});

test("record errors: unknown field, wrong field type", () => {
  expect(errs(`record Hit { a:i32 b:f32 }  : f ( h:Hit -- f32 )  h.c ;`)[0]).toMatchObject({ error: "K101 stack-mismatch", at: { token: "h.c" } });
  expect(errs(`record Hit { a:i32 b:f32 }  : f ( h:Hit -- Hit )  h 1 >>b ;`)[0]).toMatchObject({ error: "K101 stack-mismatch", at: { token: ">>b" }, expected: ["Hit", "f32"], found: ["Hit", "i32"] });
  expect(errs(`record Hit { a:i32 b:f32 }  : f ( -- Hit )  1.0 2 Hit ;`)[0]).toMatchObject({ error: "K101 stack-mismatch", at: { token: "Hit" } });
});

// ---- enums + match ----
test("enums + match: payload variants, arms receive fields (Kiln tests, incl. record + enum)", async () => {
  const rs = await allPass(await src("ship.kiln"));
  expect(rs.map(r => r.test)).toContain("record-and-enum");
});

test("enums as component types: tag + payload columns, matched per entity", async () => {
  const { c, ex, i32 } = await instance(await src("ship.kiln"));
  expect(c.memory!.columns).toEqual(["Ship.tag", "Ship.i0"]);
  i32[0] = 0; i32[1] = 1; i32[MAX + 1] = 2; // entity 0 Alive, entity 1 Dead{timer:2}
  ex.tick(2);
  expect([i32[0], i32[1], i32[MAX + 1]]).toEqual([0, 1, 1]);
  ex.tick(2);
  expect([i32[0], i32[1], i32[MAX + 1]]).toEqual([0, 0, 0]); // respawned; payload zeroed
});

test("enum union layout: mixed i32/f32 payloads share slots by type", async () => {
  await allPass(`
    enum Shape { Dot | Circle { r:f32 } | Box { w:f32 h:f32 } | Tagged { id:i32 at:v2 } }
    : area ( s:Shape -- f32 )
      s { Dot [ 0.0 ] Circle [ :> r  r r f* 3.0 f* ] Box [ f* ] Tagged [ drop drop 0.0 ] } match ;
    : id ( s:Shape -- i32 )  s { Tagged [ .x f>i i+ ] Dot [ 0 ] Circle [ drop -1 ] Box [ drop drop -2 ] } match ;
    test dot    { Dot }             [ area ] => { 0.0 } ;
    test circle { 2.0 Circle }      [ area ] => { 12.0 } ;
    test box    { 2.0 5.0 Box }     [ area ] => { 10.0 } ;
    test tagged { 7 3.0 4.0 v2 Tagged } [ id ] => { 10 } ;
    test other  { 2.0 5.0 Box }     [ id ] => { -2 } ;
    test arms-consume-below { 1.5 2.0 Circle } [ :> s  s { Dot [ ] Circle [ f+ ] Box [ drop f+ ] Tagged [ drop drop ] } match ] => { 3.5 } ;
  `);
  const c = compile(`enum Shape { Dot | Circle { r:f32 } | Box { w:f32 h:f32 } | Tagged { id:i32 at:v2 } }  component S Shape`);
  expect(c.memory!.columns).toEqual(["S.tag", "S.i0", "S.f0", "S.f1"]);
});

test("K108 non-exhaustive-match", () => {
  const [e] = errs(`enum ShipState { Alive | Dead { timer:i32 } }
    : alive? ( s:ShipState -- bool )  s { Alive [ true ] } match ;`);
  expect(e).toMatchObject({ error: "K108 non-exhaustive-match", word: "alive?", at: { line: 2, token: "match" }, missing: ["Dead"] });
  expect(e.fix).toBe("add an arm for each missing variant: Dead [ ... ]");
});

test("type error inside a match arm, and arms that disagree", () => {
  const src = `enum ShipState { Alive | Dead { timer:i32 } }
    : t ( s:ShipState -- i32 )  s { Alive [ 0 ] Dead [ 1.0 f+ ] } match ;`;
  const [e] = errs(src);
  expect(e).toMatchObject({ error: "K101 stack-mismatch", word: "t", at: { line: 2, token: "f+" }, stack: ["i32", "f32"], expected: ["f32", "f32"], found: ["i32", "f32"] });
  const [d] = errs(`enum ShipState { Alive | Dead { timer:i32 } }
    : t ( s:ShipState -- i32 )  s { Alive [ 0 ] Dead [ drop ] } match drop 0 ;`);
  expect(d).toMatchObject({ error: "K101 stack-mismatch", at: { token: "match" } });
  expect(d.fix).toContain("every match arm");
  expect(errs(`enum E { A | B }  : t ( e:E -- i32 )  e { A [ 0 ] C [ 1 ] } match ;`)[0]).toMatchObject({ error: "K110 unknown-word", at: { token: "C" } });
  expect(errs(`: t ( x:i32 -- i32 )  x { A [ 0 ] } match ;`)[0]).toMatchObject({ error: "K101 stack-mismatch", found: ["i32"] });
});

// ---- u32 ----
test("u32 literals and ops", async () => {
  await allPass(`
    test hex  { 0xffffffffu 1u i+ } [ ] => { 0u } ;
    test xor  { 12u 10u xor }  [ ] => { 6u } ;
    test shl  { 1u 31 shl }    [ ] => { 0x80000000u } ;
    test shr  { 0x80000000u 31 shr } [ ] => { 1u } ;
    test unit { 0xffffff00u u32>unit } [ ] => { 0.99999994 } ;
    test as-i32 { 3u 4 i+ } [ ] => { 7u } ;
  `);
  expect(errs(`: f ( -- u32 )  1 2u xor ;`)[0]).toMatchObject({ error: "K101 stack-mismatch", at: { token: "xor" } });
});

// ---- handlers, layers, provide ----
test("seeded xorshift Rng handler: same sequence twice, matching a JS xorshift32", async () => {
  const s = await src("rng.kiln");
  await allPass(s);
  const run = async () => {
    const { ex, f32 } = await instance(s);
    expect(ex.tick.length).toBe(1); // export tick with Headless: no arg ports
    const out: number[] = [];
    for (let k = 0; k < 3; k++) { ex.tick(4); out.push(...f32.subarray(0, 4)); }
    return out;
  };
  const a = await run(), b = await run(), next = xorshift(42);
  expect(a).toEqual(b);
  expect(a).toEqual(Array.from({ length: 12 }, next));
  expect(new Set(a).size).toBe(12);
});

const RNG = `
  device Rng { unit ( -- f32 ) }
  : xorshift32 ( x:u32 -- u32 )  x x 13 shl xor :> a  a a 17 shr xor :> b  b b 5 shl xor ;
  handler seeded for Rng ( seed:u32 )
    state s u32 seed
    : unit ( -- f32 )  s xorshift32 dup set-s  u32>unit ;
  ;
`;

test("each test and prop case starts from the module's initial handler state, so order doesn't matter", async () => {
  const s = RNG + `layer Sim  Rng 42u seeded ;
    : first ( -- f32 ) +Rng  Rng.unit ;
    : same? ( x:f32 -- bool ) +Rng  Rng.unit x f= ;
    test a { } [ first ] => { 0.002643883228302002 } ;
    test b { } [ first ] => { 0.002643883228302002 } ;
    prop p given x:f32 range 0.0 1.0  { 0.002643883228302002 } [ same? ] => { true } runs 5 ;`;
  const rs = await allPass(s);
  expect(rs.map(r => r.test)).toEqual(["a", "b"]);
  const c = compile(s, { tests: true });
  expect(await runProps(c, { seed: 1 })).toMatchObject([{ prop: "p", status: "pass", runs: 5 }]);
});

test("provide removes a need; without it (or with a layer that lacks the device) it is K102", () => {
  expect(errs(RNG + `layer Sim Rng 42u seeded ;  : r ( -- f32 )  [ Rng.unit ] Sim provide ;`)).toEqual([]);
  const [e] = errs(RNG + `layer Sim Rng 42u seeded ;  : r ( -- f32 )  Rng.unit ;`);
  expect(e).toMatchObject({ error: "K102 missing-need", word: "r", at: { token: "Rng.unit" }, actual: { needs: ["Rng"] } });
  const [f] = errs(RNG + `device Time { dt ( -- f32 ) }  layer Host Time arg ;  layer Sim Rng 42u seeded ;
    : r ( -- f32 )  [ Rng.unit ] Host provide ;`);
  expect(f).toMatchObject({ error: "K102 missing-need", word: "r", at: { token: "Rng.unit" } });
  // declaring +Rng after provide removed it is K104
  expect(errs(RNG + `layer Sim Rng 42u seeded ;  : r ( -- f32 ) +Rng  [ Rng.unit ] Sim provide ;`)[0]).toMatchObject({ error: "K104 unused-effect" });
  expect(errs(RNG + `: r ( -- f32 )  [ Rng.unit ] Nope provide ;`)[0]).toMatchObject({ error: "K110 unknown-word", at: { token: "Nope" } });
});

test("provide picks the handler per call site: one word, two layers, two seeds", async () => {
  const rs = await kilnTests(RNG + `
    layer A Rng 1u seeded ;
    layer B Rng 2u seeded ;
    : one ( -- f32 ) +Rng  Rng.unit ;
    : deep ( -- f32 ) +Rng  one ;
    test a { } [ [ deep ] A provide ] => { ${xorshift(1)()} } ;
    test b { } [ [ deep ] B provide ] => { ${xorshift(2)()} } ;
    test a-again { } [ [ deep deep ] A provide ] => { ${(() => { const n = xorshift(1); return [n(), n()].join(" "); })()} } ;
  `);
  expect(rs.every(r => r.status === "pass")).toBe(true);
});

test("exports pick their layer; a layer missing a need is K102 at the export", async () => {
  const host = RNG + `
    device Time { dt ( -- f32 ) }
    component Roll f32
    layer Host Time arg  Rng 5u seeded ;    # built-in and Kiln handlers in one layer
    layer Sim  Rng 9u seeded ;
    system roll-die ( -- Roll ) +Rng +Time  Rng.unit Time.dt f* Roll ;
    system roll9 ( -- Roll ) +Rng  Rng.unit Roll ;
    : tick ( World -- World ) +Rng +Time  [ roll-die ] each ;
    export tick roll9 with Sim
  `;
  const { ex, f32 } = await instance(host);
  expect(ex.tick.length).toBe(2); // tick(n, dt): Time is an arg port of the default (first) layer
  ex.tick(2, 2);
  const five = xorshift(5);
  expect([...f32.subarray(0, 2)]).toEqual([Math.fround(five() * 2), Math.fround(five() * 2)]);
  ex.roll9(1);
  expect(f32[0]).toBe(xorshift(9)());
  const [e] = errs(host.replace("export tick roll9 with Sim", "export tick with Sim"));
  expect(e).toMatchObject({ error: "K102 missing-need", word: "tick", at: { token: "tick" } });
  expect(e.fix).toContain("layer Sim has no handler for Time");
});

test("a test that needs a device its default layer can't handle is K102", () => {
  const [e] = errs(RNG + `layer Sim Rng 4u seeded ;  device Log { f ( -- f32 ) }  : g ( -- f32 ) +Log Log.f ;  test t { } [ g ] => { 0.0 } ;`);
  expect(e).toMatchObject({ error: "K102 missing-need" });
});

test("handler errors: wrong port signature, missing port, bad layer argument", () => {
  expect(errs(`device Rng { unit ( -- f32 ) }  handler h for Rng  : unit ( -- i32 ) 1 ; ;  layer L Rng h ;`)[0])
    .toMatchObject({ error: "K101 stack-mismatch", at: { token: "unit" } });
  expect(errs(`device Rng { unit ( -- f32 ) }  handler h for Rng ;  layer L Rng h ;`)[0]).toMatchObject({ error: "K110 unknown-word", at: { token: "h" } });
  expect(errs(RNG + `layer L Rng 4 seeded ;`)[0]).toMatchObject({ error: "K101 stack-mismatch", at: { token: "4" } });
  expect(errs(`device Rng { unit ( -- f32 ) }  handler h for Rng  : unit ( -- f32 ) 1 ; ;  layer L Rng h ;`)[0])
    .toMatchObject({ error: "K101 stack-mismatch", word: "h.unit@L" });
});

test("the host layer with arg/draw-list still works next to Kiln layers", async () => {
  const s = `
    device Time { dt ( -- f32 ) }
    device Screen { dot ( f32 -- ) }
    component X f32
    layer Host Time arg Screen draw-list ;
    ${RNG.replace("device Rng { unit ( -- f32 ) }", "device Rng { unit ( -- f32 ) }")}
    layer Sim Rng 3u seeded ;
    system fall ( x:X -- X ) +Time  x Time.dt f- X ;
    system show ( x:X -- ) +Screen  x [ Rng.unit ] Sim provide f+ Screen.dot ;
    : tick ( World -- World ) +Time [ fall ] each ;
    : draw ( World -- World ) +Screen [ show ] each ;
    export tick draw
  `;
  const { c, ex, f32 } = await instance(s);
  expect(ex.tick.length).toBe(2);
  expect(ex.draw.length).toBe(1);
  f32[0] = 1;
  ex.tick(1, 0.25);
  expect(f32[0]).toBe(0.75);
  ex.draw(1);
  expect(f32[c.memory!.draw / 4]).toBe(Math.fround(0.75 + xorshift(3)()));
});
