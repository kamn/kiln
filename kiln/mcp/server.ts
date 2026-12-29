// Kiln MCP server: lets an agent check, build, test, run, inspect and playtest Kiln games headlessly.
// stdio transport, one wasm instance per named session, no browser and no HTTP.
//
//   bun run mcp/server.ts            (or: bun run mcp)
//
// Everything game-specific comes from compile() metadata plus parse() of the same source:
// column names and their f32/i32 kinds, the input record layout, export parameters, the UI tables.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { dirname, resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { mkdirSync } from "node:fs";
import { compile, MAX, type Compiled } from "../src/compile";
import { type Program } from "../src/parse";
import { program } from "../src/modules";
import { statSync } from "node:fs";
import { runTests } from "../src/cli";
import { runScenarios, seen, unexercised } from "../src/scenario";
import { critic as sharedCritic, replayLine } from "../src/critic";
import { playCommand } from "../src/play";
import { rng } from "../runner/cubes";
import { reloadTools } from "./reload-tools";
import { load as loadSim } from "../src/host";
import { debugTools } from "./debug-tools";
import { meta, type Meta, type Kind } from "../runtime/meta";
import { Session as Core, resolve as sticky, randomInput as randomRec, isCubes, type Opts, type Rec } from "../runtime/session";
import { hex } from "../runtime/hash";
import { readUi } from "../runtime/ui-a11y";

const KILN = resolve(import.meta.dir, "..");

// ---------------------------------------------------------------- program metadata (runtime/meta.ts)

type Prog = { path: string; c: Compiled; prog: Program; meta: Meta; columns: string[]; kinds: Kind[]; inputs: Meta["inputs"]; exports: Meta["exports"] };

const cache = new Map<string, { mtime: string; p: Prog }>();
// the cache key covers every imported file too, so an edit to a module invalidates the entry
const stamp = (abs: string, files: string[] = []) => [abs, ...files].map(f => { try { return statSync(f).mtimeMs; } catch { return -1; } }).join(",");
async function load(path: string): Promise<Prog> {
  const abs = resolve(path), file = Bun.file(abs);
  if (!(await file.exists())) throw new Error(`no such file: ${abs}`);
  const hit = cache.get(abs);
  if (hit && hit.mtime === stamp(abs, hit.p.c.files)) return hit.p;
  const src = await file.text(), c = compile(src, { dir: dirname(abs) });
  if (c.errors.length) throw Object.assign(new Error("compile errors"), { errors: c.errors });
  const prog = program(src, dirname(abs)), m = meta(prog, c); // linked: imported components and inputs included
  const p: Prog = { path: abs, c, prog, meta: m, columns: m.columns, kinds: m.kinds, inputs: m.inputs, exports: m.exports };
  cache.set(abs, { mtime: stamp(abs, c.files), p });
  return p;
}

// ---------------------------------------------------------------- sessions


// runtime/session.ts plus what the tools add: sticky input, named snapshots, column queries, the UI tree.
// Loaded through src/host.ts, so programs with extern Physics ports get Box3D linked.
class Session extends Core {
  pad: Rec = {}; // the last whole record: held/axis/point values stay
  snaps = new Map<string, { bytes: Uint8Array; tick: number; pad: Rec }>();

  constructor(public p: Prog, sim: Awaited<ReturnType<typeof loadSim>>, o: Opts) { super(sim, p.meta, o); }
  static async create(p: Prog, o: Opts) { return new Session(p, await loadSim(p.c.bytes!), o); }

  // one tick: held/axis/point are sticky, pressed/released last one tick
  stepOne(rec: Rec = {}) { this.pad = sticky(this.actions.values(), this.pad, rec, k => this.action(k)); this.step(this.pad); }

  // columns 0..n of every column: the hash the tools report (the UI frame counter in a snapshot changes every tick)
  hashHex() { return hex(this.columnsHash()); }

  // columns by exact name or by prefix ("Pos" -> Pos.x Pos.y Pos.z); entities by range [a, b) or indices
  read(cols: string[], range?: [number, number], indices?: number[]) {
    const ids = indices ?? (() => { const [a, b] = range ?? [0, Math.min(this.n, 8)]; return Array.from({ length: Math.max(0, Math.min(b, this.cap) - a) }, (_, i) => a + i); })();
    const out: Record<string, number[]> = {};
    for (const want of cols) {
      const hits = this.p.columns.map((c, k) => [c, k] as const).filter(([c]) => c === want || c.startsWith(want + "."));
      if (!hits.length) throw new Error(`unknown column ${want}; columns: ${this.p.columns.join(" ")}`);
      for (const [c, k] of hits) out[c] = ids.map(i => this.p.kinds[k] === "f32" ? +this.sim.f32[k * this.cap + i].toPrecision(7) : this.sim.i32[k * this.cap + i]);
    }
    return { entities: indices ? ids : [ids[0] ?? 0, (ids.at(-1) ?? -1) + 1], values: out };
  }

  // the box tree via runtime/ui-a11y.ts (offsets from compile().memory.ui): role, text, bar value, focus
  ui() {
    const L = this.p.c.memory!.ui;
    if (!L) return null;
    const r = (v: number) => Math.round(v * 100) / 100;
    return readUi(this.sim.memory.buffer, L).map(b => ({ i: b.i, role: b.kind, ...(b.style !== b.kind && { style: b.style }), ...(b.text !== undefined && { text: b.text }),
      ...(b.value !== undefined && { value: r(b.value) }), parent: b.parent, id: b.id, rect: b.rect.map(r), center: [r(b.rect[0] + b.rect[2] / 2), r(b.rect[1] + b.rect[3] / 2)],
      ...(b.kind === "button" && { hovered: b.hovered, focused: b.focused, ...(b.disabled && { disabled: true }) }) }));
  }

  // src/snapshot.ts: state block (n, scene, handler state), UI boxes, lifecycle, columns 0..n, Box3D's world
  snap() {
    const id = `s${this.snaps.size + 1}`;
    this.snaps.set(id, { bytes: this.snapshot(), tick: this.tick, pad: structuredClone(this.pad) });
    return id;
  }
  back(id: string) {
    const s = this.snaps.get(id);
    if (!s) throw new Error(`no snapshot ${id}; have: ${[...this.snaps.keys()].join(" ") || "(none)"}`);
    this.restore(s.bytes); this.tick = s.tick; this.pad = structuredClone(s.pad);
  }
}

// a seeded random input record for every action the program declares (critic and replay)
const randomStream = (s: Session, seed: number) => { const r = rng(seed ^ 0x9e3779b9); return () => randomRec(s.actions.values(), r, s.viewport); };

const sessions = new Map<string, Session>();
const session = (name: string) => {
  const s = sessions.get(name);
  if (!s) throw new Error(`no session "${name}"; call kiln_load first. Open sessions: ${[...sessions.keys()].join(" ") || "(none)"}`);
  return s;
};

// ---------------------------------------------------------------- critic (src/critic.ts, shared with kiln grade and kiln critic)

async function critic(path: string, seeds: number, ticks: number, o: Pick<Opts, "entities" | "per_tick"> & { init?: string; window?: number; every?: number }) {
  const p = await load(path), g = { bytes: p.c.bytes!, meta: p.meta, c: p.c }, entities = o.entities ?? Math.min(100, p.c.memory!.max);
  // no reset on the cubes layout: the runner's cube spawn, as kiln_load does
  const init = o.init === "cubes" || (!o.init && !p.exports.reset && isCubes(p.columns)) ? { spawn: "cubes" as const, seed: 1 } : o.init;
  const r = await sharedCritic(g, { seeds, ticks, window: o.window, every: o.every, entities, init, per_tick: o.per_tick });
  const play = (f: { seed: number; tick: number }) => ({ path: p.path, random: f.seed, ticks: f.tick, from: Math.max(0, f.tick - 10), entities });
  return { path: p.path, seeds, ticks, entities, checks: ["non-finite", `frozen-state (${r.window} ticks)`, "nondeterminism (each seed run twice)"],
    findings: r.findings.slice(0, 20).map(f => ({ ...f, replay: replayLine(path, f, entities), kiln_play: play(f) })), findingCount: r.findings.length };
}

// ---------------------------------------------------------------- swarm (runner/swarm.ts, cubes layout only)

async function swarm(path: string, seeds: number, ticks: number, wild: boolean, n: number) {
  const p = await load(path);
  if (!isCubes(p.columns) || p.c.memory!.input !== MAX * 4 * (12 + 8)) throw new Error("kiln_swarm wraps runner/swarm.ts, whose spawn and properties assume the cubes layout (12 columns, 32-byte draw records). Use kiln_critic for other games.");
  const dir = join(tmpdir(), "kiln-mcp"); mkdirSync(dir, { recursive: true });
  // the swarm checks the program's own contracts, so it needs a debug build (src/contracts.ts)
  const debug = compile(await Bun.file(p.path).text(), { dir: dirname(p.path), contracts: true });
  if (debug.errors.length) throw Object.assign(new Error("compile errors"), { errors: debug.errors });
  const wasm = join(dir, `${Bun.hash(debug.bytes!).toString(16)}.wasm`);
  await Bun.write(wasm, debug.bytes!);
  const args = ["run", "runner/swarm.ts", "--seeds", String(seeds), "--ticks", String(ticks), "--n", String(n), "--wasm", wasm, ...(wild ? ["--wild"] : [])];
  const proc = Bun.spawn(["bun", ...args], { cwd: KILN, stdout: "pipe", stderr: "pipe" });
  const [out, err] = [await new Response(proc.stdout).text(), await new Response(proc.stderr).text()];
  await proc.exited;
  try { return { command: `cd ${KILN} && bun ${args.join(" ")}`, ...JSON.parse(out) }; }
  catch { throw new Error(`swarm failed (exit ${proc.exitCode}): ${err || out}`); }
}

// ---------------------------------------------------------------- MCP

const server = new McpServer({ name: "kiln", version: "0.1.0" });
const ok = (x: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(x) }] });
const fail = (e: any) => ({ isError: true, content: [{ type: "text" as const, text: JSON.stringify(e?.errors ? { error: "compile errors", errors: e.errors } : { error: String(e?.message ?? e) }) }] });
function tool<S extends z.ZodRawShape>(name: string, description: string, shape: S, fn: (a: z.infer<z.ZodObject<S>>) => unknown) {
  server.registerTool(name, { description, inputSchema: shape }, (async (a: any) => { try { return ok(await fn(a)); } catch (e) { return fail(e); } }) as any);
}

const path = z.string().describe("path to a .kiln file (absolute, or relative to the server's working directory)");
const sname = z.string().default("main").describe("session name");
const input = z.record(z.string(), z.any()).describe('one input record, keyed by action name: { wind: 0.5, burst: true, ui_point: [x, y], ui_click: true }');
const query = z.object({ columns: z.array(z.string()), range: z.tuple([z.number().int(), z.number().int()]).optional(), indices: z.array(z.number().int()).optional() });
const loadOpts = {
  entities: z.number().int().optional().describe("entity count n passed to every export (default 100, or the capacity if smaller)"),
  seed: z.number().int().optional().describe("seed for init: the cubes spawn, or the i32 arg ports of reset (e.g. Boot.seed). Default 1"),
  init: z.string().optional().describe('"reset" (any export name, called once), "cubes" (runner JS spawn) or "none". Default: reset if exported, else cubes for the cubes layout, else none'),
  per_tick: z.array(z.string()).optional().describe("exports called each tick, in order. Default: steer first, then the other exports"),
  viewport: z.tuple([z.number(), z.number()]).optional().describe("UI viewport in CSS px (default [960, 540])"),
  dt: z.number().optional().describe("value for f32 arg ports such as Time.dt (default 1/60)"),
};

tool("kiln_check", "Type-check a Kiln file. Returns compile errors as JSON (code, word, at, stack, fix).", { path }, async ({ path }) => {
  const c = compile(await Bun.file(resolve(path)).text(), { dir: dirname(resolve(path)) });
  return { ok: !c.errors.length, errors: c.errors, tests: c.tests.length };
});

tool("kiln_build", "Compile a Kiln file to wasm. Returns size, memory layout (columns, draw, input, UI offsets), exports with parameters, input actions. Writes the wasm if out is given.",
  { path, out: z.string().optional() }, async ({ path, out }) => {
    const p = await load(path);
    if (out) { mkdirSync(dirname(resolve(out)), { recursive: true }); await Bun.write(resolve(out), p.c.bytes!); }
    return { ok: true, bytes: p.c.bytes!.length, ...(out && { out: resolve(out) }), memory: p.c.memory, kinds: p.kinds,
      exports: Object.fromEntries(Object.entries(p.exports).map(([k, v]) => [k, ["n", ...v.args.map(a => a.port)]])),
      inputs: p.inputs.map(i => ({ name: i.name, at: i.base, actions: i.actions.map(a => `${a.name}:${a.kind}`) })) };
  });

tool("kiln_test", "Run the Kiln test blocks of a file, then its scenario files (<stem>.<name>.scenario.json: scripted play, skill/testing.md). unexercised (K218, a warning): actions no scenario pressed, exports never run, events never emitted, buttons never accepted.", { path }, async ({ path }) => {
  const c = compile(await Bun.file(resolve(path)).text(), { tests: true, dir: dirname(resolve(path)) });
  if (c.errors.length) throw Object.assign(new Error("compile errors"), { errors: c.errors });
  const s = seen(), rs: { test?: string; scenario?: string; status: string }[] = [...await runTests(c), ...await runScenarios(resolve(path), { c, seen: s })], failed = rs.filter(r => r.status === "fail");
  const gaps = await unexercised(resolve(path), c, s); // K218: what no scenario played (a warning)
  return { passed: rs.length - failed.length, failed: failed.length, failures: failed, tests: rs.map(r => r.test ?? `scenario:${r.scenario}`), ...(gaps && { unexercised: gaps }) };
});

tool("kiln_load", "Compile a Kiln file and start a headless session (one wasm instance). Optionally spawn entities. Replaces a session of the same name.",
  { path, session: sname, ...loadOpts }, async ({ path, session: name, ...o }) => {
    const s = await Session.create(await load(path), o);
    sessions.set(name, s);
    return { session: name, entities: s.n, tick: 0, hash: s.hashHex(), init: s.init, per_tick: s.perTick, columns: s.p.columns,
      inputs: [...s.actions.values()].map(a => `${a.name}:${a.kind}`), ui: !!s.p.c.memory!.ui, viewport: s.viewport };
  });

tool("kiln_step", "Advance a session. inputs[i] is the record for tick i; held/axis/point values stay until changed, pressed/released last one tick. ticks defaults to inputs.length (min 1). Returns tick, state hash, queried columns and non-finite values.",
  { session: sname, inputs: z.array(input).default([]), ticks: z.number().int().min(0).optional(), query: query.optional() },
  ({ session: name, inputs, ticks, query }) => {
    const s = session(name), T = ticks ?? Math.max(1, inputs.length);
    for (let t = 0; t < T; t++) s.stepOne(inputs[t]);
    const nf = s.nonFinite();
    return { tick: s.tick, hash: s.hashHex(), ...(query && { state: s.read(query.columns, query.range, query.indices) }), ...(nf.count && { nonFinite: nf }) };
  });

tool("kiln_state", "Read columns of a session by name or prefix (\"Pos\" = Pos.x Pos.y Pos.z). Entities by range [a, b) (default first 8) or indices.",
  { session: sname, columns: z.array(z.string()).optional().describe("default: all columns"), range: z.tuple([z.number().int(), z.number().int()]).optional(), indices: z.array(z.number().int()).optional() },
  ({ session: name, columns, range, indices }) => {
    const s = session(name);
    return { tick: s.tick, hash: s.hashHex(), ...s.read(columns ?? s.p.columns, range, indices) };
  });

tool("kiln_ui", "The UI box tree laid out on the last tick: role (vbox hbox panel grid margin center label number button bar), style (a theme variation), text, value (bars, 0..1), parent, rect [x y w h] in CSS px, center, hovered/focused/disabled (buttons), and focus (index of the focused box). Click a button with kiln_step inputs [{ ui_point: center }, { ui_click: true }]; move focus with ui_down etc. and fire it with ui_accept.",
  { session: sname }, ({ session: name }) => {
    const s = session(name), boxes = s.ui();
    if (!boxes) return { tick: s.tick, boxes: [], note: "this program declares no ui words" };
    return { tick: s.tick, viewport: s.viewport, focus: boxes.find(b => b.focused)?.i ?? null, boxes, ...(!boxes.length && { note: "no boxes yet: step at least one tick" }) };
  });

tool("kiln_snapshot", "Snapshot a session in memory with src/host.ts (state block incl. scene and Kiln handler state, UI boxes, columns 0..n) plus tick and sticky input.",
  { session: sname }, ({ session: name }) => {
    const s = session(name), id = s.snap();
    return { id, tick: s.tick, hash: s.hashHex(), bytes: s.snaps.get(id)!.bytes.length };
  });

tool("kiln_restore", "Restore a snapshot taken with kiln_snapshot.", { session: sname, id: z.string() }, ({ session: name, id }) => {
  const s = session(name);
  s.back(id);
  return { id, tick: s.tick, hash: s.hashHex() };
});

tool("kiln_replay", "Apply input records one per tick (or a seeded random stream, as kiln_critic uses) and return the state hash every N ticks.",
  { session: sname, records: z.array(input).optional(), random: z.object({ seed: z.number().int(), ticks: z.number().int().min(1) }).optional(), every: z.number().int().min(1).default(1) },
  ({ session: name, records, random, every }) => {
    const s = session(name);
    if (!records === !random) throw new Error("pass exactly one of records or random");
    const next = random ? randomStream(s, random.seed) : undefined, T = random ? random.ticks : records!.length;
    const start = s.tick, hashes: string[] = [];
    for (let t = 0; t < T; t++) { s.stepOne(next ? next() : records![t]); if ((t + 1) % every === 0 || t === T - 1) hashes.push(`${s.tick}:${s.hashHex()}`); }
    const nf = s.nonFinite();
    return { from: start, tick: s.tick, every, hashes, ...(nf.count && { nonFinite: nf }) };
  });

tool("kiln_swarm", "Run runner/swarm.ts (parallel workers, property checks, every seed twice) on a cubes-layout program. Returns failures with replay commands.",
  { path, seeds: z.number().int().min(1).default(20), ticks: z.number().int().min(1).default(600), wild: z.boolean().default(false), entities: z.number().int().default(2000) },
  ({ path, seeds, ticks, wild, entities }) => swarm(path, seeds, ticks, wild, entities));

tool("kiln_critic", "Game-agnostic critic (the same code as kiln grade's and `kiln critic`): seeded random input on every declared action, each seed run twice. Reports non-finite values, columns + resources frozen for `window` ticks while input changes (possible soft-lock), and nondeterminism. Each finding carries a `kiln play` replay line and kiln_play arguments.",
  { path, seeds: z.number().int().min(1).default(4), ticks: z.number().int().min(1).default(600), window: z.number().int().optional().describe("frozen-state window in ticks (default 120)"),
    entities: loadOpts.entities, init: loadOpts.init, per_tick: loadOpts.per_tick },
  ({ path, seeds, ticks, ...o }) => critic(path, seeds, ticks, o));

tool("kiln_play", "Play a game headless from reset with a script and get a compact timeline: one line per tick that changed something (changed resource fields and columns per entity, spawns +eN / despawns -eN, events !Name×k{payload}, scene, UI texts/focus/disabled, broken invariants, the first non-finite value, a contract fault), quiet and repeating ticks folded. The same as `kiln play` (skill/testing.md). Give one of script, the compact press/hold/axis/point lists, or random.",
  { path, script: z.array(z.record(z.string(), z.any())).optional().describe('scenario script: [{ "ticks": 4 }, { "ticks": 1, "input": { "fire": true, "aim": [100, 50] } }]'),
    press: z.array(z.string()).optional().describe('pressed/released actions at ticks: ["fire@10,20"]'), hold: z.array(z.string()).optional().describe('held actions over ticks: ["left@1-30"]'),
    axis: z.array(z.string()).optional().describe('axis values over ticks: ["move=1@5-20"]'), point: z.array(z.string()).optional().describe('pointer positions: ["aim=480,270@5-9"]'),
    random: z.number().int().optional().describe("seeded random input (the critic's stream for that seed)"), ticks: z.number().int().optional(), entities: z.number().int().optional(),
    watch: z.array(z.string()).optional().describe("fields shown on every line: G.money, Truck.hp, Truck.hp[2]"), only: z.array(z.string()).optional().describe("show only changes of these names/prefixes"),
    from: z.number().int().optional(), at: z.array(z.number().int()).optional().describe("ticks to dump the whole state at"), max_lines: z.number().int().optional(), json: z.boolean().optional(),
    emit_scenario: z.string().optional().describe("write the run as a scenario file (expectations of what it showed) that kiln test runs") },
  async a => {
    const args = [resolve(a.path), ...(a.script ? ["--script", JSON.stringify(a.script)] : []), ...(["press", "hold", "axis", "point"] as const).flatMap(k => (a[k] ?? []).flatMap(v => [`--${k}`, v])),
      ...(a.random !== undefined ? ["--random", String(a.random)] : []), ...([["ticks", a.ticks], ["entities", a.entities], ["from", a.from], ["max-lines", a.max_lines]] as const).flatMap(([k, v]) => v === undefined ? [] : [`--${k}`, String(v)]),
      ...(a.watch ? ["--watch", a.watch.join(",")] : []), ...(a.only ? ["--only", a.only.join(",")] : []), ...(a.at ? ["--at", a.at.join(",")] : []), ...(a.json ? ["--json"] : []),
      ...(a.emit_scenario ? ["--emit-scenario", resolve(a.emit_scenario)] : [])];
    const r = await playCommand(args);
    return { exit: r.code, timeline: r.lines.join("\n") };
  });

tool("kiln_prove", "Prove what can be proved about a Kiln file (skill/proofs.md). words: each word's ensures, its callees' requires, its array indices and divisions, and the proof annotations (refinement types, [ ... ] assert, loop [ ... ] invariant / decreases, lemmas, ghost words), with Z3 over the compiled wasm (i32 and IEEE f32 exact): proved / counterexample (K216, K220 refinement, K221 assert or lemma, K222 loop invariant, K223 measure; with inputs and a one-case prop) / unknown (K224 when it was asked for). K225 warns of each assume/admit. A spec obligation not proved sets failed. Results are cached per word. explore: every state reachable from reset over the declared actions, up to depth: each `invariant` holds, or a shortest failing input script as a scenario (K214); reachable traps; soft-locks (K215). induct: is each invariant kept by every tick from any state where it holds (K217 with a counterexample, triaged: reachable?). Same JSON lines as `kiln prove`.",
  { path, modes: z.array(z.enum(["words", "explore", "induct"])).optional().describe("default: all three"), words: z.array(z.string()).optional().describe("selected words, plus their proof dependencies in strict mode"),
    strict: z.boolean().default(false).describe("Require complete proofs. Reject assumptions, unknowns, missing claims, incomplete exploration and failed induction"),
    ms: z.number().int().min(0).optional().describe("exploration time budget in milliseconds"),
    depth: z.number().int().min(0).optional().describe("explore: steps from reset (default 20)"), states: z.number().int().min(1).optional().describe("explore: state budget (default 20000)"),
    hold: z.number().int().min(1).optional().describe("explore: ticks each input is held (default 1)"), entities: z.number().int().min(0).optional(),
    ignore: z.array(z.string()).optional().describe("explore: resource fields / columns left out of the state key, e.g. a tick counter (Store.time)"), save: z.boolean().default(false).describe("write each failing scenario next to the file") },
  async ({ path, ...o }) => {
    const r = await (await import("../src/prove")).prove(resolve(path), o);
    return { failed: r.failed, lines: r.lines };
  });

tool("kiln_sessions", "List open sessions.", {}, () => [...sessions].map(([k, s]) => ({ session: k, path: s.p.path, tick: s.tick, entities: s.n, snapshots: [...s.snaps.keys()] })));

reloadTools(tool, { session, load });
debugTools(tool);

await server.connect(new StdioServerTransport());
