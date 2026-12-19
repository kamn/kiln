// kiln test --all (src/tests.ts): the entry's tests, then each imported non-std module's own tests and props.
import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { collectTests, runAll } from "../src/tests";

const root = new URL("../", import.meta.url).pathname;
const tmp = mkdtempSync(join(tmpdir(), "kiln-alltests-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const put = (rel: string, src: string) => { const p = join(tmp, rel); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, src); return p; };
const cli = (...a: string[]) => {
  const r = Bun.spawnSync(["bun", "run", join(root, "src/cli.ts"), ...a], { cwd: tmp });
  return { code: r.exitCode, lines: r.stdout.toString().trim().split("\n").filter(Boolean).map(l => JSON.parse(l)) };
};

// the module's tests use its own layer (Fast: dt 1/60 from arg); the entry's first layer is different
put("sim/move.kiln", `use std.math
device Clock { dt ( -- f32 ) }
layer Fast Clock arg ;
: step ( x:f32 -- f32 ) +Clock  x Clock.dt f+ ;
private : twice ( x:f32 -- f32 )  x 2.0 f* ;
: double ( x:f32 -- f32 )  x twice ;
test step-it { 1.0 } [ step ] => { 1.0 1/60 f+ } ;
test twice-it { 2.0 } [ twice ] => { 4.0 } ;
prop double-is-sum given x:f32 range -10.0 10.0 { x } [ double ] => { x x f+ } ;
`);
put("lib/empty.kiln", `: id ( x:i32 -- i32 )  x ;\n`);
const main = put("game.kiln", `use "sim/move.kiln"
use "lib/empty.kiln"
layer Host Clock arg ;
test entry-one { 1 } [ id ] => { 1 } ;
`);

test("without --all: the entry's tests, and a hint naming the modules with tests", () => {
  const r = cli("test", "game.kiln");
  expect(r.code).toBe(0);
  expect(r.lines).toEqual([
    { test: "entry-one", status: "pass" },
    { hint: "imported modules have tests this run left out", modules: [{ module: "sim/move", tests: 3 }], fix: "kiln test game.kiln --all runs them too" },
    { passed: 1, failed: 0 },
  ]);
});

test("--all runs every imported non-std module's tests and props as module:name", () => {
  const r = cli("test", "game.kiln", "--all", "--runs", "20");
  expect(r.code).toBe(0);
  expect(r.lines.map(l => l.test ?? l.prop ?? l.passed)).toEqual(["entry-one", "sim/move:step-it", "sim/move:twice-it", "sim/move:double-is-sum", 4]);
  expect(r.lines.at(-1)).toEqual({ passed: 4, failed: 0 });
});

test("collectTests / runAll: the API behind --all; a module that doesn't compile is one failed result", async () => {
  expect(collectTests(main).map(s => s.module)).toEqual([null]);
  expect(collectTests(main, { includeModules: true }).map(s => s.module)).toEqual([null, "sim/move", "lib/empty"]); // std.math is left out
  put("lib/broken.kiln", `: bad ( -- f32 )  1 ;\ntest t { } [ bad ] => { 1.0 } ;\n`);
  const b = put("broken-game.kiln", `use "lib/broken.kiln"\n`);
  const rs = await runAll(b, { includeModules: true });
  expect(rs.map(r => [r.test, r.status])).toEqual([["lib/broken:*", "fail"]]);
  expect((rs[0].errors as any[])[0].error).toBe("K101 stack-mismatch");
  expect(cli("test", "broken-game.kiln", "--all").code).toBe(1);
});
