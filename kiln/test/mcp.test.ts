// Drives kiln/mcp/server.ts over stdio with the MCP SDK client, as Claude Code would.
import { test, expect, beforeAll, afterAll } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = new URL("../", import.meta.url).pathname;
const cubes = root + "examples/cubes.kiln", asteroids = root + "examples/asteroids/asteroids.kiln";
const client = new Client({ name: "kiln-test", version: "0" });

beforeAll(async () => { await client.connect(new StdioClientTransport({ command: "bun", args: ["run", root + "mcp/server.ts"], cwd: root })); });
afterAll(async () => { await client.close(); });

async function call(name: string, args: object = {}) {
  const r: any = await client.callTool({ name, arguments: args });
  const body = JSON.parse(r.content[0].text);
  if (r.isError) throw new Error(`${name}: ${r.content[0].text}`);
  return body;
}

test("lists the tools", async () => {
  const { tools } = await client.listTools();
  expect(tools.map(t => t.name).filter(n => !n.startsWith("kiln_debug_")).sort()).toEqual(["kiln_build", "kiln_check", "kiln_critic", "kiln_load", "kiln_play", "kiln_prove", "kiln_reload", "kiln_replay", "kiln_restore",
    "kiln_sessions", "kiln_snapshot", "kiln_state", "kiln_step", "kiln_swarm", "kiln_test", "kiln_ui"]);
});

test("check, build and test cubes", async () => {
  expect(await call("kiln_check", { path: cubes })).toMatchObject({ ok: true, errors: [] });
  const b = await call("kiln_build", { path: cubes });
  expect(b.memory.columns[1]).toBe("Pos.y");
  expect(b.exports.tick).toEqual(["n", "Time.dt"]);
  const t = await call("kiln_test", { path: cubes });
  expect(t.failed).toBe(0);
  expect(t.passed).toBeGreaterThan(5);
  const f = (await import("node:os")).tmpdir() + "/kiln-mcp-bad.kiln";
  await Bun.write(f, ": bad ( -- f32 ) 1 ;");
  const bad = await call("kiln_check", { path: f });
  expect(bad.ok).toBe(false);
  expect(bad.errors[0].error).toBe("K101 stack-mismatch");
});

test("cubes: step, read, find Burst in the UI, click it, snapshot/restore", async () => {
  const l = await call("kiln_load", { path: cubes, session: "c", entities: 200, seed: 1234 });
  expect(l.init).toBe("cubes");
  expect(l.inputs).toContain("ui-point:point");

  const s = await call("kiln_step", { session: "c", ticks: 60, query: { columns: ["Pos.y"], indices: [0, 1, 2] } });
  expect(s.tick).toBe(60);
  expect(s.state.values["Pos.y"]).toHaveLength(3);
  expect(s.nonFinite).toBeUndefined();

  const ui = await call("kiln_ui", { session: "c" });
  const burst = ui.boxes.find((b: any) => b.role === "button" && b.text === "Burst");
  expect(burst).toBeDefined();
  expect(ui.boxes.find((b: any) => b.role === "label" && b.text === "Cubes")).toBeDefined();

  // settle: let some cubes fall below the burst speed, then click over two ticks: move the pointer, then press
  await call("kiln_step", { session: "c", ticks: 30 });
  const before = (await call("kiln_state", { session: "c", columns: ["Vel.y"], range: [0, 200] })).values["Vel.y"];
  const click = await call("kiln_step", { session: "c", inputs: [{ ui_point: burst.center }, { ui_click: true }], query: { columns: ["Vel.y"], range: [0, 200] } });
  const after = click.state.values["Vel.y"];
  expect(before.some((v: number) => v < 20)).toBe(true);
  expect(after.every((v: number) => v > 20)).toBe(true); // BURST is 22, applied after this tick's gravity step
  expect((await call("kiln_ui", { session: "c" })).boxes.find((b: any) => b.text === "Burst").hovered).toBe(true);

  const snap = await call("kiln_snapshot", { session: "c" });
  const a = await call("kiln_step", { session: "c", ticks: 45, inputs: [{ wind: 0.7, brake: true }] });
  const r = await call("kiln_restore", { session: "c", id: snap.id });
  expect(r.hash).toBe(snap.hash);
  const b = await call("kiln_step", { session: "c", ticks: 45, inputs: [{ wind: 0.7, brake: true }] });
  expect(b.hash).toBe(a.hash);
  expect(b.hash).not.toBe(snap.hash);
});

test("replay: the same records give the same hash stream", async () => {
  const recs = Array.from({ length: 20 }, (_, i) => ({ wind: Math.sin(i), burst: i === 5 }));
  const runs = [];
  for (const k of [0, 1]) {
    await call("kiln_load", { path: cubes, session: `r${k}`, entities: 50 });
    runs.push(await call("kiln_replay", { session: `r${k}`, records: recs, every: 5 }));
  }
  expect(runs[0].hashes).toHaveLength(4);
  expect(runs[0].hashes).toEqual(runs[1].hashes);
});

test("asteroids: reset as init, play input by name", async () => {
  const l = await call("kiln_load", { path: asteroids, session: "a", entities: 32, seed: 42 });
  expect(l.init).toBe("reset");
  expect(l.per_tick).toEqual(["tick", "draw"]);
  // reset spawns the Game entity in slot 0 and the ship in slot 1; Ship.tag 0 is the Flying variant
  const s = await call("kiln_step", { session: "a", inputs: [{ thrust: true, turn: 0.5 }], ticks: 30, query: { columns: ["Pos", "Ship.tag"], indices: [1] } });
  expect(s.state.values["Ship.tag"]).toEqual([0]);
  expect(s.state.values["Pos.y"][0]).not.toBe(90); // the ship moved
  const bad: any = await client.callTool({ name: "kiln_step", arguments: { session: "a", inputs: [{ jump: true }] } });
  expect(bad.isError).toBe(true);
  expect(bad.content[0].text).toContain("thrust:held");
});

test("swarm wraps runner/swarm.ts on cubes", async () => {
  const r = await call("kiln_swarm", { path: cubes, seeds: 2, ticks: 60, entities: 200 });
  expect(r).toMatchObject({ instances: 4, failedSeeds: 0, nondeterministicSeeds: 0 });
  const a: any = await client.callTool({ name: "kiln_swarm", arguments: { path: asteroids } });
  expect(a.content[0].text).toContain("kiln_critic");
}, 30000);

test("critic: no findings for normal input on cubes and asteroids", async () => {
  const c = await call("kiln_critic", { path: cubes, seeds: 2, ticks: 300, entities: 100 });
  expect(c.findings).toEqual([]);
  const a = await call("kiln_critic", { path: asteroids, seeds: 2, ticks: 300, entities: 32 });
  expect(a.findings).toEqual([]);
}, 30000);

test("critic: finds non-finite values and a frozen state in broken games", async () => {
  const dir = (await import("node:os")).tmpdir();
  const game = (body: string) => `
component X f32
input Pad { go:axis }
system step ( x:X -- X ) +Pad  ${body} ;
: tick ( World -- World ) +Pad [ step ] each ;
export tick
`;
  const run = async (name: string, body: string) => {
    await Bun.write(`${dir}/${name}.kiln`, game(body));
    return (await call("kiln_critic", { path: `${dir}/${name}.kiln`, seeds: 1, ticks: 200, entities: 4 })).findings;
  };
  // divides by zero once the stick moves
  const blown = await run("kiln-mcp-blown", "Pad.go fabs 0.001 f> [ 1.0 0.0 f/ X ] [ x ] if");
  expect(blown.map((f: any) => f.kind)).toEqual(["non-finite"]);
  expect(blown[0].kiln_play).toMatchObject({ random: 1, ticks: blown[0].tick });
  expect(blown[0].replay).toBe(`kiln play ${dir}/kiln-mcp-blown.kiln --random 1 --ticks ${blown[0].tick} --from ${blown[0].tick - 10} --entities 4`);
  // the replay shows it: kiln_play with the finding's arguments ends on the non-finite value
  const shown = await call("kiln_play", blown[0].kiln_play);
  expect(shown.timeline).toContain("NONFINITE X[");
  // ignores its input: nothing ever changes while the stick moves
  const stuck = await run("kiln-mcp-stuck", "x Pad.go 0.0 f* f+ X");
  expect(stuck.map((f: any) => f.kind)).toEqual(["frozen-state"]);
  // keeps its state in a resource, not a column: that is not frozen
  await Bun.write(`${dir}/kiln-mcp-res.kiln`, `
component X f32
resource Acc f32
input Pad { go:axis }
: tick ( World -- World ) +Pad +Acc  Acc.get Pad.go f+ Acc.set ;
export tick
`);
  expect((await call("kiln_critic", { path: `${dir}/kiln-mcp-res.kiln`, seeds: 1, ticks: 200, entities: 4 })).findings).toEqual([]);
});

// scenes.kiln sets const MAX-ENTITIES 16: columns are 16 entries apart, not 262,144 (the MCP once assumed MAX)
test("scenes: kiln_state reads the columns of a const MAX-ENTITIES 16 program", async () => {
  const scenes = root + "examples/scenes/scenes.kiln";
  await expect(call("kiln_load", { path: scenes, session: "sc", entities: 17 })).rejects.toThrow("entities must be 0..16");
  const l = await call("kiln_load", { path: scenes, session: "sc", entities: 1 });
  expect(l.entities).toBe(1);
  await call("kiln_step", { session: "sc", inputs: [{ start: true }], ticks: 11 }); // Title, then 10 Play ticks
  const s = await call("kiln_state", { session: "sc", columns: ["Rock", "Game"], indices: [0] });
  expect(s.values["Game.timer"]).toEqual([10]);
  expect(s.values["Rock.y"][0]).toBeCloseTo(10 - 5 * 10 / 60, 4); // TOP - FALL * dt per Play tick
  const c = await call("kiln_critic", { path: scenes, seeds: 1, ticks: 60 });
  expect(c.entities).toBe(16);
});

// modules (src/modules.ts): kiln_check and kiln_load resolve imports; editing an imported file invalidates the load cache
test("multi-file programs: check, load, and reload after an imported file changes", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const dir = mkdtempSync(root + "build-mcp-mod-");
  try {
    writeFileSync(dir + "/lib.kiln", ": speed ( -- f32 )  1.0 ;\n");
    writeFileSync(dir + "/bad.kiln", ": speed ( -- f32 )  1 ;\n");
    writeFileSync(dir + "/game.kiln", 'use "lib.kiln"\nuse std.random\ncomponent X f32\nlayer Host  Rng 3u seeded ;\nsystem move ( x:X -- X )  x speed f+ X ;\n: tick ( World -- World )  [ move ] each ;\nexport tick\n');
    expect(await call("kiln_check", { path: dir + "/game.kiln" })).toMatchObject({ ok: true, errors: [] });
    writeFileSync(dir + "/broken.kiln", 'use "bad.kiln"\n: f ( -- f32 )  speed ;\n');
    const bad = await call("kiln_check", { path: dir + "/broken.kiln" });
    expect(bad.ok).toBe(false);
    expect(bad.errors[0]).toMatchObject({ error: "K101 stack-mismatch", at: { line: 1 } });
    expect(bad.errors[0].file.endsWith("/bad.kiln")).toBe(true);
    const l = await call("kiln_load", { path: dir + "/game.kiln", session: "mod", entities: 1 });
    expect(l.columns).toEqual(["X"]);
    await call("kiln_step", { session: "mod", ticks: 2 });
    expect((await call("kiln_state", { session: "mod", columns: ["X"] })).values.X).toEqual([2]);
    await Bun.sleep(20);
    writeFileSync(dir + "/lib.kiln", ": speed ( -- f32 )  10.0 ;\n");
    await call("kiln_reload", { session: "mod" });
    await call("kiln_step", { session: "mod", ticks: 1 });
    expect((await call("kiln_state", { session: "mod", columns: ["X"] })).values.X).toEqual([12]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
// extern Physics: the server loads through src/host.ts + runtime/load.ts, which link Box3D over shared memory
test("physics: cubes-physics.kiln loads with Box3D, steps, snapshots and restores; the debugger opens it too", async () => {
  const physics = root + "examples/physics/cubes-physics.kiln";
  const l = await call("kiln_load", { path: physics, session: "p", entities: 64 });
  expect(l).toMatchObject({ entities: 64, init: "none", per_tick: ["tick", "draw"] });
  const s = await call("kiln_step", { session: "p", ticks: 30, inputs: [{ burst: true }], query: { columns: ["Body"], range: [0, 64] } });
  expect(s.tick).toBe(30);
  expect(s.state.values.Body.every((b: number) => b > 0)).toBe(true);   // make-body gave every cube a Box3D body
  expect(s.nonFinite).toBeUndefined();
  const snap = await call("kiln_snapshot", { session: "p" });
  expect(snap.bytes).toBeGreaterThan(100000);                          // Box3D's world rides along
  const a = await call("kiln_step", { session: "p", ticks: 60, inputs: [{ wind: 0.8 }] });
  await call("kiln_restore", { session: "p", id: snap.id });
  const b = await call("kiln_step", { session: "p", ticks: 60, inputs: [{ wind: 0.8 }] });
  expect(b.hash).toBe(a.hash);                                         // the restored world steps the same
  expect(b.hash).not.toBe(s.hash);

  const d = await call("kiln_debug_open", { path: physics, session: "pd", entities: 32 });
  expect(d.entities).toBe(32);
  const r1 = await call("kiln_debug_step", { session: "pd", inputs: Array.from({ length: 40 }, (_, t) => ({ burst: t === 5, wind: 0.3 })) });
  const back = await call("kiln_debug_rewind", { session: "pd", tick: 12 });
  const again = await call("kiln_debug_step", { session: "pd", ticks: 28 });
  expect(again).toMatchObject({ tick: 40, hash: r1.hash, replayed: 28 });
  expect(back.tick).toBe(12);
}, 60000);

test("kiln_prove: an invariant broken by a shortest input script, a refuted ensures", async () => {
  const f = (await import("node:os")).tmpdir() + "/kiln-mcp-prove.kiln";
  await Bun.write(f, `component Hp i32
input Pad { hit:pressed }
system fill ( -- Hp )  1 Hp ;
system hurt ( h:Hp -- Hp ) +Pad  h  Pad.hit-pressed? [ 1 i- ] when ;
system low? ( h:Hp -- bool )  h 0 i< ;
: reset ( World -- World )  [ fill ] each ;
: tick ( World -- World ) +Pad  [ hurt ] each ;
: neg ( x:i32 -- i32 )  ensures [ 0 i<= ]  0 x i- ;
export reset tick
invariant alive [ [ low? ] count 0 i= ]
`);
  const r = await call("kiln_prove", { path: f, modes: ["words", "explore"], depth: 4, entities: 1 });
  expect(r.failed).toBe(true);
  expect(r.lines.find((l: any) => l.invariant === "alive")).toMatchObject({ status: "fails", error: "K214 invariant-failed", depth: 2 });
  expect(r.lines.find((l: any) => l.word === "neg")).toMatchObject({ status: "counterexample", error: "K216 contract-refuted" });
  await Bun.write(f, ": trust ( -- i32 ) ensures [ 0 i>= ] admit -1 ;");
  const strict = await call("kiln_prove", { path: f, modes: ["words"], words: ["trust"], strict: true });
  expect(strict.failed).toBe(true);
  expect(strict.lines.find((l: any) => l.error === "K225 assume-used")).toMatchObject({ status: "fails", word: "trust" });
  expect(strict.lines.at(-1)).toMatchObject({ strict: true, failed: true, obligations: { proved: 0, conditional: 1 } });
}, 60000);
