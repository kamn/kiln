// Hot reload (src/reload.ts + src/migrate.ts): change a running game's source, keep its state.
import { test, expect } from "bun:test";
import { open, reload, type Session } from "../src/reload";
import { snapshot, restore, hash } from "../src/host";
import { summary } from "../src/migrate";

const root = new URL("../", import.meta.url).pathname;
const cubesSrc = await Bun.file(root + "examples/cubes.kiln").text();
const html = await Bun.file(root + "../docs/kiln-cubes.html").text();
const ref = new Function(`${html.slice(html.indexOf("// <emitter>"), html.indexOf("// </emitter>"))}; return { makeRng, spawn };`)();
const STEP = 1 / 60, N = 500, CAP = 4096;
const dir = root + "examples";

// views are taken from s.sim on every call: a reload replaces the instance and its memory
const views = (s: Session) => ({ f32: new Float32Array(s.sim.memory.buffer), u32: new Uint32Array(s.sim.memory.buffer) });
const column = (s: Session, name: string) => {
  const L = s.sim.layout, k = L.columns.indexOf(name);
  return Array.from(views(s).f32.subarray(k * L.max, k * L.max + N));
};

async function cubes(src = cubesSrc) {
  const s = await open(src, { dir, maxEntities: CAP });
  ref.spawn({ f32: views(s).f32, MAX: CAP }, 0, N, ref.makeRng(1234), 40);
  return s;
}
// one tick with a seeded Pad record: brake, burst, wind, drift (no pointer)
function step(s: Session, r: () => number) {
  const c = s.build.compiled.memory!, { f32, u32 } = views(s), at = c.input / 4, ui = c.ui!;
  u32[at] = r() < 0.2 ? 1 : 0; u32[at + 1] = r() < 0.02 ? 1 : 0; f32[at + 2] = r() * 2 - 1; f32[at + 3] = r() * 2 - 1; f32[at + 4] = -1; f32[at + 5] = -1;
  f32[ui.viewport / 4] = 960; f32[ui.viewport / 4 + 1] = 540;
  s.sim.exports.steer(N, STEP); s.sim.exports.tick(N, STEP);
}
const run = (s: Session, r: () => number, ticks: number) => Array.from({ length: ticks }, () => (step(s, r), hash(s.sim)));
const ok = (r: Awaited<ReturnType<typeof reload>>) => { if (!r.ok) throw new Error(JSON.stringify(r.errors)); return r.report; };
const COLS = ["Pos.x", "Pos.y", "Pos.z", "Vel.x", "Vel.y", "Vel.z", "Spin.angle", "Spin.rate", "Spin.axis.x", "Spin.axis.y", "Spin.axis.z", "Tint"];

test("changing a constant (G) keeps every column, and later ticks use the new value", async () => {
  const s = await cubes(), r = ref.makeRng(5);
  run(s, r, 30);
  const before = hash(s.sim), snap = snapshot(s.sim);
  const hot = cubesSrc.replace("const G 30.0", "const G 60.0");
  const report = ok(await reload(s, hot));
  console.log(JSON.stringify({ G: summary(report), report }));
  expect(report).toMatchObject({ kept: COLS, added: [], removed: [], converted: [], warnings: [], ui: "kept", n: N, identical: true });
  expect(hash(s.sim)).toBe(before);             // same layout: the state comes across bit for bit

  // continuing matches a fresh build of the new source restored from the same snapshot, not the old code
  const fresh = await cubes(hot), old = await cubes();
  restore(fresh.sim, snap); restore(old.sim, snap);
  const seed = 9, a = run(s, ref.makeRng(seed), 20), b = run(fresh, ref.makeRng(seed), 20), c = run(old, ref.makeRng(seed), 20);
  expect(a).toEqual(b);
  expect(a[19]).not.toBe(c[19]);
  // and directly: one tick with no input pulls Vel.y down by 60*dt for a cube in the air
  const k = column(s, "Pos.y").findIndex(y => y > 5), vy = column(s, "Vel.y")[k];
  const { u32, f32 } = views(s), at = s.build.compiled.memory!.input / 4;
  u32[at] = u32[at + 1] = 0; f32[at + 2] = f32[at + 3] = 0;
  s.sim.exports.tick(N, STEP);
  expect(column(s, "Vel.y")[k]).toBeCloseTo(vy - 60 * STEP, 4);
});

const withHeat = cubesSrc.replace("component Tint f32", "component Tint f32\ncomponent Heat f32");

test("adding a component column keeps the others and zeroes the new one", async () => {
  const s = await cubes(), r = ref.makeRng(6);
  run(s, r, 40);
  const before = Object.fromEntries(COLS.map(c => [c, column(s, c)]));
  const report = ok(await reload(s, withHeat));
  console.log(JSON.stringify({ add: summary(report) }));
  expect(report).toMatchObject({ kept: COLS, added: ["Heat"], removed: [], converted: [], warnings: [], identical: false });
  expect(s.sim.layout.columns).toEqual([...COLS, "Heat"]);
  for (const c of COLS) expect(column(s, c)).toEqual(before[c]);
  expect(column(s, "Heat").every(v => v === 0)).toBe(true);
  run(s, r, 10); // and it keeps running
  expect(column(s, "Pos.y").every(Number.isFinite)).toBe(true);
});

test("removing a component column drops it and keeps the rest", async () => {
  const s = await cubes(withHeat), r = ref.makeRng(7);
  run(s, r, 40);
  const before = Object.fromEntries(COLS.map(c => [c, column(s, c)]));
  const report = ok(await reload(s, cubesSrc));
  expect(report).toMatchObject({ kept: COLS, added: [], removed: ["Heat"], converted: [], warnings: [] });
  for (const c of COLS) expect(column(s, c)).toEqual(before[c]);
  // the result equals a plain cubes build in the same state
  const plain = await cubes();
  restore(plain.sim, snapshot(s.sim));
  expect(run(s, ref.makeRng(1), 10)).toEqual(run(plain, ref.makeRng(1), 10));
});

test("a compile error leaves the old instance running untouched", async () => {
  const s = await cubes(), r = ref.makeRng(8);
  run(s, r, 10);
  const sim = s.sim, h = hash(s.sim);
  const res = await reload(s, cubesSrc.replace("p.y  vy Time.dt f* f+", "p.y  vy Time.dt f* i+"));
  expect(res.ok).toBe(false);
  if (res.ok) return;
  console.log(JSON.stringify({ compileError: res.errors[0] }));
  expect(res.errors[0].error).toMatch(/^K1/);
  expect(s.sim).toBe(sim);
  expect(s.source).toBe(cubesSrc);
  expect(hash(s.sim)).toBe(h);
  run(s, r, 10);
  expect(hash(s.sim)).not.toBe(h);
});

test("reloading identical source is a no-op: same hash, same hash stream as not reloading", async () => {
  const a = await cubes(), b = await cubes();
  run(a, ref.makeRng(3), 50); run(b, ref.makeRng(3), 50);
  expect(hash(a.sim)).toBe(hash(b.sim));
  const report = ok(await reload(a, cubesSrc));
  expect(report).toMatchObject({ identical: true, kept: COLS, ui: "kept" });
  expect(hash(a.sim)).toBe(hash(b.sim));
  expect(snapshot(a.sim)).toEqual(snapshot(b.sim));
  expect(run(a, ref.makeRng(4), 120)).toEqual(run(b, ref.makeRng(4), 120));
});

// ---- scenes ----
const scenesSrc = await Bun.file(root + "examples/scenes/scenes.kiln").text();
async function scenes(src = scenesSrc) {
  const s = await open(src, { dir: root + "examples/scenes" });
  return s;
}
function tickScene(s: Session, o: { start?: boolean; steer?: number } = {}) {
  const c = s.build.compiled.memory!, { f32, u32 } = views(s), at = c.input / 4, ui = c.ui!;
  u32[at + 1] = o.start ? 1 : 0; f32[at + 2] = o.steer ?? 0; f32[at + 3] = -1; f32[at + 4] = -1;
  f32[ui.viewport / 4] = 800; f32[ui.viewport / 4 + 1] = 600;
  s.sim.exports.tick(1); s.sim.exports.draw(1);
}
const slot = (s: Session, name: string) => new Int32Array(s.sim.memory.buffer)[s.sim.layout.state.at / 4 + s.sim.layout.state.slots.indexOf(name)];
const sceneName = (s: Session) => s.build.meta.scenes[slot(s, "scene:i32")];

test("scenes: the current scene survives a reload, mapped by name", async () => {
  const s = await scenes();
  tickScene(s); tickScene(s, { start: true });
  for (let t = 0; t < 30; t++) tickScene(s, { steer: 1 });
  expect(sceneName(s)).toBe("Play");
  const seed = slot(s, "seeded@Game.s:i32"), score = column(s, "Game.score")[0];

  // a gameplay tweak: same layout, same scene, same Rng state
  let report = ok(await reload(s, scenesSrc.replace("const SPEED 6.0", "const SPEED 8.0")));
  expect(report).toMatchObject({ scene: { from: "Play", to: "Play" }, warnings: [], identical: true });
  expect(sceneName(s)).toBe("Play");
  expect(slot(s, "seeded@Game.s:i32")).toBe(seed);

  // a new scene declared before Play: Play's index moves from 1 to 2, the slot follows the name
  const paused = scenesSrc.replace("scene Play ", "scene Paused  tick ended ;\nscene Play ");
  report = ok(await reload(s, paused));
  console.log(JSON.stringify({ scenes: summary(report), scene: report.scene, slots: report.slots }));
  expect(report).toMatchObject({ scene: { from: "Play", to: "Play" }, kept: s.sim.layout.columns, warnings: [] });
  expect(slot(s, "scene:i32")).toBe(2);
  expect(sceneName(s)).toBe("Play");
  expect(column(s, "Game.score")[0]).toBe(score);
  for (let t = 0; t < 30; t++) tickScene(s, { steer: -1 });
  expect(sceneName(s)).toBe("Play");
  expect(column(s, "Game.timer")[0]).toBeGreaterThan(0);
});

test("scenes: a scene that no longer exists falls back to the first scene, with a warning", async () => {
  const s = await scenes();
  tickScene(s); tickScene(s);
  expect(sceneName(s)).toBe("Title");
  const report = ok(await reload(s, scenesSrc.replace(/\bTitle\b/g, "Menu")));
  expect(report.scene).toEqual({ from: "Title", to: "Menu" });
  expect(report.warnings).toEqual(["scene Title no longer exists; falling back to the first scene, Menu"]);
  expect(sceneName(s)).toBe("Menu");
  tickScene(s, { start: true });
  expect(sceneName(s)).toBe("Play");
});

// ---- type changes ----
test("a changed column type converts when exact, else zeroes and reports; enum tags map by variant name", async () => {
  const src = (mode: string, v: string, w: string) => `
enum Mode { ${mode} }
component M Mode
component V ${v}
component W ${w}
: tick ( World -- World ) ;
export tick`;
  const s = await open(src("A | B", "f32", "f32"), { maxEntities: 16 });
  const L = s.sim.layout, f32 = new Float32Array(s.sim.memory.buffer), u32 = new Uint32Array(s.sim.memory.buffer);
  const col = (name: string) => L.columns.indexOf(name) * L.max;
  for (let i = 0; i < 4; i++) { u32[col("M.tag") + i] = i % 2; f32[col("V") + i] = i * 3; f32[col("W") + i] = i + 0.5; }
  s.sim.exports.tick(4);
  const report = ok(await reload(s, src("Z | A | B", "i32", "i32")));
  console.log(JSON.stringify({ converted: report.converted, warnings: report.warnings }));
  expect(report.converted).toEqual([
    { name: "M.tag", from: "enum:A|B", to: "enum:Z|A|B", lossless: true },
    { name: "V", from: "f32", to: "i32", lossless: true },
    { name: "W", from: "f32", to: "i32", lossless: false, detail: "entity 0 holds 0.5, which is not exact as i32" },
  ]);
  expect(report.warnings).toHaveLength(1);
  const L2 = s.sim.layout, i32 = new Int32Array(s.sim.memory.buffer), at = (c: string) => L2.columns.indexOf(c) * L2.max;
  expect(Array.from(i32.subarray(at("M.tag"), at("M.tag") + 4))).toEqual([1, 2, 1, 2]);
  expect(Array.from(i32.subarray(at("V"), at("V") + 4))).toEqual([0, 3, 6, 9]);
  expect(Array.from(i32.subarray(at("W"), at("W") + 4))).toEqual([0, 0, 0, 0]);
  // an enum losing a variant that is in use cannot convert
  const r2 = ok(await reload(s, src("Z | A", "i32", "i32")));
  expect(r2.converted[0]).toMatchObject({ name: "M.tag", lossless: false, detail: "entity 1 holds B, which enum:Z|A no longer has" });
});

// ---- the MCP tool, over stdio as an agent would call it ----
test("kiln_reload: re-reads the session's file, keeps state, survives a compile error", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const client = new Client({ name: "kiln-reload-test", version: "0" });
  await client.connect(new StdioClientTransport({ command: "bun", args: ["run", root + "mcp/server.ts"], cwd: root }));
  const call = async (name: string, args: object) => {
    const r: any = await client.callTool({ name, arguments: args });
    return { isError: !!r.isError, ...JSON.parse(r.content[0].text) };
  };
  try {
    const file = `${(await import("node:os")).tmpdir()}/kiln-reload-${process.pid}.kiln`;
    await Bun.write(file, cubesSrc);
    await call("kiln_load", { path: file, session: "hot", entities: 200, seed: 1234 });
    const before = await call("kiln_step", { session: "hot", ticks: 30 });
    await Bun.sleep(5); // a new mtime
    await Bun.write(file, withHeat.replace("const G 30.0", "const G 60.0"));
    const r = await call("kiln_reload", { session: "hot" });
    console.log(JSON.stringify({ kiln_reload: { summary: r.summary, tick: r.tick, hash: r.hash } }));
    expect(r).toMatchObject({ isError: false, tick: 30, summary: "kept 12 columns, +1 added", report: { added: ["Heat"], n: 200 } });
    expect((await call("kiln_state", { session: "hot", columns: ["Heat"], range: [0, 3] })).values.Heat).toEqual([0, 0, 0]);
    await Bun.sleep(5);
    await Bun.write(file, cubesSrc.replace("component Pos  v3", "component Pos  v9"));
    const bad = await call("kiln_reload", { session: "hot" });
    expect(bad).toMatchObject({ isError: true, error: "compile errors" });
    expect(bad.errors[0].error).toMatch(/^K1/);
    const after = await call("kiln_step", { session: "hot", ticks: 1 });
    expect(after.tick).toBe(31); // still running the reloaded code
    expect(before.hash).not.toBe(after.hash);
  } finally { await client.close(); }
});
