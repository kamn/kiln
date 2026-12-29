// Aggregation queries: read-only folds over the entities a system would visit.
//
//   system rock?   ( k:Rock -- ) ;                      # a filter: components + where, no outputs
//   system big?    ( k:Rock -- bool )  k.radius 8.0 f> ; # a predicate: one bool output
//   system radius  ( k:Rock -- f32 )   k.radius ;        # a value: one f32 / i32 output
//
//   [ rock? ] count          ( -- i32 )           matched entities (with a predicate: those where it is true)
//   [ radius ] sum / min / max ( -- T )           over the value; empty: 0 / +inf / -inf (i32: 0 / 2147483647 / -2147483648)
//   [ radius ] argmin / argmax ( -- Entity T )    lowest slot with the extreme value, or -1 and min/max identity
//   [ big? ] any / all       ( -- bool )          empty: false / true
//   [ big? ] first           ( -- Entity )        lowest matching slot; -1 when none
//   p [ rock? ] nearest      ( P -- Entity f32 )  closest entity that also has Pos (P is Pos's type, v2 or v3) and
//                                                 matches; ties go to the lowest slot; none: -1 and +inf
//
// The set is exactly what [ s ] each visits: live entities holding every component the system reads, its
// where with / without filters (presence masks, one load and compare per slot), or 0..n without a world handler.
// Slots are visited in ascending order and the system is called once per matched slot, every time (no early
// exit), so sums are reproducible bit for bit and a predicate's needs (Rng) advance the same way on every run.
// Every query needs +World (it reads other entities), so a contract can't use one (K113). Nothing is written.
// ponytail: O(slots ever used) per query; keep a count in a resource if one runs in an inner loop.
import type { Node, Tok } from "./parse";
import { op, u, type Slot } from "./wasm";

export const QUERIES = ["count", "sum", "min", "max", "argmin", "argmax", "any", "all", "first", "nearest"];
const I: Slot = "i32", F: Slot = "f32";

type Scan = {
  on: boolean; bound: (end: number) => number[]; filter: (o: number, f: { want: number; forbid: number; alive?: boolean }) => number[];
  masks: (ps: any[], withs: Tok[], withouts: Tok[], alive?: Tok) => { want: number; forbid: number; alive: boolean }; loads: (ps: any[], o: number) => number[]; col: (t: string, j: number) => number;
};

export function makeQuery(types: Map<string, { slots: Slot[]; column?: number; under?: string }>, scan: Scan) {
  let api: any;
  const run = (ctx: any, q: Extract<Node, { kind: "quot" }>, name: string) => {
    const wi = q.body.length === 1 && q.body[0].kind === "word" ? api.words.get(q.body[0].tok.text) : undefined;
    const outs: string[] = wi?.w.kind === "system" ? wi.w.sig.outs.map((p: any) => p.type) : [];
    const indexed = name === "argmin" || name === "argmax";
    const value = name === "sum" || name === "min" || name === "max" || indexed;
    const T = outs[0], slot = T && types.get(T)!.slots.length === 1 ? types.get(T)!.slots[0] : undefined;
    const ok = wi?.w.kind === "system" && (value ? outs.length === 1 && slot !== undefined && (!indexed || T === F || T === I)
      : name === "any" || name === "all" ? outs.length === 1 && T === "bool" : outs.length === 0 || (outs.length === 1 && T === "bool"));
    if (!ok) throw api.kerr("K101", ctx, `${name} takes a quotation holding exactly one system: ${value ? "one with a single f32 or i32 output, e.g. system radius ( k:Rock -- f32 ) k.radius ;"
      : name === "any" || name === "all" ? "a predicate with one bool output, e.g. system big? ( k:Rock -- bool ) k.radius 8.0 f> ;"
      : "a filter with no outputs, e.g. system rock? ( k:Rock -- ) ; or a predicate with one bool output"}`);
    let P: string | undefined, pt: number[] = [];
    if (name === "nearest") {
      const pos = types.get("Pos");
      if (pos?.column === undefined || pos.slots.some(s => s !== F)) throw api.kerr("K110", ctx, "nearest measures the Pos component; declare component Pos v2 (or v3)");
      P = pos.under ?? "Pos";
      api.take(ctx, [P]);
      pt = api.spill(ctx, P);
    }
    ctx.at = { tok: q.body[0].tok, stack: [...ctx.stack.items] };
    api.effect(ctx, ctx.needs, "World");
    for (const n of wi.needs) api.effect(ctx, ctx.needs, n);
    for (const e of wi.fails) api.effect(ctx, ctx.fails, e);
    const emit = (...bs: number[][]) => api.emit(ctx, ...bs), L = (s: Slot) => api.local(ctx, s);
    const c = wi.w.life ?? { with: [], without: [], alive: undefined }, ins = wi.w.sig.ins;
    const withs = P ? [...c.with, { text: "Pos", line: 0, col: 0 }] : c.with;
    const isF = value && slot === F;
    const acc = L(isF || name === "nearest" ? F : I), best = name === "nearest" || indexed ? L(I) : -1, o = L(I), end = L(I), v = L(value ? slot! : I), d = name === "nearest" ? L(F) : -1;
    const init = name === "min" || name === "argmin" ? (isF ? op.f32(Infinity) : op.i32(0x7fffffff)) : name === "max" || name === "argmax" ? (isF ? op.f32(-Infinity) : op.i32(-0x80000000))
      : name === "all" ? op.i32(1) : name === "first" ? op.i32(-1) : name === "nearest" ? op.f32(Infinity) : isF ? op.f32(0) : op.i32(0);
    emit(init, op.set(acc), best >= 0 ? [...op.i32(-1), ...op.set(best)] : []);
    emit(scan.bound(end), op.i32(0), op.set(o), [0x02, 0x40, 0x03, 0x40], op.get(o), op.get(end), [0x4f, 0x0d, 1]);
    if (scan.on) emit(scan.filter(o, scan.masks(ins, withs, c.without, c.alive)), [0x04, 0x40]);
    // the system's output (or true), into v
    if (outs.length) {
      emit(scan.loads(ins, o), op.call(api.fn(ctx, wi)));
      if (wi.fails.size) api.failCheck(ctx, scan.on ? 3 : 2);
      emit(op.set(v));
    } else emit(op.i32(1), op.set(v));
    const id = [...op.get(o), 0x41, 2, 0x76];
    const sel = (lt: number) => [...op.get(v), ...op.get(acc), ...op.get(v), ...op.get(acc), lt, 0x1b, ...op.set(acc)]; // acc = v <op> acc ? v : acc
    emit(name === "count" ? [...op.get(acc), ...op.get(v), 0x6a, ...op.set(acc)]
      : name === "sum" ? [...op.get(acc), ...op.get(v), isF ? 0x92 : 0x6a, ...op.set(acc)]
      : indexed ? [
          ...op.get(v), ...op.get(acc), name === "argmin" ? (isF ? 0x5d : 0x48) : (isF ? 0x5e : 0x4a),
          ...op.get(best), ...op.i32(-1), 0x46, 0x72,  // accept the first matching slot even at the identity
          ...(isF ? [...op.get(v), ...op.get(v), 0x5b, 0x71] : []), // ignore NaN scores
          0x04, 0x40, ...op.get(v), ...op.set(acc), ...id, ...op.set(best), 0x0b]
      : name === "min" ? (isF ? [...op.get(acc), ...op.get(v), 0x96, ...op.set(acc)] : sel(0x48))
      : name === "max" ? (isF ? [...op.get(acc), ...op.get(v), 0x97, ...op.set(acc)] : sel(0x4a))
      : name === "any" ? [...op.get(acc), ...op.get(v), 0x72, ...op.set(acc)]
      : name === "all" ? [...op.get(acc), ...op.get(v), 0x71, ...op.set(acc)]
      : name === "first" ? [...op.get(v), ...op.get(acc), ...op.i32(-1), 0x46, 0x71, 0x04, 0x40, ...id, ...op.set(acc), 0x0b]
      : [...op.get(v), 0x04, 0x40,                                         // nearest: squared distance, strict < keeps the lowest slot
          ...types.get("Pos")!.slots.flatMap((_, s) => [...op.get(o), ...op.load(F, scan.col("Pos", s)), ...op.get(pt[s]), 0x93, 0x22, ...u(d), ...op.get(d), 0x94, ...(s ? [0x92] : [])]),
          ...op.set(d), ...op.get(d), ...op.get(acc), 0x5d, ...op.get(best), ...op.i32(-1), 0x46, 0x72, 0x04, 0x40, ...op.get(d), ...op.set(acc), ...id, ...op.set(best), 0x0b,
        0x0b]);
    if (scan.on) emit([0x0b]);
    emit(op.get(o), op.i32(4), [0x6a], op.set(o), [0x0c, 0, 0x0b, 0x0b]);
    if (name === "nearest") { emit(op.get(best), op.get(acc), [0x91]); api.push(ctx, "Entity", F); return; }
    if (indexed) { emit(op.get(best), op.get(acc)); api.push(ctx, "Entity", T); return; }
    emit(op.get(acc));
    api.push(ctx, name === "first" ? "Entity" : name === "any" || name === "all" ? "bool" : name === "count" ? I : T);
  };
  return { run, set api(a: unknown) { api = a; } };
}
