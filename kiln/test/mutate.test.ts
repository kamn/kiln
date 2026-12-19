import { test, expect } from "bun:test";
import { generate, mutate } from "../src/mutate";
import { compile } from "../src/compile";
import { runTests } from "../src/tests";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const root = new URL("../", import.meta.url).pathname;

const tiny = `
enum Life { Alive | Dead { timer:i32 } }
component Size f32
: big? ( x:f32 -- bool )  x 2.0 f< not ;
: choose ( a:f32 b:f32 -- f32 )  a b f- 0.0 f< [ b ] [ a ] if ;
: revive ( s:Life -- Life )  s { Alive [ Alive ] Dead [ drop Alive ] } match ;
system grow ( s:Size -- Size )  s 1.5 f+  s big? [ fneg ] when ;
system shrink ( s:Size -- Size )  s 2.0 f/ ;
: tick ( World -- World )  [ grow ] each  [ shrink ] each ;
export tick
`;
const ops = (src: string) => generate(src).mutants.map(m => `${m.word} ${m.operator} ${m.original} -> ${m.mutant}`);

test("operators generate the expected mutants on a tiny program, in source order", () => {
  expect(ops(tiny)).toEqual([
    "big? literal 2.0 -> -2.0", "big? literal 2.0 -> 3.0",
    "big? compare-negate f< -> f>=", "big? compare-boundary f< -> f<=", "big? swap f< -> swap f<",
    "big? drop-call not -> (removed)",
    "choose arith f- -> f+", "choose swap f- -> swap f-",
    "choose literal 0.0 -> 1.0",
    "choose compare-negate f< -> f>=", "choose compare-boundary f< -> f<=", "choose swap f< -> swap f<",
    "choose if-swap [ b ] [ a ] if -> [ a ] [ b ] if",
    "revive variant Alive -> Dead", "revive variant Alive -> Dead",
    "grow literal 1.5 -> -1.5", "grow literal 1.5 -> 2.5",
    "grow arith f+ -> f-",
    "grow drop-call fneg -> (removed)",
    "grow when-empty [ fneg ] when -> [ ] when",
    "shrink literal 2.0 -> -2.0", "shrink literal 2.0 -> 3.0",
    "shrink arith f/ -> f*", "shrink swap f/ -> swap f/",
    "tick drop-system [ grow ] each -> (removed)", "tick drop-system [ shrink ] each -> (removed)",
  ]);
});

test("mutants the checker rejects are counted, not run", async () => {
  const r = await mutate(tiny + `test choose-a { 3.0 1.0 } [ choose ] => { 3.0 } ;\n`);
  const dead = r.results.filter(x => x.operator === "variant");
  expect(dead.map(x => x.status)).toEqual(["rejected", "rejected"]); // Dead needs its timer
  expect(dead[0].rejectedBy).toMatch(/^K10/);
  expect(r.rejected).toBeGreaterThanOrEqual(2);
  expect(r.generated).toBe(r.rejected + r.killed + r.survived);
  expect(r.score).toBe(Math.round((r.killed / (r.killed + r.survived)) * 1000) / 1000);
});

test("a test that kills a mutant inside a system counts for K109; an untested system is reported", async () => {
  const r = await mutate(tiny + `test grow-small { 1.0 Size } [ grow ] => { 2.5 Size } ;\n`);
  const k109 = r.diagnostics.filter(d => d.error === "K109 untested-system").map(d => d.word);
  expect(k109).toEqual(["shrink"]);
  expect(r.results.find(x => x.word === "grow" && x.operator === "arith")).toMatchObject({ status: "killed", killedBy: ["grow-small"] });
  expect(r.testKills["grow-small"]).toBeGreaterThan(0);
});

test("K109 fix text fits composition-only and contract-only systems", async () => {
  const r = await mutate(`component Pos v2
component Vel v2
system move ( p:Pos v:Vel -- Pos )  p v v2.add ;
system ok ( p:Pos -- ) requires [ drop p.x 0.0 f>= ] ;
: tick ( World -- World )  [ move ] each  [ ok ] each ;
export tick
`);
  const fix = Object.fromEntries(r.diagnostics.map(d => [d.word, d.fix]));
  expect(fix.move).toContain("only composes words or built-ins");
  expect(fix.ok).toContain("contract-only system");
  expect(Object.values(fix).join()).not.toContain("emits");
});

test("vacuous tests (empty or self-computed expectation) are K112 and give no K109 credit; _ does not exist", async () => {
  const r = await mutate(tiny + `test grow-again { 1.0 Size } [ grow ] => { 1.0 Size grow } ;\ntest nothing { 1.0 Size } [ grow drop ] => { } ;\n`);
  expect(r.diagnostics.filter(d => d.error === "K112 vacuous-test").map(d => d.test)).toEqual(["grow-again", "nothing"]);
  expect(r.diagnostics.filter(d => d.error === "K109 untested-system").map(d => d.word)).toEqual(["grow", "shrink"]);
  expect(r.killed).toBe(0);
  // the guide's _ wildcard is designed out: an all-_ expectation doesn't compile, so it can't count either
  const c = compile(tiny + `test any { 1.0 Size } [ grow ] => { _ } ;\n`, { tests: true });
  expect(c.errors[0]).toMatchObject({ error: "K110 unknown-word", at: { token: "_" } });
});

test("output is deterministic and --max caps it; the CLI prints JSON lines", async () => {
  const src = await Bun.file(root + "examples/cubes.kiln").text();
  const a = await mutate(src, { dir: root + "examples" }), b = await mutate(src, { dir: root + "examples" });
  expect(a).toEqual(b);
  expect(a.score!).toBeGreaterThan(0.7); // the tests added for mutate kill the meaningful survivors
  const capped = await mutate(src, { dir: root + "examples", max: 5 });
  expect(capped.results).toEqual(a.results.slice(0, 5));

  const p = Bun.spawnSync(["bun", "run", root + "src/cli.ts", "mutate", root + "examples/lang/ship.kiln", "--max", "4"]);
  expect(p.exitCode).toBe(0);
  const lines = p.stdout.toString().trim().split("\n").map(l => JSON.parse(l));
  expect(lines.at(-1)).toMatchObject({ generated: 4 });
});

// regression: mutate built with MAX-ENTITIES 1, so a test that spawns saw a pool of 1 and the unmutated program
// "failed" a test that kiln test passes (eval/reference/convoy.kiln pool-refuses). Same build as kiln test now.
test("mutate's baseline is kiln test's: a test that spawns sees the program's MAX-ENTITIES", async () => {
  const src = `const MAX-ENTITIES 3
component X f32
resource G { made:i32 refused:i32 }
device Cmd { spawn ( X -- Entity ) !PoolFull }
layer Host  Cmd world ;
: make ( -- ) +Cmd +G  [ 1.0 X Cmd.spawn drop  G.made 1 i+ G.set-made ] PoolFull [ G.refused 1 i+ G.set-refused ] catch ;
test pool { } [ 4 [ drop make ] times  G.made G.refused ] => { 3 1 } ;
`;
  expect((await runTests(compile(src, { tests: true }))).map(r => r.status)).toEqual(["pass"]);
  const r = await mutate(src);
  expect(r.testKills.pool).toBeGreaterThan(0);
});

// regression: a test that reaches an extern port (Box3D) threw K210 out of mutate (eval/reference/pegs.kiln). Now a
// test that reaches it unmutated is skipped, a mutant that makes a test reach it is unknown for that test (not a
// kill), and the scenario files, which link Box3D, still run and kill.
test("mutate works on a program with extern ports: K210 tests are skipped with notes, Box3D scenarios kill", async () => {
  const src = `component Pos v3
component Rot { angle:f32 axis:v3 }
component Body i32
device Physics { box ( Pos v3 f32 -- i32 )  ground ( f32 -- )  step ( -- )  sync ( i32 -- ) }
extern handler box3d for Physics
layer Host  Physics box3d ;
system make-body ( p:Pos b:Body -- Body ) +Physics
  b 0 i=  [ p  0.5 0.5 0.5 v3  1.0  Physics.box  Body ]  [ b ]  if ;
: tick ( World -- World ) +Physics  0.0 Physics.ground  [ make-body ] each  Physics.step  2 Physics.sync ;
export tick
test makes-a-body { 0.0 0.0 0.0 Pos 0 Body } [ make-body ] => { 1 Body } ;
test keeps-a-body { 0.0 0.0 0.0 Pos 5 Body } [ make-body ] => { 5 Body } ;
`;
  const runs = await runTests(compile(src, { tests: true }));
  expect(runs[0]).toMatchObject({ test: "makes-a-body", status: "fail", error: "K210 extern-in-test", port: "Physics.box" }); // kiln test: a result, not a crash
  const dir = mkdtempSync(tmpdir() + "/kiln-mutate-extern-");
  try {
    await Bun.write(`${dir}/p.kiln`, src);
    await Bun.write(`${dir}/p.scenario.json`, JSON.stringify({ entities: 2, init: "none", script: [{ ticks: 2 }], expect: [{ label: "bodies", at: 2, column: "Body", op: ">", value: 0 }] }));
    const r = await mutate(src, { dir, file: `${dir}/p.kiln` });
    expect(r.score).not.toBeNull();
    expect(r.skipped.join("\n")).toContain("test makes-a-body: reaches an extern port (K210) unmutated");
    expect(r.skipped.join("\n")).toMatch(/test keeps-a-body: reached an extern port \(K210\) under \d+ mutant/);
    // keeps-a-body reaches Box3D under the swapped branches: unknown for it; the scenario decides
    expect(r.results.find(m => m.operator === "if-swap")).toMatchObject({ status: "killed", killedBy: ["scenario:p"] });
    expect(r.testKills["makes-a-body"]).toBe(0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
