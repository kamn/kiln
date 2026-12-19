// Scenarios: play a compiled game headless with a scripted input timeline and check its state as it goes.
// One format, two users: kiln grade's held-out suites (src/grade.ts) and a game's own sidecar scenario files,
// `<stem>.scenario.json` / `<stem>.<name>.scenario.json` next to `<stem>.kiln`, which `kiln test` runs after the
// test blocks (and `kiln mutate` reruns for every mutant the test blocks miss). The game runs as a host runs it
// (runtime/session.ts): its exported reset, then its per-tick exports with the input record written before each
// tick, the UI viewport at 960x540, Box3D linked when the program extern-handles Physics (src/host.ts load).
// Formats: grading/README.md; for authors, skill/testing.md.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { compile, type Compiled } from "./compile";
import { program } from "./modules";
import { readEvents } from "./events";
import { fault } from "./contracts";
import { readUi } from "../runtime/ui-a11y";
import { load } from "./host";
import { rng } from "../runner/cubes";
import { meta, type Meta, type Action } from "../runtime/meta";
import { Session, randomInput as randomRec } from "../runtime/session";
import { hex } from "../runtime/hash";

type Rec = Record<string, unknown>;
export type Cond = { column: string; entities?: "all" | number | [number, number]; some?: boolean; op: "==" | "!=" | "<" | "<=" | ">" | ">=" | "finite"; value?: number };
// event: the count of that event's records emitted during the tick (its pending queue), compared with op/value.
// ui: the box tree laid out on the tick (runtime/ui-a11y.ts readUi): "texts" = the texts of every label, number
// and button in tree order (value: string[], exact), "has" = some box's text is value, "focused" = the focused
// box's text (null: none), "disabled" = the texts of the disabled buttons in tree order.
// hash_of: the state hash equals the one recorded after tick hash_of (with save/restore segments: rollback).
// never: the condition must not hold on any tick of the script (checked after every tick; fails at the first).
// A mark with after is only looked for from `at` ticks after that mark on (chained marks).
// invariant: that `invariant` of the program holds ("all": every one; src/explore.ts writes these). Every
// invariant is also checked after every tick of every scenario, as an extra result invariant:<name>.
export type Expect = Partial<Cond> & { label?: string; at?: number; after?: string; mark?: string; within?: number; hash?: string; scene?: string; resource?: string;
  event?: string; ui?: "texts" | "has" | "focused" | "disabled"; hash_of?: number; never?: boolean; invariant?: string };
// the program's invariants: its invariant:<name> exports (compile.ts)
export const invariantNames = (ex: Record<string, unknown>) => Object.keys(ex).filter(k => k.startsWith("invariant:")).map(k => k.slice(10));
// save: snapshot the state under that name before the segment's ticks; restore: load a saved snapshot first
export type Segment = { ticks: number; input?: Rec; random?: number; save?: string; restore?: string };
export type Run = { entities?: number; init?: "none" | "reset" | string | { spawn: "cubes"; seed: number }; args?: Record<string, number>; per_tick?: string[] };
export type Scenario = Run & { name?: string; script: Segment[]; expect: Expect[] };

// ---------------------------------------------------------------- the game, as the host sees it

// c: kept so a trap in a contracts-on build is reported as its K201/K204/K207 fault
export type Game = { bytes: Uint8Array; meta: Meta; c?: Compiled };
export const game = (src: string, dir: string, c: Compiled): Game => ({ bytes: c.bytes!, meta: meta(program(src, dir), c), c });

// one running instance (runtime/session.ts): the whole input record each tick, state reads for expectations
export class Play {
  private constructor(public g: Game, public s: Session) {}
  // unset arg ports get 1/60 (0 for an i32: seed 0); init { spawn: "cubes", seed } is the runner's cube spawn
  static async start(g: Game, run: Run) {
    const init = run.init ?? (g.meta.exports.reset ? "reset" : "none"), cubes = typeof init === "object";
    if (typeof init === "string" && init !== "none" && !g.meta.exports[init]) throw new Error(`${init} is not exported; exports: ${Object.keys(g.meta.exports).join(" ")}`);
    return new Play(g, new Session(await load(g.bytes), g.meta, { entities: run.entities ?? 1, args: run.args, seed: cubes ? init.seed : 0,
      init: cubes ? "cubes" : init, per_tick: run.per_tick, viewport: [960, 540] }));
  }
  get tick() { return this.s.tick; }
  get n() { return this.s.n; }
  // rec is the whole input for this tick: unlisted actions are off/0, points default to (-1, -1)
  step(rec: Rec = {}, edges = true) { this.s.step(rec, edges); }
  column(name: string) { return this.s.column(name); }
  hash() { return hex(this.s.hash()); }
  liveHash() { return this.s.liveHash(); } // columns + resources: frozen-state
  resource(name: string) { // a resource field (src/resources.ts) by name, "Score.points" or "Clock"
    const L = this.s.sim.layout, slots = L.state.slots, k = slots.findIndex(s => s.slice(0, s.lastIndexOf(":")) === name && !s.includes("@"));
    if (k < 1) throw new Error(`unknown resource ${name}; state slots: ${slots.slice(1).join(" ")}`);
    const at = L.state.at / 4 + k;
    return slots[k].endsWith(":f32") ? this.s.sim.f32[at] : this.s.sim.i32[at];
  }
  scene() {
    const L = this.s.sim.layout, k = L.state.slots.indexOf("scene:i32");
    return k < 0 ? undefined : this.g.meta.scenes[this.s.sim.i32[L.state.at / 4 + k]];
  }
  nonFinite() { return this.s.nonFinite(1).first[0]; }
  events(name: string) {
    const L = this.g.meta.events;
    if (!L?.queues.some(q => q.name === name)) throw new Error(`no event ${name}; events: ${L?.queues.map(q => q.name).join(" ") || "(none)"}`);
    return readEvents(this.s.sim.memory, L, name).count;
  }
  ui() {
    if (!this.g.meta.ui) throw new Error("the program has no UI (no ui words)");
    return readUi(this.s.sim.memory.buffer, this.g.meta.ui);
  }
  // the given invariants (default: all) that are false now
  broken(names = invariantNames(this.s.sim.exports)) {
    const ex = this.s.sim.exports as Record<string, any>;
    for (const k of names) if (!ex[`invariant:${k}`]) throw new Error(`no invariant ${k}; invariants: ${invariantNames(ex).join(" ") || "(none)"}`);
    return names.filter(k => !ex[`invariant:${k}`](this.n));
  }
  snapshot() { return this.s.snapshot(); }
  restore(b: Uint8Array) { this.s.restore(b); }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
function uiCheck(p: Play, e: Expect) {
  const boxes = p.ui(), texts = boxes.filter(b => b.text !== undefined);
  const actual = e.ui === "texts" ? texts.map(b => b.text) : e.ui === "has" ? texts.map(b => b.text)
    : e.ui === "focused" ? boxes.find(b => b.focused)?.text ?? null : e.ui === "disabled" ? boxes.filter(b => b.kind === "button" && b.disabled).map(b => b.text) : undefined;
  if (actual === undefined) throw new Error(`unknown ui check ${e.ui}; use texts, has, focused or disabled`);
  const ok = e.ui === "has" ? (actual as string[]).includes(e.value as unknown as string) : same(actual, e.value);
  return ok ? { ok: true } : { ok: false, detail: { tick: p.tick, ui: e.ui, expected: e.value, actual } };
}

export const randomInput = (g: Game, r: () => number) => randomRec(g.meta.inputs.flatMap(i => i.actions), r);

// ---------------------------------------------------------------- scenarios

const OPS: Record<Cond["op"], (a: number, b: number) => boolean> = {
  "==": (a, b) => a === b, "!=": (a, b) => a !== b, "<": (a, b) => a < b, "<=": (a, b) => a <= b, ">": (a, b) => a > b, ">=": (a, b) => a >= b, finite: a => Number.isFinite(a),
};
// undefined if the condition holds (for every entity, or with some: for at least one), else a witness
function failing(p: Play, c: Cond) {
  const get = p.column(c.column), e = c.entities ?? "all";
  const ids = typeof e === "number" ? [e] : e === "all" ? Array.from({ length: p.n }, (_, i) => i) : Array.from({ length: e[1] - e[0] }, (_, i) => e[0] + i);
  if (c.some) return ids.some(i => OPS[c.op](get(i), c.value ?? 0)) ? undefined : { entities: e, actual: ids.map(get) };
  for (const i of ids) if (!OPS[c.op](get(i), c.value ?? 0)) return { entity: i, actual: get(i) };
}
export const labelOf = (e: Expect, i: number) => e.label ?? `${i}`;

// observe: called after every tick with the record and edges written (kiln test's coverage: Seen below)
export async function runScenario(g: Game, sc: Scenario, base: Run = {}, observe?: (p: Play, rec: Rec, edges: boolean) => void): Promise<{ label: string; ok: boolean; detail?: unknown }[]> {
  const p = await Play.start(g, { ...base, ...sc, args: { ...base.args, ...sc.args } });
  const marks = new Map<string, number>(), done = new Map<number, { ok: boolean; detail?: unknown }>();
  const keep = new Set(sc.expect.flatMap(e => e.hash_of === undefined ? [] : [e.hash_of])), hashes = new Map<number, string>(), saved = new Map<string, Uint8Array>();
  const check = (e: Expect): { ok: boolean; detail?: unknown } => {
    if (e.hash_of !== undefined) { const h = p.hash(), want = hashes.get(e.hash_of); return h === want ? { ok: true } : { ok: false, detail: { tick: p.tick, expected: want ?? `no hash recorded at tick ${e.hash_of}`, actual: h } }; }
    if (e.event !== undefined) { const v = p.events(e.event); return OPS[e.op ?? "=="](v, e.value ?? 0) ? { ok: true } : { ok: false, detail: { tick: p.tick, event: e.event, op: e.op ?? "==", value: e.value, actual: v } }; }
    if (e.ui !== undefined) return uiCheck(p, e);
    if (e.invariant !== undefined) { const b = p.broken(e.invariant === "all" ? undefined : [e.invariant]); return b.length ? { ok: false, detail: { tick: p.tick, error: "K214 invariant-failed", invariants: b } } : { ok: true }; }
    if (e.hash !== undefined) { const h = p.hash(); return h === e.hash.replace(/^0x/, "") ? { ok: true } : { ok: false, detail: { tick: p.tick, expected: e.hash, actual: h } }; }
    if (e.resource !== undefined) { const v = p.resource(e.resource); return OPS[e.op!](v, e.value ?? 0) ? { ok: true } : { ok: false, detail: { tick: p.tick, resource: e.resource, op: e.op, value: e.value, actual: v } }; }
    if (e.scene !== undefined) { const s = p.scene(); return s === e.scene ? { ok: true } : { ok: false, detail: { tick: p.tick, expected: e.scene, actual: s ?? "(no scenes)" } }; }
    const f = failing(p, e as Cond);
    return f ? { ok: false, detail: { tick: p.tick, column: e.column, op: e.op, value: e.value, ...f } } : { ok: true };
  };
  // at the current tick: settle marks first, then every expectation due now
  const invs = invariantNames(p.s.sim.exports), firstBroken = new Map<string, number>(); // every invariant, after every tick
  const visit = () => {
    if (keep.has(p.tick)) hashes.set(p.tick, p.hash());
    for (const k of p.broken(invs.filter(k => !firstBroken.has(k)))) firstBroken.set(k, p.tick);
    sc.expect.forEach((e, i) => {
      if (!e.never || done.has(i)) return;
      try { if (check(e).ok) done.set(i, { ok: false, detail: { tick: p.tick, never: "the condition held" } }); }
      catch (err) { done.set(i, { ok: false, detail: String((err as Error).message) }); }
    });
    sc.expect.forEach((e, i) => {
      if (e.mark === undefined || marks.has(e.mark) || done.has(i)) return;
      if (e.after !== undefined) { const m = marks.get(e.after); if (m === undefined || p.tick < m + (e.at ?? 0)) return; }
      try { if (check(e).ok) { marks.set(e.mark, p.tick); done.set(i, { ok: true, detail: { tick: p.tick } }); } }
      catch (err) { done.set(i, { ok: false, detail: String((err as Error).message) }); }
    });
    sc.expect.forEach((e, i) => {
      if (e.mark !== undefined || e.never || done.has(i)) return;
      const from = e.after === undefined ? 0 : marks.get(e.after);
      if (from === undefined || from + (e.at ?? 0) !== p.tick) return;
      try { done.set(i, check(e)); } catch (err) { done.set(i, { ok: false, detail: String((err as Error).message) }); }
    });
  };
  try {
    visit();
    for (const seg of sc.script) {
      if (seg.save !== undefined) saved.set(seg.save, p.snapshot());
      if (seg.restore !== undefined) { const b = saved.get(seg.restore); if (!b) throw new Error(`restore ${seg.restore}: nothing saved under that name`); p.restore(b); }
      const r = seg.random === undefined ? undefined : rng(seg.random ^ 0x9e3779b9);
      for (let t = 0; t < seg.ticks; t++) {
        const rec = r ? randomInput(g, r) : seg.input ?? {}, edges = t === 0 || !!r;
        p.step(rec, edges); observe?.(p, rec, edges); visit();
      }
    }
  } catch (err) {
    const f = err instanceof WebAssembly.RuntimeError && g.c ? fault(p.s.sim.exports as any, g.c.contracts ?? [], g.c.ranges) : null;
    return sc.expect.map((e, i) => ({ label: labelOf(e, i), ok: false, detail: f ? { tick: p.tick + 1, ...f } : String((err as Error).message) }));
  }
  const always = invs.map(k => firstBroken.has(k) ? { label: `invariant:${k}`, ok: false, detail: { tick: firstBroken.get(k), error: "K214 invariant-failed", invariant: k } } : { label: `invariant:${k}`, ok: true });
  return [...sc.expect.map((e, i) => {
    const d = done.get(i);
    if (d) return { label: labelOf(e, i), ...d };
    if (e.never) return { label: labelOf(e, i), ok: true };
    const why = e.mark !== undefined ? `mark ${e.mark} never happened in ${p.tick} ticks`
      : e.after !== undefined && !marks.has(e.after) ? `mark ${e.after} never happened` : `tick ${(marks.get(e.after!) ?? 0) + (e.at ?? 0)} is past the end of the script (${p.tick} ticks)`;
    return { label: labelOf(e, i), ok: false, detail: why };
  }), ...always];
}


// ---------------------------------------------------------------- a game's own scenario files

// the sidecar scenario files of a .kiln file, sorted: <stem>.scenario.json and <stem>.<name>.scenario.json
export function scenarioFiles(file: string): string[] {
  const dir = dirname(resolve(file)), stem = basename(file).replace(/\.kiln$/, "");
  if (!existsSync(dir)) return [];
  const mine = (f: string) => f === `${stem}.scenario.json` || (f.startsWith(`${stem}.`) && f.endsWith(".scenario.json") && !f.slice(stem.length + 1, -".scenario.json".length).includes("."));
  return readdirSync(dir).filter(mine).sort().map(f => join(dir, f));
}
// menu.settings.scenario.json -> settings; menu.scenario.json -> menu
export const scenarioName = (f: string) => { const parts = basename(f).split("."); return parts.length > 3 ? parts[parts.length - 3] : parts[0]; };

export type ScenarioResult = { scenario: string; status: "pass" | "fail"; [k: string]: unknown };
// runs every sidecar scenario of file: one result per expectation, named <scenario>/<label>. c: the program,
// already compiled (kiln test passes its test build: contracts on); else src (default: the file's text) is
// compiled with contracts on. A file that can't be read or started is one failed result, K213 bad-scenario.
export async function runScenarios(file: string, o: { src?: string; c?: Compiled; seen?: Seen } = {}): Promise<ScenarioResult[]> {
  const files = scenarioFiles(file);
  if (!files.length) return [];
  const dir = dirname(resolve(file)), src = o.src ?? readFileSync(file, "utf8");
  const c = o.c ?? compile(src, { dir, contracts: true });
  if (c.errors.length) return files.map(f => ({ scenario: scenarioName(f), status: "fail", error: "compile", errors: c.errors }));
  const g = game(src, dir, c), out: ScenarioResult[] = [];
  for (const f of files) {
    const name = scenarioName(f);
    try {
      const sc: Scenario = JSON.parse(readFileSync(f, "utf8"));
      if (!Array.isArray(sc?.script) || !Array.isArray(sc?.expect)) throw new Error("a scenario is { \"script\": [{ \"ticks\": N, \"input\": {...} }...], \"expect\": [{ \"label\", \"at\", ... }...] }");
      // n defaults as in every host: the capacity, at most 100
      for (const r of await runScenario(g, sc, { entities: Math.min(100, c.memory!.max) }, o.seen && watch(o.seen)))
        out.push(r.ok ? { scenario: `${name}/${r.label}`, status: "pass" } : { scenario: `${name}/${r.label}`, status: "fail", detail: r.detail });
    } catch (err) {
      out.push({ scenario: name, status: "fail", error: "K213 bad-scenario", file: basename(f), message: String((err as Error).message),
        fix: "fix the scenario file: valid JSON, and only actions, exports, columns and resources this program has (the message names them); the format is in skill/testing.md" });
    }
  }
  return out;
}

// ---------------------------------------------------------------- what the scenarios never exercised (K218)

// what kiln test's scenario runs touched: actions given a value, exports run, events emitted, buttons seen / fired
export type Seen = { runs: number; actions: Set<string>; exports: Set<string>; events: Set<string>; buttons: Map<number, string>; accepted: Set<number> }; // buttons by UI id, with their first text
export const seen = (): Seen => ({ runs: 0, actions: new Set(), exports: new Set(), events: new Set(), buttons: new Map(), accepted: new Set() });
const given = (v: unknown) => Array.isArray(v) ? v[0] !== -1 || v[1] !== -1 : !!v;
function watch(s: Seen) {
  let last: Play | undefined;
  return (p: Play, rec: Rec, edges: boolean) => {
    if (p !== last) { last = p; s.runs++; for (const f of [p.s.init, ...p.s.perTick]) s.exports.add(f); }
    for (const [k, v] of Object.entries(rec)) if (given(v)) s.actions.add(k.replaceAll("_", "-"));
    for (const q of p.g.meta.events?.queues ?? []) if (p.events(q.name)) s.events.add(q.name);
    if (!p.g.meta.ui) return;
    const accept = edges && (rec["ui-accept"] ?? rec.ui_accept), click = edges && (rec["ui-click"] ?? rec.ui_click);
    for (const b of p.ui()) if (b.kind === "button" && b.text !== undefined) {
      if (!s.buttons.has(b.id)) s.buttons.set(b.id, b.text);
      if (!b.disabled && ((accept && b.focused) || (click && b.hovered))) s.accepted.add(b.id);
    }
  };
}

// K218 not-exercised (a warning, never a failure): what of the game kiln test's scenario runs never touched, with a
// kiln play command (src/play.ts) that presses the missing actions. null: nothing to report, or nothing to play.
export async function unexercised(file: string, c: Compiled, s: Seen) {
  if (!c.bytes || !c.memory) return null;
  const src = readFileSync(file, "utf8"), g = game(src, dirname(resolve(file)), c), m = g.meta, exports = Object.keys(m.exports);
  if (!exports.length) return null;
  let invariants: string[] = [];
  try { // a fresh run: the invariant names, and the first screen's buttons
    const p = await Play.start(g, { entities: Math.min(100, c.memory.max) });
    invariants = invariantNames(p.s.sim.exports);
    if (m.ui) for (let t = 0; t < 2; t++) { p.step(); for (const b of p.ui()) if (b.kind === "button" && b.text !== undefined && !s.buttons.has(b.id)) s.buttons.set(b.id, b.text); }
  } catch { /* a trap here shows up in the tests and scenarios */ }
  const actions = m.inputs.flatMap(i => i.actions), never = actions.filter(a => !s.actions.has(a.name));
  const not = (all: string[], got: Set<string>) => all.filter(x => !got.has(x));
  const gaps: Record<string, unknown> = {};
  if (!s.runs) gaps.scenarios = 0;
  if (never.length) gaps.actions_never_pressed = never.map(a => a.name);
  if (not(exports, s.exports).length) gaps.exports_never_run = not(exports, s.exports);
  if (!s.runs && invariants.length) gaps.invariants_never_checked = invariants;
  if (m.events && not(m.events.queues.map(q => q.name), s.events).length) gaps.events_never_emitted = not(m.events.queues.map(q => q.name), s.events);
  const missed = [...s.buttons].filter(([id]) => !s.accepted.has(id)).map(([, text]) => text);
  if (missed.length) gaps.buttons_never_accepted = missed;
  if (!Object.keys(gaps).length) return null;
  const flag = (a: Action, i: number) => { const t = 10 + 20 * i; return a.kind === "pressed" || a.kind === "released" ? `--press ${a.name}@${t}`
    : a.kind === "held" ? `--hold ${a.name}@${t}-${t + 15}` : a.kind === "axis" ? `--axis ${a.name}=1@${t}-${t + 15}` : ["i32", "u32", "f32"].includes(a.kind) ? `--set ${a.name}=1@${t}-${t + 15}` : `--point ${a.name}=480,270@${t}-${t + 15}`; };
  return { file, error: "K218 not-exercised", severity: "warning", ...gaps,
    fix: `play the game and keep the run as a scenario: kiln play ${file} ${(never.length ? never : actions).slice(0, 4).map(flag).join(" ")} --ticks 150, read the timeline, then add --emit-scenario ${file.replace(/\.kiln$/, ".play.scenario.json")} and edit its expectations to what the spec says` };
}
