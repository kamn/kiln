// A game's own scenario files (src/scenario.ts): `kiln test` plays the game with scripted input after its test blocks.
import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { scenarioFiles } from "../src/scenario";
import { mutate } from "../src/mutate";

const root = new URL("../", import.meta.url).pathname;
const cli = (...a: string[]) => Bun.spawnSync(["bun", "run", "src/cli.ts", ...a], { cwd: root });
const lines = (r: ReturnType<typeof cli>) => r.stdout.toString().trim().split("\n").map(l => JSON.parse(l));
const inDir = async (files: Record<string, string>, f: (dir: string) => Promise<void>) => {
  const dir = mkdtempSync(tmpdir() + "/kiln-scenario-");
  try { for (const [k, v] of Object.entries(files)) await Bun.write(`${dir}/${k}`, v); await f(dir); }
  finally { rmSync(dir, { recursive: true, force: true }); }
};

// held, pressed (one edge per segment), axis, point; a resource, a column, an event count, a contract
const GAME = `const MAX-ENTITIES 4
component X f32
input Pad { right:held  jump:pressed  push:axis  aim:point }
resource Stats { jumps:i32 aimx:f32 }
event Jumped { } cap 4
device Cmd { spawn ( X -- ) }
layer Host  Cmd world ;
: reset ( World -- World ) +Cmd +Stats  drop empty-world  Stats.reset  0.0 X Cmd.spawn ;
: step-x ( x:f32 right:bool push:f32 -- f32 )  x  right [ 1.0 f+ ] when  push f+ ;
system walk ( x:X -- X ) +Pad  x Pad.right? Pad.push step-x X ;
system no-wall ( x:X -- )  requires [ drop x 100.0 f< ] ;
: tick ( World -- World ) +Pad +Stats +Jumped
  [ walk ] each  [ no-wall ] each
  Pad.jump-pressed? [ Stats.jumps 1 i+ Stats.set-jumps  Jumped.emit ] when
  Pad.aim .x Stats.set-aimx ;
export reset tick
test step-right { 1.0 true 0.5 } [ step-x ] => { 2.5 } ;
`;
const SCEN = JSON.stringify({
  script: [{ ticks: 10, input: { right: true } }, { ticks: 3, input: { jump: true } }, { ticks: 2, input: { push: -0.5, aim: [7, 8] } }],
  expect: [
    { label: "walked", at: 10, column: "X", entities: 0, op: "==", value: 10 },
    { label: "one-edge-per-segment", at: 13, resource: "Stats.jumps", op: "==", value: 1 },
    { label: "jump-event", at: 11, event: "Jumped", op: "==", value: 1 },
    { label: "pushed-back", at: 15, column: "X", entities: 0, op: "==", value: 9 },
    { label: "aim", at: 15, resource: "Stats.aimx", op: "==", value: 7 },
    { label: "no-pointer", at: 1, resource: "Stats.aimx", op: "==", value: -1 },
  ],
});

test("kiln test plays the game's scenario files: held, pressed edges, axis, point, resources, columns, events", async () => {
  await inDir({ "g.kiln": GAME, "g.play.scenario.json": SCEN, "other.x.scenario.json": "{}", "g.a.b.scenario.json": "{}" }, async dir => {
    expect(scenarioFiles(`${dir}/g.kiln`).map(f => f.split("/").pop())).toEqual(["g.play.scenario.json"]);
    const r = cli("test", `${dir}/g.kiln`), out = lines(r);
    expect(out.filter(l => l.scenario).map(l => `${l.scenario} ${l.status}`)).toEqual(
      ["walked", "one-edge-per-segment", "jump-event", "pushed-back", "aim", "no-pointer"].map(l => `play/${l} pass`));
    expect(out.at(-1)).toEqual({ passed: 7, failed: 0 });
    expect(r.exitCode).toBe(0);
  });
});

test("a failing expectation, a contract broken in tick (K201) and a bad scenario file (K213) fail kiln test", async () => {
  const wrong = JSON.stringify({ script: [{ ticks: 2, input: { right: true } }], expect: [{ label: "x", at: 2, column: "X", entities: 0, op: "==", value: 3 }] });
  const wall = JSON.stringify({ script: [{ ticks: 50, input: { push: 1, right: true } }], expect: [{ label: "end", at: 50, column: "X", op: ">", value: 0 }] });
  const bad = JSON.stringify({ script: [{ ticks: 1, input: { fly: true } }], expect: [{ label: "x", at: 1, column: "X", op: ">", value: 0 }] });
  await inDir({ "g.kiln": GAME, "g.a.scenario.json": wrong, "g.b.scenario.json": wall, "g.c.scenario.json": bad, "g.d.scenario.json": "{ nope" }, async dir => {
    const r = cli("test", `${dir}/g.kiln`), out = lines(r).filter(l => l.scenario);
    expect(r.exitCode).toBe(1);
    expect(out[0]).toMatchObject({ scenario: "a/x", status: "fail", detail: { tick: 2, actual: 2 } });
    expect(out[1]).toMatchObject({ scenario: "b/end", status: "fail", detail: { error: "K201 contract-failed", word: "no-wall", tick: 50 } });
    expect(out[2]).toMatchObject({ scenario: "c/x", status: "fail" });
    expect(String(out[2].detail)).toContain('unknown input action "fly"');
    expect(out[3]).toMatchObject({ scenario: "d", status: "fail", error: "K213 bad-scenario", file: "g.d.scenario.json" });
  });
});

test("kiln test --all runs an imported module's scenario files as module:scenario", async () => {
  const mod = GAME.replace("const MAX-ENTITIES 4\n", "");
  await inDir({ "g.kiln": `use "lib/m.kiln"\nconst MAX-ENTITIES 4\n`, "lib/m.kiln": mod, "lib/m.play.scenario.json": SCEN }, async dir => {
    const r = cli("test", `${dir}/g.kiln`, "--all"), out = lines(r);
    expect(out.filter(l => l.scenario).map(l => l.scenario)).toContain("lib/m:play/walked");
    expect(out.at(-1)).toMatchObject({ failed: 0 });
  });
});

test("a scenario plays Box3D physics: a ball falls onto the ground, a hop lifts it", async () => {
  const src = `const MAX-ENTITIES 4
component Pos  v3
component Rot  { angle:f32 axis:v3 }
component Body i32
device Physics { sphere ( Pos f32 f32 -- i32 )  ground ( f32 -- )  impulse ( i32 v3 -- )  step ( -- )  sync ( i32 -- ) }
extern handler box3d for Physics
device Cmd { spawn ( Pos Rot Body -- ) }
input Pad { hop:pressed }
layer Host  Physics box3d  Cmd world ;
: reset ( World -- World ) +Physics +Cmd  drop empty-world  0.0 Physics.ground
  0.0 3.0 0.0 Pos  0.0 0.0 1.0 0.0 v3 Rot  0.0 3.0 0.0 Pos 0.5 1.0 Physics.sphere Body  Cmd.spawn ;
system hop ( b:Body -- ) +Physics +Pad  Pad.hop-pressed? [ b 0.0 3.0 0.0 v3 Physics.impulse ] when ;
: tick ( World -- World ) +Physics +Pad  [ hop ] each  Physics.step  MAX-ENTITIES Physics.sync ;
export reset tick
`;
  const sc = JSON.stringify({ entities: 1, script: [{ ticks: 120 }, { ticks: 1, input: { hop: true } }, { ticks: 10 }],
    expect: [{ label: "resting", at: 120, column: "Pos.y", entities: 0, op: "<", value: 0.6 }, { label: "hopped", at: 131, column: "Pos.y", entities: 0, op: ">", value: 0.8 }] });
  await inDir({ "b.kiln": src, "b.fall.scenario.json": sc }, async dir => {
    const out = lines(cli("test", `${dir}/b.kiln`));
    expect(out.filter(l => l.scenario).map(l => `${l.scenario} ${l.status}`)).toEqual(["fall/resting pass", "fall/hopped pass"]);
  });
});

test("kiln mutate reruns the scenario files: they kill mutants in tick, which test blocks can't reach", async () => {
  await inDir({ "g.kiln": GAME, "g.play.scenario.json": SCEN }, async dir => {
    const r = await mutate(GAME, { dir, file: `${dir}/g.kiln` });
    expect(r.testKills["scenario:play"]).toBeGreaterThan(0);
    expect(r.results.some(m => m.word === "tick" && m.killedBy?.includes("scenario:play"))).toBe(true);
    const plain = await mutate(GAME, { dir });
    expect(plain.results.filter(m => m.word === "tick").every(m => m.status !== "killed")).toBe(true);
  });
}, 60000);

test("examples/ui/menu.kiln: its scenario drives the UI focus keys and scenes", () => {
  const r = cli("test", "examples/ui/menu.kiln"), out = lines(r);
  expect(out.filter(l => l.scenario).length).toBeGreaterThanOrEqual(10);
  expect(out.at(-1)).toMatchObject({ failed: 0 });
});
