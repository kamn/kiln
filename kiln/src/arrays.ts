// Fixed-capacity arrays (T[N]) and read-only data tables (T[]).
//
// T[N]: a value, like a record. Its slots are the length (i32) then N elements of T, flattened, so an array
// lives on the wasm stack and in locals, is copied by value, and as a component field becomes 1 + N*slots(T)
// columns named C.len, C.0, C.0.x, ... (snapshots, hashing and hot reload see it as ordinary columns).
// Invariant: elements at or past len are zero, so equal arrays have equal slots (tests compare slots, and the
// state hash is canonical).
// Indexing doesn't copy (README "Indexing: lazy values"): a resource field is a view of its memory (Mem below), so
// at / len are a load, set / push / swap-remove / clear followed by the field's setter store what changes, and the
// loops run over memory; a value in locals is indexed with a select chain (N <= SMALL) or a br_table. A copy (a word
// input or output, building a new array with set / push / pop / swap-remove) moves 1 + N*slots(T) values, so
// capacity * slots(T) is capped at 256 (MAX_SLOTS); a resource field, never copied, at 4096 (MAX_MEM). Bigger,
// constant data belongs in a data table.
//
// T[]: a data table (src/data.ts): one i32, the address of [len, rows...] in a read-only data segment. The
// same words read it (len at each-in find count sum index-of), with real loops instead of unrolling.
//
// Faults: at / set / swap-remove with an index outside 0..len-1 trap in every build with K204 out-of-range;
// the record is read from exported globals like K201 (src/contracts.ts fault()). push on a full array raises
// the built-in error Full, pop on an empty one Empty: those are game conditions, so they are typed fails.
import type { Node, Tok } from "./parse";
import { op, u, type Module, type Slot } from "./wasm";

const I: Slot = "i32", F: Slot = "f32";
export const MAX_SLOTS = 256, MAX_MEM = 4096; // values in an array; in a resource field (indexed in place, never copied)
const SMALL = 8; // up to this capacity a runtime index on a value is a select chain and loops unroll; above it, br_table

// a lazy value (src/compile.ts LRec): an array in memory as [len, elements...] at base + off (res: the setter that
// writes it back whole, for a resource field), or a value whose slots are these locals (a variable)
export type Lazy = { base: number[]; off: number; res?: string } | { locals: number[] };
type Mem = { base: number[]; off: number; res?: string };
type Src = Mem | { ls: number[] }; // where an operation finds its array: memory, or locals holding the flat value
const isMem = (s: Src): s is Mem => "base" in s;
type LRec = { lz: Lazy };

type TypeDef = { slots: Slot[]; under?: string; fields?: unknown; error?: number; array?: { elem: string; cap: number }; table?: { elem: string }; big?: boolean };
type Stack = { items: string[]; min: number; diverged: boolean };
type Ctx = { word: string; stack: Stack; at: { tok: Tok; stack: string[] }; depth: number; next?: Node; skip?: boolean };
export type RangeSite = { word: string; op: string; line: number; col: number; max?: number }; // max: a while loop's bound (K207)
export type Api = {
  take: (ctx: any, ts: string[]) => string[]; push: (ctx: any, ...ts: string[]) => void; emit: (ctx: any, ...bs: number[][]) => void;
  spill: (ctx: any, t: string) => number[]; local: (ctx: any, s: Slot) => number; slots: (ts: string[]) => Slot[];
  branch: (ctx: any, body: Node[], depth: number) => { code: number[]; st: Stack }; finish: (ctx: any, items: string[] | undefined, low: number) => void;
  kerr: (code: string, ctx: any, fix: string, extra?: object) => unknown;
  raise: (ctx: any, err: string, extraDepth: number) => number[]; // records the fail; code that raises it from inside extraDepth blocks
  assignable: (t: string, want: string) => boolean;
  // lazy values (src/compile.ts): take without materializing, push one, materialize a taken one, materialize everything
  takeL: (ctx: any, ts: string[]) => [string[], (LRec | undefined)[]]; pushLazy: (ctx: any, t: string, lz: Lazy) => void;
  mat: (ctx: any, r: LRec) => void; matAll: (ctx: any) => void; holdsArray: (t: string) => boolean;
  claim: (ctx: any, setter: string) => void; // a resource setter's checks and effect (src/resources.ts)
};

export const bigFix = (t: string) => `${t} holds more than ${MAX_SLOTS} values, so it can only be a resource field, used in place: at, len, cap, set / push / clear / swap-remove written straight back (R.f k v set R.set-f), each-in / find / count / sum / index-of whose quotation writes nothing, and a name bound to it (R.f :> xs) until something may write memory. Anything that needs a copy (a word input, a component, a stack shuffle, a write while it is still in use) is this error`;
export const OPS = ["len", "cap", "at", "set", "push", "pop", "clear", "swap-remove", "index-of", "sum"];
export const COMBINATORS = ["each-in", "find", "count"];

// elide: K204 sites (word:line:col:op) proved in range (kiln prove, src/vc.ts elidable): no check is emitted there, the site keeps its number
export function makeArrays(m: Module, types: Map<string, TypeDef>, def: (t: string, tok: Tok) => TypeDef, fail: (code: string, tok: Tok, fix: string) => unknown, elide?: Set<string>) {
  let api!: Api;
  const sites: RangeSite[] = [];
  let g: { site: number; index: number; len: number } | undefined;

  // "Item[24]" and "v2[]" become types on first use. mem: a resource field's type, which may hold up to MAX_MEM values
  // (big: only ever used in place, see bigUse)
  const ensure = (t: string, tok: Tok, mem = false): TypeDef | undefined => {
    const r = /^(.+)\[(\d*)\]$/.exec(t);
    if (!r) return undefined;
    if (types.has(t)) { if (types.get(t)!.big && !mem) throw bigUse(t, tok); return types.get(t); }
    const e = def(r[1], tok);
    if (e.error !== undefined || r[1] === "World") throw fail("K101", tok, `${r[1]} can't be an array element; use a number, record, enum or v2/v3`);
    if (r[2] === "") { // a data table
      if (/\[\d*\]$/.test(r[1])) throw fail("K101", tok, `a data table's rows can't be arrays; flatten ${r[1]} into record fields`);
      const d: TypeDef = { slots: [I], table: { elem: r[1] } };
      types.set(t, d);
      return d;
    }
    const cap = +r[2], n = cap * e.slots.length;
    if (!Number.isSafeInteger(cap) || cap < 1 || Math.max(cap, n) > (mem ? MAX_MEM : MAX_SLOTS))
      throw fail("K100", tok, `${t} holds ${n} values; an array holds 1 to ${MAX_SLOTS} (capacity times the element's slots), a resource field up to ${MAX_MEM}. Use a smaller capacity, a resource field, or a data table (data name ${r[1]}[] ...) for constant data`);
    const d: TypeDef = { slots: [I, ...Array.from({ length: cap }, () => e.slots).flat()], array: { elem: r[1], cap }, ...(n > MAX_SLOTS ? { big: true } : {}) };
    types.set(t, d);
    return d;
  };

  const bigUse = (t: string, tok: Tok) => fail("K100", tok, bigFix(t));
  // the array or table behind a type, through component aliases (component Inv i32[8])
  type Info = { flat: true; elem: string; cap: number; es: Slot[] } | { flat: false; elem: string; es: Slot[] };
  const info = (t: string | undefined): Info | undefined => {
    const d = t === undefined ? undefined : types.get(t);
    if (!d) return undefined;
    if (d.array) return { flat: true, elem: d.array.elem, cap: d.array.cap, es: types.get(d.array.elem)!.slots };
    if (d.table) return { flat: false, elem: d.table.elem, es: types.get(d.table.elem)!.slots };
    return d.under ? info(d.under) : undefined;
  };

  // ---- runtime fault K204: record the site, index and length, then trap ----
  const check = (ctx: Ctx, opName: string, idx: number, len: number[]) => {
    g ??= { site: m.globals.push(I) - 1, index: m.globals.push(I) - 1, len: m.globals.push(I) - 1 };
    const site = sites.push({ word: ctx.word.replace(/\/body$/, ""), op: opName, line: ctx.at.tok.line, col: ctx.at.tok.col });
    if (elide?.has(`${sites[site - 1].word}:${sites[site - 1].line}:${sites[site - 1].col}:${opName}`)) return [];
    return [...op.get(idx), ...len, 0x49, 0x45, 0x04, 0x40, // index <u len, else:
      ...op.i32(site), ...op.gset(g.site), ...op.get(idx), ...op.gset(g.index), ...len, ...op.gset(g.len), 0x00, 0x0b];
  };

  // where the array is: a lazy item as it is, else the value spilled into fresh locals (a table: its address)
  const srcOf = (ctx: Ctx, t: string, a: Info, r?: LRec): Src => {
    if (r) return "locals" in r.lz ? { ls: r.lz.locals } : r.lz;
    const ls = api.spill(ctx, t);
    return a.flat ? { ls } : { base: op.get(ls[0]), off: 0 };
  };
  const lenOf = (s: Src) => isMem(s) ? [...s.base, ...op.load(I, s.off)] : op.get(s.ls[0]);
  // element k (a constant) of a flat array in locals la
  const elemK = (a: Info, la: number[], k: number) => a.es.flatMap((_, j) => op.get(la[1 + k * a.es.length + j]));
  // jump to case k = idx (0..n-1, already checked) in O(1): n nested blocks and a br_table. out: the cases' results
  const dispatch = (n: number, idx: number[], out: Slot[], kase: (k: number) => number[]) => [
    0x02, ...m.blockType([], out), ...Array.from({ length: n }, () => [0x02, 0x40]).flat(),
    ...idx, 0x0e, ...u(n - 1), ...Array.from({ length: n - 1 }, (_, k) => u(k)).flat(), ...u(n - 1),
    ...Array.from({ length: n }, (_, k) => [0x0b, ...kase(k), 0x0c, ...u(n - 1 - k)]).flat(), 0x0b];
  // element at a runtime index of a flat array in locals la: a select chain over all N (small N), else a br_table
  const elemAt = (a: Info & { flat: true }, la: number[], idx: number) => a.cap > SMALL ? dispatch(a.cap, op.get(idx), a.es, k => elemK(a, la, k)) : a.es.flatMap((_, j) => [
    ...op.get(la[1 + j]),
    ...Array.from({ length: a.cap - 1 }, (_, k) => [...op.get(la[1 + (k + 1) * a.es.length + j]), ...op.get(idx), ...op.i32(k + 1), 0x47, 0x1b]).flat(), // select(acc, e_k, idx != k)
  ]);
  // in memory: the address of element idx (its slots at offset off + 4 + 4j), and its slots loaded
  const addr = (a: Info, s: Mem, idx: number[]) => [...s.base, ...idx, ...op.i32(a.es.length * 4), 0x6c, 0x6a];
  const rowAt = (ctx: Ctx, a: Info, s: Mem, idx: number[]) => {
    if (a.es.length === 1) return [...addr(a, s, idx), ...op.load(a.es[0], s.off + 4)];
    const p = api.local(ctx, I);
    return [...addr(a, s, idx), ...op.set(p), ...a.es.flatMap((t, j) => [...op.get(p), ...op.load(t, s.off + 4 + 4 * j)])];
  };
  const unrolled = (a: Info, s: Src) => a.flat && a.cap <= SMALL; // small: unroll (in memory: loads at fixed offsets)

  // every element k < len (and while `more` holds): body at depth +1 (small flat: an if per element) or +2 (a loop)
  const iterate = (ctx: Ctx, a: Info, s: Src, ps: Slot[], body: (i: number[], e: number[]) => number[], more: number[] = []) => {
    const bt = m.blockType(ps, ps), and = more.length ? [...more, 0x71] : [];
    if (unrolled(a, s)) return Array.from({ length: (a as { cap: number }).cap }, (_, k) =>
      [...op.i32(k), ...lenOf(s), 0x48, ...and, 0x04, ...bt, ...body(op.i32(k), isMem(s) ? a.es.flatMap((t, j) => [...s.base, ...op.load(t, s.off + 4 + 4 * (k * a.es.length + j))]) : elemK(a, s.ls, k)), 0x0b]).flat();
    const i = api.local(ctx, I), n = api.local(ctx, I);
    const e = isMem(s) ? rowAt(ctx, a, s, op.get(i)) : dispatch((a as { cap: number }).cap, op.get(i), a.es, k => elemK(a, s.ls, k));
    return [...lenOf(s), ...op.set(n), ...op.i32(0), ...op.set(i), 0x02, ...bt, 0x03, ...bt,
      ...op.get(i), ...op.get(n), 0x4e, ...(more.length ? [...more, 0x45, 0x72] : []), 0x0d, 1,
      ...body(op.get(i), e),
      ...op.get(i), ...op.i32(1), 0x6a, ...op.set(i), 0x0c, 0, 0x0b, 0x0b];
  };
  const depthOf = (a: Info, s: Src) => (unrolled(a, s) ? 1 : 2);

  const arrayArg = (ctx: Ctx, x: string, below: number) => { // the array or table `below` values under the top
    const t = ctx.stack.items[ctx.stack.items.length - 1 - below], a = info(t);
    if (!a) throw api.kerr("K101", ctx, `${x} takes an array (T[N]) or a data table (T[])${below ? ` with ${below} value(s) above it` : " on top of the stack"}; found ${t ?? "nothing"}`, { found: ctx.stack.items.slice(-1 - below) });
    return { t: t!, a };
  };
  const writable = (ctx: Ctx, x: string, a: Info): asserts a is Info & { flat: true } => {
    if (!a.flat) throw api.kerr("K101", ctx, `${x} changes an array, but this is a data table, which is read-only; copy the rows you need into an array (T[N]) first`);
  };
  // `R.f k v set R.set-f`, `R.f v push R.set-f`, `R.f k swap-remove R.set-f`, `R.f clear R.set-f`: the array is resource field f and the next word writes it back, so
  // only the element (and len) change in memory. Returns the view when that is the case.
  const writeBack = (ctx: Ctx, r: LRec | undefined): Mem | undefined => {
    const lz = r?.lz as Mem | undefined, n = ctx.next;
    return lz?.res && n?.kind === "word" && n.tok.text === lz.res ? lz : undefined;
  };
  const claim = (ctx: Ctx, s: Mem, t: string) => { // what R.set-f does first: materialize what reads memory, K113, +R
    const at = ctx.at;
    ctx.at = { tok: (ctx.next as { tok: Tok }).tok, stack: [...ctx.stack.items, t] };
    api.matAll(ctx);
    api.claim(ctx, s.res!);
    ctx.at = at;
    ctx.skip = true;
  };

  // ---- words. Returns false when x is not an array word, so user words of the same name keep working ----
  const word = (ctx: Ctx, x: string): boolean => {
    if (/^.+\[\d+\]$/.test(x) && ensure(x, ctx.at.tok)) { // T[N] alone: an empty array
      api.emit(ctx, ...types.get(x)!.slots.map(op.zero));
      api.push(ctx, x);
      return true;
    }
    if (COMBINATORS.includes(x)) throw api.kerr("K100", ctx, `${x} takes a literal quotation written right before it: arr [ ... ] ${x}`);
    if (!OPS.includes(x)) return false;
    const { emit, spill, push, takeL } = api;
    const below = { len: 0, cap: 0, at: 1, set: 2, push: 1, pop: 0, clear: 0, "swap-remove": 1, "index-of": 1, sum: 0 }[x]!;
    const { t, a } = arrayArg(ctx, x, below);
    const elem = a.elem;
    const mats = (rs: (LRec | undefined)[]) => rs.forEach(r => r && api.mat(ctx, r));
    switch (x) {
      case "len": { const [, [r]] = takeL(ctx, [t]); emit(ctx, lenOf(srcOf(ctx, t, a, r))); push(ctx, I); return true; }
      case "cap": {
        if (!a.flat) throw api.kerr("K101", ctx, `a data table has no capacity; use len`);
        const [, [r]] = takeL(ctx, [t]);
        emit(ctx, r ? [] : types.get(t)!.slots.map(() => 0x1a), op.i32(a.cap)); push(ctx, I); return true;
      }
      case "at": {
        const [, [r]] = takeL(ctx, [t, I]);
        const idx = spill(ctx, I)[0], s = srcOf(ctx, t, a, r);
        emit(ctx, check(ctx, "at", idx, lenOf(s)));
        if (isMem(s) && api.holdsArray(elem)) { // an array (or a record holding one) in memory: a view of it
          const p = api.local(ctx, I);
          emit(ctx, addr(a, s, op.get(idx)), op.set(p));
          api.pushLazy(ctx, elem, { base: op.get(p), off: s.off + 4 });
          return true;
        }
        emit(ctx, isMem(s) ? rowAt(ctx, a, s, op.get(idx)) : elemAt(a as Info & { flat: true }, s.ls, idx));
        push(ctx, elem);
        return true;
      }
      case "set": {
        writable(ctx, x, a);
        const [, [r, , rv]] = takeL(ctx, [t, I, elem]), w = writeBack(ctx, r);
        mats(w ? [rv] : [r, rv]);
        const v = spill(ctx, elem), idx = spill(ctx, I)[0];
        if (w) { // one element, in place
          emit(ctx, check(ctx, "set", idx, lenOf(w)));
          claim(ctx, w, t);
          const p = api.local(ctx, I);
          emit(ctx, addr(a, w, op.get(idx)), op.set(p), ...a.es.map((s, j) => [...op.get(p), ...op.get(v[j]), ...op.store(s, w.off + 4 + 4 * j)]));
          return true;
        }
        const la = spill(ctx, t);
        // the result is N values anyway, so a select per element (straight-line code, no merge of N locals)
        emit(ctx, check(ctx, "set", idx, op.get(la[0])), op.get(la[0]));
        for (let k = 0; k < a.cap; k++) a.es.forEach((_, j) => emit(ctx, op.get(v[j]), op.get(la[1 + k * a.es.length + j]), op.get(idx), op.i32(k), [0x46, 0x1b]));
        push(ctx, t);
        return true;
      }
      case "push": {
        writable(ctx, x, a);
        const [, [r, rv]] = takeL(ctx, [t, elem]), w = writeBack(ctx, r);
        mats(w ? [rv] : [r, rv]);
        const v = spill(ctx, elem);
        if (w) { // the element and len, in place
          const n = api.local(ctx, I);
          emit(ctx, lenOf(w), op.set(n), op.get(n), op.i32(a.cap), [0x4e, 0x04, 0x40], api.raise(ctx, "Full", 1), [0x0b]);
          claim(ctx, w, t);
          const p = api.local(ctx, I);
          emit(ctx, addr(a, w, op.get(n)), op.set(p), ...a.es.map((s, j) => [...op.get(p), ...op.get(v[j]), ...op.store(s, w.off + 4 + 4 * j)]),
            w.base, op.get(n), op.i32(1), [0x6a], op.store(I, w.off));
          return true;
        }
        const la = spill(ctx, t);
        emit(ctx, op.get(la[0]), op.i32(a.cap), [0x4e, 0x04, 0x40], api.raise(ctx, "Full", 1), [0x0b]);
        emit(ctx, op.get(la[0]), op.i32(1), [0x6a]);
        for (let k = 0; k < a.cap; k++) a.es.forEach((_, j) => emit(ctx, op.get(v[j]), op.get(la[1 + k * a.es.length + j]), op.get(la[0]), op.i32(k), [0x46, 0x1b]));
        push(ctx, t);
        return true;
      }
      case "pop": {
        writable(ctx, x, a);
        api.take(ctx, [t]);
        const la = spill(ctx, t), last = api.local(ctx, I);
        emit(ctx, op.get(la[0]), [0x45, 0x04, 0x40], api.raise(ctx, "Empty", 1), [0x0b]);
        emit(ctx, op.get(la[0]), op.i32(1), [0x6b], op.set(last), op.get(last));
        for (let k = 0; k < a.cap; k++) a.es.forEach((s, j) => emit(ctx, op.zero(s), op.get(la[1 + k * a.es.length + j]), op.get(last), op.i32(k), [0x46, 0x1b]));
        emit(ctx, elemAt(a, la, last));
        push(ctx, t, elem);
        return true;
      }
      case "clear": {
        writable(ctx, x, a);
        const [, [r]] = takeL(ctx, [t]), w = writeBack(ctx, r);
        if (w) { // elements past len are already zero: zero the first len (a loop over their 4-byte slots), then len
          claim(ctx, w, t);
          const i = api.local(ctx, I), n = api.local(ctx, I);
          emit(ctx, lenOf(w), op.i32(a.es.length * 4), [0x6c], op.set(n), op.i32(0), op.set(i), [0x02, 0x40, 0x03, 0x40], op.get(i), op.get(n), [0x4e, 0x0d, 1],
            w.base, op.get(i), [0x6a], op.i32(0), op.store(I, w.off + 4), op.get(i), op.i32(4), [0x6a], op.set(i), [0x0c, 0, 0x0b, 0x0b], w.base, op.i32(0), op.store(I, w.off));
          return true;
        }
        emit(ctx, r ? [] : types.get(t)!.slots.map(() => 0x1a), types.get(t)!.slots.flatMap(op.zero));
        push(ctx, t);
        return true;
      }
      case "swap-remove": { // the last element moves into the hole; order is not kept
        writable(ctx, x, a);
        const [, [r]] = takeL(ctx, [t, I]), w = writeBack(ctx, r);
        mats(w ? [] : [r]);
        const idx = spill(ctx, I)[0];
        if (w) { // in place: element len-1 to idx, then zero element len-1 (so idx = len-1 ends zero), len - 1
          emit(ctx, check(ctx, "swap-remove", idx, lenOf(w)));
          claim(ctx, w, t);
          const last = api.local(ctx, I), p = api.local(ctx, I), q = api.local(ctx, I);
          emit(ctx, lenOf(w), op.i32(1), [0x6b], op.set(last), addr(a, w, op.get(idx)), op.set(p), addr(a, w, op.get(last)), op.set(q),
            ...a.es.map((s, j) => [...op.get(p), ...op.get(q), ...op.load(s, w.off + 4 + 4 * j), ...op.store(s, w.off + 4 + 4 * j)]),
            ...a.es.map((s, j) => [...op.get(q), ...op.zero(s), ...op.store(s, w.off + 4 + 4 * j)]),
            w.base, op.get(last), op.store(I, w.off));
          return true;
        }
        const la = spill(ctx, t), last = api.local(ctx, I);
        emit(ctx, check(ctx, "swap-remove", idx, op.get(la[0])), op.get(la[0]), op.i32(1), [0x6b], op.set(last));
        const lv = a.es.map(s => api.local(ctx, s));
        emit(ctx, elemAt(a, la, last), [...lv].reverse().flatMap(op.set), op.get(last));
        for (let k = 0; k < a.cap; k++) a.es.forEach((s, j) => emit(ctx, op.zero(s), op.get(lv[j]), op.get(la[1 + k * a.es.length + j]), op.get(idx), op.i32(k), [0x46, 0x1b], op.get(last), op.i32(k), [0x46, 0x1b]));
        push(ctx, t);
        return true;
      }
      case "index-of": { // first k < len whose element equals the value (f32 compares with f=), else -1
        const [, [r, rv]] = takeL(ctx, [t, elem]);
        mats([rv]);
        const v = spill(ctx, elem), s = srcOf(ctx, t, a, r), res = api.local(ctx, I), tmp = a.es.map(s => api.local(ctx, s));
        emit(ctx, op.i32(-1), op.set(res));
        const eq = (e: number[]) => // e pushes the element; compare slot by slot
           [...e, ...[...tmp].reverse().flatMap(op.set), ...op.i32(1), ...a.es.flatMap((s, j) => [...op.get(tmp[j]), ...op.get(v[j]), s === F ? 0x5b : 0x46, 0x71])];
        emit(ctx, iterate(ctx, a, s, [], (i, e) => [...eq(e), 0x04, 0x40, ...i, ...op.set(res), 0x0b], [...op.get(res), ...op.i32(0), 0x48]), op.get(res));
        push(ctx, I);
        return true;
      }
      case "sum": {
        if (a.es.length !== 1 || !(api.assignable(elem, "i32") || api.assignable(elem, "f32")))
          throw api.kerr("K101", ctx, `sum adds numbers; ${t} holds ${elem}. Use [ ... ] each-in with an accumulator for other element types`);
        const [, [r]] = takeL(ctx, [t]);
        const s = srcOf(ctx, t, a, r), acc = api.local(ctx, a.es[0]);
        emit(ctx, op.zero(a.es[0]), op.set(acc), iterate(ctx, a, s, [], (_, e) => [...op.get(acc), ...e, a.es[0] === F ? 0x92 : 0x6a, ...op.set(acc)]), op.get(acc));
        push(ctx, elem);
        return true;
      }
    }
    return false;
  };

  // ---- [ ... ] T[N] (a literal), arr [ q ] each-in, arr [ pred ] find, arr [ pred ] count ----
  const combinator = (ctx: Ctx, ns: Node[], i: number): number | undefined => {
    const q = ns[i] as Extract<Node, { kind: "quot" }>, a = ns[i + 1];
    if (a?.kind !== "word") return undefined;
    const x = a.tok.text;
    ctx.at = { tok: a.tok, stack: [...ctx.stack.items] };
    if (/\[\d+\]$/.test(x)) { // literal: the quotation pushes up to N elements
      const d = ensure(x, a.tok)!, cap = d.array!.cap, elem = d.array!.elem, h = ctx.stack.items.length;
      const B = api.branch(ctx, q.body, 0), got = B.st.items.slice(h);
      if (B.st.min < h || B.st.diverged || !B.st.items.slice(0, h).every((s, k) => s === ctx.stack.items[k]))
        throw api.kerr("K101", ctx, `an array literal's quotation must only push elements: [ 1 2 3 ] ${x}`, { found: B.st.items });
      if (got.length > cap) throw api.kerr("K101", ctx, `${x} holds ${cap} elements but the literal pushes ${got.length}; remove some or raise the capacity`, { found: got });
      if (!got.every(s => api.assignable(s, elem))) throw api.kerr("K101", ctx, `every element of ${x} must be ${elem}; the literal pushes ( ${got.join(" ")} )`, { expected: got.map(() => elem), found: got });
      api.emit(ctx, B.code);
      const ls = [...got].reverse().map(s => api.spill(ctx, s)).reverse().flat();
      api.emit(ctx, op.i32(got.length), ls.flatMap(op.get), d.slots.slice(1 + ls.length).flatMap(op.zero));
      api.push(ctx, x);
      return i + 1;
    }
    if (!COMBINATORS.includes(x)) return undefined;
    const { t, a: A } = arrayArg(ctx, x, 0);
    const [, [r0]] = api.takeL(ctx, [t]);
    const la = srcOf(ctx, t, A, r0), h = ctx.stack.items.length, base = [...ctx.stack.items];
    ctx.stack.items.push(...(x === "each-in" ? [I, A.elem] : [A.elem]));
    let B;
    try { B = api.branch(ctx, q.body, depthOf(A, la)); } finally { ctx.stack.items = base; }
    if (x === "each-in") { // [ ( ..a i32 T -- ..a ) ] each-in
      if (!B.st.diverged && B.st.items.join() !== base.join())
        throw api.kerr("K101", ctx, `an each-in quotation gets ( ..a i32 ${A.elem} ), the index and the element, and must leave ..a as it found it`, { expected: base, found: B.st.items });
      const k = h - Math.min(h, B.st.min), ps = api.slots(base.slice(h - k));
      api.emit(ctx, iterate(ctx, A, la, ps, (iv, e) => [...iv, ...e, ...B.code]));
      ctx.stack.min = Math.min(ctx.stack.min, h - k);
      return i + 1;
    }
    // find / count: the predicate is ( T -- bool ) and touches nothing below
    if (B.st.diverged || B.st.min < h || B.st.items.join() !== [...base, "bool"].join())
      throw api.kerr("K101", ctx, `a ${x} quotation is a predicate ( ${A.elem} -- bool ) that leaves the rest of the stack alone`, { expected: [...base, "bool"], found: B.st.items });
    const r = api.local(ctx, I);
    if (x === "find") api.emit(ctx, op.i32(-1), op.set(r), iterate(ctx, A, la, [], (iv, e) => [...e, ...B.code, 0x04, 0x40, ...iv, ...op.set(r), 0x0b], [...op.get(r), ...op.i32(0), 0x48]), op.get(r));
    else api.emit(ctx, op.i32(0), op.set(r), iterate(ctx, A, la, [], (_, e) => [...e, ...B.code, ...op.get(r), 0x6a, ...op.set(r)]), op.get(r));
    api.push(ctx, I);
    return i + 1;
  };

  return {
    ensure, info, word, combinator, sites,
    // column names of an array: C.len, then each element as C.0, C.1 (records: C.0.x)
    columnNames: (p: string, d: TypeDef, names: (p: string, d: TypeDef) => string[]) =>
      [`${p}.len`, ...Array.from({ length: d.array!.cap }, (_, k) => names(`${p}.${k}`, types.get(d.array!.elem)!)).flat()],
    // state can't hold tables (an address into this build's data) or strings (handles into its string table)
    unstorable(t: string): string | undefined {
      const d = types.get(t) as (TypeDef & { fields?: { type: string }[] }) | undefined;
      if (!d) return undefined;
      if (d.table || t === "Str") return t;
      if (d.array) return this.unstorable(d.array.elem);
      for (const f of d.fields ?? []) { const r = this.unstorable(f.type); if (r) return r; }
      return d.under ? this.unstorable(d.under) : undefined;
    },
    set api(a: Api) { api = a; },
    finish() {
      if (!g && !sites.length) return; // sites without g: only while loops (src/combinators.ts K207)
      if (g) m.exports.push(["fault.range", 3, g.site], ["fault.index", 3, g.index], ["fault.len", 3, g.len]);
      m.custom.push(["kiln.ranges", new TextEncoder().encode(JSON.stringify(sites))]);
    },
  };
}
