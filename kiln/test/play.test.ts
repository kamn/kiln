// kiln play (src/play.ts), --emit-scenario, kiln critic (src/critic.ts) and kiln test's K218 not-exercised warning.
import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { compactScript } from "../src/play";
import { mutate } from "../src/mutate";
import type { Action } from "../runtime/meta";

const root = new URL("../", import.meta.url).pathname;
const cli = (...a: string[]) => Bun.spawnSync(["bun", "run", "src/cli.ts", ...a], { cwd: root });
const text = (r: ReturnType<typeof cli>) => r.stdout.toString().trim().split("\n");
const json = (r: ReturnType<typeof cli>) => text(r).map(l => JSON.parse(l));
const inDir = async (files: Record<string, string>, f: (dir: string) => Promise<void>) => {
  const dir = mkdtempSync(tmpdir() + "/kiln-play-");
  try { for (const [k, v] of Object.entries(files)) await Bun.write(`${dir}/${k}`, v); await f(dir); }
  finally { rmSync(dir, { recursive: true, force: true }); }
};

// a held key walks X, a press counts a jump and emits Jumped, a contract-only system walls X at 100
const GAME = `const MAX-ENTITIES 4
component X f32
input Pad { right:held  jump:pressed  push:axis  aim:point }
resource Stats { jumps:i32 aimx:f32 }
event Jumped { n:i32 } cap 4
device Cmd { spawn ( X -- ) }
layer Host  Cmd world ;
: reset ( World -- World ) +Cmd +Stats  drop empty-world  Stats.reset  0.0 X Cmd.spawn ;
: step-x ( x:f32 right:bool push:f32 -- f32 )  x  right [ 1.0 f+ ] when  push f+ ;
system walk ( x:X -- X ) +Pad  x Pad.right? Pad.push step-x X ;
system no-wall ( x:X -- )  requires [ drop x 100.0 f< ] ;
: tick ( World -- World ) +Pad +Stats +Jumped
  [ walk ] each  [ no-wall ] each
  Pad.jump-pressed? [ Stats.jumps 1 i+ Stats.set-jumps  Stats.jumps Jumped.emit ] when
  Pad.aim .x Stats.set-aimx ;
export reset tick
test step-right { 1.0 true 0.5 } [ step-x ] => { 2.5 } ;
`;

test("compact flags become scenario segments: a press starts a segment, held/axis/point values run over their ticks", () => {
  const acts: Action[] = [{ name: "right", kind: "held", at: 0 }, { name: "jump", kind: "pressed", at: 0 }, { name: "push", kind: "axis", at: 0 }, { name: "aim", kind: "point", at: 0 }];
  const flags = (kind: string, spec: string) => ({ kind: kind as any, spec });
  expect(compactScript([flags("hold", "right@1-3"), flags("press", "jump@2,5"), flags("axis", "push=-0.5@4-"), flags("point", "aim=7,8@6")], acts, 7)).toEqual([
    { ticks: 1, input: { right: true } }, { ticks: 2, input: { right: true, jump: true } },
    { ticks: 1, input: { push: -0.5 } }, { ticks: 1, input: { jump: true, push: -0.5 } }, { ticks: 1, input: { push: -0.5, aim: [7, 8] } }, { ticks: 1, input: { push: -0.5 } },
  ]);
  expect(compactScript([flags("press", "jump@3")], acts)).toEqual([{ ticks: 2 }, { ticks: 58, input: { jump: true } }]); // a press lasts one tick; default: 30 past the last, at least 60
  expect(() => compactScript([flags("press", "fly@3")], acts)).toThrow("unknown action fly; this program has: right:held jump:pressed push:axis aim:point");
  expect(() => compactScript([flags("press", "right@3")], acts)).toThrow("right is held: use --hold");
});

test("kiln play prints only what changed, folds quiet and repeating ticks, shows events and a K201 fault", async () => {
  await inDir({ "g.kiln": GAME }, async dir => {
    const r = cli("play", `${dir}/g.kiln`, "--hold", "right@1-10", "--press", "jump@12", "--point", "aim=7,8@14", "--ticks", "20");
    expect(text(r)).toEqual([
      `kiln play ${dir}/g.kiln: 20 ticks, n=4, actions right:held jump:pressed push:axis aim:point`,
      "t0 alive=1",
      "t1 Stats.aimx 0→-1 X[0] 0→1",
      "t2–t10 ×9 each: X[0]↑; now X[0]=10",
      "t11 no change",
      "t12 !Jumped×1{n:1} Stats.jumps 0→1",
      "t13 no change",
      "t14 Stats.aimx -1→7",
      "t15 Stats.aimx 7→-1",
      "t16–t20 no change",
      "end t20 hash=" + text(r).at(-1)!.split("hash=")[1],
    ]);
    expect(r.exitCode).toBe(0);
    // --json: the same timeline as objects; --watch adds the field to every line
    const j = json(cli("play", `${dir}/g.kiln`, "--hold", "right@1-3", "--ticks", "4", "--json", "--watch", "X"));
    expect(j[1]).toEqual({ t: 1, changes: { "Stats.aimx": [0, -1], "X[0]": [0, 1] }, watch: { "X[0]": "1" } });
    expect(j.at(-1)).toMatchObject({ end: 4, faults: 0, nonFinite: null, broken: [] });
    // walking into the wall: the contract fault ends the run, exit 1
    const f = cli("play", `${dir}/g.kiln`, "--hold", "right@1-", "--ticks", "200", "--from", "99");
    expect(text(f)).toContain('t100 FAULT {"error":"K201 contract-failed","word":"no-wall","clause":"requires","contract":"[ drop x 100.0 f< ]","entity":0,"tick":0}'.replace(',"tick":0', text(f).find(l => l.startsWith("t100"))!.match(/,"tick":\d+/)![0]));
    expect(f.exitCode).toBe(1);
  });
});

test("--emit-scenario writes a scenario that kiln test passes and kiln mutate uses to kill mutants in tick", async () => {
  await inDir({ "g.kiln": GAME }, async dir => {
    const r = cli("play", `${dir}/g.kiln`, "--hold", "right@1-10", "--press", "jump@12,13", "--axis", "push=0.5@15-16", "--emit-scenario", `${dir}/g.play.scenario.json`);
    expect(text(r).at(-1)).toContain("all pass on replay");
    const sc = JSON.parse(readFileSync(`${dir}/g.play.scenario.json`, "utf8"));
    expect(sc.script[0]).toEqual({ ticks: 10, input: { right: true } });
    expect(sc.expect).toContainEqual({ label: "Jumped@t12", at: 12, event: "Jumped", op: "==", value: 1 });
    expect(sc.expect).toContainEqual({ label: "Stats.jumps@t60", at: 60, resource: "Stats.jumps", op: "==", value: 2 });
    const t = json(cli("test", `${dir}/g.kiln`));
    expect(t.at(-1)).toMatchObject({ failed: 0 });
    expect(t.filter(l => l.scenario).length).toBe(sc.expect.length);
    const m = await mutate(GAME, { dir, file: `${dir}/g.kiln` });
    expect(m.results.some(x => x.word === "tick" && x.killedBy?.includes("scenario:play"))).toBe(true);
  });
}, 60000);

test("kiln test warns K218 about what no scenario exercised, and stops once a played scenario covers it", async () => {
  await inDir({ "g.kiln": GAME }, async dir => {
    const before = json(cli("test", `${dir}/g.kiln`)), w = before.at(-2);
    expect(w).toMatchObject({ error: "K218 not-exercised", severity: "warning", scenarios: 0, actions_never_pressed: ["right", "jump", "push", "aim"],
      exports_never_run: ["reset", "tick"], events_never_emitted: ["Jumped"] });
    expect(w.fix).toContain(`kiln play ${dir}/g.kiln --hold right@10-25 --press jump@30`);
    expect(before.at(-1)).toEqual({ passed: 1, failed: 0 }); // a warning, not a failure
    cli("play", `${dir}/g.kiln`, "--hold", "right@1-5", "--press", "jump@6", "--emit-scenario", `${dir}/g.play.scenario.json`);
    const mid = json(cli("test", `${dir}/g.kiln`));
    expect(mid.find(l => l.error === "K218 not-exercised")).toEqual(expect.objectContaining({ actions_never_pressed: ["push", "aim"] }));
    expect(mid.find(l => l.error === "K218 not-exercised").exports_never_run).toBeUndefined();
    cli("play", `${dir}/g.kiln`, "--axis", "push=0.5@1", "--point", "aim=1,2@2", "--emit-scenario", `${dir}/g.aim.scenario.json`);
    expect(json(cli("test", `${dir}/g.kiln`, "--all")).some(l => l.error === "K218 not-exercised")).toBe(false);
  });
}, 30000);

test("UI and Box3D: shop's focus and buttons, pegs' spawned ball and its Touch events", () => {
  const shop = text(cli("play", "../eval/reference/shop.kiln", "--press", "ui-down@3,5", "--press", "ui-accept@7", "--ticks", "9"));
  expect(shop).toContain('t5 focus "Arrows 0.45 x20"→"Potion 1.55 x5" Store.time 4→5 Shop.time×4');
  expect(shop.find(l => l.startsWith("t8"))).toContain('ui[0] "Gold: 30.00"→"Gold: 28.45"');
  const pegs = text(cli("play", "../eval/reference/pegs.kiln", "--press", "drop@5", "--ticks", "60", "--only", "Stats,Touch"));
  expect(pegs.find(l => l.startsWith("t5 "))).toMatch(/^t5 \+e10\{Pos\.y=12 .*Stats\.dropped 0→1/);
  expect(pegs.some(l => /!Touch×1\{a:\d+,b:10\}/.test(l))).toBe(true);
}, 30000);

test("kiln critic: the grade critic's findings with kiln play replay lines; a clean game passes", async () => {
  const broken = `component X f32
input Pad { go:axis }
system step ( x:X -- X ) +Pad  Pad.go fabs 0.001 f> [ 1.0 0.0 f/ X ] [ x ] if ;
: tick ( World -- World ) +Pad [ step ] each ;
export tick
`;
  await inDir({ "b.kiln": broken }, async dir => {
    const r = cli("critic", `${dir}/b.kiln`, "--seeds", "1", "--ticks", "100", "--entities", "4", "--explore-ms", "0"), out = json(r);
    expect(r.exitCode).toBe(1);
    expect(out[0]).toMatchObject({ finding: "non-finite", seed: 1, tick: 10 });
    expect(out[0].replay).toBe(`kiln play ${dir}/b.kiln --random 1 --ticks 10 --from 0 --entities 4`);
    const replay = text(cli(...out[0].replay.split(" ").slice(1)));
    expect(replay.some(l => /NONFINITE X\[\d\]=(-?Infinity|NaN)/.test(l))).toBe(true);
  });
  const ok = cli("critic", "../eval/reference/convoy.kiln", "--seeds", "1", "--ticks", "300");
  expect(json(ok).at(-1)).toMatchObject({ findings: 0, ok: true, entities: 14 });
  expect(ok.exitCode).toBe(0);
}, 30000);
