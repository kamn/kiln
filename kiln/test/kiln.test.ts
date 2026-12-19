import { test, expect } from "bun:test";
import { compile } from "../src/compile";
import { runTests } from "../src/cli";

const root = new URL("../", import.meta.url).pathname;
const cubes = await Bun.file(root + "examples/cubes.kiln").text();

// The reference emitter, lifted verbatim from docs/kiln-cubes.html.
const html = await Bun.file(root + "../docs/kiln-cubes.html").text();
const block = html.slice(html.indexOf("// <emitter>"), html.indexOf("// </emitter>"));
const ref = new Function(`${block}; return { buildSimModule, instantiate, makeRng, spawn, stateHash };`)();

test("cubes.kiln matches the reference module (ABI, layout, 600 ticks)", async () => {
  const c = compile(cubes);
  expect(c.errors).toEqual([]);
  expect(WebAssembly.validate(c.bytes!)).toBe(true);

  const refMod = ref.buildSimModule();
  const a = await ref.instantiate(refMod);
  const b = await ref.instantiate({ bytes: c.bytes, MAX: refMod.MAX, DRAW: refMod.DRAW });
  expect(c.memory!.draw).toBe(refMod.DRAW);
  // same ABI as the reference: tick(n, dt), draw(n), steer(n, dt), Pad record at the same offset.
  // Memory is fixed (min = max): the reference's 321 pages plus 2 for the UI region after the input record,
  // plus 4 for the particle burst list (src/fx.ts: 4096 records of 64 bytes, after the state).
  expect(c.memory!.input).toBe(refMod.INPUT);
  expect(c.memory!.pages).toBe(327);
  expect(b.memory.buffer.byteLength).toBe(327 * 65536);
  const mod = new WebAssembly.Module(c.bytes!);
  // invariants (added with contracts) is the swarm's check: a no-op loop in this release build, contracts in a debug one
  expect(WebAssembly.Module.exports(mod)).toEqual([
    { name: "memory", kind: "memory" }, { name: "tick", kind: "function" }, { name: "draw", kind: "function" }, { name: "steer", kind: "function" },
    { name: "invariants", kind: "function" }]);
  expect(() => b.memory.grow(1)).toThrow(); // max = min
  expect(b.tick.length).toBe(2);
  expect(b.draw.length).toBe(1);
  expect(b.steer.length).toBe(2);

  const n = 10000;
  ref.spawn(a, 0, n, ref.makeRng(1234), refMod.B);
  ref.spawn(b, 0, n, ref.makeRng(1234), refMod.B);
  for (let t = 0; t < 600; t++) { a.tick(n, 1 / 60); b.tick(n, 1 / 60); }
  a.draw(n); b.draw(n);

  let worst = 0;
  for (let k = 0; k < 12; k++) for (let i = 0; i < n; i++)
    worst = Math.max(worst, Math.abs(a.f32[k * refMod.MAX + i] - b.f32[k * refMod.MAX + i]));
  expect(worst).toBeLessThanOrEqual(1e-3); // required
  const d = refMod.DRAW / 4;
  expect(b.f32.subarray(d, d + n * 8)).toEqual(a.f32.subarray(d, d + n * 8)); // draw list
  expect(ref.stateHash(b, n)).toBe(ref.stateHash(a, n)); // stretch: bit-identical
});

test("steer with pseudo-random Pad input matches the reference bit for bit (900 ticks)", async () => {
  const c = compile(cubes);
  const refMod = ref.buildSimModule();
  const a = await ref.instantiate(refMod);
  const b = await ref.instantiate({ bytes: c.bytes, MAX: refMod.MAX, DRAW: refMod.DRAW, INPUT: refMod.INPUT });
  const n = 10000;
  ref.spawn(a, 0, n, ref.makeRng(1234), refMod.B);
  ref.spawn(b, 0, n, ref.makeRng(1234), refMod.B);
  const rng = ref.makeRng(99), at = refMod.INPUT / 4;
  let brakes = 0, bursts = 0;
  for (let t = 0; t < 900; t++) {
    const brake = rng() < 0.2 ? 1 : 0, burst = rng() < 0.02 ? 1 : 0, wind = rng() * 2 - 1, drift = rng() * 2 - 1;
    brakes += brake; bursts += burst;
    for (const sim of [a, b]) {
      sim.u32[at] = brake; sim.u32[at + 1] = burst; sim.f32[at + 2] = wind; sim.f32[at + 3] = drift;
      sim.steer(n, 1 / 60);
      sim.tick(n, 1 / 60);
    }
  }
  expect(brakes).toBeGreaterThan(100);
  expect(bursts).toBeGreaterThan(5);
  for (let k = 0; k < 12; k++)
    expect(b.f32.subarray(k * refMod.MAX, k * refMod.MAX + n)).toEqual(a.f32.subarray(k * refMod.MAX, k * refMod.MAX + n));
  expect(ref.stateHash(b, n)).toBe(ref.stateHash(a, n));
});

test("kiln test blocks in cubes.kiln pass, and a wrong expectation fails", async () => {
  const c = compile(cubes, { tests: true });
  expect((await runTests(c)).every(r => r.status === "pass")).toBe(true);
  const bad = compile(cubes.replace("=>  { 0.0 3.0 }", "=>  { 0.0 4.0 }"), { tests: true });
  expect((await runTests(bad)).find(r => r.status === "fail")).toMatchObject({ test: "bounce-floor-below", expected: [0, 4], actual: [0, 3] });
});

test("fail and catch: errors propagate through words and are caught", async () => {
  const c = compile(`
    error TooBig
    error Odd
    : check ( x:i32 -- i32 ) !TooBig  x 10 i>  [ TooBig fail ]  [ x ]  if ;
    : twice ( x:i32 -- i32 ) !TooBig  x check  2 i* ;
    : safe ( i32 -- i32 )  [ twice ] TooBig [ drop -1 ] catch ;
    test small { 3 } [ safe ] => { 6 } ;
    test big   { 30 } [ safe ] => { -1 } ;
  `, { tests: true });
  expect(c.errors).toEqual([]);
  expect(WebAssembly.validate(c.bytes!)).toBe(true);
  expect(await runTests(c)).toEqual([{ test: "small", status: "pass" }, { test: "big", status: "pass" }]);
});

const errs = (src: string) => compile(src).errors;

test("K101 stack-mismatch", () => {
  const [e] = errs(`: bad ( x:f32 -- f32 )  x 1 f+ ;`);
  expect(e).toMatchObject({ error: "K101 stack-mismatch", word: "bad", at: { token: "f+" }, stack: ["f32", "i32"], expected: ["f32", "f32"], found: ["f32", "i32"] });
  expect(e.fix).toContain("f+");
  expect(errs(`: bad ( x:f32 -- f32 f32 )  x ;`)[0]).toMatchObject({ error: "K101 stack-mismatch", expected: ["f32", "f32"], found: ["f32"] });
  expect(errs(`: bad ( b:bool -- f32 )  b [ 1.0 ] [ 1 ] if ;`)[0]).toMatchObject({ error: "K101 stack-mismatch", at: { token: "if" } });
});

test("K102 missing-need", () => {
  const [e] = errs(`device Time { dt ( -- f32 ) }  layer Host Time arg ;  : step ( -- f32 )  Time.dt ;`);
  expect(e).toMatchObject({ error: "K102 missing-need", word: "step", at: { token: "Time.dt" }, declared: { needs: [] }, actual: { needs: ["Time"] } });
  expect(e.fix).toBe("add +Time to the signature of step");
});

test("K102 missing-need: reading Pad.wind without +Pad", () => {
  const [e] = errs(`input Pad { wind:axis }  : gust ( -- f32 )  Pad.wind ;`);
  expect(e).toMatchObject({ error: "K102 missing-need", word: "gust", at: { token: "Pad.wind" }, actual: { needs: ["Pad"] } });
  expect(e.fix).toBe("add +Pad to the signature of gust");
  expect(errs(`input Pad { wind:axis }  : gust ( -- f32 ) +Pad  Pad.wind ;`)).toEqual([]);
});

test("K103 unhandled-fail", () => {
  const [e] = errs(`error PoolFull  : grab ( -- ) !PoolFull  PoolFull fail ;  : use ( -- )  grab ;`);
  expect(e).toMatchObject({ error: "K103 unhandled-fail", word: "use", at: { token: "grab" }, actual: { fails: ["PoolFull"] } });
  expect(errs(`error PoolFull  : grab ( -- ) !PoolFull  PoolFull fail ;  : use ( -- )  [ grab ] PoolFull [ ] catch ;`)).toEqual([]);
});

test("K104 unused-effect", () => {
  const es = errs(`device Time { dt ( -- f32 ) }  error Odd  : one ( -- f32 ) +Time !Odd  1.0 ;`);
  expect(es.map(e => [e.error, (e.at as any).token])).toEqual([["K104 unused-effect", "+Time"], ["K104 unused-effect", "!Odd"]]);
});

test("K105 deep-shuffle", () => {
  for (const w of ["rot", "over"]) {
    const [e] = errs(`: bad ( f32 f32 f32 -- f32 f32 f32 )  ${w} ;`);
    expect(e).toMatchObject({ error: "K105 deep-shuffle", at: { token: w }, stack: ["f32", "f32", "f32"] });
  }
});

test("i= compares two values of one enum: tag and payload; component aliases too; different enums are K101", async () => {
  const src = `enum Light { Red | Green | Blue }
enum Ship { Alive | Dead { timer:i32 } | Hit { dmg:f32 } }
component Mode Light
: red? ( l:Light -- bool )  l Red i= ;
: same? ( a:Ship b:Ship -- bool )  a b i= ;
: mode-red? ( m:Mode -- bool )  m Red i= ;
test r1 { Red } [ red? ] => { true } ;
test r2 { Blue } [ red? ] => { false } ;
test m1 { Red Mode } [ mode-red? ] => { true } ;
test s1 { 3 Dead 3 Dead } [ same? ] => { true } ;
test s2 { 3 Dead 4 Dead } [ same? ] => { false } ;
test s3 { 3 Dead Alive } [ same? ] => { false } ;
test s4 { Alive Alive } [ same? ] => { true } ;
test s5 { 1.5 Hit 1.5 Hit } [ same? ] => { true } ;
test s6 { 1.5 Hit 2.5 Hit } [ same? ] => { false } ;
`;
  const rs = await runTests(compile(src, { tests: true }));
  expect(rs.map(r => r.status)).toEqual(Array(9).fill("pass"));
  expect(errs(`enum A { X | Y }\nenum B { P | Q }\n: f ( -- bool )  X P i= ;`)[0]).toMatchObject({ error: "K101 stack-mismatch", found: ["A", "B"] });
});

test("banned shuffle names are free for your words (pick, over, roll); built-in names are K100 at the definition", () => {
  // pick/over/roll are not in the language, so a word of yours may take the name, and calls reach it
  expect(errs(`: pick ( a:i32 b:i32 -- i32 )  a b i+ ;\n: roll ( -- i32 )  4 ;\n: over ( a:f32 b:f32 -- f32 )  a b f- ;\n: tick ( -- i32 f32 )  1 2 pick  1.0 2.0 over ;`)).toEqual([]);
  // a built-in looked up before your words would silently win at every call: refused at the definition, once
  const es = errs(`: fsqrt ( a:i32 -- i32 )  a ;\n: tick ( -- i32 )  1 fsqrt ;`);
  expect(es[0]).toMatchObject({ error: "K100 syntax", word: "fsqrt", at: { line: 1, token: "fsqrt" } });
  expect(es[0].fix).toContain("fsqrt is a built-in word");
  for (const w of ["swap", "dup", "i+", "v2.len", "true", "empty-world"])
    expect(errs(`: ${w} ( a:f32 -- f32 )  a ;`)[0]).toMatchObject({ error: "K100 syntax", word: w, at: { line: 1 } });
});

test("errors are one JSON object per line from the CLI", async () => {
  const path = root + "build/bad.kiln";
  await Bun.write(path, `: bad ( x:f32 -- f32 )  x x over ;\n`);
  const p = Bun.spawnSync(["bun", "run", root + "src/cli.ts", "check", path]);
  expect(p.exitCode).toBe(1);
  const lines = p.stdout.toString().trim().split("\n").map(l => JSON.parse(l));
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({ error: "K105 deep-shuffle", word: "bad", at: { line: 1, token: "over" } });
});
