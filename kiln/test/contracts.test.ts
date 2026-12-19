import { test, expect } from "bun:test";
import { compile } from "../src/compile";
import { runTests } from "../src/cli";
import { contractTable, clearFault, fault } from "../src/contracts";
import { gen, prng, runProps, type Shape } from "../src/prop";
import { load, hash } from "../src/host";
import { MAX, rng, spawn } from "../runner/cubes";

const root = new URL("../", import.meta.url).pathname;
const cubes = await Bun.file(root + "examples/cubes.kiln").text();

// ---- contracts ----

const GROW = `
component Pos f32
device Time { dt ( -- f32 ) }
layer Host Time arg ;
system grow ( p:Pos -- Pos ) +Time
  ensures [ 10.0 f< ]
  p Time.dt f+ ;
: tick ( World -- World ) +Time  [ grow ] each ;
export tick
: half ( x:f32 -- f32 )  requires [ 0.0 f>= ]  x 2.0 f/ ;
test half-ok  { 4.0 } [ half ] => { 2.0 } ;
test half-bad { -4.0 } [ half ] => { -2.0 } ;
`;

test("a failed ensures in a system traps with K201: word, clause, entity and tick", async () => {
  const c = compile(GROW, { contracts: true });
  expect(c.errors).toEqual([]);
  const { module, instance } = await WebAssembly.instantiate(c.bytes!);
  const ex = instance.exports as any, f32 = new Float32Array(ex.memory.buffer), table = contractTable(module);
  f32.set([0, 5, 9.5, 1]);
  clearFault(ex);
  ex.tick(4, 0.25);                                 // tick 1: 9.75 is still < 10
  expect(fault(ex, table)).toBeNull();
  expect(() => ex.tick(4, 0.25)).toThrow(WebAssembly.RuntimeError);   // tick 2: entity 2 reaches 10.0
  expect(fault(ex, table)).toEqual({ error: "K201 contract-failed", word: "grow", clause: "ensures", contract: "[ 10.0 f< ]", entity: 2, tick: 2 });
  expect([...f32.subarray(0, 4)]).toEqual([0.5, 5.5, 9.75, 1.25]); // the call stopped at entity 2: 2 and 3 not stored

  // release: no checks, no fault exports, the cube grows past 10
  const r = compile(GROW);
  const rel = (await WebAssembly.instantiate(r.bytes!)).instance.exports as any;
  expect(rel["fault.code"]).toBeUndefined();
  new Float32Array(rel.memory.buffer).set([0, 5, 9.5, 1]);
  rel.tick(4, 0.25); rel.tick(4, 0.25);
  expect(new Float32Array(rel.memory.buffer)[2]).toBe(10);
});

test("a failed requires in a test block is reported as K201 (outside a system: no entity, tick 0)", async () => {
  const rs = await runTests(compile(GROW, { tests: true }));
  expect(rs).toEqual([
    { test: "half-ok", status: "pass" },
    { test: "half-bad", status: "fail", error: "K201 contract-failed", word: "half", clause: "requires", contract: "[ 0.0 f>= ]", entity: null, tick: 0 },
  ]);
});

test("contracts that use a device (directly or through a word) or can fail are K113, in debug and release", () => {
  const D = `device Time { dt ( -- f32 ) }  layer Host Time arg ;  error Bad
    : late ( t:f32 -- bool ) +Time  t Time.dt f> ;
    : risky ( t:f32 -- bool ) !Bad  t 0.0 f< [ Bad fail ] when  true ;\n`;
  for (const contracts of [true, false]) {
    const direct = compile(D + `: step ( x:f32 -- f32 ) +Time  ensures [ Time.dt f> ]  x Time.dt f+ ;`, { contracts }).errors;
    expect(direct).toEqual([expect.objectContaining({ error: "K113 impure-contract", word: "step", clause: "ensures", at: expect.objectContaining({ token: "Time.dt" }) })]);
    const named = compile(D + `: step ( x:f32 -- f32 )  requires late  x ;`, { contracts }).errors;
    expect(named).toEqual([expect.objectContaining({ error: "K113 impure-contract", word: "step", clause: "requires", at: expect.objectContaining({ token: "late" }) })]);
    const fails = compile(D + `: step ( x:f32 -- f32 )  requires risky  x ;`, { contracts }).errors;
    expect(fails).toEqual([expect.objectContaining({ error: "K113 impure-contract", word: "step", clause: "requires" })]);
  }
  // a predicate of the wrong type is a K101 against the word and clause
  expect(compile(`: step ( x:f32 -- f32 )  requires [ 1 i> ]  x ;`).errors[0]).toMatchObject({ error: "K101 stack-mismatch", word: "step", clause: "requires" });
  // named predicates: requires takes the inputs; ensures the outputs, or the inputs then the outputs
  expect(compile(`: pos ( x:f32 -- bool ) x 0.0 f> ;  : grew ( a:f32 b:f32 -- bool ) a b f< ;
    : step ( x:f32 -- f32 )  requires pos  ensures grew  ensures pos  x 1.0 f+ ;`, { contracts: true }).errors).toEqual([]);
});

test("cubes: a debug build (contracts on) hashes the same as release, tick for tick, under random input", async () => {
  const debugC = compile(cubes, { contracts: true }), releaseC = compile(cubes);
  expect(debugC.errors).toEqual([]);
  expect(debugC.bytes!.length).toBeGreaterThan(releaseC.bytes!.length);
  const sims = [await load(debugC.bytes!), await load(releaseC.bytes!)];
  expect(sims[0].exports["fault.code"]).toBeDefined();
  const n = 3000, at = releaseC.memory!.input / 4;
  for (const s of sims) spawn(new Float32Array(s.memory.buffer), n, rng(7));
  const r = rng(99);
  for (let t = 1; t <= 600; t++) {
    const rec = [r() < 0.2 ? 1 : 0, r() < 0.02 ? 1 : 0, r() * 2 - 1, r() * 2 - 1];
    for (const s of sims) {
      const u32 = new Uint32Array(s.memory.buffer), f32 = new Float32Array(s.memory.buffer);
      u32[at] = rec[0]; u32[at + 1] = rec[1]; f32[at + 2] = rec[2]; f32[at + 3] = rec[3];
      s.exports.steer(n, 1 / 60); s.exports.tick(n, 1 / 60);
      if (t % 10 === 0) s.exports.invariants(n);
    }
    expect(hash(sims[0])).toBe(hash(sims[1]));
  }
  expect(sims[0].exports["fault.code"].value).toBe(0);
  expect(sims[0].exports["fault.tick"].value).toBe(600);
  const cols = (s: (typeof sims)[0]) => new Uint32Array(s.memory.buffer, 0, 12 * MAX);
  expect(cols(sims[0])).toEqual(cols(sims[1]));
});

// ---- props ----

// the guide's section 10 bug: ensures checks against W, but wrap is called with max up to 400
const WRAP = `
const W 320.0
: within ( x:f32 lo:f32 hi:f32 -- bool )  x lo f>=  x hi f<  and ;
: wrap ( x:f32 max:f32 -- f32 )
  requires [ swap drop 0.0 f> ]
  ensures  [ 0.0 W within ]
  x max f>=  [ x max f- ]  [ x ]  if ;
prop wrap-stays-in-range
  given x:f32 range 0.0 400.0   max:f32 range 200.0 400.0
  { x max } [ wrap ]  runs 1000 ;
: double ( x:i32 -- i32 )  x 100 i>  [ x x i+ 1 i+ ]  [ x x i+ ]  if ;   # wrong above 100
prop double-is-twice
  given x:i32 range -1000 1000
  { x } [ double ] => { x 2 i* }  runs 500 ;
prop double-small
  given x:i32 range -100 100
  { x } [ double ] => { x 2 i* } ;
`;

test("a prop finds the planted wrap bug and shrinks it to x = 320, max = 321", async () => {
  const c = compile(WRAP, { tests: true });
  expect(c.errors).toEqual([]);
  for (const seed of [1, 2, 3, 42, 1234]) {
    const [w, d, ok] = await runProps(c, { seed, file: "wrap.kiln" });
    expect(w).toMatchObject({ prop: "wrap-stays-in-range", status: "fail", seed, error: "K201 contract-failed", word: "wrap", clause: "ensures",
      contract: "[ 0.0 W within ]", shrunk: { x: 320, max: 321 }, replay: `kiln test wrap.kiln --prop wrap-stays-in-range --seed ${w.case} --runs 1` });
    expect(d).toMatchObject({ prop: "double-is-twice", status: "fail", shrunk: { x: 101 }, expected: [202], actual: [203] });
    expect(ok).toEqual({ prop: "double-small", status: "pass", runs: 100, seed });
  }
});

test("props are reproducible from a seed, and the case seed replays one case (also from the CLI)", async () => {
  const c = compile(WRAP, { tests: true });
  const a = await runProps(c, { seed: 77 }), b = await runProps(c, { seed: 77 }), other = await runProps(c, { seed: 78 });
  expect(a).toEqual(b);
  expect(other[0].original).not.toEqual(a[0].original);
  const one = await runProps(c, { seed: a[0].case as number, runs: 1, only: "wrap-stays-in-range" });
  expect(one).toEqual([expect.objectContaining({ runs: 1, original: a[0].original, shrunk: a[0].shrunk })]);

  const path = root + "build/wrap.kiln";
  await Bun.write(path, WRAP);
  const cli = (...args: string[]) => Bun.spawnSync(["bun", "run", root + "src/cli.ts", "test", path, ...args]).stdout.toString().trim().split("\n").map(l => JSON.parse(l));
  const lines = cli("--prop", "wrap-stays-in-range", "--seed", String(a[0].case), "--runs", "1");
  expect(lines[0]).toMatchObject({ prop: "wrap-stays-in-range", status: "fail", shrunk: { x: 320, max: 321 }, original: a[0].original });
  expect(lines[1]).toEqual({ passed: 0, failed: 1 });
  // release build: a prop without => has nothing to check, so it is skipped, not passed
  expect(cli("--prop", "wrap-stays-in-range", "--contracts", "off")[0]).toMatchObject({ status: "skip" });
});

const SHAPES = `
enum Shape { Dot | Circle { r:f32 } | Box { w:f32 h:f32 } }
: area ( s:Shape -- f32 )
  ensures [ 0.0 f>= ]
  s { Dot [ 0.0 ]  Circle [ :> r  r r f* 3.0 f* ]  Box [ f* ] } match ;   # Box forgets fabs
prop area-not-negative
  given s:Shape range -10.0 10.0   on:bool
  { s } [ area ]  runs 300 ;
`;

test("generators cover every enum variant with payloads in range, and shrink to the simplest failing variant", async () => {
  const c = compile(SHAPES, { tests: true });
  expect(c.errors).toEqual([]);
  const s = c.props![0].gens[0].shape as Extract<Shape, { k: "enum" }>;
  expect(s.variants.map(v => v.name)).toEqual(["Dot", "Circle", "Box"]);
  const r = prng(5), seen = new Map<number, number>();
  let bools = 0;
  for (let i = 0; i < 300; i++) {
    const v = gen(s, r) as { tag: number; fields: number[] };
    seen.set(v.tag, (seen.get(v.tag) ?? 0) + 1);
    for (const x of v.fields) { expect(x).toBeGreaterThanOrEqual(-10); expect(x).toBeLessThanOrEqual(10); }
    expect(v.fields.length).toBe(s.variants[v.tag].fields.length);
    if (gen(c.props![0].gens[1].shape, r)) bools++;
  }
  expect([...seen.keys()].sort()).toEqual([0, 1, 2]);
  for (const k of seen.values()) expect(k).toBeGreaterThan(60);
  expect(bools).toBeGreaterThan(100);

  const [res] = await runProps(c, { seed: 3 });
  expect(res).toMatchObject({ status: "fail", word: "area", clause: "ensures" });
  const box = (res.shrunk as any).s.Box;
  expect(Math.abs(box.w)).toBe(1); expect(Math.abs(box.h)).toBe(1); expect(box.w * box.h).toBe(-1);
  expect((res.shrunk as any).on).toBe(false);
});

test("filtered generators are a parse error that points to range and structure", () => {
  const [e] = compile(`prop p given x:f32 where pos { x } [ drop ] ;`).errors;
  expect(e).toMatchObject({ error: "K100 syntax", at: { token: "where" } });
  expect(e.fix).toContain("range");
});

// ---- the swarm ----

const swarm = (...args: string[]) => {
  const p = Bun.spawnSync(["bun", "run", root + "runner/swarm.ts", "--seeds", "3", "--n", "300", "--ticks", "120", "--workers", "3", ...args], { cwd: root });
  return { code: p.exitCode, ...JSON.parse(p.stdout.toString()) };
};

test("the swarm checks cubes.kiln's own contracts: clean runs pass, planted bugs fail with K201", async () => {
  expect(swarm("--wild")).toMatchObject({ instances: 6, failedSeeds: 0, nondeterministicSeeds: 0, code: 0 });

  // the floor bounce is off by 5: fall's ensures catches it on the tick it happens
  await Bun.write(root + "build/floor.kiln", cubes.replace("y 0.0 f<  [ 0.0  vy fabs ]", "y -5.0 f<  [ 0.0  vy fabs ]"));
  const floor = swarm("--wasm", root + "build/floor.kiln", "--every", "1000");
  expect(floor).toMatchObject({ failedSeeds: 3, code: 1 });
  expect(floor.failures[0].problem).toMatch(/^cube \d+: fall ensures \[ drop above-floor \] failed \(K201\)/);

  // spin divides by zero: no system contract covers Spin, the invariants export (cube-ok's requires) does
  await Bun.write(root + "build/spin.kiln", cubes.replace("s  s.angle s.rate Time.dt f* f+  >>angle", "s  s.angle s.rate Time.dt f* f+  0.0 f/  >>angle"));
  const spin = swarm("--wasm", root + "build/spin.kiln", "--every", "5");
  expect(spin).toMatchObject({ failedSeeds: 3, code: 1 });
  expect(spin.failures[0]).toMatchObject({ tick: 5, problem: expect.stringMatching(/^cube 0: cube-ok requires cube-finite failed \(K201\)/) });
});

// ---- clauses that use names start with an empty stack ----

test("a clause that names inputs/outputs starts empty; named outputs; old drop style still works; partial drops are K100", async () => {
  const src = `
: clamp-hp ( hp:i32 lo:i32 hi:i32 -- r:i32 )
  requires [ lo hi i<= ]
  ensures  [ r lo i>=  r hi i<=  and ]
  hp lo i<  [ lo ]  [ hp hi i>  [ hi ]  [ hp ]  if ]  if ;
: old ( hp:i32 lo:i32 hi:i32 -- i32 )
  requires [ drop drop drop  lo hi i<= ]
  ensures  [ :> r  r lo i>=  r hi i<=  and ]
  hp lo i<  [ lo ]  [ hp hi i>  [ hi ]  [ hp ]  if ]  if ;
: anon ( i32 -- i32 )  requires [ 0 i>= ]  ensures [ 0 i> ]  1 i+ ;
test new-ok { 5 0 3 } [ clamp-hp ] => { 3 } ;
test old-ok { 5 0 3 } [ old ] => { 3 } ;
test anon-ok { 4 } [ anon ] => { 5 } ;
test new-bad { 5 3 0 } [ clamp-hp ] => { 3 } ;
`;
  const c = compile(src, { tests: true });
  expect(c.errors).toEqual([]);
  const r: any[] = await runTests(c);
  expect(r.map(x => [x.test, x.status])).toEqual([["new-ok", "pass"], ["old-ok", "pass"], ["anon-ok", "pass"], ["new-bad", "fail"]]);
  expect(r[3].contract).toBe("[ lo hi i<= ]");
  const bad = compile(": mixed ( hp:i32 lo:i32 hi:i32 -- i32 )  requires [ drop lo hi i<= ]  hp ;");
  expect(bad.errors.map(e => e.error)).toEqual(["K100 syntax"]);
  expect(bad.errors[0].fix).toContain("remove the 1 leading drop");
  expect(compile(": dup-name ( x:i32 -- x:i32 )  ensures [ x 0 i>= ]  x ;").errors[0].fix).toContain("has the name of an input");
  // either clause style: the same release code
  const a = compile(": f ( x:i32 -- r:i32 )  requires [ x 0 i>= ]  x ;\n: tick ( World -- World )  3 f drop ;\nexport tick"), b = compile(": f ( x:i32 -- i32 )  requires [ drop x 0 i>= ]  x ;\n: tick ( World -- World )  3 f drop ;\nexport tick");
  expect(a.errors).toEqual([]);
  expect(a.bytes).toEqual(b.bytes);
});
