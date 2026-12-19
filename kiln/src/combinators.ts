// Quotation values, the combinators call dip keep bi tri bi* bi@ v2.bi, and inline words.
//
// A quotation is a compile-time value. A literal [ ... ] that no built-in pattern consumes (if, when, each,
// catch, provide, ...) is pushed as a value of zero wasm slots whose type names it: quot@line:col. It can be
// dup'd, dropped, swapped, bound with :> and passed on; nothing reaches wasm until a combinator runs it, and
// running one inlines its body right there, in the function being compiled, with the scope (the named values)
// it was written in. So there are no closures and no heap: every quotation is resolved statically, and one
// that can't be (an if that picks between two quotations) is a type error, since the two values differ.
//
// Inline words: a word with a quotation input ( x:i32 q:[ i32 -- i32 ] -- i32 ) has no wasm function of its
// own. Its body is checked once with q standing for any quotation of that type, then inlined at every call
// site with the caller's quotation; that quotation is checked against the declared type when it runs. The
// quotation's needs and fails land on the caller (they are inlined into it); the word declares only its own.
import type { Node, Tok, Word } from "./parse";
import { op, type Func, type Module, type Slot } from "./wasm";
import { makeGenerics, NUM_OPS, KINDS } from "./generics";

type Q = Extract<Node, { kind: "quot" }>;
type Scope = Map<string, { type: string; locals: number[] }>;
type Stack = { items: string[]; min: number; diverged: boolean };
type Ctx = { word: string; scope: Scope; stack: Stack; at: { tok: Tok; stack: string[] }; fn: Func; depth: number; tyvars?: Map<string, string> };
// a quotation value; no body: an abstract quotation of a declared type (an inline word's input while its body is checked)
export type QVal = { key: string; tok: Tok; body?: Node[]; scope?: Scope; sig?: { ins: string[]; outs: string[]; text: string }; name?: string };
type TypeDef = { slots: Slot[]; tyvar?: string; under?: string };
type WordInfo = { w: Word; fn: number; needs: Set<string>; fails: Set<string>; tyvars?: Map<string, string> };
export type Api = {
  take: (ctx: any, ts: string[]) => string[]; push: (ctx: any, ...ts: string[]) => void; emit: (ctx: any, ...bs: number[][]) => void;
  spill: (ctx: any, t: string) => number[]; nodes: (ctx: any, ns: Node[]) => void; slots: (ts: string[]) => Slot[];
  kerr: (code: string, ctx: any, fix: string, extra?: object) => unknown; assignable: (t: string, want: string) => boolean;
  compileWord: (wi: WordInfo, f: Func) => void; errors: { length: number }; guard: (f: () => void) => void;
  local: (ctx: any, s: Slot) => number; callWord: (ctx: any, wi: WordInfo) => void; sites: { word: string; op: string; line: number; col: number; max?: number }[]; konst: (x: string) => string | undefined;
  // proof builds (src/spec.ts): a check's id and code, marker calls, a loop's measure, a quantifier's locals
  spec: { proof: boolean; add: (info: { word: string; clause: "invariant" | "measure"; pred: string; line: number }) => { id: number; code: number[] };
    mark: (kind: number, id: number) => number[]; measure: (id: number) => number[]; quants: { i: number; hi: number; acc: number; int?: boolean; trig?: boolean }[];
    ops: (params: Slot[], results: Slot[], code: number) => number[]; intOk: (ctx: any) => boolean; intErr: (ctx: any, x: string) => unknown };
};

export const COMBINATORS = ["call", "dip", "keep", "bi", "tri", "bi*", "bi@", "v2.bi", "times", "forall", "exists"];
export const MAX_WHILE = 1 << 20; // the largest bound while accepts
const SIGS: Record<string, string> = {
  call: "( ..a q -- ..b ): runs q", dip: "( x q -- ..b x ): runs q under x", keep: "( x q -- ..b x ): runs q on x, then pushes x again",
  bi: "( x p q -- ..a ..b ): p on x, then q on x", tri: "( x p q r -- ... ): p, q and r each on x", "bi*": "( x y p q -- ..a ..b ): p on x, q on y",
  "bi@": "( x y p -- ..a ..b ): p on x, then p on y", "v2.bi": "( V p q -- V ): p maps x, q maps y, each ( f32 -- f32 )",
  times: "( ..a n q -- ..a ): runs q ( ..a i32 -- ..a ) for i = 0 .. n-1",
  forall: "( lo hi q -- bool ): q ( i32 -- bool ) holds for every i in lo .. hi-1 (lo hi int: a spec over ints)", exists: "( lo hi q -- bool ): q ( i32 -- bool ) holds for some i in lo .. hi-1 (lo hi int: a spec over ints)",
};
const quoteText = (n: Node): string => n.kind === "quot" ? `[ ${n.body.map(quoteText).join(" ")} ]` : n.kind === "bind" ? `:> ${n.name}` : n.kind === "arms" ? "{ ... }" : n.tok.text;
export const isQuotType = (t: string) => t.startsWith("[ ") && t.endsWith(" ]");
const parseType = (t: string) => {
  const [ins, outs] = t.slice(2, -2).split("--").map(s => s.trim().split(/\s+/).filter(Boolean));
  return { ins, outs, text: t };
};

export function makeCombinators(m: Module, types: Map<string, TypeDef>, fail: (code: string, tok: Tok, fix: string, word?: string) => unknown) {
  let api!: Api;
  const quots = new Map<string, QVal>();
  const templates = new Map<string, { w: Word; ok: boolean }>(); // inline words
  let serial = 0, depth = 0;
  const inlining: string[] = [];
  const gen = makeGenerics(types);
  const instances = new Map<string, WordInfo>(), pending: WordInfo[] = [];

  const isQuot = (t: string | undefined) => t !== undefined && quots.has(t);
  const register = (q: Omit<QVal, "key">, key: string) => {
    if (quots.has(key)) key += `#${++serial}`;
    const v = { ...q, key };
    quots.set(key, v);
    types.set(key, { slots: [] });
    return v;
  };
  // a declared quotation type: an abstract value of that type, shared by every word that declares it
  const abstract = (t: string, tok: Tok, vars: string[] = []) => {
    if (!quots.has(t)) { quots.set(t, { key: t, tok, sig: parseType(t) }); types.set(t, { slots: [] }); }
    for (const x of quots.get(t)!.sig!.ins.concat(quots.get(t)!.sig!.outs)) if (!types.has(x) && !vars.includes(x) && !/\[\d*\]$/.test(x))
      throw fail("K110", tok, `unknown type ${x} in the quotation type ${t}`);
    return t;
  };

  // [ ... ] that no built-in consumed: push it as a value
  const value = (ctx: Ctx, q: Q) => api.push(ctx, register({ tok: q.tok, body: q.body, scope: new Map(ctx.scope) }, `quot@${q.tok.line}:${q.tok.col}`).key);

  // run the quotation of type t here: its body is inlined with its own scope; a typed one is checked against its type
  const invoke = (ctx: Ctx, t: string, at: Tok) => {
    const q = quots.get(t)!, h = ctx.stack.items.length;
    const reset = () => { ctx.at = { tok: at, stack: [...ctx.stack.items] }; };
    if (q.sig) {
      const top = ctx.stack.items.slice(h - q.sig.ins.length);
      if (top.length < q.sig.ins.length || top.some((x, k) => !api.assignable(x, q.sig!.ins[k])))
        throw api.kerr("K101", ctx, `${q.name ?? "the quotation"} is ${q.sig.text}, so it needs ( ${q.sig.ins.join(" ")} ) on top of the stack; found ( ${top.join(" ")} )`, { expected: q.sig.ins, found: top });
    }
    if (!q.body) { api.take(ctx, q.sig!.ins); api.push(ctx, ...q.sig!.outs); return; }
    if (depth >= 32) throw api.kerr("K100", ctx, "quotations run inside each other more than 32 deep; a quotation can't run itself (no recursion through quotations)");
    const saved = { scope: ctx.scope, min: ctx.stack.min };
    ctx.scope = new Map(q.scope);
    ctx.stack.min = h;
    depth++;
    try { api.nodes(ctx, q.body); } finally { ctx.scope = saved.scope; depth--; }
    const low = ctx.stack.min;
    ctx.stack.min = Math.min(saved.min, low);
    reset();
    if (q.sig && !ctx.stack.diverged) {
      const base = h - q.sig.ins.length, rest = ctx.stack.items.slice(base);
      if (low < base || rest.length !== q.sig.outs.length || rest.some((x, k) => !api.assignable(x, q.sig!.outs[k])))
        throw api.kerr("K101", ctx, `the quotation passed as ${q.name ?? "this input"} must be ${q.sig.text}, but it ${low < base ? `takes ${base - low} more value(s) from below its inputs` : `leaves ( ${rest.join(" ")} )`}; fix the quotation written at line ${q.tok.line}`, { expected: q.sig.outs, found: rest });
    }
  };

  const quotArg = (ctx: Ctx, x: string, what = "a quotation") => {
    const [t] = api.take(ctx, ["*"]);
    if (!isQuot(t)) throw api.kerr("K101", ctx, `${x} takes ${what} on top of the stack, e.g. [ 2 i* ] ${x}; found ${t}. ${x} ${SIGS[x] ?? ""}`, { expected: ["quotation"], found: [t] });
    return t;
  };
  const value1 = (ctx: Ctx, x: string) => { // the value under the quotations, spilled
    const [t] = api.take(ctx, ["*"]);
    return { t, ls: api.spill(ctx, t) };
  };
  const put = (ctx: Ctx, v: { t: string; ls: number[] }) => { api.emit(ctx, v.ls.flatMap(op.get)); api.push(ctx, v.t); };
  // ( f32 -- f32 ) exactly: v2.bi's quotations
  const mapF = (ctx: Ctx, q: string, at: Tok) => {
    const h = ctx.stack.items.length, min = ctx.stack.min;
    ctx.stack.min = h;
    invoke(ctx, q, at);
    const low = ctx.stack.min, top = ctx.stack.items.slice(h - 1);
    ctx.stack.min = Math.min(min, low);
    if (!ctx.stack.diverged && (low < h - 1 || top.length !== 1 || !api.assignable(top[0], "f32")))
      throw api.kerr("K101", ctx, `each v2.bi quotation maps one coordinate ( f32 -- f32 ); this one leaves ( ${top.join(" ")} )`, { expected: ["f32"], found: top });
  };

  // call dip keep bi tri bi* bi@ v2.bi. Runs after user words, so a word you define with one of these names wins.
  const builtin = (ctx: Ctx, x: string): boolean => {
    if (NUM_OPS.includes(x)) return numOp(ctx, x);
    if (!COMBINATORS.includes(x)) return false;
    const at = ctx.at.tok;
    const run = (q: string) => invoke(ctx, q, at);
    switch (x) {
      case "call": run(quotArg(ctx, x)); return true;
      case "dip": { const q = quotArg(ctx, x), v = value1(ctx, x); run(q); put(ctx, v); return true; }
      case "keep": { const q = quotArg(ctx, x), v = value1(ctx, x); put(ctx, v); run(q); put(ctx, v); return true; }
      case "bi": case "tri": {
        const qs = (x === "bi" ? [1, 2] : [1, 2, 3]).map(() => quotArg(ctx, x, `${x === "bi" ? 2 : 3} quotations`)).reverse(), v = value1(ctx, x);
        for (const q of qs) { put(ctx, v); run(q); }
        return true;
      }
      case "bi*": { const q = quotArg(ctx, x, "2 quotations"), p = quotArg(ctx, x, "2 quotations"), y = value1(ctx, x); run(p); put(ctx, y); run(q); return true; }
      case "bi@": { const p = quotArg(ctx, x), y = value1(ctx, x); run(p); put(ctx, y); run(p); return true; }
      case "times": { // n [ q ] times: q gets the index, 0 .. n-1; n <= 0 runs nothing
        const ls = takeLoopSpec(ctx);
        const q = quotArg(ctx, x), [cnt] = api.take(ctx, ["i32"]), n = api.spill(ctx, cnt)[0], i = api.local(ctx, "i32");
        const base = [...ctx.stack.items], h = base.length;
        const B = sub(ctx, 2, () => { api.push(ctx, "i32"); run(q); });
        if (!B.st.diverged && B.st.items.join() !== base.join())
          throw api.kerr("K101", ctx, `a times quotation gets ( ..a i32 ), the stack and the index, and must leave ..a as it found it`, { expected: base, found: B.st.items });
        if (ls?.dec) throw api.kerr("K100", ctx, `a times loop always ends: drop its [ ... ] decreases (decreases is for while loops and recursive words)`);
        const inv: { code?: number[]; min?: number } = ls?.inv ? specLoop(ctx, ls, base, true, [op.get(i)]) : {};
        const k = h - Math.min(h, B.st.min, inv.min ?? h), bt = m.blockType(api.slots(base.slice(h - k)), api.slots(base.slice(h - k)));
        api.emit(ctx, op.i32(0), op.set(i), [0x02, ...bt, 0x03, ...bt], inv.code ?? [], op.get(i), op.get(n), [0x4e, 0x0d, 1],
          op.get(i), B.code, op.get(i), op.i32(1), [0x6a], op.set(i), [0x0c, 0, 0x0b, 0x0b]);
        ctx.stack.min = Math.min(ctx.stack.min, h - k);
        return true;
      }
      case "forall": case "exists": { // lo hi [ q ] forall: a loop that ands (ors) q over lo .. hi-1; a quantifier to the prover
        const pat: Node[] | undefined = ctx.pattern; // [ ... ] pattern before it: the trigger (src/compile.ts)
        ctx.pattern = undefined;
        const q = quotArg(ctx, x), int = ctx.stack.items.slice(-2).join() === "int,int", ix = int ? "int" : "i32", sl: Slot = int ? "i64" : "i32";
        if (int && !api.spec.intOk(ctx)) throw api.spec.intErr(ctx, `${x} over int bounds`);
        api.take(ctx, [ix, ix]);
        const hi = api.local(ctx, sl), i = api.local(ctx, sl), acc = api.local(ctx, "i32");
        const h = ctx.stack.items.length, B = sub(ctx, 2, () => { api.push(ctx, ix); run(q); });
        if (!B.st.diverged && (B.st.items.length !== h + 1 || B.st.items.at(-1) !== "bool" || B.st.min < h))
          throw api.kerr("K101", ctx, `a ${x} quotation is ( ${ix} -- bool ): it gets the index and leaves a bool, nothing else`, { expected: [...ctx.stack.items, "bool"], found: B.st.items });
        let P: number[] = [];
        if (pat) { // the trigger: ( index -- T ), a term the prover attaches to the quantifier as its pattern
          const spec = ctx.spec;
          ctx.spec = true;
          try {
            const R = sub(ctx, 2, () => { api.push(ctx, ix); api.nodes(ctx, pat); });
            if (!R.st.diverged && (R.st.items.length !== h + 1 || R.st.min < h))
              throw api.kerr("K101", ctx, `a [ ... ] pattern gets the index ( ${ix} -- T ) and leaves one term (a ghost word call, e.g. [ :> i  i f ] pattern); it leaves ( ${R.st.items.slice(h).join(" ")} )`, { found: R.st.items });
            const t = api.slots([R.st.items.at(-1)!]);
            if (api.spec.proof) P = [...op.get(i), ...R.code, ...api.spec.ops(t, [], 20)]; // INT.trig
          } finally { ctx.spec = spec; }
        }
        const all = x === "forall", id = api.spec.quants.length;
        if (api.spec.proof) api.spec.quants.push({ i, hi, acc, ...(int ? { int } : {}), ...(P.length ? { trig: true } : {}) });
        api.emit(ctx, op.set(hi), op.set(i), op.i32(all ? 1 : 0), op.set(acc), api.spec.proof ? api.spec.mark(all ? 3 : 4, id) : [],
          [0x02, 0x40, 0x03, 0x40], op.get(i), op.get(hi), [int ? 0x59 : 0x4e, 0x0d, 1], P, op.get(i), B.code, op.get(acc), [all ? 0x71 : 0x72], op.set(acc),
          op.get(i), int ? [0x42, 1, 0x7c] : [...op.i32(1), 0x6a], op.set(i), [0x0c, 0, 0x0b, 0x0b], op.get(acc));
        api.push(ctx, "bool");
        return true;
      }
      case "v2.bi": {
        const q = quotArg(ctx, x, "2 quotations"), p = quotArg(ctx, x, "2 quotations"), [t] = api.take(ctx, ["v2"]), ls = api.spill(ctx, t);
        api.emit(ctx, op.get(ls[0])); api.push(ctx, "f32"); mapF(ctx, p, at);
        api.emit(ctx, op.get(ls[1])); api.push(ctx, "f32"); mapF(ctx, q, at);
        if (!ctx.stack.diverged) { api.take(ctx, ["f32", "f32"]); api.push(ctx, t); } // the fields are the value: no code
        return true;
      }
    }
    return false;
  };

  // the [ ... ] invariant / [ ... ] decreases clauses written before this loop (src/compile.ts keeps them on ctx)
  const takeLoopSpec = (ctx: any): { inv?: Node[]; dec?: Node[]; tok: Tok } | undefined => { const ls = ctx.loopSpec; ctx.loopSpec = undefined; return ls; };
  // a loop's invariant (and measure) code for its head: MARK_LOOP, the check, the measure, MARK_LOOP_END (proof builds;
  // other builds only type-check it). index: a times loop, whose invariant also gets the index ( ..a i -- ..a bool )
  const specLoop = (ctx: any, ls: { inv?: Node[]; dec?: Node[]; tok: Tok }, base: string[], index: boolean, pre: number[][]): { code?: number[]; min?: number } => {
    const h = base.length, spec = ctx.spec, nl = ctx.fn.locals.length;
    let min = h;
    let intDec = false;
    const part = (body: Node[], what: string, out: string) => {
      ctx.spec = true;
      try {
        const R = sub(ctx, 2, () => { if (index) api.push(ctx, "i32"); api.nodes(ctx, body); });
        if (out === "i32" && R.st.items.at(-1) === "int") { out = "int"; intDec = true; } // an int measure
        if (!R.st.diverged && R.st.items.join() !== [...base, out].join())
          throw api.kerr("K101", ctx, `a loop ${what} is ( ..a ${index ? "i " : ""}-- ..a ${out} ): it sees the loop's stack${index ? " and the index" : ""} and leaves the stack as it found it plus ${out === "bool" ? "a bool" : "an i32"}`, { expected: [...base, out], found: R.st.items });
        min = Math.min(min, R.st.min);
        return R.code;
      } finally { ctx.spec = spec; }
    };
    const inv = ls.inv && part(ls.inv, "invariant", "bool"), dec = ls.dec && part(ls.dec, "decreases measure", "i32");
    if (!api.spec.proof) { ctx.fn.locals.length = nl; return {}; } // type-checked only: no code, no locals, the loop's shape unchanged
    const word = ctx.word.replace(/\/body$/, ""), line = ls.tok.line;
    const c = inv ? api.spec.add({ word, clause: "invariant", pred: `[ ${ls.inv!.map(quoteText).join(" ")} ]`, line }) : undefined;
    const d = dec ? api.spec.add({ word, clause: "measure", pred: `[ ${ls.dec!.map(quoteText).join(" ")} ]`, line }) : undefined;
    const id = (c ?? d)!.id;
    return { min, code: [...api.spec.mark(1, id), ...(c ? [...pre.flat(), ...inv!, ...c.code] : []), ...(d ? [...dec!, ...(intDec ? [...op.i32(d.id), ...api.spec.ops(["i64", "i32"], [], 21)] : api.spec.measure(d.id))] : []), ...api.spec.mark(2, id)] };
  };
  // compile f into its own code buffer and stack, extraDepth blocks deeper (a loop body)
  const sub = (ctx: Ctx, extraDepth: number, f: () => void) => {
    const saved = { code: ctx.fn.code, stack: ctx.stack };
    ctx.fn.code = [];
    ctx.stack = { items: [...saved.stack.items], min: saved.stack.items.length, diverged: false };
    ctx.depth += extraDepth;
    try { f(); return { code: ctx.fn.code, st: ctx.stack }; }
    finally { ctx.fn.code = saved.code; ctx.stack = saved.stack; ctx.depth -= extraDepth; }
  };
  // [ cond ] [ body ] while max N: a bounded loop. cond is ( ..a -- ..a bool ), body ( ..a -- ..a ); body runs at
  // most N times, and a cond still true after N runs traps with K207 loop-bound (every build; fault.loop names the site)
  let loopG = -1;
  const loopWhile = (ctx: Ctx, ns: Node[], i: number): number => {
    const at = ns[i].tok, mx = ns[i + 1], lim = ns[i + 2];
    const fixMax = "write [ cond ] [ body ] while max 64: the body runs at most that many times (a literal or const), and more is a K207 fault";
    if (mx?.kind !== "word" || mx.tok.text !== "max" || lim?.kind !== "word") throw api.kerr("K100", ctx, `while needs a bound; ${fixMax}`);
    const v = api.konst(lim.tok.text) ?? lim.tok.text;
    if (!/^\d+$/.test(v) || +v < 1 || +v > MAX_WHILE) throw api.kerr("K100", ctx, `while max takes a whole number from 1 to ${MAX_WHILE}, found ${lim.tok.text}; ${fixMax}`);
    const ls = takeLoopSpec(ctx);
    const bound = +v, body = quotArg(ctx, "while", "2 quotations ( [ cond ] [ body ] )"), cond = quotArg(ctx, "while", "2 quotations ( [ cond ] [ body ] )");
    const k = api.local(ctx, "i32"), base = [...ctx.stack.items], h = base.length;
    const C = sub(ctx, 2, () => invoke(ctx, cond, at));
    if (!C.st.diverged && C.st.items.join() !== [...base, "bool"].join())
      throw api.kerr("K101", ctx, `a while condition is ( ..a -- ..a bool ): it leaves the stack as it found it plus a bool`, { expected: [...base, "bool"], found: C.st.items });
    const Bq = sub(ctx, 2, () => invoke(ctx, body, at));
    if (!Bq.st.diverged && Bq.st.items.join() !== base.join())
      throw api.kerr("K101", ctx, `a while body is ( ..a -- ..a ): it must leave the stack as it found it`, { expected: base, found: Bq.st.items });
    const spec = ls ? specLoop(ctx, ls, base, false, []) : {};
    const low = h - Math.min(h, C.st.min, Bq.st.min, spec.min ?? h), bt = m.blockType(api.slots(base.slice(h - low)), api.slots(base.slice(h - low)));
    if (loopG < 0) { loopG = m.globals.push("i32") - 1; m.exports.push(["fault.loop", 3, loopG]); }
    const site = api.sites.push({ word: ctx.word.replace(/\/body$/, ""), op: "while", line: at.line, col: at.col, max: bound });
    api.emit(ctx, op.i32(0), op.set(k), [0x02, ...bt, 0x03, ...bt], spec.code ?? [], C.code, [0x45, 0x0d, 1],
      op.get(k), op.i32(bound), [0x4e, 0x04, 0x40], op.i32(site), op.gset(loopG), [0x00, 0x0b],
      Bq.code, op.get(k), op.i32(1), [0x6a], op.set(k), [0x0c, 0, 0x0b, 0x0b]);
    ctx.stack.min = Math.min(ctx.stack.min, h - low);
    ctx.at = { tok: at, stack: [...ctx.stack.items] };
    return i + 2;
  };

  // ---- generic number words: n+ ... (src/generics.ts) ----
  const numOp = (ctx: Ctx, x: string): boolean => {
    const unary = x === "nneg" || x === "nabs", got = api.take(ctx, unary ? ["*"] : ["*", "*"]);
    const b = got.map(gen.base), cmp = /^n[=<>]/.test(x);
    if (b.some(t => !t || (gen.isVar(t) && !gen.satisfies(t, "num"))) || (!unary && b[0] !== b[1]))
      throw api.kerr("K101", ctx, `${x} takes ${unary ? "a number" : "two numbers of the same type"} (i32, u32, f32, or one N:num variable); found ( ${got.join(" ")} ). Convert first: i>f, f>i, u32, or N inside a generic word`, { found: got });
    api.emit(ctx, gen.code(x, b[0]!, s => api.local(ctx, s))!);
    api.push(ctx, cmp ? "bool" : got[0]);
    return true;
  };

  // ---- inline words and generic words ----
  const isTemplate = (w: Word) => !!w.sig.vars || [...w.sig.ins, ...w.sig.outs].some(p => isQuotType(p.type) || p.type.endsWith("[*]"));
  const declare = (w: Word) => {
    const vars = w.sig.vars ?? [], what = vars.length ? "a type variable" : "a quotation";
    if (w.kind !== "word") throw fail("K101", w.tok, `a ${w.kind} can't take ${what}; only : words can`, w.name);
    if (w.contracts?.length) throw fail("K100", w.tok, `contracts on a word with ${what} are not supported; put the contract on a word it calls`, w.name);
    for (const v of vars) {
      if (!KINDS[v.kind]) throw fail("K100", v.tok, `${v.tok.text}: a type variable's kind is num (i32 u32 f32), int (i32 u32) or any; write ${v.name}:num`, w.name);
      if (types.has(v.name) || vars.filter(u => u.name === v.name).length > 1) throw fail("K100", v.tok, `${v.name} is already a type; name the type variable something else (N, T, V)`, w.name);
      if (!w.sig.ins.some(p => p.type === v.name || p.type === `${v.name}[*]` || (isQuotType(p.type) && parseType(p.type).outs.includes(v.name)))) throw fail("K100", v.tok, `${v.name} must be the type of an input, so each call can bind it, e.g. ( x:${v.name} -- ${v.name} ) ${v.tok.text}`, w.name);
    }
    for (const p of w.sig.outs) if (isQuotType(p.type)) throw fail("K101", p.tok, `a word can't return a quotation (it would have to be resolved where the word is defined); take it as an input instead`, w.name);
    for (const p of w.sig.ins) if (isQuotType(p.type)) abstract(p.type, p.tok, vars.map(v => v.name));
    templates.set(w.name, { w, ok: true });
  };
  const info = (w: Word, tyvars?: Map<string, string>): WordInfo => ({ w, fn: -1, needs: new Set(w.sig.needs.map(k => k.text)), fails: new Set(w.sig.fails.map(k => k.text)), tyvars });
  // check each inline or generic word's body once, with abstract quotations and type variables
  const checkAll = () => {
    for (const t of templates.values()) {
      const vars = t.w.sig.vars ?? [];
      for (const v of vars) types.set(v.name, { slots: [v.kind === "num" ? "f32" : "i32"], tyvar: v.kind }); // opaque while checking
      // X[*] (X a variable or a type): an opaque array of X, any capacity
      const opaque = [...new Set([...vars.map(v => `${v.name}[*]`), ...[...t.w.sig.ins, ...t.w.sig.outs].map(p => p.type).filter(x => x.endsWith("[*]"))])]
        .filter(x => types.has(x.slice(0, -3)) && !types.has(x));
      for (const x of opaque) types.set(x, { slots: ["i32", ...types.get(x.slice(0, -3))!.slots], array: { elem: x.slice(0, -3), cap: 1 }, opaque: true } as TypeDef);
      const n = api.errors.length, ins = api.slots(t.w.sig.ins.map(p => p.type));
      api.guard(() => api.compileWord(info(t.w, new Map(vars.map(v => [v.name, v.name]))), { type: 0, nparams: ins.length, locals: [...ins], code: [] }));
      for (const v of vars) types.delete(v.name);
      for (const x of opaque) types.delete(x);
      t.ok = api.errors.length === n;
    }
  };
  // one wasm function per binding of a generic word's variables, compiled by flush()
  const instance = (w: Word, b: Map<string, string>) => {
    const key = `${w.name}<${[...b.values()].join(",")}>`;
    if (!instances.has(key)) {
      const sub = (ps: Word["sig"]["ins"]) => ps.map(p => ({ ...p, type: gen.subst(p.type, b) }));
      const iw: Word = { ...w, name: key, sig: { ...w.sig, ins: sub(w.sig.ins), outs: sub(w.sig.outs), vars: undefined } };
      const ins = api.slots(iw.sig.ins.map(p => p.type)), outs = api.slots(iw.sig.outs.map(p => p.type));
      const wi = { ...info(iw, b), fn: m.funcs.push({ type: m.type(ins, outs), nparams: ins.length, locals: [...ins], code: [] }) - 1 };
      instances.set(key, wi);
      pending.push(wi);
    }
    return instances.get(key)!;
  };
  const flush = () => { while (pending.length) { const wi = pending.shift()!; api.guard(() => api.compileWord(wi, m.funcs[wi.fn])); } };
  // inside a generic word, its variable N converts a number: 0 N
  const conversion = (ctx: Ctx, x: string): boolean => {
    const target = ctx.tyvars?.get(x);
    if (target === undefined) return false;
    const [t] = api.take(ctx, ["*"]), b = gen.base(t), tb = gen.base(target);
    if (!b || !tb || !gen.satisfies(t, "num") || !gen.satisfies(target, "num")) throw api.kerr("K101", ctx, `${x} converts a number to ${x}, which must be a num or int variable; found ${t}`, { found: [t] });
    api.emit(ctx, gen.convert(b, tb));
    api.push(ctx, target);
    return true;
  };
  // a variable that only a quotation's outputs mention ( key:[ T -- K ] ... K:num ) is bound by a dry run of
  // the caller's quotation on the bound input types, compiled into a throwaway buffer
  const inferFromQuots = (ctx: Ctx, vars: { name: string; kind: string }[], raw: string[], b: Map<string, string>, x: string) => {
    if (vars.every(v => b.has(v.name))) return;
    const items = ctx.stack.items, n = raw.length;
    raw.forEach((t, k) => {
      if (!isQuotType(t)) return;
      const sig = parseType(gen.subst(t, b)), got = items[items.length - n + k];
      if (!sig.outs.some(o => vars.some(v => v.name === o && !b.has(o))) || !isQuot(got) || !quots.get(got)!.body) return;
      const lzs = (ctx as any).lzs as Set<unknown> | undefined, keep = lzs && new Set(lzs);
      const r = sub(ctx, 0, () => { api.push(ctx, ...sig.ins); invoke(ctx, got, ctx.at.tok); });
      if (lzs) { lzs.clear(); keep!.forEach(z => lzs.add(z)); }
      const found = r.st.items.slice(r.st.items.length - sig.outs.length);
      const more = gen.unify(vars.filter(v => !b.has(v.name)), sig.outs, found,
        (msg, extra) => { throw api.kerr("K125", ctx, `${msg} (from the quotation's outputs). ${x} declares ${vars.map(v => `${v.name}:${v.kind}`).join(" ")}`, extra); });
      for (const [k2, v] of more) b.set(k2, v);
    });
  };
  // a call: pop the inputs, bind them (quotations to typed copies), push the unnamed ones back, inline the body
  const call = (ctx: Ctx, x: string): boolean => {
    if (conversion(ctx, x)) return true;
    const t = templates.get(x);
    if (!t) return false;
    const { w } = t, at = ctx.at.tok, vars = w.sig.vars ?? [], quoted = w.sig.ins.some(p => isQuotType(p.type));
    const raw = w.sig.ins.map(p => p.type), n = raw.length;
    if (quoted && inlining.includes(x)) throw api.kerr("K100", ctx, `${x} calls itself through ${inlining.slice(inlining.indexOf(x)).join(" -> ")}; a word with a quotation input is inlined, so it can't recurse`);
    if (ctx.stack.items.length < n) api.take(ctx, raw.map(() => "*")); // K101: not enough inputs
    const b = gen.unify(vars, raw, ctx.stack.items.slice(ctx.stack.items.length - n),
      (msg, extra) => { throw api.kerr("K125", ctx, `${msg}. ${x} declares ${vars.map(v => `${v.name}:${v.kind}`).join(" ")}`, extra); });
    inferFromQuots(ctx, vars, raw, b, x);
    const wants = raw.map(t => gen.subst(t, b)), outs = w.sig.outs.map(p => gen.subst(p.type, b));
    if (!quoted) { // a generic word: call its instance for this binding (none while checking a generic body)
      if (!t.ok || [...b.values()].some(v => gen.isVar(v) || v === "*")) { // checking a generic body: the call's types and effects, no code
        api.take(ctx, wants); api.push(ctx, ...outs);
        const c = ctx as Ctx & { needs?: Map<string, unknown>; fails?: Map<string, unknown> };
        for (const n of w.sig.needs) if (!c.needs?.has(n.text)) c.needs?.set(n.text, ctx.at);
        for (const e of w.sig.fails) if (!c.fails?.has(e.text)) c.fails?.set(e.text, ctx.at);
      }
      else api.callWord(ctx, instance(w, b));
      return true;
    }
    const got = api.take(ctx, wants.map(w => (isQuotType(w) ? "*" : w)));
    got.forEach((g, k) => {
      if (isQuotType(wants[k]) && !isQuot(g)) throw api.kerr("K101", ctx, `${x} takes a quotation ${wants[k]} as ${w.sig.ins[k].name ?? `input ${k + 1}`}; found ${g}. Write the quotation literally before the call: [ ... ] ${x}`, { expected: wants, found: got });
    });
    if (!t.ok) { api.push(ctx, ...outs); return true; } // its definition already failed
    // pop in reverse into locals (quotations: zero slots), so the scope binds each name
    const vals = [...w.sig.ins].reverse().map((p, rk) => {
      const k = w.sig.ins.length - 1 - rk, g = got[k];
      if (isQuotType(p.type)) {
        const q = quots.get(g)!;
        return { p, type: register({ ...q, sig: parseType(gen.subst(p.type, b)), name: p.name ?? `input ${k + 1} of ${x}` }, `${q.key}:${p.name ?? k}`).key, ls: [] as number[] };
      }
      return { p, type: g, ls: api.spill(ctx, g) };
    }).reverse();
    const saved = ctx.scope, savedVars = ctx.tyvars, h = ctx.stack.items.length;
    ctx.scope = new Map();
    if (vars.length) ctx.tyvars = b;
    for (const v of vals) {
      if (v.p.name) ctx.scope.set(v.p.name, { type: v.type, locals: v.ls });
      else { api.emit(ctx, v.ls.flatMap(op.get)); api.push(ctx, v.type); }
    }
    inlining.push(x);
    try { api.nodes(ctx, w.body); } finally { ctx.scope = saved; ctx.tyvars = savedVars; inlining.pop(); }
    ctx.at = { tok: at, stack: [...ctx.stack.items] };
    const rest = ctx.stack.items.slice(h);
    if (!ctx.stack.diverged && (rest.length !== outs.length || rest.some((r, k) => !api.assignable(r, outs[k]))))
      throw api.kerr("K101", ctx, `${x} declares ( -- ${outs.join(" ")} ) but leaves ( ${rest.join(" ")} ) with these quotations`, { expected: outs, found: rest });
    return true;
  };

  return {
    isQuot, value, builtin, call, loopWhile, isTemplate, declare, checkAll, flush,
    pending: () => pending.length > 0,
    has: (x: string) => templates.has(x),
    // appended to a K101 fix when a quotation value is where another type was expected
    hint: (found: string[]) => found.some(isQuot) ? ` (${found.find(isQuot)} is a quotation: pass it to call dip keep bi tri bi* bi@ v2.bi times while, or to a word with a q:[ ... ] input)`
      : found.some(gen.isVar) ? ` (${found.find(gen.isVar)} is a type variable: use the generic number words ${NUM_OPS.join(" ")}, and ${found.find(gen.isVar)} to convert a number to it: 0 ${found.find(gen.isVar)})` : "",
    set api(a: Api) { api = a; },
  };
}
