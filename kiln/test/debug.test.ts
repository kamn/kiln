// The debugger core (debug/session.ts) and its MCP tools (mcp/debug-tools.ts).
import { test, expect, afterAll } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { open, type Debugger } from "../debug/session";
import { rng } from "../runner/cubes";

const root = new URL("../", import.meta.url).pathname;
const cubes = root + "examples/cubes.kiln", scenes = root + "examples/scenes/scenes.kiln";

// cubes with random Pad input; returns the hash after every tick (hashes[t] = hash at tick t)
async function recordCubes(ticks: number, o = {}, plant?: (t: number, rec: Record<string, unknown>) => void) {
  const d = await open(cubes, { entities: 300, seed: 9, ...o }), r = rng(5), hashes = [d.hash()];
  for (let t = 0; t < ticks; t++) {
    const rec: Record<string, unknown> = { brake: r() < 0.2, burst: r() < 0.03, wind: r() * 2 - 1, drift: r() * 2 - 1 };
    plant?.(t, rec);
    hashes.push(d.step(1, [rec]).hash);
  }
  return { d, hashes };
}
// a game that divides by its input: a planted Infinity when the stick reads exactly 0
async function blowUp(ticks: number, zeroAt: number) {
  const f = (await import("node:os")).tmpdir() + "/kiln-debug-blowup.kiln";
  await Bun.write(f, `component X f32
input Pad { go:axis }
system step ( x:X -- X ) +Pad  x 1.0 Pad.go f/ f+ X ;
: tick ( World -- World ) +Pad [ step ] each ;
export tick
`);
  const d = await open(f, { entities: 4 });
  for (let t = 0; t < ticks; t++) d.step(1, [{ go: t === zeroAt - 1 ? 0 : 0.5 }]);
  return d;
}
// dodge: move away from the rock (the scenes field is -4..4, so it always gets away)
async function dodge(ticks: number) {
  const d = await open(scenes, { entities: 1 }), inputs: Record<string, unknown>[] = [{ start: true }];
  d.step(1, inputs);
  for (let t = 1; t < ticks; t++) {
    const v = d.state({ columns: ["Player", "Rock.x"] }).values;
    inputs.push({ steer: (v["Rock.x"][0] as number) > (v["Player"][0] as number) ? -1 : 1 });
    d.step(1, [inputs.at(-1)!]);
  }
  return { d, inputs };
}
const shuffled = (n: number, seed: number) => { const r = rng(seed), a = Array.from({ length: n }, (_, i) => i); for (let i = n - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

test("rewind: any tick, in any order, gives the original run's hash (cubes)", async () => {
  const { d, hashes } = await recordCubes(240);
  expect(d.end).toBe(240);
  expect(d.snaps.size).toBe(25); // 0, 10, ..., 240
  for (const t of shuffled(241, 3)) expect(d.rewind(t).hash).toBe(hashes[t]);
  // stepping forward from a rewound tick replays the log
  d.rewind(17);
  expect(d.step(50)).toMatchObject({ tick: 67, replayed: 50, hash: hashes[67] });
  // a ring of 3 snapshots: older ticks re-simulate from tick 0 and are still exact
  const small = await recordCubes(240, { capacity: 3, every: 7 });
  expect([...small.d.snaps.keys()]).toEqual([0, 224, 231, 238]);
  for (const t of [0, 1, 99, 223, 225, 240, 5]) expect(small.d.rewind(t).hash).toBe(hashes[t]);
});

test("rewind: Rng handler state and scene changes (scenes, random input)", async () => {
  const d = await open(scenes, { entities: 1 }), r = rng(11), hashes = [d.hash()], seen = new Set<unknown>();
  for (let t = 0; t < 900; t++) {
    hashes.push(d.step(1, [{ start: r() < 0.05, steer: r() * 2 - 1 }]).hash);
    seen.add(d.state().scene);
  }
  expect([...seen].sort()).toEqual(["GameOver", "Play", "Title"]);
  for (const t of shuffled(901, 4).slice(0, 200)) expect(d.rewind(t).hash).toBe(hashes[t]);
});

test("step with inputs after a rewind branches: the future is re-recorded", async () => {
  const { d, hashes } = await recordCubes(100);
  d.rewind(40);
  const b = d.step(10, [{ wind: 1 }]);
  expect(b.end).toBe(50);
  expect(b.hash).not.toBe(hashes[50]);
  expect([...d.snaps.keys()].every(t => t <= 50)).toBe(true);
  expect(d.rewind(40).hash).toBe(hashes[40]);
});

test("diff: changed entities and columns with before/after values", async () => {
  const { d } = await recordCubes(60);
  d.rewind(33);
  expect(d.diff(20, 20)).toMatchObject({ changed: { entities: 0, columns: {} }, entities: [] });
  const x = d.diff(20, 21, { limit: 300 });
  expect(d.tick).toBe(33); // cursor put back
  const A = (d.rewind(20), d.state({ range: [0, 300] })).values, B = (d.rewind(21), d.state({ range: [0, 300] })).values;
  let changed = 0;
  for (let i = 0; i < 300; i++) {
    const cols = Object.keys(A).filter(c => A[c][i] !== B[c][i]);
    if (cols.length) changed++;
    const row = x.entities.find(e => e.entity === i);
    expect(row ? Object.keys(row).filter(k => k !== "entity").sort() : []).toEqual(cols.sort());
    for (const c of cols) expect(row![c]).toEqual([A[c][i], B[c][i]]);
  }
  expect(x.changed.entities).toBe(changed);
  expect(x.changed.columns["Tint"]).toBeUndefined(); // tint never changes
  // a narrow diff
  const y = d.diff(20, 21, { columns: ["Pos.y"], limit: 2 });
  expect(Object.keys(y.changed.columns)).toEqual(["Pos.y"]);
  expect(y.entities).toHaveLength(2);
  expect(y.truncated).toBe(y.changed.entities - 2);
});

test("diff: scenes shows the scene slot change and the new game's columns", async () => {
  const d = await open(scenes, { entities: 1 });
  d.step(3);
  d.step(1, [{ start: true }]);
  const x = d.diff(3, 4);
  expect(x.slots).toMatchObject({ scene: ["Title", "Play"] });
  expect(x.entities[0]).toMatchObject({ entity: 0, "Rock.y": [0, 10] });
});

test("watch: finds a planted non-finite value, its tick and entities", async () => {
  const d = await blowUp(100, 37);
  d.rewind(0);
  const w = d.watch("!finite(X)");
  expect(w).toMatchObject({ hit: true, tick: 37, entities: [0, 1, 2, 3], count: 4, values: { X: ["Infinity", "Infinity", "Infinity", "Infinity"] } });
  d.rewind(0);
  expect(d.watch("nonfinite")).toMatchObject({ hit: true, tick: 37 });
  expect(d.state().input).toEqual({ go: 0 });
  // cubes: the compiler sanitizes input ports (NaN reads as 0), so a --wild NaN axis never reaches the columns
  const { d: c } = await recordCubes(100, {}, (t, rec) => { if (t === 36) rec.wind = NaN; });
  c.rewind(0);
  expect(c.watch("nonfinite")).toMatchObject({ hit: false, tick: 100 });
  expect((c.rewind(37), c.state().input!.wind)).toBeNaN();
  c.rewind(0);
  expect(c.watch("Pos.y < -1000", 20)).toMatchObject({ hit: false, tick: 20 });
  const d2 = c;
  expect(() => d2.expr("Pos < 0")).toThrow(/Pos.x Pos.y Pos.z/);
  expect(() => d2.expr("Pos.y = 0")).toThrow(/==/);
  expect(() => d2.expr("globalThis.x")).toThrow(/unknown name/);
  expect(() => d2.expr("Pos.y; 1")).toThrow(/unexpected/);
});

test("watch: a per-entity edge, and a scene condition", async () => {
  const { d } = await recordCubes(200, {}, (_, rec) => { rec.burst = false; }); // bursts launch every cube
  d.rewind(0);
  const w = d.watch("Pos.y < 3");
  // the first tick where some entity that was not below goes below; check it by hand
  const below = (t: number) => (d.rewind(t), d.state({ columns: ["Pos.y"], range: [0, 300] }).values["Pos.y"].map(v => (v as number) < 3));
  const at0 = below(0);
  let first = 0;
  for (let t = 1; t <= 200 && !first; t++) if (below(t).some((b, i) => b && !below(t - 1)[i])) first = t;
  expect(first).toBeGreaterThan(0);
  expect(w.tick).toBe(first);

  const s = await open(scenes, { entities: 1 });
  s.step(1, [{ start: true }]);
  const over = s.watch("scene == GameOver", 1000);
  expect(over).toMatchObject({ hit: true });
  expect(s.state().scene).toBe("GameOver");
  s.rewind(over.tick - 1);
  expect(s.state().scene).toBe("Play");
  expect(at0.some(b => b)).toBe(true); // some cubes start below 0.5: they are not reported
});

test("bisect: the exact first tick, checked against a linear scan", async () => {
  const { d } = await dodge(800);
  const score = (t: number) => (d.rewind(t), d.state({ columns: ["Game.score"] }).values["Game.score"][0] as number);
  const final = score(d.end);
  expect(final).toBeGreaterThanOrEqual(2);
  for (let k = 1; k <= final; k++) {
    const b = d.bisect(`Game.score >= ${k}`);
    let linear = 0;
    while (score(linear) < k) linear++;
    expect(b.first).toBe(linear);
    expect(d.tick).toBe(linear);
    expect(b.probes).toBeLessThan(20);
  }
  expect(() => d.bisect("Game.score >= 1000")).toThrow(/does not hold/);
  expect((await blowUp(120, 71)).bisect("nonfinite").first).toBe(71);
});

test("history: one entity's values tick by tick, equal to reading each tick", async () => {
  const { d } = await recordCubes(50);
  const h = d.history(7, ["Pos"], 10, 30);
  expect(d.tick).toBe(50);
  expect(h.values["Pos.y"]).toHaveLength(21);
  for (const t of [10, 19, 30]) expect(h.values["Pos.y"][t - 10]).toBe((d.rewind(t), d.state({ columns: ["Pos.y"], indices: [7] })).values["Pos.y"][0]);
  expect(() => d.history(7, ["Pos.y"], 0, 51)).toThrow(/not recorded/);
});

// ---------------------------------------------------------------- MCP over stdio

const client = new Client({ name: "kiln-debug-test", version: "0" });
afterAll(async () => { await client.close(); });
async function call(name: string, args: object = {}) {
  const r: any = await client.callTool({ name, arguments: args });
  if (r.isError) throw new Error(`${name}: ${r.content[0].text}`);
  if (process.env.KILN_DEBUG_LOG) console.log(`> ${name} ${JSON.stringify(args)}\n< ${r.content[0].text.slice(0, 600)}`);
  return JSON.parse(r.content[0].text);
}

test("MCP: kiln_debug_* tools over stdio", async () => {
  await client.connect(new StdioClientTransport({ command: "bun", args: ["run", root + "mcp/server.ts"], cwd: root }));
  const { tools } = await client.listTools();
  expect(tools.map(t => t.name).filter(n => n.startsWith("kiln_debug_")).sort()).toEqual(
    ["kiln_debug_bisect", "kiln_debug_diff", "kiln_debug_history", "kiln_debug_open", "kiln_debug_rewind", "kiln_debug_state", "kiln_debug_step", "kiln_debug_watch"]);

  const o = await call("kiln_debug_open", { path: scenes, session: "s", entities: 1 });
  expect(o).toMatchObject({ scenes: ["Title", "Play", "GameOver"], slots: ["n:i32", "scene:i32", "scene.next:i32", "seeded@Game.s:i32"] });
  const { d: local, inputs } = await dodge(300);
  const run = await call("kiln_debug_step", { session: "s", inputs });
  expect(run).toMatchObject({ tick: 300, end: 300, hash: local.hash() }); // same inputs, same hash, in another process
  const mid = await call("kiln_debug_rewind", { session: "s", tick: 123 });
  const again = await call("kiln_debug_step", { session: "s", ticks: 177 });
  expect(again).toMatchObject({ tick: 300, hash: run.hash, replayed: 177 });
  expect((await call("kiln_debug_rewind", { session: "s", tick: 123 })).hash).toBe(mid.hash);

  const st = await call("kiln_debug_state", { session: "s", at: 1, columns: ["Rock", "Game"] });
  expect(st).toMatchObject({ tick: 1, scene: "Play", input: { start: true }, values: { "Rock.y": [10], "Game.score": [0] } });
  const df = await call("kiln_debug_diff", { session: "s", a: 0, b: 1 });
  expect(df.slots.scene).toEqual(["Title", "Play"]);
  const b = await call("kiln_debug_bisect", { session: "s", expr: "Game.score >= 1" });
  expect(b.first).toBeGreaterThan(1);
  const before = await call("kiln_debug_state", { session: "s", at: b.first - 1, columns: ["Game.score"] });
  expect(before.values["Game.score"]).toEqual([0]);
  await call("kiln_debug_rewind", { session: "s", tick: 0 });
  const w = await call("kiln_debug_watch", { session: "s", expr: "Rock.y > 9.9 && Game.score >= 1" });
  expect(w).toMatchObject({ hit: true, entities: [0] });
  expect(w.tick).toBe(b.first); // the rock respawns at the top on the tick it scores
  const h = await call("kiln_debug_history", { session: "s", entity: 0, columns: ["Rock.y"], from: b.first - 2, to: b.first + 1 });
  expect(h.values["Rock.y"][2]).toBe(10);

  // kiln_snapshot now uses host.ts, so the Rng handler state of scenes survives a restore
  await call("kiln_load", { path: scenes, session: "k", entities: 1 });
  await call("kiln_step", { session: "k", inputs: [{ start: true }], ticks: 40 });
  const snap = await call("kiln_snapshot", { session: "k" });
  expect(snap.bytes).toBeLessThan(10000);
  const runA = await call("kiln_replay", { session: "k", random: { seed: 2, ticks: 600 }, every: 100 });
  await call("kiln_restore", { session: "k", id: snap.id });
  expect((await call("kiln_replay", { session: "k", random: { seed: 2, ticks: 600 }, every: 100 })).hashes).toEqual(runA.hashes);

  const bad: any = await client.callTool({ name: "kiln_debug_watch", arguments: { session: "s", expr: "Rock < 1" } });
  expect(bad.isError).toBe(true);
  expect(bad.content[0].text).toContain("Rock.x Rock.y");
}, 30000);
