// Runtime text: Text values built while a frame runs, in a fixed per-frame scratch buffer.
//
// A Text is ( ptr len ): bytes in linear memory. Literals ("Score: ") are constant bytes; text-push, concat,
// fmt-int and fmt-fixed write new bytes at the scratch cursor and return a Text that points there. Nothing is
// ever written below the cursor, so a Text, once made, never changes. The cursor goes back to the start of the
// scratch when a UI frame begins (an export that needs +Ui; in a program without UI, every export) and at the
// start of each test side, so built text lives for one frame: long enough for label/button (laid out at the end
// of the export, drawn by the draw export) and no longer. So a Text can't be state (components, resources).
//
// Growing in place: when a Text ends exactly at the cursor (it was the last thing written), text-push and concat
// append after it instead of copying it, so "Score: " n fmt-int concat copies each byte once. A full scratch
// truncates: text-push leaves the Text as it was, concat gives a and as much of b as fits (a itself when a
// copy of a doesn't fit), fmt-int / fmt-fixed give "".
//
// Number formatting is exact and the same on every host (integer arithmetic on the f32's bits, i64 inside):
//   fmt-int ( i32 -- Text )        "-1234"
//   fmt-fixed ( f32 i32 -- Text )  the f32's exact value rounded to d decimals (d clamped to 0..9), ties away
//                                  from zero (as JS toFixed); "-" only when the printed value isn't zero;
//                                  NaN is "nan", the infinities "inf" "-inf"; never an exponent.
// Bytes: text-len ( Text -- i32 ), text-at ( Text i32 -- i32 ) the byte or -1 outside 0..len-1, text-push
// ( Text i32 -- Text ) one byte appended, concat ( Text Text -- Text ), text-slice ( Text start n -- Text ) a view
// (no copy) clamped to the text. They are built-ins after user words, so a word you define with the name wins.
// Tests compare a Text by content: a test side turns each Text it leaves into ( FNV-1a hash, length ).
//
// Hooks (src/compile.ts): literal() before the UI's string literals, word() after user words, reset() in each
// export, testStart() / testOut() around each test side, place() for the region (before the data tables).
import type { Program } from "./parse";
import { op, u, type Func, type Module, type Slot } from "./wasm";

export const SCRATCH = 8192; // bytes of built text per frame
export const TEXT_WORDS = ["text-len", "text-at", "text-push", "concat", "text-slice", "fmt-int", "fmt-fixed"];
const TMP = 64, CONST = TMP, LIT = CONST + 8; // region: digits (written right to left, ending at TMP), "-infnan", literals; then the scratch
const I: Slot = "i32", F: Slot = "f32", L: Slot = "i64";

type Api = { take: (ctx: any, ts: string[]) => string[]; push: (ctx: any, ...ts: string[]) => void; emit: (ctx: any, ...bs: number[][]) => void; spill: (ctx: any, t: string) => number[] };
type Code = number | Code[];
const flat = (c: Code[]) => (c as any[]).flat(Infinity) as number[];
const sleb64 = (n: bigint): number[] => { const o: number[] = []; for (;;) { const b = Number(n & 0x7fn); n >>= 7n; if ((n === 0n && !(b & 0x40)) || (n === -1n && (b & 0x40))) { o.push(b); return o; } o.push(b | 0x80); } };

export function makeText(prog: Program, m: Module, types: Map<string, { slots: Slot[] }>, uiUsed: boolean, userType: boolean) {
  if (!userType && !types.has("Text")) types.set("Text", { slots: [I, I] }); // pointer and byte length (src/ui.ts sets it too)
  const user = new Set(prog.words.map(w => w.name));
  // used: some code names a text word that no user word shadows, or a string literal outside a UI program
  const seen = (x: unknown): boolean => Array.isArray(x) ? x.some(seen) : !!x && typeof x === "object" && (
    typeof (x as any).text === "string" && typeof (x as any).line === "number"
      ? (TEXT_WORDS.includes((x as any).text) && !user.has((x as any).text)) || (!uiUsed && (x as any).text.startsWith('"'))
      : Object.values(x).some(v => typeof v === "object" && seen(v)));
  const used = !userType && seen([prog.words.map(w => w.body), prog.tests, prog.handlers, (prog as any).props]);
  const g = used ? { base: m.globals.push(I) - 1, scr: m.globals.push(I) - 1, cur: m.globals.push(I) - 1 } : undefined;
  const lits = new Map<string, number>(), litBytes: number[] = [];

  const get = op.get, set = op.set, gget = op.gget, gset = op.gset, i32 = op.i32, tee = (k: number) => [0x22, ...u(k)];
  const i64 = (n: number) => [0x42, ...sleb64(BigInt(n))];
  const load8 = [0x2d, 0, 0], store8 = [0x3a, 0, 0], copy = [0xfc, 10, 0, 0], ret = [0x0f], sel = [0x1b], call = op.call;
  const IF = (...b: Code[]) => [0x04, 0x40, ...flat(b), 0x0b];
  const IFE = (t: Code[], e: Code[]) => [0x04, 0x40, ...flat(t), 0x05, ...flat(e), 0x0b];
  const LOOP = (...b: Code[]) => [0x02, 0x40, 0x03, 0x40, ...flat(b), 0x0c, 0, 0x0b, 0x0b]; // leave with br_if 1
  const [add, sub, eq, ne, lts, gts, geu, gtu, ltu, eqz, and] = [[0x6a], [0x6b], [0x46], [0x47], [0x48], [0x4a], [0x4f], [0x4b], [0x49], [0x45], [0x71]];
  const [ladd, lsub, lmul, ldivu, lremu, land, lor, lshl, lshru, leqz, lgeu, wrap, exts, extu] = [[0x7c], [0x7d], [0x7e], [0x80], [0x82], [0x83], [0x84], [0x86], [0x88], [0x50], [0x5a], [0xa7], [0xac], [0xad]];
  const cur = () => gget(g!.cur), setCur = (c: Code[]) => [...flat(c), ...gset(g!.cur)];
  const end = () => [...gget(g!.scr), ...i32(SCRATCH), ...add];
  const room = () => [end(), cur(), sub];
  const min = (a: Code[], b: Code[]) => [flat(a), flat(b), flat(a), flat(b), lts, sel]; // signed

  const fns = new Map<string, number>();
  const fn = (name: string, params: string, results: Slot[], locals: string, code: (v: Record<string, number>) => Code[]) => {
    if (fns.has(name)) return fns.get(name)!;
    const decl = (t: string) => t.split(/\s+/).filter(Boolean).map(x => x.split(":")).map(([n, k]) => [n, k === "f" ? F : k === "l" ? L : I] as const);
    const all = [...decl(params), ...decl(locals)], v = Object.fromEntries(all.map(([n], i) => [n, i]));
    const f: Func = { type: m.type(decl(params).map(p => p[1]), results), nparams: decl(params).length, locals: all.map(p => p[1]), code: [] };
    fns.set(name, m.funcs.push(f) - 1);
    f.code = flat(code(v));
    return fns.get(name)!;
  };

  // (p, l, c) -> (p, l + 1): one byte appended, in place when the text ends at the cursor
  const pushFn = () => fn("push", "p:i l:i c:i", [I, I], "q:i", v => [
    get(v.p), get(v.l), add, cur(), eq, IF(
      cur(), end(), geu, IF(get(v.p), get(v.l), ret),
      cur(), get(v.c), store8, setCur([cur(), i32(1), add]), get(v.p), get(v.l), i32(1), add, ret),
    cur(), get(v.l), add, i32(1), add, end(), gtu, IF(get(v.p), get(v.l), ret),
    cur(), tee(v.q), get(v.p), get(v.l), copy,
    get(v.q), get(v.l), add, get(v.c), store8,
    setCur([get(v.q), get(v.l), add, i32(1), add]),
    get(v.q), get(v.l), i32(1), add,
  ]);
  // (ap, al, bp, bl) -> a, then as much of b as fits; an empty side gives the other text itself
  const concatFn = () => fn("concat", "ap:i al:i bp:i bl:i", [I, I], "na:i nb:i q:i", v => [
    get(v.bl), eqz, IF(get(v.ap), get(v.al), ret),
    get(v.al), eqz, IF(get(v.bp), get(v.bl), ret),
    get(v.ap), get(v.al), add, cur(), eq, IF(
      min([get(v.bl)], [room()]), set(v.nb),
      cur(), get(v.bp), get(v.nb), copy, setCur([cur(), get(v.nb), add]),
      get(v.ap), get(v.al), get(v.nb), add, ret),
    get(v.al), room(), gts, IF(get(v.ap), get(v.al), ret), get(v.al), set(v.na), // a doesn't fit in a copy: a as it is
    min([get(v.bl)], [room(), get(v.na), sub]), set(v.nb),
    cur(), tee(v.q), get(v.na), add, get(v.bp), get(v.nb), copy,
    get(v.q), get(v.ap), get(v.na), copy,
    setCur([get(v.q), get(v.na), add, get(v.nb), add]),
    get(v.q), get(v.na), get(v.nb), add,
  ]);
  // the decimal digits of the 128-bit (hi, lo), after `zeros` zeros and padded to at least `least` digits, the
  // last `point` of them after a '.', with a '-' when neg: written at the cursor, or "" when they don't fit
  const digitsFn = () => fn("digits", "hi:l lo:l zeros:i least:i point:i neg:i", [I, I], "t:i n:i x:l q:l r:l q2:l il:i tot:i p:i", v => {
    const div = (x: Code[]) => [flat(x), tee(v.x), i64(10), ldivu, set(v.q), get(v.x), i64(10), lremu, set(v.r)];
    const digit = (d: Code[]) => [get(v.t), i32(1), sub, tee(v.t), flat(d), store8, get(v.n), i32(1), add, set(v.n)];
    return [
      gget(g!.base), i32(TMP), add, set(v.t),
      LOOP(get(v.n), get(v.zeros), geu, [0x0d, 1], digit([i32(48)])),
      LOOP(get(v.hi), get(v.lo), lor, leqz, get(v.n), get(v.least), geu, and, [0x0d, 1],
        div([get(v.hi)]), get(v.q), set(v.hi), // hi / 10, then the remainder carries into each 32-bit half of lo
        div([get(v.r), i64(32), lshl, get(v.lo), i64(32), lshru, lor]), get(v.q), set(v.q2),
        div([get(v.r), i64(32), lshl, get(v.lo), i64(0xffffffff), land, lor]),
        get(v.q2), i64(32), lshl, get(v.q), lor, set(v.lo),
        digit([get(v.r), wrap, i32(48), add])),
      get(v.n), get(v.point), sub, set(v.il),
      get(v.neg), get(v.n), add, get(v.point), i32(0), ne, add, tee(v.tot), room(), gts, IF(cur(), i32(0), ret),
      cur(), set(v.p),
      get(v.neg), IF(cur(), i32(45), store8, setCur([cur(), i32(1), add])),
      cur(), get(v.t), get(v.il), copy, setCur([cur(), get(v.il), add]),
      get(v.point), IF(cur(), i32(46), store8, cur(), i32(1), add, get(v.t), get(v.il), add, get(v.point), copy, setCur([cur(), get(v.point), add, i32(1), add])),
      get(v.p), get(v.tot),
    ];
  });
  const fmtInt = () => fn("fmt-int", "x:i", [I, I], "a:l", v => [
    i64(0), get(v.x), exts, lsub, get(v.x), exts, get(v.x), i32(0), lts, sel, set(v.a), // |x|, also for -2^31
    i64(0), get(v.a), i32(0), i32(1), i32(0), get(v.x), i32(0), lts, call(digitsFn()),
  ]);
  const fmtFixed = () => fn("fmt-fixed", "x:f d:i", [I, I], "b:i neg:i ex:i e:i k:i j:i mm:l hh:l ll:l pp:l", v => [
    get(v.d), i32(0), get(v.d), i32(0), gts, sel, set(v.d), get(v.d), i32(9), get(v.d), i32(9), lts, sel, set(v.d),
    get(v.x), [0xbc], tee(v.b), i32(31), [0x76], set(v.neg),
    get(v.b), i32(23), [0x76], i32(255), and, set(v.ex),
    get(v.ex), i32(255), eq, IF( // constants: "-inf" at CONST, "inf" at CONST + 1, "nan" at CONST + 4
      get(v.b), i32(0x7fffff), and, IF(gget(g!.base), i32(CONST + 4), add, i32(3), ret),
      gget(g!.base), i32(CONST + 1), add, get(v.neg), sub, i32(3), get(v.neg), add, ret),
    get(v.b), i32(0x7fffff), and, i32(0x800000), [0x72], get(v.b), i32(0x7fffff), and, get(v.ex), sel, extu, set(v.mm), // m: 24 bits
    get(v.ex), i32(150), sub, i32(-149), get(v.ex), sel, tee(v.e), i32(0), [0x4e], IF( // e >= 0: the integer m << e, up to 128 bits
      get(v.e), i32(64), lts, IFE(
        [get(v.mm), i64(64), get(v.e), extu, lsub, lshru, i64(0), get(v.e), sel, set(v.hh), get(v.mm), get(v.e), extu, lshl, set(v.ll)],
        [get(v.mm), get(v.e), i32(64), sub, extu, lshl, set(v.hh), i64(0), set(v.ll)]),
      get(v.hh), get(v.ll), get(v.d), i32(1), get(v.d), get(v.neg), call(digitsFn()), ret),
    // m / 2^k: round(m * 10^d / 2^k), a tie up; m * 10^d < 2^54, so k > 60 rounds to 0
    i32(0), get(v.e), sub, set(v.k), get(v.mm), set(v.pp),
    LOOP(get(v.j), get(v.d), geu, [0x0d, 1], get(v.pp), i64(10), lmul, set(v.pp), get(v.j), i32(1), add, set(v.j)),
    get(v.k), i32(60), gts, IFE([i64(0), set(v.ll)], [
      get(v.pp), get(v.k), extu, lshru,
      get(v.pp), i64(1), get(v.k), extu, lshl, i64(1), lsub, land, i64(1), get(v.k), i32(1), sub, extu, lshl, lgeu, extu, ladd, set(v.ll)]),
    i64(0), get(v.ll), i32(0), get(v.d), i32(1), add, get(v.d), get(v.neg), get(v.ll), i64(0), [0x52], and, call(digitsFn()),
  ]);
  const atFn = () => fn("at", "p:i l:i k:i", [I], "", v => [get(v.k), get(v.l), ltu, [0x04, 0x7f], get(v.p), get(v.k), add, load8, 0x05, i32(-1), 0x0b]);
  const sliceFn = () => fn("slice", "p:i l:i s:i n:i", [I, I], "", v => [
    get(v.s), i32(0), get(v.s), i32(0), gts, sel, set(v.s), get(v.s), get(v.l), get(v.s), get(v.l), lts, sel, set(v.s),
    get(v.n), i32(0), get(v.n), i32(0), gts, sel, set(v.n), get(v.n), get(v.l), get(v.s), sub, get(v.n), get(v.l), get(v.s), sub, lts, sel, set(v.n),
    get(v.p), get(v.s), add, get(v.n)]);
  const hashFn = () => fn("hash", "p:i l:i", [I], "h:i k:i", v => [ // FNV-1a
    i32(0x811c9dc5 | 0), set(v.h),
    LOOP(get(v.k), get(v.l), geu, [0x0d, 1], get(v.h), get(v.p), get(v.k), add, load8, [0x73], i32(0x01000193), [0x6c], set(v.h), get(v.k), i32(1), add, set(v.k)),
    get(v.h)]);

  const SIGS: Record<string, [string[], string[], () => number]> = {
    "text-push": [["Text", I], ["Text"], pushFn], concat: [["Text", "Text"], ["Text"], concatFn], "text-at": [["Text", I], [I], atFn],
    "text-slice": [["Text", I, I], ["Text"], sliceFn], "fmt-int": [[I], ["Text"], fmtInt], "fmt-fixed": [[F, I], ["Text"], fmtFixed],
  };
  return {
    used,
    // a string literal in a program without UI (a UI program keeps its literals in the UI's string table)
    literal(ctx: any, x: string, a: Api): boolean {
      if (uiUsed || !used) return false;
      const t = x.slice(1, -1), b = new TextEncoder().encode(t);
      if (!lits.has(t)) { lits.set(t, litBytes.length); litBytes.push(...b); }
      a.emit(ctx, gget(g!.base), i32(LIT + lits.get(t)!), add, i32(b.length));
      a.push(ctx, "Text");
      return true;
    },
    word(ctx: any, x: string, a: Api): boolean {
      if (!types.has("Text") || userType) return false;
      if (x === "text-len") { a.take(ctx, ["Text"]); const l = a.spill(ctx, I)[0]; a.emit(ctx, [0x1a], get(l)); a.push(ctx, I); return true; }
      const s = SIGS[x];
      if (!s || !used) return false;
      a.take(ctx, s[0]);
      a.emit(ctx, call(s[2]()));
      a.push(ctx, ...s[1]);
      return true;
    },
    reset: (needs: Set<string>) => used && (needs.has("Ui") || !uiUsed) ? [...gget(g!.scr), ...gset(g!.cur)] : [],
    testStart: () => used ? [...gget(g!.scr), ...gset(g!.cur)] : [],
    // a test side's stack: each Text becomes ( hash, length ), so tests compare text by content
    testOut(ctx: any, a: Api) {
      const items = [...ctx.stack.items];
      if (!items.includes("Text")) return;
      a.take(ctx, items);
      const ls = [...items].reverse().map(t => a.spill(ctx, t)).reverse();
      items.forEach((t, k) => a.emit(ctx, ...(t === "Text" ? [get(ls[k][0]), get(ls[k][1]), call(hashFn()), get(ls[k][1])] : ls[k].map(get))));
      a.push(ctx, ...items);
    },
    // the region, after everything else but the data tables: digits, constants, literals, then the scratch
    place(at: number): number {
      if (!g) return at;
      at = Math.ceil(at / 16) * 16;
      const scr = Math.ceil((at + LIT + litBytes.length) / 16) * 16;
      m.ginit[g.base] = at; m.ginit[g.scr] = scr; m.ginit[g.cur] = scr;
      m.data.push([at + CONST, new TextEncoder().encode("-infnan")]);
      if (litBytes.length) m.data.push([at + LIT, new Uint8Array(litBytes)]);
      return scr + SCRATCH;
    },
  };
}
