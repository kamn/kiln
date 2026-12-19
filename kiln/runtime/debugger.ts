// Kiln debugger core: one Session (runtime/session.ts), an input log (one resolved record per tick) and a
// ring of snapshots. Any recorded tick is reachable exactly: rewind restores the nearest snapshot at or
// before it and re-simulates from the log. Used by mcp/debug-tools.ts (through debug/session.ts, which adds
// open() for .kiln files) and, in the runtime bundle, by docs/kiln-debugger.html.
//
// The timeline works like a tape: `tick` is the cursor, `end` the number of recorded ticks.
//   step(k)          replays the log while tick < end, then extends it with the sticky input
//   step(k, inputs)  branches: the recorded future after the cursor is discarded, then inputs are recorded
//   rewind(t)        seeks to any 0 <= t <= end (backwards or forwards)
// diff and history seek and then put the cursor back; bisect leaves it on the tick it found.
import { snapshot, restore, hash } from "../src/snapshot";
import type { SnapLayout } from "../src/snap";
import { load, type Sim } from "./load";
import { Session, resolve, type Opts as SessionOpts, type Rec } from "./session";
import type { Action, Meta } from "./meta";

export type { Meta, Rec };
export type Opts = SessionOpts & { every?: number; capacity?: number };

// a debugger on module bytes (box3d: box3d-kiln.wasm, for a program with extern Physics ports)
export async function fromBytes(bytes: Uint8Array, m: Meta, o: Opts = {}, link: { box3d?: Uint8Array } = {}): Promise<Debugger> {
  return new Debugger(await load(bytes, link), m, o);
}

// ---------------------------------------------------------------- expressions
// A watch/bisect condition is a JS-like expression over column names, evaluated per entity:
//   Pos.y < 0      !finite(Vel.x)      nonfinite      scene == GameOver && Game.score >= 3
// Names: columns, i (entity), n, tick, scene, scene names, state slots (Game.s); functions finite abs
// min max sqrt floor. Each token is checked against these, so the generated function runs nothing else.
const FNS: Record<string, string> = { finite: "Number.isFinite", abs: "Math.abs", min: "Math.min", max: "Math.max", sqrt: "Math.sqrt", floor: "Math.floor" };
const TOKEN = /\s+|\d+\.?\d*(?:e[+-]?\d+)?|\.\d+|[A-Za-z_][\w.@]*|&&|\|\||[<>=!]=?|[-+*/%(),?:]/y;

export type Expr = { src: string; perEntity: boolean; cols: number[]; f: (i: number) => boolean };

// ---------------------------------------------------------------- the session

const hex = (h: number) => h.toString(16).padStart(8, "0");
const fmt = (v: number) => Number.isFinite(v) ? +v.toPrecision(7) : String(v); // JSON has no NaN/Infinity
const LIMIT = 20;

export class Debugger {
  tick = 0;
  log: Rec[] = [];                       // log[t] produced tick t + 1
  snaps = new Map<number, Uint8Array>(); // tick -> snapshot; 0 is never evicted
  readonly s: Session; readonly every: number; readonly capacity: number;
  private f32: Float32Array; private i32: Int32Array; private u32: Uint32Array;

  constructor(public sim: Sim, public m: Meta, o: Opts = {}) {
    this.s = new Session(sim, m, o);
    this.f32 = sim.f32; this.i32 = sim.i32; this.u32 = sim.u32;
    this.every = Math.max(1, o.every ?? 10); this.capacity = Math.max(1, o.capacity ?? 256);
    this.snaps.set(0, snapshot(sim));
  }
  get n() { return this.s.n; } get seed() { return this.s.seed; } get dt() { return this.s.dt; }
  get viewport() { return this.s.viewport; } get perTick() { return this.s.perTick; } get init() { return this.s.init; }
  get layout(): SnapLayout { return this.sim.layout; } get actions(): Map<string, Action> { return this.s.actions; }

  get end() { return this.log.length; }
  hash() { return hex(hash(this.sim)); }

  private resolve(partial: Record<string, unknown> = {}): Rec {
    return resolve(this.actions.values(), this.log[this.tick - 1] ?? {}, partial, k => this.s.action(k));
  }

  // one tick from a resolved record; snapshots every `every` ticks into the ring
  private advance(rec: Rec) {
    this.s.step(rec);
    this.tick++;
    if (this.tick % this.every === 0 && !this.snaps.has(this.tick)) {
      this.snaps.set(this.tick, snapshot(this.sim));
      if (this.snaps.size > this.capacity + 1) this.snaps.delete(Math.min(...[...this.snaps.keys()].filter(t => t > 0)));
    }
  }

  step(ticks?: number, inputs?: Record<string, unknown>[]) {
    const T = ticks ?? Math.max(1, inputs?.length ?? 1);
    let replayed = 0;
    if (inputs) this.truncate();
    for (let t = 0; t < T; t++) replayed += this.next(inputs?.[t]);
    return { tick: this.tick, end: this.end, hash: this.hash(), ...(replayed && { replayed }), ...this.nonFinite() };
  }

  // one tick: replay the log if the cursor is inside it, else record (sticky + partial); 1 if replayed
  private next(partial?: Record<string, unknown>) {
    if (!partial && this.tick < this.end) { this.advance(this.log[this.tick]); return 1; }
    if (this.tick < this.end) this.truncate();
    const rec = this.resolve(partial);
    this.log.push(rec);
    this.advance(rec);
    return 0;
  }

  // drop the recorded future after the cursor
  private truncate() {
    this.log.length = this.tick;
    for (const t of this.snaps.keys()) if (t > this.tick) this.snaps.delete(t);
  }

  rewind(to: number) {
    if (!Number.isInteger(to) || to < 0 || to > this.end) throw new Error(`tick ${to} is not recorded: 0..${this.end}`);
    if (to !== this.tick) {
      const from = Math.max(...[...this.snaps.keys()].filter(t => t <= to));
      if (!(to > this.tick && from <= this.tick)) { restore(this.sim, this.snaps.get(from)!); this.tick = from; }
      while (this.tick < to) this.advance(this.log[this.tick]);
    }
    return { tick: this.tick, end: this.end, hash: this.hash() };
  }

  // ---- reading

  private column(k: number, i: number) { return this.m.kinds[k] === "f32" ? this.f32[k * this.layout.max + i] : this.i32[k * this.layout.max + i]; }
  private count() { return this.u32[this.layout.state.at / 4]; }

  // exact name or prefix ("Pos" -> Pos.x Pos.y Pos.z)
  columnsOf(want: string[]) {
    return want.flatMap(w => {
      const ks = this.m.columns.flatMap((c, k) => c === w || c.startsWith(w + ".") ? [k] : []);
      if (!ks.length) throw new Error(`unknown column ${w}; columns: ${this.m.columns.join(" ")}`);
      return ks;
    }).filter((k, j, a) => a.indexOf(k) === j);
  }

  slots() {
    const s: Record<string, number | string> = {}, { at, slots } = this.layout.state;
    slots.forEach((name, j) => {
      const [key, kind] = name.split(":"), raw = kind === "f32" ? fmt(this.f32[at / 4 + j]) : this.i32[at / 4 + j];
      s[key] = (key === "scene" || key === "scene.next") ? this.m.scenes[raw as number] ?? raw : raw;
    });
    return s;
  }

  private nonFinite() {
    let count = 0; const first: object[] = [];
    this.m.kinds.forEach((kind, k) => {
      if (kind !== "f32") return;
      for (let i = 0; i < this.n; i++) { const v = this.f32[k * this.layout.max + i]; if (!Number.isFinite(v) && count++ < 5) first.push({ column: this.m.columns[k], entity: i, value: String(v) }); }
    });
    return count ? { nonFinite: { count, first } } : {};
  }

  state(q: { columns?: string[]; range?: [number, number]; indices?: number[] } = {}) {
    const ks = this.columnsOf(q.columns ?? this.m.columns), n = this.count();
    const [a, b] = q.range ?? [0, Math.min(n, 8)];
    const ids = q.indices ?? Array.from({ length: Math.max(0, Math.min(b, n) - a) }, (_, j) => a + j);
    const values: Record<string, (number | string)[]> = {};
    for (const k of ks) values[this.m.columns[k]] = ids.map(i => i < n ? fmt(this.column(k, i)) : "dead");
    const slots = this.slots();
    return { tick: this.tick, end: this.end, hash: this.hash(), ...(this.m.scenes.length && { scene: slots.scene }), slots, ...(this.tick > 0 && { input: this.log[this.tick - 1] }),
      entities: q.indices ?? [a, a + ids.length], values };
  }

  // ---- comparing ticks

  private grab() {
    const n = this.count(), L = this.layout;
    return { n, hash: this.hash(), slots: this.slots(), cols: L.columns.map((_, k) => this.u32.slice(k * L.max, k * L.max + n)) };
  }

  diff(a: number, b: number, o: { columns?: string[]; limit?: number } = {}) {
    const back = this.tick, ks = this.columnsOf(o.columns ?? this.m.columns), limit = o.limit ?? LIMIT;
    this.rewind(a); const A = this.grab();
    this.rewind(b); const B = this.grab();
    this.rewind(back);
    const val = (k: number, w: number | undefined) => w === undefined ? null : fmt(this.m.kinds[k] === "f32" ? new Float32Array(new Uint32Array([w]).buffer)[0] : w | 0);
    const perCol: Record<string, number> = {}, rows: Record<string, unknown>[] = [];
    let changed = 0;
    for (let i = 0; i < Math.max(A.n, B.n); i++) {
      const row: Record<string, unknown> = { entity: i };
      for (const k of ks) if (A.cols[k][i] !== B.cols[k][i]) {
        perCol[this.m.columns[k]] = (perCol[this.m.columns[k]] ?? 0) + 1;
        row[this.m.columns[k]] = [val(k, A.cols[k][i]), val(k, B.cols[k][i])];
      }
      if (Object.keys(row).length > 1) { changed++; if (rows.length < limit) rows.push(row); }
    }
    const slots: Record<string, unknown> = {};
    for (const k in A.slots) if (A.slots[k] !== B.slots[k]) slots[k] = [A.slots[k], B.slots[k]];
    return { a, b, hash: [A.hash, B.hash], ...(Object.keys(slots).length && { slots }),
      changed: { entities: changed, columns: perCol }, entities: rows, ...(changed > rows.length && { truncated: changed - rows.length }) };
  }

  history(entity: number, columns: string[], from: number, to: number) {
    if (to < from || to - from > 100000) throw new Error("need from <= to, at most 100000 ticks apart");
    if (to > this.end) throw new Error(`tick ${to} is not recorded: 0..${this.end}; step further first`);
    const back = this.tick, ks = this.columnsOf(columns), values: Record<string, (number | string)[]> = {};
    for (const k of ks) values[this.m.columns[k]] = [];
    this.rewind(from);
    for (;;) {
      for (const k of ks) values[this.m.columns[k]].push(entity < this.count() ? fmt(this.column(k, entity)) : "dead");
      if (this.tick >= to) break;
      this.advance(this.log[this.tick]);
    }
    this.rewind(back);
    return { entity, from, to, values };
  }

  // ---- conditions

  expr(src: string): Expr {
    let js = "", perEntity = false, m: RegExpExecArray | null;
    const cols: number[] = [], slots = this.layout.state.slots.map(s => s.split(":")[0]);
    TOKEN.lastIndex = 0;
    for (let at = 0; at < src.length; at = TOKEN.lastIndex) {
      if (!(m = TOKEN.exec(src))) throw new Error(`watch: unexpected "${src.slice(at, at + 8)}" in ${src}`);
      const t = m[0], k = this.m.columns.indexOf(t);
      if (k >= 0) { js += `v(${k},i)`; perEntity = true; if (!cols.includes(k)) cols.push(k); }
      else if (t === "i" || t === "nonfinite") { js += t === "i" ? "i" : "nf(i)"; perEntity = true; }
      else if (t === "tick" || t === "n") js += `S.${t}()`;
      else if (t === "scene") js += `S.slot(${slots.indexOf("scene")})`;
      else if (this.m.scenes.includes(t)) js += this.m.scenes.indexOf(t);
      else if (slots.includes(t)) js += `S.slot(${slots.indexOf(t)})`;
      else if (t in FNS) js += FNS[t];
      else if (t === "true" || t === "false") js += t;
      else if (t === "==" || t === "!=") js += t + "=";
      else if (t === "=") throw new Error(`watch: write == to compare, in ${src}`);
      else if (/^[A-Za-z_]/.test(t)) {
        const sub = this.m.columns.filter(c => c.startsWith(t + "."));
        throw new Error(sub.length ? `watch: ${t} has columns ${sub.join(" ")}; name one` : `watch: unknown name ${t}; columns: ${this.m.columns.join(" ")}${this.m.scenes.length ? `; scenes: ${this.m.scenes.join(" ")}` : ""}`);
      } else js += t;
    }
    if (this.m.scenes.length === 0 && js.includes("S.slot(-1)")) throw new Error("watch: this program has no scenes");
    const S = { tick: () => this.tick, n: () => this.n, slot: (j: number) => this.i32[this.layout.state.at / 4 + j] };
    const f32 = this.m.kinds.flatMap((kd, k) => kd === "f32" ? [k] : []);
    const v = (k: number, i: number) => this.column(k, i);
    const nf = (i: number) => f32.some(k => !Number.isFinite(this.f32[k * this.layout.max + i]));
    let g: Function;
    try { g = new Function("v", "nf", "S", "i", `return !!(${js});`); } catch { throw new Error(`watch: cannot parse ${src}`); }
    return { src, perEntity, cols, f: (i: number) => g(v, nf, S, i) };
  }

  // entities for which e holds now; [-1] when e names no entity and holds
  matches(e: Expr): number[] {
    if (!e.perEntity) return e.f(-1) ? [-1] : [];
    const out: number[] = [];
    for (let i = 0, n = this.count(); i < n; i++) if (e.f(i)) out.push(i);
    return out;
  }

  private report(e: Expr, hits: number[]) {
    const shown = hits.slice(0, LIMIT).filter(i => i >= 0), values: Record<string, unknown[]> = {};
    for (const k of e.cols) values[this.m.columns[k]] = shown.map(i => fmt(this.column(k, i)));
    return { tick: this.tick, hash: this.hash(), ...(e.perEntity && { entities: shown, count: hits.length, values }) };
  }

  // run forward until e becomes true: for a new entity, or (with no entity in it) at all.
  // Replays the log while it can, then extends it with the sticky input.
  watch(src: string, max?: number) {
    const e = this.expr(src), start = this.tick, limit = max ?? (this.tick < this.end ? this.end - this.tick : 600);
    let prev = new Set(this.matches(e));
    const already = prev.size;
    for (let t = 0; t < limit; t++) {
      this.next();
      const now = this.matches(e), fresh = now.filter(i => !prev.has(i));
      if (fresh.length) return { hit: true, expr: src, from: start, ...this.report(e, fresh), ...(already && { alreadyTrue: already }) };
      prev = new Set(now);
    }
    return { hit: false, expr: src, from: start, tick: this.tick, end: this.end, hash: this.hash(), ...(already && { alreadyTrue: already }) };
  }

  // first tick in (from, to] where e holds, given it is false at from and true at to. Binary search with
  // rewind, so it is exact when e stays true once it becomes true; otherwise it finds some false->true edge.
  bisect(src: string, from = 0, to = this.end) {
    const e = this.expr(src), holds = (t: number) => (this.rewind(t), this.matches(e).length > 0);
    if (holds(from)) throw new Error(`bisect: ${src} already holds at tick ${from}; pass an earlier from`);
    if (!holds(to)) throw new Error(`bisect: ${src} does not hold at tick ${to}; step further or use kiln_debug_watch`);
    let lo = from, hi = to, probes = 2;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; probes++; if (holds(mid)) hi = mid; else lo = mid; }
    this.rewind(hi);
    return { first: hi, expr: src, probes, ...this.report(e, this.matches(e)) };
  }
}
