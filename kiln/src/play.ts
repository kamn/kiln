// kiln play <file.kiln>: play the game headless with a script and print, one line per tick, only what changed.
//
// The game runs as a scenario runs it (src/scenario.ts Play: contracts on, reset, the per-tick exports, the UI
// viewport at 960x540, Box3D linked when declared). The script is a scenario script (--script: inline JSON, a
// file, or a scenario file), the compact flags (--press fire@10 --hold left@1-30 --axis move=1@5-20
// --point aim=480,270@5), or seeded random input (--random SEED: the stream kiln critic uses, src/critic.ts).
// A tick line holds the changed resource fields and columns (per entity: Truck.hp[2] 3→2; a column changing on
// more than 3 entities folds to Pos.x×12), spawns (+e5{...}) and despawns (-e6), events (!Shot×1{...}), the
// scene, the UI texts, focus and disabled buttons, invariants that break (and hold again), the first non-finite
// value and a contract fault (K201/K204/K207/K208), which ends the run. Quiet ticks fold to "t41–t88 no change",
// ticks that change the same fields the same way (i32 deltas; f32 fields by direction, ↑ or ↓) to
// "t6–t19 ×14 each: G.time+1 Pos.y[3]↓; now G.time=19 Pos.y[3]=2.5". --emit-scenario writes the run as a scenario file that kiln test runs (toScenario below).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { compile } from "./compile";
import { fault } from "./contracts";
import { readEvents } from "./events";
import { game, Play, randomInput, runScenario, type Expect, type Game, type Run, type Scenario, type Segment } from "./scenario";
import { rng } from "../runner/cubes";
import { isValue, type Action } from "../runtime/meta";

type Rec = Record<string, unknown>;

// ---------------------------------------------------------------- the compact script

// --press a@10,20  --hold a@1-30  --axis a=0.5@5-20  --point a=x,y@5-  --set a=3@5-20 (i32/u32/f32 values)
// (ticks from 1; a-b inclusive, a- to the end)
export type Flag = { kind: "press" | "hold" | "axis" | "point" | "set"; spec: string };
export function compactScript(flags: Flag[], actions: Action[], ticks?: number): Segment[] {
  const parsed = flags.map(f => {
    const at = f.spec.lastIndexOf("@"), lhs = at < 0 ? f.spec : f.spec.slice(0, at), eq = lhs.indexOf("=");
    const name = eq < 0 ? lhs : lhs.slice(0, eq), raw = eq < 0 ? undefined : lhs.slice(eq + 1);
    const a = actions.find(x => x.name === name || x.name === name.replaceAll("_", "-"));
    if (!a) throw new Error(`unknown action ${name}; this program has: ${actions.map(x => `${x.name}:${x.kind}`).join(" ") || "(no input)"}`);
    const want = { press: ["pressed", "released"], hold: ["held"], axis: ["axis"], point: ["point"], set: ["i32", "u32", "f32"] }[f.kind];
    if (!want.includes(a.kind)) throw new Error(`${name} is ${a.kind}: use ${a.kind === "held" ? "--hold" : a.kind === "axis" ? "--axis" : a.kind === "point" ? "--point" : isValue(a.kind) ? "--set" : "--press"}`);
    if (f.kind === "set" && (raw === undefined || isNaN(Number(raw)))) throw new Error(`--set ${f.spec}: write --set ${name}=<number>@ticks`);
    const value = f.kind === "axis" || f.kind === "set" ? Number(raw ?? 1) : f.kind === "point" ? (raw ?? "").split(",").map(Number) : true;
    if (f.kind === "point" && ((value as number[]).length !== 2 || (value as number[]).some(isNaN))) throw new Error(`--point ${f.spec}: write --point ${name}=x,y@ticks`);
    if (at < 0) throw new Error(`--${f.kind} ${f.spec}: add the ticks, e.g. ${f.spec}@10 or ${f.spec}@10-40`);
    const ranges = f.spec.slice(at + 1).split(",").map(r => { const m = /^(\d+)(-(\d*))?$/.exec(r); if (!m) throw new Error(`--${f.kind} ${f.spec}: ticks are 10, 10-40 or 10-`); return [Math.max(1, +m[1]), m[2] ? (m[3] ? +m[3] : Infinity) : +m[1]]; });
    return { a, value, ranges };
  });
  const last = Math.max(0, ...parsed.flatMap(p => p.ranges.map(([a, b]) => b === Infinity ? a : b)));
  const T = ticks ?? Math.max(60, last + 30), recs: Rec[] = Array.from({ length: T }, () => ({}));
  for (const p of parsed) for (const [a, b] of p.ranges) for (let t = a; t <= Math.min(b, T); t++) recs[t - 1][p.a.name] = p.value;
  // one segment per run of ticks with the same held/axis/point values; a press starts a segment (its first tick)
  const edge = new Set(actions.filter(a => a.kind === "pressed" || a.kind === "released").map(a => a.name)), segs: Segment[] = [];
  let key = "";
  for (const r of recs) {
    const steady = JSON.stringify(Object.entries(r).filter(([k]) => !edge.has(k))), cur = segs.at(-1);
    if (!cur || Object.keys(r).some(k => edge.has(k)) || steady !== key) segs.push({ ticks: 1, ...(Object.keys(r).length && { input: r }) });
    else cur.ticks++;
    key = steady;
  }
  return segs;
}

// ---------------------------------------------------------------- one look at the state

type Look = { vals: Map<string, number>; f32: Set<string>; alive: Set<number> | null; scene?: string; texts: string[]; focus: string | null; disabled: string[]; broken: string[] };
const num = (v: number, f: boolean) => !f ? String(v) : Number.isFinite(v) ? String(+v.toPrecision(4)) : String(v);

function looker(p: Play) {
  const m = p.g.meta, sim = p.s.sim, L = sim.layout, base = L.state.at / 4, life = m.life;
  // resource fields: every state slot but n, the scene and handler state (name@...)
  const slots = L.state.slots.map((s, k) => [s.slice(0, s.lastIndexOf(":")), k, s.endsWith(":f32")] as const).filter(([n, k]) => k > 0 && n !== "scene" && !n.includes("@"));
  const bits = (life as any)?.bits as Record<string, number> | undefined;
  const cols = m.columns.map((c, k) => ({ c, k, f: m.kinds[k] === "f32", bit: bits ? Object.entries(bits).find(([n]) => c === n || c.startsWith(n + "."))?.[1] ?? 0 : 0 }));
  const mask = (i: number) => life ? sim.u32[(life as any).mask / 4 + i] : 1;
  return (): Look => {
    const vals = new Map<string, number>(), f32 = new Set<string>();
    for (const [n, k, f] of slots) { vals.set(n, f ? sim.f32[base + k] : sim.i32[base + k]); if (f) f32.add(n); }
    let alive: Set<number> | null = null;
    if (life) { alive = new Set(); for (let i = 0; i < p.n; i++) if (mask(i) & 1) alive.add(i); }
    for (const { c, k, f, bit } of cols) for (let i = 0; i < p.n; i++) {
      if (life && (!(mask(i) & 1) || (bit && !(mask(i) & bit)))) continue;
      const key = `${c}[${i}]`, at = k * L.max + i;
      vals.set(key, f ? sim.f32[at] : sim.i32[at]); if (f) f32.add(key);
    }
    const boxes = m.ui ? p.ui() : [];
    const texts = boxes.filter(b => b.text !== undefined).map(b => b.text!);
    return { vals, f32, alive, scene: p.scene(), texts, focus: boxes.find(b => b.focused)?.text ?? null,
      disabled: boxes.filter(b => b.kind === "button" && b.disabled).map(b => b.text ?? "?"), broken: p.broken() };
  };
}

// ---------------------------------------------------------------- the run

export type PlayOpts = Run & {
  script: Segment[]; watch?: string[]; only?: string[]; from?: number; at?: number[];
  maxLines?: number; maxItems?: number; json?: boolean;
};
export type Delta = {
  t: number; changes: [string, number, number][]; folded: [string, number][]; spawn: [number, string][]; despawn: number[];
  events: [string, number, unknown[]][]; scene?: [string | undefined, string | undefined]; focus?: [string | null, string | null];
  ui?: string[]; texts?: string[]; disabled?: string[]; broken: string[]; healed: string[]; nonFinite?: string; fault?: unknown;
};
// what toScenario needs: the first change of every field, the end state, events, scenes and focus by tick
export type History = { first: Map<string, [number, number]>; changed: Map<string, number>; end: Look; events: Map<string, [number, number][]>;
  scenes: [number, string][]; focus: [number, string | null][]; ticks: number; f32: Set<string> };

export async function play(g: Game, o: PlayOpts) {
  const p = await Play.start(g, o), look = looker(p), maxItems = o.maxItems ?? 12, maxLines = o.maxLines ?? 60, from = o.from ?? 0;
  const out: (string | object)[] = [];
  let shown = 0, hidden = 0;
  const say = (t: number, line: string | object) => { if (t < from) return; if (shown < maxLines) { out.push(line); shown++; } else hidden++; };
  const cap = (items: string[]) => items.length > maxItems ? [...items.slice(0, maxItems), `+${items.length - maxItems} more`] : items;
  const only = (k: string) => !o.only || o.only.some(x => k === x || k.startsWith(x + ".") || k.startsWith(x + "["));
  const watched = (l: Look) => {
    if (!o.watch?.length) return undefined;
    const w: Record<string, string> = {};
    for (const x of o.watch) {
      const hits = [...l.vals.keys()].filter(k => k === x || k.startsWith(x + ".") || k.startsWith(x + "["));
      if (!hits.length) w[x] = "?";
      for (const k of hits.slice(0, 16)) w[k] = num(l.vals.get(k)!, l.f32.has(k));
    }
    return w;
  };
  const wtext = (l: Look) => { const w = watched(l); return w ? ` | ${Object.entries(w).map(([k, v]) => `${k}=${v}`).join(" ")}` : ""; };
  const ev = g.meta.events, evNames = ev?.queues.map(q => q.name) ?? [];
  const hist: History = { first: new Map(), changed: new Map(), end: undefined!, events: new Map(), scenes: [], focus: [], ticks: 0, f32: new Set() };
  const dump = (t: number, l: Look) => { // --at: the whole state
    const res = [...l.vals].filter(([k]) => !k.includes("[")).map(([k, v]) => `${k}=${num(v, l.f32.has(k))}`);
    const ents = new Map<number, string[]>();
    for (const [k, v] of l.vals) { const m = /^(.*)\[(\d+)\]$/.exec(k); if (m) { const e = ents.get(+m[2]) ?? []; e.push(`${m[1]}=${num(v, l.f32.has(k))}`); ents.set(+m[2], e); } }
    if (o.json) { out.push({ at: t, state: Object.fromEntries(l.vals), ...(l.scene && { scene: l.scene }), ...(g.meta.ui && { ui: l.texts, focus: l.focus }) }); return; }
    out.push(`@t${t}${l.scene ? ` scene=${l.scene}` : ""} ${res.join(" ")}`);
    for (const [e, items] of [...ents].sort((a, b) => a[0] - b[0])) out.push(`  e${e} ${items.join(" ")}`);
    if (g.meta.ui) out.push(`  ui=${JSON.stringify(l.texts)} focus=${JSON.stringify(l.focus)}`);
  };

  // t0: after reset
  let prev = look();
  if (o.at?.includes(0)) dump(0, prev);
  {
    const nz = [...prev.vals].filter(([k, v]) => !k.includes("[") && v !== 0 && only(k)).map(([k, v]) => `${k}=${num(v, prev.f32.has(k))}`);
    const t0 = { t: 0, ...(prev.alive && { alive: prev.alive.size }), ...(prev.scene && { scene: prev.scene }), resources: Object.fromEntries([...prev.vals].filter(([k, v]) => !k.includes("[") && v !== 0 && only(k))) };
    say(0, o.json ? t0 : `t0${prev.alive ? ` alive=${prev.alive.size}` : ""}${prev.scene ? ` scene=${prev.scene}` : ""} ${cap(nz).join(" ")}${wtext(prev)}`.trimEnd());
  }
  if (prev.scene) hist.scenes.push([0, prev.scene]);
  // run: the ticks since the last printed line that look alike: quiet ones, or ones with the same changes as the
  // first (sig: the changed fields, i32 deltas, events); printed as one line when the next different tick comes
  type Run = { a: number; b: number; sig: string; line: string | object; same: string[]; keys: string[]; l: Look };
  let run: Run | null = null, faulted: unknown, nonFinite: string | undefined;
  const flush = () => {
    if (!run) return;
    const { a, b, sig, line, same, keys, l } = run, w = watched(l);
    run = null;
    if (b < from) return;
    if (a === b) { say(b, line); return; }
    const now = keys.filter(k => l.vals.has(k));
    if (o.json) say(b, sig === "quiet" ? { t: a, to: b, quiet: true, ...(w && { watch: w }) } : { t: a, to: b, each: same, now: Object.fromEntries(now.map(k => [k, l.vals.get(k)])), ...(w && { watch: w }) });
    else say(b, sig === "quiet" ? `t${a}–t${b} no change${wtext(l)}`
      : `t${a}–t${b} ×${b - a + 1} each: ${cap(same).join(" ")}${now.length ? `; now ${cap(now.map(k => `${k}=${num(l.vals.get(k)!, l.f32.has(k))}`)).join(" ")}` : ""}${wtext(l)}`);
  };
  const segs = o.script;
  const saved = new Map<string, Uint8Array>();
  try {
    outer: for (const seg of segs) {
      if (seg.save !== undefined) saved.set(seg.save, p.snapshot());
      if (seg.restore !== undefined) { const b = saved.get(seg.restore); if (!b) throw new Error(`restore ${seg.restore}: nothing saved under that name`); p.restore(b); }
      const r = seg.random === undefined ? undefined : rng(seg.random ^ 0x9e3779b9);
      for (let k = 0; k < seg.ticks; k++) {
        const t = p.tick + 1;
        try { p.step(r ? randomInput(g, r) : seg.input ?? {}, k === 0 || !!r); }
        catch (err) {
          if (!(err instanceof WebAssembly.RuntimeError)) throw err;
          faulted = (g.c && fault(p.s.sim.exports as any, g.c.contracts ?? [], g.c.ranges)) ?? { error: "trap", message: err.message };
          flush();
          say(t, o.json ? { t, fault: faulted } : `t${t} FAULT ${JSON.stringify(faulted)}`);
          break outer;
        }
        const now = look(), d = diff(t, prev, now, p, evNames, ev);
        // history for --emit-scenario
        for (const [k, , v] of d.changes) { if (!hist.first.has(k)) hist.first.set(k, [t, v]); hist.changed.set(k, (hist.changed.get(k) ?? 0) + 1); }
        for (const [n, c] of d.events) { const e = hist.events.get(n) ?? []; e.push([t, c]); hist.events.set(n, e); }
        if (d.scene) hist.scenes.push([t, d.scene[1] ?? ""]);
        if (d.focus) hist.focus.push([t, d.focus[1]]);
        if (!nonFinite) { const nf = p.nonFinite(); if (nf) d.nonFinite = nonFinite = `${nf.column}[${nf.entity}]=${nf.value}`; }
        if (o.at?.includes(t)) { flush(); dump(t, now); }
        const changes = d.changes.filter(([k]) => only(k)), folded = d.folded.filter(([k]) => only(k)), events = d.events.filter(([n]) => only(n));
        const wchange = o.watch?.length && JSON.stringify(watched(prev)) !== JSON.stringify(watched(now));
        const loud = !!(d.spawn.length || d.despawn.length || d.scene || d.focus || d.ui || d.disabled || d.broken.length || d.healed.length || d.nonFinite);
        const quiet = !changes.length && !folded.length && !events.length && !loud && !wchange;
        const sig = quiet ? "quiet" : loud ? "" : JSON.stringify([changes.map(([k, a, b]) => now.f32.has(k) ? `${k}${b > a ? "↑" : "↓"}` : `${k}${b - a}`), folded, events.map(([n, c]) => `${n}${c}`), ui(d)]);
        prev = now;
        if (run && sig && run.sig === sig && run.b === t - 1) { run.b = t; run.l = now; continue; }
        flush();
        const same = [...changes.map(([k, a, b]) => now.f32.has(k) ? `${k}${b > a ? "↑" : "↓"}` : `${k}${b - a < 0 ? "" : "+"}${b - a}`), ...folded.map(([c, n]) => `${c}×${n}`), ...events.map(([n, c]) => `!${n}×${c}`), ...ui(d)];
        const line = quiet ? (o.json ? { t, quiet: true } : `t${t} no change${wtext(now)}`)
          : o.json ? jsonLine({ ...d, changes, folded, events }, watched(now)) : textLine({ ...d, changes, folded, events }, now, cap) + wtext(now);
        run = { a: t, b: t, sig, line, same, keys: changes.map(([k]) => k), l: now };
      }
    }
  } finally { flush(); }
  const end = look();
  hist.end = end; hist.ticks = p.tick; hist.f32 = end.f32;
  const summary = { end: p.tick, hash: p.hash(), ...(end.alive && { alive: end.alive.size }), ...(end.scene && { scene: end.scene }), faults: faulted ? 1 : 0,
    ...(faulted !== undefined && { fault: faulted }), nonFinite: nonFinite ?? null, broken: end.broken, lines: shown, ...(hidden && { hidden }) };
  if (!o.json && hidden) out.push(`… ${hidden} more lines not shown: raise --max-lines, start later with --from T, or narrow with --only/--watch`);
  out.push(o.json ? summary : `end t${p.tick} hash=${summary.hash}${end.alive ? ` alive=${end.alive.size}` : ""}${end.scene ? ` scene=${end.scene}` : ""} faults=${summary.faults} nonFinite=${nonFinite ?? "none"} broken=${end.broken.length ? end.broken.join(",") : "none"}`);
  return { out, summary, hist, ok: !faulted && !end.broken.length };
}

const ui = (d: Delta) => d.ui ? d.ui.map(x => x.replace(/ .*/, "")) : [];

function diff(t: number, a: Look, b: Look, p: Play, evNames: string[], ev: Game["meta"]["events"]): Delta {
  const d: Delta = { t, changes: [], folded: [], spawn: [], despawn: [], events: [], broken: b.broken.filter(x => !a.broken.includes(x)), healed: a.broken.filter(x => !b.broken.includes(x)) };
  const born = b.alive && a.alive ? [...b.alive].filter(i => !a.alive!.has(i)) : [], died = a.alive && b.alive ? [...a.alive].filter(i => !b.alive!.has(i)) : [];
  const skip = new Set([...born, ...died]), ent = (k: string) => { const m = /\[(\d+)\]$/.exec(k); return m ? +m[1] : -1; };
  const byCol = new Map<string, [string, number, number][]>();
  for (const [k, v] of b.vals) {
    if (!a.vals.has(k) || skip.has(ent(k))) continue;
    const old = a.vals.get(k)!, f = b.f32.has(k);
    if (num(old, f) === num(v, f)) continue;
    const col = k.replace(/\[\d+\]$/, "");
    if (col === k) d.changes.push([k, old, v]); else { const l = byCol.get(col) ?? []; l.push([k, old, v]); byCol.set(col, l); }
  }
  for (const [col, l] of byCol) if (l.length > 3) d.folded.push([col, l.length]); else d.changes.push(...l);
  for (const i of born) d.spawn.push([i, [...b.vals].filter(([k, v]) => ent(k) === i && v !== 0).map(([k, v]) => `${k.replace(/\[\d+\]$/, "")}=${num(v, b.f32.has(k))}`).slice(0, 6).join(" ")]);
  d.despawn = died;
  for (const n of evNames) {
    const q = ev!.queues.find(q => q.name === n)!, r = readEvents(p.s.sim.memory, ev!, n);
    if (!r.count) continue;
    const named = q.fields.length === q.slots.length;
    d.events.push([n, r.count, r.count <= 3 ? r.records.map(rec => named ? Object.fromEntries(q.fields.map((f, j) => [f.name, num(rec[j], q.slots[j] === "f32")])) : rec) : []]);
  }
  if (a.scene !== b.scene) d.scene = [a.scene, b.scene];
  if (a.focus !== b.focus) d.focus = [a.focus, b.focus];
  if (JSON.stringify(a.texts) !== JSON.stringify(b.texts)) d.texts = b.texts;
  if (d.texts)
    d.ui = a.texts.length === b.texts.length ? b.texts.flatMap((x, i) => x === a.texts[i] ? [] : [`ui[${i}] ${JSON.stringify(a.texts[i])}→${JSON.stringify(x)}`]) : [`ui=${JSON.stringify(b.texts)}`];
  if (JSON.stringify(a.disabled) !== JSON.stringify(b.disabled)) d.disabled = b.disabled;
  return d;
}

const payload = (rs: unknown[]) => rs.map(r => Array.isArray(r) ? `{${r.join(",")}}` : `{${Object.entries(r as object).map(([k, v]) => `${k}:${v}`).join(",")}}`).join("");
function textLine(d: Delta, l: Look, cap: (s: string[]) => string[]) {
  const items = [
    ...(d.fault ? [`FAULT ${JSON.stringify(d.fault)}`] : []),
    ...(d.scene ? [`scene ${d.scene[0] ?? "-"}→${d.scene[1] ?? "-"}`] : []),
    ...d.spawn.map(([i, v]) => `+e${i}${v ? `{${v}}` : ""}`), ...d.despawn.map(i => `-e${i}`),
    ...d.events.map(([n, c, rs]) => `!${n}×${c}${payload(rs)}`),
    ...d.broken.map(x => `BROKEN invariant:${x}`), ...d.healed.map(x => `holds-again invariant:${x}`),
    ...(d.nonFinite ? [`NONFINITE ${d.nonFinite}`] : []),
    ...(d.focus ? [`focus ${JSON.stringify(d.focus[0])}→${JSON.stringify(d.focus[1])}`] : []),
    ...(d.ui ?? []), ...(d.disabled ? [`disabled=${JSON.stringify(d.disabled)}`] : []),
    ...d.changes.map(([k, a, b]) => `${k} ${num(a, l.f32.has(k))}→${num(b, l.f32.has(k))}`),
    ...d.folded.map(([c, n]) => `${c}×${n}`),
  ];
  return `t${d.t} ${cap(items).join(" ")}`;
}
function jsonLine(d: Delta, watch?: Record<string, string>) {
  return { t: d.t, ...(d.changes.length && { changes: Object.fromEntries(d.changes.map(([k, a, b]) => [k, [a, b]])) }), ...(d.folded.length && { folded: Object.fromEntries(d.folded) }),
    ...(d.spawn.length && { spawn: d.spawn.map(([i]) => i) }), ...(d.despawn.length && { despawn: d.despawn }),
    ...(d.events.length && { events: Object.fromEntries(d.events.map(([n, c, rs]) => [n, { count: c, ...(rs.length && { records: rs }) }])) }),
    ...(d.scene && { scene: d.scene[1] ?? null }), ...(d.focus && { focus: d.focus[1] }), ...(d.texts && { ui: d.texts }), ...(d.disabled && { disabled: d.disabled }),
    ...(d.broken.length && { broken: d.broken }), ...(d.healed.length && { healed: d.healed }), ...(d.nonFinite && { nonFinite: d.nonFinite }), ...(watch && { watch }) };
}

// ---------------------------------------------------------------- the run as a scenario file

// expectations of what the run showed, most telling first, at most max: scene changes, the first ticks each event
// fired, focus changes, every resource field that changed (its first change and its end value), i32 columns the
// same way (at most 3 entities a column), the UI texts at the end, then f32 columns' end values. Values are exact:
// the run is deterministic. The agent deletes the ones the spec doesn't promise and fixes the ones it contradicts.
export function toScenario(h: History, script: Segment[], run: Run, name: string, max = 30): Scenario {
  const T = h.ticks, L = h.end, out: Expect[] = [], label = (k: string, t: number) => `${k}@t${t}`;
  for (const [t, s] of h.scenes.filter(([t]) => t > 0).slice(0, 5)) out.push({ label: label("scene", t), at: t, scene: s });
  for (const [n, ts] of h.events) for (const [t, c] of ts.slice(0, 2)) out.push({ label: label(n, t), at: t, event: n, op: "==", value: c });
  for (const [t, f] of h.focus.slice(0, 4)) out.push({ label: label("focus", t), at: t, ui: "focused", value: f as any });
  const field = (k: string): Expect => { const m = /^(.*)\[(\d+)\]$/.exec(k); return m ? { column: m[1], entities: +m[2] } : { resource: k }; };
  const both = (keys: string[]) => keys.flatMap(k => {
    const [t, v] = h.first.get(k)!, e: Expect[] = [{ label: label(k, t), at: t, ...field(k), op: "==", value: v }];
    if (L.vals.has(k) && (t !== T) && (h.changed.get(k)! > 1 || L.vals.get(k) !== v)) e.push({ label: label(k, T), at: T, ...field(k), op: "==", value: L.vals.get(k)! });
    return e;
  });
  const keys = [...h.first.keys()], isCol = (k: string) => k.endsWith("]"), perCol = new Map<string, number>();
  const few = (k: string) => { const c = k.replace(/\[\d+\]$/, ""), n = perCol.get(c) ?? 0; perCol.set(c, n + 1); return n < 3; };
  out.push(...both(keys.filter(k => !isCol(k))));
  out.push(...both(keys.filter(k => isCol(k) && !h.f32.has(k) && few(k))));
  if (L.texts.length && L.texts.length <= 24) out.push({ label: label("ui", T), at: T, ui: "texts", value: L.texts as any });
  for (const k of keys.filter(k => isCol(k) && h.f32.has(k) && L.vals.has(k) && few(k))) out.push({ label: label(k, T), at: T, ...field(k), op: "==", value: L.vals.get(k)! });
  return { name, ...run, script, expect: out.slice(0, max) };
}

// one segment or expectation per line: easy to read and edit
const pretty = (sc: Scenario) => {
  const { script, expect, ...rest } = sc, body = Object.entries(rest).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)},`);
  return `{\n${body.join("\n")}\n  "script": [\n${script.map(s => `    ${JSON.stringify(s)}`).join(",\n")}\n  ],\n  "expect": [\n${expect.map(e => `    ${JSON.stringify(e)}`).join(",\n")}\n  ]\n}\n`;
};

// ---------------------------------------------------------------- kiln play

export const USAGE = "kiln play <file.kiln> [--script '<json>'|file.json] [--press a@10,20] [--hold a@1-30] [--axis a=0.5@5-20] [--point a=x,y@5-9] [--set a=3@5-20] [--random SEED] [--ticks N] [--entities N] [--watch k,..] [--only prefix,..] [--from T] [--at T,..] [--max-lines 60] [--max-items 12] [--json] [--emit-scenario out.scenario.json] [--max-expect 30]";

// the script from the command line: --script, the compact flags, or --random; padded with idle ticks to --ticks
export function scriptFrom(args: string[], actions: Action[]) {
  const flag = (f: string) => { const k = args.indexOf(f); return k < 0 ? undefined : args[k + 1]; };
  const ticks = flag("--ticks") === undefined ? undefined : Number(flag("--ticks"));
  const flags: Flag[] = args.flatMap((a, i) => ["--press", "--hold", "--axis", "--point", "--set"].includes(a) ? [{ kind: a.slice(2) as Flag["kind"], spec: args[i + 1] }] : []);
  const s = flag("--script"), rnd = flag("--random");
  if ([s !== undefined, flags.length > 0, rnd !== undefined].filter(Boolean).length > 1) throw new Error("pass one of --script, the --press/--hold/--axis/--point/--set flags, or --random");
  let script: Segment[], run: Run = {};
  if (s !== undefined) {
    const j = JSON.parse(s.trim().startsWith("[") || s.trim().startsWith("{") ? s : readFileSync(s, "utf8"));
    if (Array.isArray(j)) script = j; else { const { script: sc, expect: _e, name: _n, ...r } = j; script = sc; run = r; }
    if (!Array.isArray(script)) throw new Error("--script is a scenario script [{ \"ticks\": N, \"input\": {...} }...] or a scenario file");
  } else if (rnd !== undefined) script = [{ ticks: ticks ?? 300, random: Number(rnd) }];
  else script = compactScript(flags, actions, ticks);
  const total = script.reduce((n, sg) => n + sg.ticks, 0);
  if (ticks !== undefined && ticks > total) script = [...script, { ticks: ticks - total }];
  return { script, run };
}

// the command's output lines and exit code (main prints them; the MCP kiln_play returns them)
export async function playCommand(args: string[]): Promise<{ lines: string[]; code: number }> {
  const lines: string[] = [], log = (x: string) => lines.push(x), done = (code: number) => ({ lines, code });
  const file = args[0];
  const flag = (f: string) => { const k = args.indexOf(f); return k < 0 ? undefined : args[k + 1]; };
  const n = (f: string) => flag(f) === undefined ? undefined : Number(flag(f));
  const list = (f: string) => flag(f)?.split(",").filter(Boolean);
  const json = args.includes("--json");
  if (!file || file.startsWith("--") || !existsSync(file)) { log(JSON.stringify({ error: "usage", fix: USAGE })); return done(2); }
  const src = readFileSync(file, "utf8"), dir = dirname(resolve(file)), c = compile(src, { dir, contracts: true });
  if (c.errors.length) { for (const e of c.errors) log(JSON.stringify({ file, ...e })); return done(1); }
  const g = game(src, dir, c), actions = g.meta.inputs.flatMap(i => i.actions);
  let script: Segment[], run: Run;
  try { ({ script, run } = scriptFrom(args.slice(1), actions)); }
  catch (e) { log(JSON.stringify({ error: "usage", message: (e as Error).message, fix: USAGE })); return done(2); }
  const entities = n("--entities") ?? run.entities ?? Math.min(100, c.memory!.max);
  const ticks = script.reduce((k, s) => k + s.ticks, 0);
  const head = `kiln play ${file}: ${ticks} ticks, n=${entities}, actions ${actions.map(a => `${a.name}:${a.kind}`).join(" ") || "(none)"}`;
  let r;
  try { r = await play(g, { ...run, entities, script, json, watch: list("--watch"), only: list("--only"), from: n("--from"), at: list("--at")?.map(Number), maxLines: n("--max-lines"), maxItems: n("--max-items") }); }
  catch (e) { log(JSON.stringify({ error: "usage", message: (e as Error).message, fix: USAGE })); return done(2); }
  if (!json) log(head);
  for (const l of r.out) log(typeof l === "string" ? l : JSON.stringify(l));
  const emit = flag("--emit-scenario");
  if (emit) {
    const sc = toScenario(r.hist, script, { ...run, entities }, `kiln play ${args.join(" ").replace(/ --emit-scenario \S+/, "")}`, n("--max-expect") ?? 30);
    writeFileSync(emit, pretty(sc));
    const res = await runScenario(g, sc, {}), bad = res.filter(x => !x.ok);
    const msg = { emitted: emit, expectations: sc.expect.length, passes: !bad.length, ...(bad.length && { failing: bad.slice(0, 5) }),
      fix: "every expectation is what this run showed: delete the ones the spec doesn't promise, correct the ones it contradicts (then fix the code), keep the file next to the game; kiln test runs it" };
    log(json ? JSON.stringify(msg) : `emitted ${emit}: ${sc.expect.length} expectations, ${bad.length ? `${bad.length} FAIL on replay ${JSON.stringify(bad.slice(0, 3))}` : "all pass on replay"}. ${msg.fix}`);
  }
  return done(r.ok ? 0 : 1);
}

export async function main(args: string[]) { const r = await playCommand(args); for (const l of r.lines) console.log(l); return r.code; }
