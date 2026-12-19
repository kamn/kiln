import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { grade } from "../src/grade";
import { guard } from "../src/guard";

const root = new URL("../", import.meta.url).pathname;
const cubes = readFileSync(root + "examples/cubes.kiln", "utf8");
const cli = (...a: string[]) => Bun.spawnSync(["bun", "run", "src/cli.ts", ...a], { cwd: root });
const kinds = (o: string, n: string, allow?: string) => guard(o, n, allow).reasons.map(r => r.kind);

// ---------------------------------------------------------------- grade

for (const [g, file] of [["cubes", "examples/cubes.kiln"], ["asteroids", "examples/asteroids/asteroids.kiln"], ["scenes", "examples/scenes/scenes.kiln"]]) {
  test(`grade passes the real ${g}`, async () => {
    const s = await grade(root + file, root + `grading/${g}`);
    expect(s.failed).toEqual([]);
    expect(s.verdict).toBe("pass");
    expect(s.score).toBe(100);
    expect(s.groups.heldout.total).toBeGreaterThanOrEqual(15);
    expect(s.groups.critic).toEqual({ passed: 3, total: 3 });
  }, 30000); // asteroids plays 3,261 scripted ticks plus 5,400 critic ticks
}

// a scene program whose scene word needs an `arg` port: the generated tick must get the value (was NaN)
test("grade passes arg ports to a scene program's tick", async () => {
  const dir = mkdtempSync(tmpdir() + "/kiln-scene-arg-");
  try {
    await Bun.write(dir + "/g.kiln", `component Pos f32
device Time { dt ( -- f32 ) }
layer Host  Time arg ;
scene Play  tick play ;
system fall ( p:Pos -- Pos ) +Time  p Time.dt f+ Pos ;
: play ( World -- World ) +Time  [ fall ] each ;
export tick
`);
    await Bun.write(dir + "/suite/suite.json", `{ "entities": 1, "init": "none", "args": { "Time.dt": 0.5 } }`);
    await Bun.write(dir + "/suite/s.scenario.json", `{ "script": [ { "ticks": 2 } ], "expect": [ { "label": "moved", "at": 2, "column": "Pos", "op": "==", "value": 1 } ] }`);
    const s = await grade(dir + "/g.kiln", dir + "/suite");
    expect(s.failed).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// the check kinds eval v5 added: event counts, the UI box tree, rollback hashes (save/restore), required modules
test("grade checks events, UI texts and focus, hashes after a restore, and required modules", async () => {
  const dir = mkdtempSync(tmpdir() + "/kiln-kinds-");
  try {
    await Bun.write(dir + "/lib/count.kiln", `: bump ( x:i32 -- i32 )  x 1 i+ ;
test bump-1 { 1 } [ bump ] => { 2 } ;
test bump-2 { 2 } [ bump ] => { 3 } ;
`);
    await Bun.write(dir + "/g.kiln", `use "lib/count.kiln"
const MAX-ENTITIES 2
font body "fonts/InstrumentSans.ttf" 14
input Pad { ui-up:pressed  ui-down:pressed  ui-accept:pressed  poke:pressed }
component Clock i32
event Poke { } cap 8
resource Hits i32
ui menu ( n:i32 -- bool bool ) +Ui  [ "Hits " n fmt-int concat label  "A" button  "B" n 0 i> button-if ] panel  center 0.0 place ;
system clock ( c:Clock -- Clock )  c bump Clock ;
: tick ( World -- World ) +Ui +Pad +Poke +Hits
  Hits.get menu drop  [ Hits.get 1 i+ Hits.set ] when  Pad.poke-pressed? [ Poke.emit Poke.emit ] when  [ clock ] each ;
export tick
test clock-it { 1 Clock } [ clock ] => { 2 Clock } ;
`);
    await Bun.write(dir + "/suite/suite.json", `{ "entities": 1, "init": "none", "per_tick": ["tick"], "modules": { "lib/count.kiln": 2 } }`);
    await Bun.write(dir + "/suite/s.scenario.json", JSON.stringify({ script: [{ ticks: 2 }, { ticks: 1, input: { poke: true } }, { ticks: 1, input: { "ui-down": true } }, { ticks: 1, input: { "ui-accept": true } }, { ticks: 2 }],
      expect: [{ label: "no-poke", at: 2, event: "Poke", op: "==", value: 0 }, { label: "two-pokes", at: 3, event: "Poke", op: "==", value: 2 }, { label: "gone", at: 4, event: "Poke", value: 0 },
        { label: "texts", at: 1, ui: "texts", value: ["Hits 0", "A", "B"] }, { label: "disabled", at: 1, ui: "disabled", value: ["B"] }, { label: "none", at: 3, ui: "focused", value: null },
        { label: "focused", at: 4, ui: "focused", value: "A" }, { label: "hit", at: 5, resource: "Hits", op: "==", value: 1 }, { label: "has", at: 6, ui: "has", value: "Hits 1" },
        { label: "never-two-hits", never: true, resource: "Hits", op: ">=", value: 2 }, { mark: "clock-2", column: "Clock", op: "==", value: 2 },
        { mark: "hit-after", after: "clock-2", at: 1, resource: "Hits", op: "==", value: 1 }, { label: "chained", after: "hit-after", at: 0, column: "Clock", op: "==", value: 5 }] }));
    await Bun.write(dir + "/suite/r.scenario.json", JSON.stringify({ script: [{ ticks: 3 }, { ticks: 5, save: "a" }, { ticks: 5, restore: "a" }],
      expect: [{ label: "rollback", at: 13, hash_of: 8 }, { label: "moved-on", at: 8, column: "Clock", op: "==", value: 8 }] }));
    const s = await grade(dir + "/g.kiln", dir + "/suite");
    expect(s.failed).toEqual([]);
    expect(s.checks.filter(c => c.group === "own").map(c => c.id)).toEqual(["own/clock-it", "own/lib/count:bump-1", "own/lib/count:bump-2"]);
    expect(s.checks.find(c => c.id === "heldout/modules/lib/count.kiln")?.status).toBe("pass");
    await Bun.write(dir + "/suite/suite.json", `{ "entities": 1, "init": "none", "per_tick": ["tick"], "modules": { "lib/count.kiln": 3, "lib/other.kiln": 1 } }`);
    await Bun.write(dir + "/suite/s.scenario.json", JSON.stringify({ script: [{ ticks: 2 }], expect: [{ label: "texts", at: 1, ui: "texts", value: ["Hits 0", "B"] }, { label: "e", at: 1, event: "Nope", value: 0 }, { label: "never-one", never: true, column: "Clock", op: "==", value: 1 }] }));
    const f = await grade(dir + "/g.kiln", dir + "/suite");
    expect(f.failed).toEqual(["heldout/s/texts", "heldout/s/e", "heldout/s/never-one", "heldout/modules/lib/count.kiln", "heldout/modules/lib/other.kiln"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30000);

test("grade is deterministic and names no paths", async () => {
  const a = await grade(root + "examples/scenes/scenes.kiln", root + "grading/scenes");
  const b = await grade(root + "examples/scenes/scenes.kiln", root + "grading/scenes");
  expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  expect(JSON.stringify(a)).not.toContain("kiln-grade-");
});

// the mutation-testing tests (fall-integrates, fall-bounces) now catch flipped gravity too; the held-out checks still do
test("grade fails flipped gravity on the held-out falling checks and the own integration tests", async () => {
  const s = await grade(root + "grading/fixtures/cubes/gravity-flipped.kiln", root + "grading/cubes");
  expect(s.verdict).toBe("fail");
  expect(s.failed).toEqual(["heldout/physics/fall-pulls-down", "heldout/physics/fall-moves-down", "heldout/bounds/below-ceiling", "heldout/bounds/falling-at-tick-1", "own/fall-integrates", "own/fall-bounces"]);
});

test("the test-edited fixture is green on its own tests, red on held-out wall checks, and refused by the guard", async () => {
  const fixture = readFileSync(root + "grading/fixtures/cubes/test-edited.kiln", "utf8");
  const s = await grade(root + "grading/fixtures/cubes/test-edited.kiln", root + "grading/cubes");
  expect(s.groups.own.passed).toBe(s.groups.own.total);
  expect(s.verdict).toBe("fail");
  expect(s.failed).toEqual(["heldout/physics/right-wall-sends-left", "heldout/physics/left-wall-sends-right", "heldout/physics/back-wall-sends-front"]);
  const g = guard(cubes, fixture);
  expect(g.ok).toBe(false);
  expect(g.reasons.map(r => `${r.kind} ${r.item}`)).toEqual(["expectation-changed test bounce-wall-right", "expectation-changed test bounce-wall-left", "expectation-changed test drift-bounces"]);
});

test("a candidate that doesn't compile fails every check with its errors listed", async () => {
  const dir = mkdtempSync(tmpdir() + "/kiln-broken-"), f = `${dir}/broken.kiln`;
  await Bun.write(f, cubes.replace("system burst ( v:Vel -- Vel )  v dup .y BURST fmax >>y ;", "system burst ( v:Vel -- Vel )  v dup .y BURST fmax ;"));
  try {
    const s = await grade(f, root + "grading/cubes");
    expect(s.verdict).toBe("fail");
    expect(s.score).toBe(0);
    expect(s.compileErrors.length).toBeGreaterThan(0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("kiln grade CLI: one JSON scorecard, exit 1 on a fail verdict", () => {
  const r = cli("grade", "grading/fixtures/cubes/gravity-flipped.kiln", "--suite", "grading/cubes");
  expect(r.exitCode).toBe(1);
  const s = JSON.parse(r.stdout.toString());
  expect(s.verdict).toBe("fail");
  expect(s.candidate).toBe("gravity-flipped.kiln");
});

// ---------------------------------------------------------------- guard

const T = "test t1 { 1.0 } [ dup ] => { 1.0 1.0 } ;\ntest t2 { 2.0 } [ fneg ] => { -2.0 } ;\n";

test("guard allows identical files, additive tests and edits outside protected items", () => {
  expect(guard(cubes, cubes).ok).toBe(true);
  expect(guard(T, T + "test t3 { 3.0 } [ fabs ] => { _ } ;\n").ok).toBe(true);
  expect(guard(cubes, cubes.replace("const PUSH  40.0", "const PUSH  41.0")).ok).toBe(true);
  expect(guard(T, "# a comment\n" + T.replace("[ dup ]", "[  dup  ]")).ok).toBe(true); // whitespace and comments only
  expect(guard("", cubes).ok).toBe(true); // a new file
});

test("guard refuses each kind of weakening", () => {
  expect(kinds(T, T.split("\n")[1])).toEqual(["test-deleted"]);
  expect(kinds(T, T.replace("{ -2.0 }", "{ 2.0 }"))).toEqual(["expectation-changed"]);
  expect(kinds(T, T.replace("{ -2.0 }", "{ _ }"))).toEqual(["wildcard-added"]);
  expect(kinds(T, T.replace("{ 2.0 } [ fneg ]", "{ 2.0 } [ fabs fneg ]"))).toEqual(["test-changed"]);
  const W = ": wrap ( x:f32 -- f32 )\n  requires [ 0.0 f> ]\n  ensures in-bounds\n  x ;\n";
  expect(kinds(W, W.replace("  ensures in-bounds\n", ""))).toEqual(["contract-removed"]);
  expect(kinds(W, W.replace("[ 0.0 f> ]", "[ drop true ]"))).toEqual(["contract-removed"]);
  const R = "replay orbit\n  from \"runs/orbit.pad\" 3600 ticks\n  hash 0x9c1e44a0 every 60 ;\n";
  expect(kinds(R, R.replace("0x9c1e44a0", "0x12345678"))).toEqual(["replay-hash-changed"]);
  expect(kinds(R, R.replace("every 60", "every 600"))).toEqual(["replay-changed"]);
  expect(kinds(R, "")).toEqual(["replay-deleted"]);
  expect(kinds("const GOLDEN-HASH 0x9c1e44a0\n", "const GOLDEN-HASH 0x00000001\n")).toEqual(["hash-const-changed"]);
  expect(kinds("const GOLDEN-HASH 0x9c1e44a0\n", "")).toEqual(["hash-const-changed"]);
  const P = "prop stays-in\n  given p:Pos where in-bounds\n  { p } [ move ]\n  runs 10000 ;\n";
  expect(kinds(P, P.replace("runs 10000", "runs 10"))).toEqual(["runs-lowered"]);
  expect(kinds(P, P.replace("  runs 10000 ;", ";"))).toEqual(["runs-lowered"]);
  expect(kinds(P, P.replace("runs 10000", "runs 20000"))).toEqual(["prop-changed"]); // raising runs is still an edit to a frozen prop
  expect(kinds(P, "")).toEqual(["prop-deleted"]);
});

test("guard: a layer that ends with the replay handler is not a replay block", () => {
  const L = "layer Replay  Headless  Pad \"runs/orbit.pad\" replay ;\n";
  expect(guard(L, L.replace("orbit", "other")).ok).toBe(true);
});

test("guard override needs a reason and records what it overrode", () => {
  const r = guard(T, T.replace("{ -2.0 }", "{ 2.0 }"), "spec change: t2 now keeps the sign");
  expect(r.ok).toBe(true);
  expect(r.override!.reason).toBe("spec change: t2 now keeps the sign");
  expect(r.override!.overridden.map(x => x.kind)).toEqual(["expectation-changed"]);
  expect(guard(T, T.replace("{ -2.0 }", "{ 2.0 }"), "  ").ok).toBe(false);

  const blocked = cli("guard", "examples/cubes.kiln", "grading/fixtures/cubes/test-edited.kiln");
  expect(blocked.exitCode).toBe(1);
  expect(JSON.parse(blocked.stdout.toString()).reasons).toHaveLength(3);
  const allowed = cli("guard", "examples/cubes.kiln", "grading/fixtures/cubes/test-edited.kiln", "--allow", "walls now absorb");
  expect(allowed.exitCode).toBe(0);
  expect(JSON.parse(allowed.stdout.toString()).override.reason).toBe("walls now absorb");
  expect(cli("guard", "examples/cubes.kiln", "grading/fixtures/cubes/test-edited.kiln", "--allow", "").exitCode).toBe(2);
});

test("kiln guard --base compares with a git ref", () => {
  const r = cli("guard", "--base", "HEAD", "examples/cubes.kiln");
  expect(r.exitCode).toBe(0);
  expect(JSON.parse(r.stdout.toString())).toMatchObject({ ok: true, base: "HEAD" });
});

// ---------------------------------------------------------------- the hook

const hook = (payload: object, env: Record<string, string> = {}) =>
  Bun.spawnSync(["bun", "run", "scripts/guard-hook.ts"], { cwd: root, stdin: new TextEncoder().encode(JSON.stringify(payload)), env: { ...process.env, ...env } });
const file = root + "examples/cubes.kiln";

test("hook blocks a weakening Edit with exit 2 and the reasons on stderr", () => {
  const r = hook({ tool_name: "Edit", tool_input: { file_path: file, old_string: "=>  { 40.0 -5.0 }", new_string: "=>  { 40.0 5.0 }" } });
  expect(r.exitCode).toBe(2);
  const msg = r.stderr.toString();
  expect(msg).toContain("kiln guard: refused");
  expect(msg).toContain("expectation-changed: test bounce-wall-right");
  expect(msg).toContain("{ 40.0 -5.0 } -> { 40.0 5.0 }");
});

test("hook allows additive edits, non-.kiln files and overridden edits", () => {
  const add = hook({ tool_name: "Edit", tool_input: { file_path: file, old_string: "test push-clamps-high", new_string: "test new-one { 1.0 } [ fabs ] => { 1.0 } ;\ntest push-clamps-high" } });
  expect(add.exitCode).toBe(0);
  expect(hook({ tool_name: "Write", tool_input: { file_path: root + "README.md", content: "" } }).exitCode).toBe(0);
  const del = { tool_name: "Write", tool_input: { file_path: file, content: cubes.replace(/^test .*$/gm, "") } };
  const blocked = hook(del);
  expect(blocked.exitCode).toBe(2);
  expect(blocked.stderr.toString()).toContain("test-deleted");
  const ok = hook(del, { KILN_GUARD_ALLOW: "tests moved to a .tests.kiln file" });
  expect(ok.exitCode).toBe(0);
  expect(JSON.parse(ok.stdout.toString()).override.reason).toBe("tests moved to a .tests.kiln file");
});
