// Symbolic execution of a compiled Kiln module's wasm, for kiln prove (src/prove.ts) with Z3 (npm z3-solver).
//
// Obligations live on the IR, not the surface syntax: every runtime check the compiler emits ends in an
// `unreachable` after it records a fault (src/contracts.ts K201, src/arrays.ts K204, src/combinators.ts K207), so
// "this check never fails" is "no path reaches that unreachable". The executor runs a function on symbolic
// inputs and reports each unreachable it reaches with the path condition; the caller (a Policy) says whether it is
// an obligation (prove the path infeasible) or an assumption (drop the path: a requires of the word itself, a
// callee's own ensures).
//
// Values: i32 as 32-bit bitvectors (exact, wasm semantics), with JS numbers for constants so concrete code folds
// without the solver; i32 comparisons stay Bool. f32 values are their bit patterns: concrete f32 arithmetic folds
// exactly, symbolic f32 arithmetic (and i64/f64, narrow loads, imports, call_indirect) gives a fresh value and
// marks the path approximate. Fresh values are unconstrained, so a proof stays sound; a counterexample on an
// approximate path may be spurious (prove.ts replays every counterexample before calling it one).
// Memory is one array from word address to i32 (Kiln lays everything out in aligned 4-byte slots); its start
// contents and the globals' are unconstrained (any game state). Loops unroll UNROLL times, then run once more from
// a state where everything the loop writes is fresh (an over-approximation of every later iteration). Calls are
// inlined up to DEPTH frames (deeper calls: fresh results, fresh memory). A pure word in a recursion cycle is a
// function symbol: each call is f(args), and a call that is not already being unfolded also runs the body once
// and equates (one unfolding per use: enough for induction over a measure with lemmas).
//
// Proof builds (compile opts.proof, src/spec.ts) add markers, calls of two empty functions:
//   mark(LOOP, id) ... mark(LOOP_END, id) at the head of a loop with an invariant: the loop is not unrolled. The
//     invariant check is run on the entry state (an obligation), the body runs once from a state where everything
//     the loop writes is fresh and the invariant holds (an assumption), and each way back to the head runs the
//     check again (an obligation: the invariant is kept). A measure in the prefix must be >= 0 and smaller there.
//   mark(FORALL|EXISTS, id) before a forall/exists loop: the body runs once on a fresh index i, lo <= i < hi, and
//     the loop's result is the quantified formula.
//   dec(m, id) in a word's wrapper: its decreases measure; a nested activation of the same word (a recursive call)
//     must have a smaller measure, and the outer one must be >= 0.
// f32 arithmetic is IEEE binary32 with Z3's floating-point theory (round to nearest even, as wasm); a NaN result
// is any NaN bit pattern (wasm leaves its sign and payload open); abs/neg/copysign are the bit operations they are.
import { init } from "z3-solver";
import { decode } from "./opt";
import type { Module } from "./wasm";
import { INT } from "./spec";

export type Ex = any; // a Z3 expression
export type V = number | { bv: Ex } | { b: Ex } | { int: Ex }; // int: a Z3 Int (src/spec.ts int, an i64 slot of a proof build)
// gen: which havoc of the globals a state is in (0: the start); a global it never set reads as g<k>@<gen>
export type St = { stack: V[]; locals: V[]; g: Map<number, V>; mem: Ex; pc: Ex[]; approx?: string; gen?: number;
  dec?: Map<number, { m: V; depth: number }>; m0?: Map<number, V> }; // dec: an active word's measure; m0: a loop's measure at the head
// inv-entry / inv-keep: a loop invariant false on entry / not kept by an iteration; dec-word / dec-loop: a measure
// that does not decrease (the state's pc includes the failure); others: the check that trapped
export type Trap = { kind: "contract" | "range" | "loop" | "parent" | "trap" | "inv-entry" | "inv-keep" | "dec-word" | "dec-loop" | "div"; id: number }; // div: id = function * 65536 + instruction
// a proof build's markers and spec tables (src/spec.ts); pure: functions of their arguments (no memory, no globals
// but the fault record), for function symbols; wrappers: contract wrappers, which a recursive call may re-enter
// ops, lits: int marker functions and int literals (src/spec.ts specOps); opaque: functions used as function symbols
// even when not recursive (a lemma pattern's ghost word, src/vc.ts)
export type Spec = { mark: number; dec: number; quants: { i: number; hi: number; acc: number; int?: boolean; trig?: boolean }[]; clause: (id: number) => string | undefined; wrappers: Set<number>;
  ops?: Set<number>; lits?: string[]; opaque?: Set<number> };
// lvl: 0 in the code under analysis (own functions), 1 in a function it calls directly, ...
export type Policy = (t: Trap, s: St, lvl: number) => void;
type Out = { k: "fall" | "br" | "ret"; d: number; s: St };
type Fn = { k: number; ins: ReturnType<typeof decode>; end: Map<number, number>; els: Map<number, number> };

const UNROLL = 16, DEPTH = 12, MAX_STEPS = 400000, MAX_PATHS = 4000;

let z3: Promise<Ex> | undefined;
export const Z3 = () => (z3 ??= init().then(({ Context, Z3: L }) => Object.assign(Context("main"), { L })));

const f32b = new Float32Array(1), i32b = new Int32Array(f32b.buffer);
const fl = (bits: number) => { i32b[0] = bits; return f32b[0]; };
const bitsOf = (x: number) => { f32b[0] = x; return i32b[0]; };

export class Exec {
  steps = 0; paths = 0; over = false; n = 0; deadline = Infinity; // deadline: performance.now() past which a run gives up (over)
  private fns = new Map<number, Fn>();
  readonly faultG: Record<string, number> = {};
  readonly consts = new Map<number, V>(); // globals no function sets: their initial value
  private ro: [number, number][] = [];     // read-only memory words: [address, value]
  // readOnly: the data region [start, end) (compile keep: data tables never change)
  spec?: Spec;
  private mode = new Map<number, "entry" | "assume" | "keep">(); // loop invariant id -> which pass is running
  private ufs = new Map<string, Ex>();
  private rec = new Map<number, boolean>();
  intUsed = false; ufUsed = false; // this run computed with int / applied a function symbol (src/vc.ts: is a model exact?)
  private trig?: Ex; // the trigger term a quantifier's pattern code just gave
  constructor(public Z: Ex, public m: Module, public policy: Policy, public own: Set<number> = new Set(), readOnly?: [number, number]) {
    for (const [name, kind, idx] of m.exports) if (kind === 3 && name.startsWith("fault.")) this.faultG[name.slice(6)] = idx;
    const set = new Set<number>();
    m.funcs.forEach(f => { if (!f.import) for (const x of decode(f.code)) if (x.o === 0x24) set.add(leb(x.imm)[0]); });
    m.globals.forEach((t, k) => { if (!set.has(k) && t === "i32") this.consts.set(k, (m.ginit[k] ?? 0) | 0); });
    if (readOnly && readOnly[1] - readOnly[0] <= 4 * 4096) for (const [at, b] of m.data) {
      const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
      for (let a = Math.max(at, readOnly[0]); a + 4 <= Math.min(at + b.length, readOnly[1]); a += 4) if (a % 4 === 0) this.ro.push([a, dv.getInt32(a - at, true)]);
    }
  }

  // ---- values ----
  bv(v: V): Ex { const Z = this.Z; return typeof v === "number" ? Z.BitVec.val(BigInt.asUintN(32, BigInt(v)), 32) : "bv" in v ? v.bv : "int" in v ? Z.Int2BV(v.int, 32) : Z.If(v.b, Z.BitVec.val(1, 32), Z.BitVec.val(0, 32)); }
  int(v: V): Ex { const Z = this.Z; return typeof v === "number" ? Z.Int.val(v) : "int" in v ? v.int : "bv" in v ? Z.BV2Int(v.bv, true) : Z.If(v.b, Z.Int.val(1), Z.Int.val(0)); }
  truth(v: V): Ex | boolean { return typeof v === "number" ? v !== 0 : "b" in v ? v.b : "int" in v ? v.int.neq(0) : v.bv.neq(this.bv(0)); }
  // if c then a else b, of the kind they are
  ite(c: Ex, a: V, b: V): V {
    const Z = this.Z;
    if (a === b) return a;
    if (typeof a === "object" && "b" in a && typeof b === "object" && "b" in b) return { b: Z.If(c, a.b, b.b) };
    if ((typeof a === "object" && "int" in a) || (typeof b === "object" && "int" in b)) return { int: Z.If(c, this.int(a), this.int(b)) };
    return { bv: Z.If(c, this.bv(a), this.bv(b)) };
  }
  freshInt(s: St, why: string): V { s.approx ??= why; return { int: this.Z.Int.const(`h${this.n++}`) }; }
  // a fresh value for a wasm slot: an i64 of a proof build is an int
  freshOf(s: St, why: string, t: string): V { return t === "i64" ? this.freshInt(s, why) : this.fresh(s, why); }
  fresh(s: St, why: string): V { s.approx ??= why; return { bv: this.Z.BitVec.const(`h${this.n++}`, 32) }; }
  freshMem(s: St, why: string) { s.approx ??= why; s.g = new Map(); s.gen = ++this.n; s.mem = this.memory(`mem${this.n++}`); }
  // any memory, except the read-only region (data tables, src/data.ts), which holds its build-time words
  memory(name: string) {
    let mem = this.Z.Array.const(name, this.Z.BitVec.sort(32), this.Z.BitVec.sort(32));
    for (const [a, w] of this.ro) mem = mem.store(this.Z.BitVec.val(a >>> 2, 32), this.bv(w));
    return mem;
  }
  sym(name: string): V { return { bv: this.Z.BitVec.const(name, 32) }; }
  static copy(s: St): St { return { stack: [...s.stack], locals: [...s.locals], g: new Map(s.g), mem: s.mem, pc: [...s.pc], approx: s.approx, gen: s.gen, dec: s.dec && new Map(s.dec), m0: s.m0 && new Map(s.m0) }; }

  private fn(k: number): Fn {
    let f = this.fns.get(k);
    if (f) return f;
    const ins = decode(this.m.funcs[k].code), end = new Map<number, number>(), els = new Map<number, number>(), open: number[] = [];
    ins.forEach((x, i) => {
      if (x.o === 0x02 || x.o === 0x03 || x.o === 0x04) open.push(i);
      else if (x.o === 0x05) els.set(open.at(-1)!, i);
      else if (x.o === 0x0b && open.length) end.set(open.pop()!, i);
    });
    this.fns.set(k, f = { k, ins, end, els });
    return f;
  }
  private blockArity(imm: number[]): [number, number] {
    if (imm[0] === 0x40) return [0, 0];
    if (imm.length === 1 && imm[0] >= 0x6f) return [0, 1];
    const [p, r] = JSON.parse(this.m.types[imm.reduceRight((a, b) => a * 128 + (b & 0x7f), 0)]);
    return [p.length, r.length];
  }
  private sig(type: number): [string[], string[]] { return JSON.parse(this.m.types[type]); }

  // run function k on args from state s (its shared parts); every way it returns, with its results
  call(k: number, args: V[], s: St, lvl: number, frames: number[] = []): { s: St; res: V[] }[] {
    const f = this.m.funcs[k], [, rs] = this.sig(f.type), sp = this.spec;
    if (sp && !f.import && frames.length < DEPTH && this.pure(k) && !sp.wrappers.has(k) && (this.recursive(k) || sp.opaque?.has(k))) { // a function symbol, unfolded once
      const [ps] = this.sig(f.type);
      this.ufUsed = true;
      const apps: V[] = rs.map((t, j) => { const a = this.uf(k, j).call(...args.map((a, i) => ps[i] === "i64" ? this.int(a) : this.bv(a))); return t === "i64" ? { int: a } : { bv: a }; });
      if (frames.includes(k)) return [{ s: Exec.copy(s), res: apps }];
      return this.run(k, args, s, lvl, frames, rs.length).map(r => {
        r.res.forEach((v, j) => r.s.pc.push("int" in (apps[j] as object) ? (apps[j] as { int: Ex }).int.eq(this.int(v)) : (apps[j] as { bv: Ex }).bv.eq(this.bv(v))));
        return { s: r.s, res: apps };
      });
    }
    const again = sp?.wrappers.has(k) && frames.filter(x => x === k).length < 2; // a recursive call runs its wrapper (requires, ensures, measure)
    if (f.import || frames.length >= DEPTH || (frames.includes(k) && !again)) {
      const t = Exec.copy(s);
      this.freshMem(t, f.import ? `calls ${f.import.join(".")}` : "deep or recursive call");
      return [{ s: t, res: rs.map(r => this.freshOf(t, "call", r)) }];
    }
    return this.run(k, args, s, lvl, frames, rs.length);
  }
  private run(k: number, args: V[], s: St, lvl: number, frames: number[], nr: number): { s: St; res: V[] }[] {
    const f = this.m.funcs[k];
    const locals: V[] = [...args, ...f.locals.slice(f.nparams).map(() => 0)];
    const fn = this.fn(k), start: St = { ...Exec.copy(s), stack: [], locals };
    const outs = this.seq(fn, 0, fn.ins.length, start, lvl, [...frames, k]);
    const done = outs.filter(o => o.k !== "br" || o.d === 0).map(o => ({ ...o.s, stack: o.s.stack.slice(o.s.stack.length - nr) }));
    if (!done.length) return [];
    const one = this.merge(done); // every way out, as one state
    if (one.dec) for (const [id, d] of one.dec) if (d.depth > frames.length) one.dec.delete(id); // measures of activations that returned
    return [{ s: one, res: one.stack }];
  }
  // function k's result j as a function symbol (an i64 of a proof build is an Int, everything else a 32-bit vector)
  uf(k: number, j: number): Ex {
    const key = `${k}.${j}`, Z = this.Z, [ps, rs] = this.sig(this.m.funcs[k].type), sort = (t: string) => t === "i64" ? Z.Int.sort() : Z.BitVec.sort(32);
    if (!this.ufs.has(key)) this.ufs.set(key, Z.Function.declare(`f${k}_${j}`, ...ps.map(sort), sort(rs[j])));
    return this.ufs.get(key);
  }
  // does k compute only from its arguments? No memory access, no globals but constants and the fault record it sets
  // before a trap, no imports or indirect calls, through every function it calls
  private pures = new Map<number, boolean>();
  pure(k: number): boolean {
    if (this.pures.has(k)) return this.pures.get(k)!;
    this.pures.set(k, true); // a cycle: assume, then check the rest
    const fault = new Set(Object.values(this.faultG)), f = this.m.funcs[k];
    const ok = !f.import && this.fn(k).ins.every(x => !((x.o >= 0x28 && x.o <= 0x3e) || x.o === 0x3f || x.o === 0x40 || x.o === 0x11 || (x.o >= 0xfc08 && x.o <= 0xfc0b)
      || (x.o === 0x23 && !this.consts.has(leb(x.imm)[0])) || (x.o === 0x24 && !fault.has(leb(x.imm)[0])) || (x.o === 0x10 && !this.pure(x.x!))));
    this.pures.set(k, ok);
    return ok;
  }
  // is k in a call cycle?
  recursive(k: number): boolean {
    if (this.rec.has(k)) return this.rec.get(k)!;
    const seen = new Set<number>(), todo = [k];
    let r = false;
    while (todo.length && !r) {
      const f = todo.pop()!;
      if (this.m.funcs[f].import) continue;
      for (const x of this.fn(f).ins) if (x.o === 0x10) { if (x.x === k) r = true; else if (!seen.has(x.x!)) { seen.add(x.x!); todo.push(x.x!); } }
    }
    this.rec.set(k, r);
    return r;
  }

  private fork(s: St, c: Ex | boolean): [St | null, St | null] {
    if (c === true) return [s, null];
    if (c === false) return [null, s];
    const a = Exec.copy(s), b = Exec.copy(s);
    a.pc.push(c); b.pc.push(this.Z.Not(c));
    if (++this.paths > MAX_PATHS) this.over = true;
    return [a, b];
  }

  // run ins[i..to) from s; the ways out of that range
  private seq(F: Fn, i: number, to: number, s: St, lvl: number, frames: number[]): Out[] {
    const { Z } = this;
    for (; i < to; i++) {
      if (this.over || ++this.steps > MAX_STEPS || (this.steps % 1024 === 0 && performance.now() > this.deadline)) { this.over = true; return []; }
      const x = F.ins[i], o = x.o, st = s.stack;
      if (o === 0x02 || o === 0x03 || o === 0x04) { // block, loop, if
        const end = F.end.get(i)!, [np, nr] = this.blockArity(x.imm);
        let arms: [number, number, St][];
        if (o === 0x04) {
          const c = this.truth(st.pop()!), [t, e] = this.fork(s, c), el = F.els.get(i);
          arms = [];
          if (t) arms.push([i + 1, el ?? end, t]);
          if (e) arms.push(el === undefined ? [end, end, e] : [el + 1, end, e]);
        } else arms = [[i + 1, end, s]];
        const h = (o === 0x04 ? st.length : st.length) - np, after: St[] = [], outs: Out[] = [];
        const exit = (r: Out, target: number) => { // a br to this block (depth 0): its results onto the entry stack
          r.s.stack = [...r.s.stack.slice(0, h), ...r.s.stack.slice(r.s.stack.length - target)];
          return r.s;
        };
        const route = (r: Out) => {
          if (r.k === "fall") after.push(r.s);
          else if (r.k === "br" && r.d === 0 && o !== 0x03) after.push(exit(r, nr));
          else if (r.k === "br" && r.d > 0) outs.push({ ...r, d: r.d - 1 });
          else if (r.k === "ret") outs.push(r);
        };
        const inv = o === 0x03 ? this.loopSpec(F, i) : undefined;
        if (inv) { // a loop with an invariant (and/or a measure): inductively, not unrolled
          const { id, end: pe, line } = inv, prefix = (q: St, mode: "entry" | "keep") => { this.mode.set(id, mode); this.seq(F, i + 1, pe + 1, q, lvl, frames); };
          this.entryM = undefined;
          prefix(Exec.copy(s), "entry");
          // while max N with a measure: the K207 check can't fail when the measure starts below N (each iteration
          // lowers it by at least 1 and it is >= 0 wherever the loop goes on): that is the obligation instead
          const k207 = this.entryM ? this.boundSite(F, i, end) : undefined;
          if (k207 && this.entryM) {
            const t = Exec.copy(this.entryM.s);
            t.pc.push(this.Z.Not(this.bv(this.entryM.m).slt(this.bv(k207.bound))));
            this.policy({ kind: "loop", id: k207.site }, t, lvl);
            this.quiet.add(k207.site);
          }
          const q = this.havocLoop(F, i, end, s, np, h, `loop invariant (line ${line}): any state where it holds`);
          this.mode.set(id, "assume");
          const back: St[] = [];
          for (const r of this.seq(F, i + 1, end, q, lvl, frames)) { if (r.k === "br" && r.d === 0) back.push(exit(r, np)); else route(r); }
          for (const b of back) prefix(b, "keep");
          this.mode.delete(id);
          if (k207) this.quiet.delete(k207.site);
        } else if (o === 0x03) { // loop: unroll, then one pass from a state where what the body writes is fresh
          let iter = [s];
          const entry = Exec.copy(s);
          for (let u = 0; iter.length && !this.over; u++) { // unroll while few paths go round
            const back: St[] = [];
            for (const q of iter) for (const r of this.seq(F, i + 1, end, q, lvl, frames)) {
              if (r.k === "br" && r.d === 0) back.push(exit(r, np)); else route(r);
            }
            if (u < UNROLL) { iter = back.length ? [this.merge(back)] : []; continue; }
            if (!back.length) break;
            const q = this.havocLoop(F, i, end, entry, np, h); // from the loop's entry: what it writes is fresh
            for (const r of this.seq(F, i + 1, end, q, lvl, frames)) if (!(r.k === "br" && r.d === 0)) route(r);
            break;
          }
        } else for (const [a, b, q] of arms) for (const r of this.seq(F, a, b, q, lvl, frames)) route(r);
        return [...outs, ...(after.length ? this.seq(F, end + 1, to, this.merge(after), lvl, frames) : [])];
      }
      if (o === 0x05) return [{ k: "fall", d: 0, s }]; // else: end of the then arm (seq is called up to it)
      if (o === 0x0b) continue;
      if (o === 0x0c) return [{ k: "br", d: x.x!, s }];
      if (o === 0x0d) {
        const [t, e] = this.fork(s, this.truth(st.pop()!));
        return [...(t ? [{ k: "br" as const, d: x.x!, s: t }] : []), ...(e ? this.seq(F, i + 1, to, e, lvl, frames) : [])];
      }
      if (o === 0x0e) { // br_table: x is unused by decode here; read the targets from imm
        const ts = leb(x.imm), n = ts.shift()!, v = st.pop()!, outs: Out[] = [];
        for (let k = 0; k <= n; k++) {
          const c = k < n ? (typeof v === "number" ? v === k : this.bv(v).eq(this.bv(k))) : (typeof v === "number" ? (v >>> 0) >= n : this.bv(v).uge(n));
          const [t] = this.fork(s, c);
          if (t) outs.push({ k: "br", d: ts[k], s: t });
        }
        return outs;
      }
      if (o === 0x0f) return [{ k: "ret", d: 0, s }];
      if (o === 0x00) { this.trap(s, lvl); return []; }
      if (o === 0x01) continue;
      if (o === 0x10 || o === 0x11) {
        const callee = o === 0x10 ? x.x! : -1;
        if (this.spec?.ops?.has(callee)) { // an int operation, a quantifier's trigger or an int measure (src/spec.ts specOps)
          const opc = st.pop() as number, args = st.splice(st.length - (this.m.funcs[callee].nparams - 1));
          if (opc === INT.dec) { this.measure(s, args[0], args[1] as number, lvl, frames); continue; }
          if (opc === INT.trig) { const a = args[0]; this.trig = typeof a === "object" && "int" in a ? a.int : this.bv(a); continue; }
          st.push(this.intOp(opc, args));
          continue;
        }
        if (this.spec && (callee === this.spec.mark || callee === this.spec.dec)) {
          const id = st.pop()! as number, a = st.pop()!;
          if (callee === this.spec.dec) { this.measure(s, a, id, lvl, frames); continue; }
          if (a === 3 || a === 4) { i = this.quantifier(F, i, s, a === 3, this.spec.quants[id], lvl, frames); continue; }
          continue; // LOOP / LOOP_END: read by loopSpec
        }
        if (o === 0x11) {
          const [ps, rs] = JSON.parse(this.m.types[leb(x.imm)[0]]);
          st.pop(); st.splice(st.length - ps.length);
          this.freshMem(s, "call_indirect");
          for (const _ of rs) st.push(this.fresh(s, "call_indirect"));
          continue;
        }
        const f = this.m.funcs[callee], np = f.nparams, args = st.splice(st.length - np);
        const nl = lvl === 0 && this.own.has(callee) && !frames.includes(callee) ? 0 : lvl + 1; // a recursive call of the word is a call
        const rets = this.call(callee, args, s, nl, frames);
        return rets.flatMap(r => this.seq(F, i + 1, to, { ...r.s, stack: [...st, ...r.res], locals: [...s.locals] }, lvl, frames));
      }
      if (o === 0x1a) { st.pop(); continue; }
      if (o === 0x1b || o === 0x1c) {
        const c = this.truth(st.pop()!), b = st.pop()!, a = st.pop()!;
        st.push(c === true ? a : c === false ? b : this.ite(c, a, b));
        continue;
      }
      if (o === 0x20) { st.push(s.locals[x.x!]); continue; }
      if (o === 0x21) { s.locals[x.x!] = st.pop()!; continue; }
      if (o === 0x22) { s.locals[x.x!] = st.at(-1)!; continue; }
      if (o === 0x23) { const k = leb(x.imm)[0]; if (!s.g.has(k)) s.g.set(k, this.global(s, k)); st.push(s.g.get(k)!); continue; }
      if (o === 0x24) { s.g.set(leb(x.imm)[0], st.pop()!); continue; }
      if (o >= 0x28 && o <= 0x35) { // loads
        const [, off] = leb(x.imm), a = st.pop()!;
        if (o === 0x28 || o === 0x2a) st.push({ bv: s.mem.select(this.word(a, off)) });
        else st.push(this.fresh(s, "narrow or 64-bit load"));
        continue;
      }
      if (o >= 0x36 && o <= 0x3e) { // stores
        const [, off] = leb(x.imm), v = st.pop()!, a = st.pop()!;
        if (o === 0x36 || o === 0x38) s.mem = s.mem.store(this.word(a, off), this.bv(v));
        else this.freshMem(s, "narrow or 64-bit store");
        continue;
      }
      if (o === 0x3f) { st.push(this.fresh(s, "memory.size")); continue; }
      if (o === 0x40) { st.pop(); this.freshMem(s, "memory.grow"); st.push(this.fresh(s, "memory.grow")); continue; }
      if (o === 0x41) { st.push(sleb(x.imm)); continue; }
      if (o === 0x43) { st.push(new DataView(new Uint8Array(x.imm).buffer).getInt32(0, true)); continue; }
      if (o === 0x42 || o === 0x44) { st.push(this.fresh(s, "64-bit constant")); continue; }
      if (o === 0xfc08 || o === 0xfc0a || o === 0xfc0b) { st.splice(st.length - 3); this.freshMem(s, "bulk memory"); continue; }
      if (o === 0xfc09) continue;
      this.numeric(o, s, lvl, F.k * 65536 + i);
    }
    return [{ k: "fall", d: 0, s }];
  }

  global(s: St, k: number): V { return this.consts.get(k) ?? this.sym(`g${k}@${s.gen ?? 0}`); }

  // one state for several that reach the same point (a block's end, a function's return, a loop's head): values
  // that differ become if-then-else on each one's path condition past their common prefix, so paths don't multiply
  merge(ss: St[]): St {
    if (ss.length === 1) return ss[0];
    const Z = this.Z, min = Math.min(...ss.map(s => s.pc.length));
    let k = 0;
    while (k < min && ss.every(s => s.pc[k] === ss[0].pc[k])) k++;
    const conds = ss.map(s => s.pc.length > k ? Z.And(...s.pc.slice(k)) : true);
    const ite = (c: Ex | true, a: V, b: V): V => c === true ? a : this.ite(c, a, b);
    const pick = (vs: V[]) => vs.every(v => v === vs[0]) ? vs[0] : vs.slice(0, -1).reduceRight((acc, v, i) => ite(conds[i], v, acc), vs[vs.length - 1]);
    const gens = new Set(ss.map(s => s.gen ?? 0)), out: St = { stack: [], locals: [], g: new Map(), mem: ss[0].mem, pc: ss[0].pc.slice(0, k), approx: ss.find(s => s.approx)?.approx, gen: ss[0].gen };
    const h = Math.min(...ss.map(s => s.stack.length));
    for (let i = 0; i < h; i++) out.stack.push(pick(ss.map(s => s.stack[s.stack.length - h + i])));
    for (let i = 0; i < ss[0].locals.length; i++) out.locals.push(pick(ss.map(s => s.locals[i])));
    if (gens.size > 1) { out.gen = ++this.n; out.approx ??= "merged havocs"; } // globals nobody set: unknown again
    for (const key of new Set(ss.flatMap(s => [...s.g.keys()]))) out.g.set(key, pick(ss.map(s => s.g.get(key) ?? this.global(s, key))));
    if (!ss.every(s => s.mem === ss[0].mem)) out.mem = ss.slice(0, -1).reduceRight((acc, s, i) => conds[i] === true ? s.mem : Z.If(conds[i], s.mem, acc), ss[ss.length - 1].mem);
    if (conds.every(c => c !== true)) out.pc.push(Z.Or(...conds));
    return out;
  }

  private word(a: V, off: number) {
    return typeof a === "number" ? this.Z.BitVec.val(((a + off) >>> 2), 32) : this.bv(a).add(off).lshr(2);
  }

  // the loop at i has an invariant or a measure: its MARK_LOOP id, where the prefix ends (MARK_LOOP_END's call), the line
  private loopSpec(F: Fn, i: number): { id: number; end: number; line: number } | undefined {
    const sp = this.spec, a = F.ins[i + 1], b = F.ins[i + 2], c = F.ins[i + 3];
    if (!sp || !a || a.o !== 0x41 || sleb(a.imm) !== 1 || b?.o !== 0x41 || c?.o !== 0x10 || c.x !== sp.mark) return undefined;
    const id = sleb(b.imm);
    for (let j = i + 4; j < F.ins.length; j++) if (F.ins[j].o === 0x10 && F.ins[j].x === sp.mark && sleb(F.ins[j - 2].imm) === 2 && sleb(F.ins[j - 1].imm) === id)
      return { id, end: j, line: Number(/line (\d+)/.exec(sp.clause(id) ?? "")?.[1] ?? 0) };
    return undefined;
  }
  private entryM?: { m: V; s: St };
  private quiet = new Set<number>(); // K207 sites a measure covers
  // the K207 check of the while loop in [i, end]: its site id and bound (src/combinators.ts loopWhile's code)
  private boundSite(F: Fn, i: number, end: number): { site: number; bound: number } | undefined {
    const g = this.faultG.loop;
    for (let j = i; j < end; j++) if (F.ins[j].o === 0x24 && leb(F.ins[j].imm)[0] === g && F.ins[j - 1]?.o === 0x41 && F.ins[j - 4]?.o === 0x41)
      return { site: sleb(F.ins[j - 1].imm), bound: sleb(F.ins[j - 4].imm) };
    return undefined;
  }
  // dec(m, id): a word's measure (its wrapper) or a loop's (its head)
  private measure(s: St, m: V, id: number, lvl: number, frames: number[]) {
    const Z = this.Z, clause = this.spec!.clause(id) ?? "";
    const bad = (m0: V, kind: "dec-word" | "dec-loop") => {
      const int = [m, m0].some(v => typeof v === "object" && "int" in v);
      const ok = int ? Z.And(this.int(m).lt(this.int(m0)), this.int(m0).ge(0)) : Z.And(this.bv(m).slt(this.bv(m0)), this.bv(m0).sge(this.bv(0)));
      const t = Exec.copy(s);
      t.pc.push(Z.Not(ok));
      this.policy({ kind, id }, t, lvl);
    };
    if (clause.startsWith("decreases")) {
      const outer = s.dec?.get(id);
      if (outer) bad(outer.m, "dec-word");
      else (s.dec ??= new Map()).set(id, { m, depth: frames.length });
      return;
    }
    // a loop's: [ inv ] invariant [ m ] decreases puts the measure in the prefix, run per pass
    const loopId = [...this.mode.keys()].at(-1);
    const mode = loopId === undefined ? undefined : this.mode.get(loopId);
    if (mode === "entry") this.entryM = { m, s: Exec.copy(s) };
    if (mode === "assume") (s.m0 ??= new Map()).set(id, m);
    else if (mode === "keep" && s.m0?.get(id) !== undefined) bad(s.m0.get(id)!, "dec-loop");
  }
  // mark(FORALL|EXISTS) at index c: the quantifier loop that follows, as one formula over a fresh index
  private quantifier(F: Fn, c: number, s: St, all: boolean, q: { i: number; hi: number; acc: number; int?: boolean; trig?: boolean }, lvl: number, frames: number[]): number {
    const Z = this.Z, blockEnd = F.end.get(c + 1)!;
    let qEnd = c + 8;
    while (qEnd < blockEnd && !(F.ins[qEnd].o === 0x20 && F.ins[qEnd].x === q.acc)) qEnd++;
    let x: Ex, range: Ex;
    if (q.int) { const lo = this.int(s.locals[q.i]), hi = this.int(s.locals[q.hi]); x = Z.Int.const(`q${this.n++}`); range = Z.And(lo.le(x), x.lt(hi)); }
    else { const lo = this.bv(s.locals[q.i]), hi = this.bv(s.locals[q.hi]); x = Z.BitVec.const(`q${this.n++}`, 32); range = Z.And(lo.sle(x), x.slt(hi)); }
    const t = Exec.copy(s);
    t.locals[q.i] = q.int ? { int: x } : { bv: x };
    t.pc.push(range);
    const outer = this.trig;
    this.trig = undefined;
    const outs = this.seq(F, c + 7, qEnd, t, lvl, frames), falls = outs.filter(o => o.k === "fall"), trig = q.trig ? this.trig : undefined;
    this.trig = outer;
    if (falls.length < outs.length) s.approx ??= "a quantifier body that can leave early";
    let f: Ex;
    if (!falls.length) f = Z.Bool.val(all);
    else {
      const one = this.merge(falls.map(o => o.s)), r = this.truth(one.stack[one.stack.length - 1]), extra = one.pc.slice(t.pc.length);
      if (one.approx && !s.approx) s.approx = one.approx;
      const body = typeof r === "boolean" ? Z.Bool.val(r) : r;
      f = this.quant(all, [x], all ? Z.Implies(Z.And(range, ...extra), body) : Z.And(range, ...extra, body), trig ? [trig] : []);
    }
    s.locals[q.acc] = { b: f };
    s.locals[q.i] = s.locals[q.hi];
    return blockEnd; // the loop's block, done; seq goes on after its end
  }
  private havocLoop(F: Fn, i: number, end: number, s: St, np: number, h: number, why = "loop ran past its unroll limit"): St {
    const q = Exec.copy(s);
    q.approx ??= why;
    for (let j = i + 1; j < end; j++) {
      const x = F.ins[j];
      if (x.o === 0x21 || x.o === 0x22) q.locals[x.x!] = this.freshOf(q, "loop", this.m.funcs[F.k].locals[x.x!]);
      if (x.o === 0x24) q.g.set(leb(x.imm)[0], this.fresh(q, "loop"));
      if ((x.o >= 0x36 && x.o <= 0x3e) || x.o === 0x10 || x.o === 0x11 || x.o === 0x40 || (x.o >= 0xfc08 && x.o <= 0xfc0b)) this.freshMem(q, "loop");
    }
    q.stack = [...q.stack.slice(0, h), ...q.stack.slice(q.stack.length - np).map(v => typeof v === "object" && "int" in v ? this.freshInt(q, "loop") : this.fresh(q, "loop"))];
    return q;
  }

  // which check trapped: the fault global it just set (they only ever hold a constant right before an unreachable)
  private trap(s: St, lvl: number) {
    const num = (k: string) => { const v = this.faultG[k] === undefined ? undefined : s.g.get(this.faultG[k]); return typeof v === "number" ? v : undefined; };
    let t: Trap = num("parent") ? { kind: "parent", id: num("parent")! } : num("loop") ? { kind: "loop", id: num("loop")! } : num("range") ? { kind: "range", id: num("range")! }
      : num("code") === 201 && num("contract") !== undefined ? { kind: "contract", id: num("contract")! } : { kind: "trap", id: -1 };
    if (t.kind === "loop" && this.quiet.has(t.id)) return; // covered by the loop's measure (see the loop above)
    if (t.kind === "contract" && this.spec?.clause(t.id)?.startsWith("invariant")) { // a loop invariant: which pass
      const mode = this.mode.get(t.id);
      if (mode === undefined || mode === "assume") return;
      t = { kind: mode === "entry" ? "inv-entry" : "inv-keep", id: t.id };
    }
    this.policy(t, s, lvl);
  }

  // i32/f32 numeric instructions: folded when the inputs are constants, symbolic for i32, fresh otherwise
  private numeric(o: number, s: St, lvl = 0, site = 0) {
    const st = s.stack, Z = this.Z;
    const un = (o === 0x45 || o === 0x50 || (o >= 0x67 && o <= 0x69) || (o >= 0x79 && o <= 0x7b) || (o >= 0x8b && o <= 0x91) || (o >= 0x99 && o <= 0x9f) || (o >= 0xa7 && o <= 0xc4) || (o >= 0xfc00 && o <= 0xfc07));
    const bin = !un && o >= 0x46 && o <= 0xa6;
    if (!un && !bin) throw new Error(`prove: unknown opcode 0x${o.toString(16)}`);
    if (un) {
      const a = st.pop()!;
      if (o === 0x45) { st.push(typeof a === "number" ? +(a === 0) : "b" in a ? { b: Z.Not(a.b) } : { b: a.bv.eq(this.bv(0)) }); return; }
      if (o === 0xbc || o === 0xbe) { st.push(a); return; } // reinterpret: the same bits
      if (typeof a === "number") {
        const r = foldUn(o, a);
        if (r !== undefined) { st.push(r); return; }
      }
      const f = this.f32un(o, a, s);
      if (f) { st.push(f); return; }
      st.push(this.fresh(s, `symbolic ${o >= 0x8b ? "f32" : "numeric"} op`));
      return;
    }
    const b = st.pop()!, a = st.pop()!;
    if (typeof a === "number" && typeof b === "number") {
      const r = foldBin(o, a, b);
      if (r !== undefined) { st.push(r); return; }
    }
    if (o >= 0x46 && o <= 0x4f) { // i32 comparisons
      const x = this.bv(a), y = this.bv(b);
      const c = [x.eq(y), x.neq(y), x.slt(y), x.ult(y), x.sgt(y), x.ugt(y), x.sle(y), x.ule(y), x.sge(y), x.uge(y)][o - 0x46];
      st.push({ b: c });
      return;
    }
    if (o >= 0x71 && o <= 0x73 && boolish(a) && boolish(b)) { // and/or/xor of 0/1 values stay Bool
      const x = this.truth(a), y = this.truth(b);
      st.push({ b: o === 0x71 ? Z.And(x, y) : o === 0x72 ? Z.Or(x, y) : Z.Xor(x, y) });
      return;
    }
    if (o >= 0x6a && o <= 0x78) {
      const x = this.bv(a), y = this.bv(b), sh = () => y.and(31);
      if (o >= 0x6d && o <= 0x70 && !(typeof b === "number" && b !== 0 && b !== -1)) { // division traps (by 0; div_s also INT_MIN / -1): an obligation, and the path goes on without it
        const trap = o === 0x6d ? Z.Or(y.eq(this.bv(0)), Z.And(x.eq(this.bv(-2147483648)), y.eq(this.bv(-1)))) : y.eq(this.bv(0));
        const t = Exec.copy(s);
        t.pc.push(trap);
        this.policy({ kind: "div", id: site }, t, lvl);
        s.pc.push(Z.Not(trap));
      }
      const r = [() => x.add(y), () => x.sub(y), () => x.mul(y), () => x.sdiv(y), () => x.udiv(y), () => x.srem(y), () => x.urem(y),
        () => x.and(y), () => x.or(y), () => x.xor(y), () => x.shl(sh()), () => x.shr(sh()), () => x.lshr(sh()), () => x.rotateLeft(sh()), () => x.rotateRight(sh())][o - 0x6a]();
      st.push({ bv: r });
      return;
    }
    if (o >= 0x5b && o <= 0x60) { // f32 comparisons: IEEE (NaN compares false, except ne; -0 = +0)
      const x = this.fp(a), y = this.fp(b), eq = this.wrap("b", this.L().mk_fpa_eq(Z.ptr, x.ast, y.ast)); // x, y: held, so wrapping right away is safe
      st.push({ b: [eq, Z.Not(eq), x.lt(y), x.gt(y), x.le(y), x.ge(y)][o - 0x5b] });
      return;
    }
    if (o >= 0x92 && o <= 0x98) { st.push(this.f32bin(o, a, b, s)); return; }
    st.push(this.fresh(s, `symbolic ${o >= 0x92 ? "f32" : "64-bit"} op`));
  }

  // ---- int (src/spec.ts): Z3 Int, exact; int/ and intmod are SMT-LIB's div and mod (Euclidean) ----
  private intOp(opc: number, args: V[]): V {
    const Z = this.Z, [a, b] = args, x = () => this.int(a), y = () => this.int(b);
    this.intUsed = true;
    switch (opc) {
      case INT.lit: return { int: Z.Int.val(BigInt(this.spec!.lits![a as number])) };
      case INT.add: return { int: x().add(y()) };
      case INT.sub: return { int: x().sub(y()) };
      case INT.mul: return { int: x().mul(y()) };
      case INT.div: return { int: x().div(y()) };
      case INT.mod: return { int: x().mod(y()) };
      case INT.min: return { int: Z.If(x().le(y()), x(), y()) };
      case INT.max: return { int: Z.If(x().ge(y()), x(), y()) };
      case INT.eq: return { b: x().eq(y()) };
      case INT.lt: return { b: x().lt(y()) };
      case INT.le: return { b: x().le(y()) };
      case INT.gt: return { b: x().gt(y()) };
      case INT.ge: return { b: x().ge(y()) };
      case INT.neg: return { int: x().neg() };
      case INT.abs: return { int: Z.If(x().ge(0), x(), x().neg()) };
      case INT.fromI32: return typeof a === "number" ? { int: Z.Int.val(a | 0) } : { int: this.toInt(this.bv(a), true) };
      case INT.fromU32: return typeof a === "number" ? { int: Z.Int.val(a >>> 0) } : { int: this.toInt(this.bv(a), false) };
      case INT.toI32: return { bv: Z.Int2BV(x(), 32) }; // exact: the compiler checks inI32 first (an obligation)
      case INT.inI32: return { b: Z.And(x().ge(-2147483648), x().le(2147483647)) };
      case INT.nonzero: return { b: x().neq(0) };
    }
    throw new Error(`prove: unknown int op ${opc}`);
  }
  // i32>int / u32>int of a bit-vector term, without making Z3 reason about bv2int (which it rarely can): + - * and
  // if-then-else are translated to the same Int arithmetic wrapped into the i32 range ((x + 2^31) mod 2^32 - 2^31,
  // exact), so what stays is a leaf (an input, a memory read, ...): bv2int of it, with facts that tie its order and
  // equality to every other leaf's (bridge: true of all values, so vc.ts adds them to every query of the word)
  leaves = new Map<string, { t: Ex; I: Ex }>(); bridge: Ex[] = [];
  private toInt(t: Ex, signed: boolean): Ex {
    const Z = this.Z, H = 2n ** 31n, M = 2n ** 32n;
    if (!signed) return this.leaf(t, false);
    const num = (t: Ex) => Z.isBitVecVal(t) ? Z.Int.val(BigInt.asIntN(32, t.value())) : undefined;
    const U = (t: Ex): Ex => { // congruent to t mod 2^32, not wrapped
      const d = t.decl().name(), n = t.numArgs(), args = Array.from({ length: n }, (_, k) => t.arg(k));
      if (d === "bvadd") return args.map(U).reduce((x, y) => x.add(y));
      if (d === "bvmul") return args.map(U).reduce((x, y) => x.mul(y));
      if (d === "bvsub" && n === 2) return U(args[0]).sub(U(args[1]));
      if (d === "bvneg") return U(args[0]).neg();
      return T(t);
    };
    const T = (t: Ex): Ex => {
      const c = num(t);
      if (c) return c;
      const d = t.decl().name();
      if (d === "if") return Z.If(t.arg(0), T(t.arg(1)), T(t.arg(2)));
      if (d === "bvadd" || d === "bvmul" || d === "bvsub" || d === "bvneg") { const x = U(t); return Z.If(Z.And(x.ge(-H), x.lt(H)), x, x.add(H).mod(M).sub(H)); }
      return this.leaf(t, true);
    };
    return T(t);
  }
  private leaf(t: Ex, signed: boolean): Ex {
    const Z = this.Z, key = `${signed ? "s" : "u"}${this.L().get_ast_id(Z.ptr, t.ast)}`;
    const old = this.leaves.get(key);
    if (old) return old.I;
    const I = Z.BV2Int(t, signed);
    if (this.leaves.size < 48) for (const [k, l] of this.leaves) if (k[0] === key[0])
      this.bridge.push((signed ? t.slt(l.t) : t.ult(l.t)).eq(I.lt(l.I)), t.eq(l.t).eq(I.eq(l.I)));
    this.bridge.push(signed ? Z.And(I.ge(-(2 ** 31)), I.lt(2 ** 31)) : Z.And(I.ge(0), I.lt(2 ** 32)));
    this.leaves.set(key, { t, I });
    return I;
  }
  // a quantifier, with patterns (SMT triggers: Z3 instantiates it for the terms that match one) when given
  quant(all: boolean, vars: Ex[], body: Ex, pats: Ex[]): Ex {
    const Z = this.Z;
    if (!pats.length) return all ? Z.ForAll(vars, body) : Z.Exists(vars, body);
    const L = this.L(), p = L.mk_pattern(Z.ptr, pats.map(t => t.ast));
    L.inc_ref(Z.ptr, p); // kept for good: the quantifier holds it
    this.initProtos();
    return this.wrap("b", L.mk_quantifier_const(Z.ptr, all, 1, vars.map(v => v.ast), [p], body.ast));
  }

  // ---- f32: Z3 floating point (Float32, round to nearest even); values stay bit patterns between operations ----
  private L(): Ex { return this.Z.L; }
  private protos: Record<string, Ex> = {};
  private fpSort?: Ex;
  // a raw Z3 ast as a high-level expression of that kind (which takes a reference to it: wrap it before making any
  // other term, or Z3 may reuse it)
  private wrap(kind: "fp" | "b" | "bv", ast: Ex): Ex { return new this.protos[kind].constructor(ast); }
  private initProtos() {
    const Z = this.Z;
    if (!this.protos.fp) Object.assign(this.protos, { fp: Z.Float.val(0, Z.Float.sort32()), b: Z.Bool.val(true), bv: Z.BitVec.val(0, 32), sort: Z.Float.sort32() });
  }
  private fp(v: V): Ex { this.initProtos(); const b = this.bv(v); return this.wrap("fp", this.L().mk_fpa_to_fp_bv(this.Z.ptr, b.ast, this.protos.sort.ptr)); }
  private rm(k: "RNE" | "RTP" | "RTN" | "RTZ"): Ex { return this.Z.FloatRM[k](); }
  // an f32 result as bits: a NaN result is any NaN (wasm leaves sign and payload open)
  private bits(r: Ex, s: St): V {
    const Z = this.Z, nb = Z.BitVec.const(`nan${this.n++}`, 32);
    s.pc.push(Z.And(nb.and(this.bv(0x7f800000)).eq(this.bv(0x7f800000)), nb.and(this.bv(0x7fffff)).neq(this.bv(0))));
    return { bv: Z.If(r.isNaN(), nb, r.toIEEEBV()) };
  }
  private f32bin(o: number, a: V, b: V, s: St): V {
    const Z = this.Z, A = this.bv(a), B = this.bv(b);
    if (o === 0x98) return { bv: A.and(this.bv(0x7fffffff)).or(B.and(this.bv(0x80000000 | 0))) }; // copysign: bits
    const x = this.fp(a), y = this.fp(b), rne = this.rm("RNE");
    if (o <= 0x95) return this.bits([() => x.add(rne, y), () => x.sub(rne, y), () => x.mul(rne, y), () => x.div(rne, y)][o - 0x92](), s);
    // min/max: NaN if either is; -0 < +0; equal values: either
    const min = o === 0x96, nan = Z.Or(x.isNaN(), y.isNaN()), zeros = Z.And(x.isZero(), y.isZero());
    const pick = min ? Z.If(x.lt(y), A, Z.If(y.lt(x), B, Z.If(zeros, A.or(B), A))) : Z.If(x.gt(y), A, Z.If(y.gt(x), B, Z.If(zeros, A.and(B), A)));
    const nb = Z.BitVec.const(`nan${this.n++}`, 32);
    s.pc.push(Z.And(nb.and(this.bv(0x7f800000)).eq(this.bv(0x7f800000)), nb.and(this.bv(0x7fffff)).neq(this.bv(0))));
    return { bv: Z.If(nan, nb, pick) };
  }
  private f32un(o: number, a: V, s: St): V | undefined {
    const Z = this.Z, L = this.L();
    if (o === 0x8b) return { bv: this.bv(a).and(this.bv(0x7fffffff)) };
    if (o === 0x8c) return { bv: this.bv(a).xor(this.bv(0x80000000 | 0)) };
    if (o === 0x91) return this.bits(this.fp(a).sqrt(this.rm("RNE")), s);
    this.initProtos();
    if (o >= 0x8d && o <= 0x90) { const r = this.rm((["RTP", "RTN", "RTZ", "RNE"] as const)[o - 0x8d]), x = this.fp(a); return this.bits(this.wrap("fp", L.mk_fpa_round_to_integral(Z.ptr, r.ast, x.ast)), s); }
    if (o === 0xb2 || o === 0xb3) { const r = this.rm("RNE"), b = this.bv(a); return { bv: this.wrap("fp", (o === 0xb2 ? L.mk_fpa_to_fp_signed : L.mk_fpa_to_fp_unsigned)(Z.ptr, r.ast, b.ast, this.protos.sort.ptr)).toIEEEBV() }; }
    if (o === 0xfc00) { // i32.trunc_sat_f32_s: NaN 0, saturating, toward zero
      const x = this.fp(a), rz = this.rm("RTZ"), t = this.wrap("bv", L.mk_fpa_to_sbv(Z.ptr, rz.ast, x.ast, 32));
      return { bv: Z.If(x.isNaN(), Z.BitVec.val(0, 32), Z.If(x.ge(Z.Float.val(2147483648, Z.Float.sort32())), Z.BitVec.val(2147483647, 32),
        Z.If(x.lt(Z.Float.val(-2147483648, Z.Float.sort32())), Z.BitVec.val(-2147483648 >>> 0, 32), t))) };
    }
    return undefined;
  }
}

const boolish = (v: V) => (typeof v === "number" && (v === 0 || v === 1)) || (typeof v === "object" && "b" in v);

function foldBin(o: number, a: number, b: number): number | undefined {
  const u = (x: number) => x >>> 0;
  switch (o) {
    case 0x46: return +(a === b); case 0x47: return +(a !== b); case 0x48: return +(a < b); case 0x49: return +(u(a) < u(b));
    case 0x4a: return +(a > b); case 0x4b: return +(u(a) > u(b)); case 0x4c: return +(a <= b); case 0x4d: return +(u(a) <= u(b));
    case 0x4e: return +(a >= b); case 0x4f: return +(u(a) >= u(b));
    case 0x6a: return (a + b) | 0; case 0x6b: return (a - b) | 0; case 0x6c: return Math.imul(a, b);
    case 0x6d: return b === 0 || (a === -2147483648 && b === -1) ? undefined : Math.trunc(a / b) | 0;
    case 0x6e: return b === 0 ? undefined : Math.floor(u(a) / u(b)) | 0;
    case 0x6f: return b === 0 ? undefined : b === -1 ? 0 : (a % b) | 0;
    case 0x70: return b === 0 ? undefined : (u(a) % u(b)) | 0;
    case 0x71: return a & b; case 0x72: return a | b; case 0x73: return a ^ b;
    case 0x74: return a << (b & 31); case 0x75: return a >> (b & 31); case 0x76: return (a >>> (b & 31)) | 0;
    case 0x77: { const k = b & 31; return k ? ((a << k) | (a >>> (32 - k))) | 0 : a; }
    case 0x78: { const k = b & 31; return k ? ((a >>> k) | (a << (32 - k))) | 0 : a; }
  }
  const x = fl(a), y = fl(b);
  switch (o) { // f32 (inputs are bit patterns)
    case 0x5b: return +(x === y); case 0x5c: return +(x !== y); case 0x5d: return +(x < y); case 0x5e: return +(x > y);
    case 0x5f: return +(x <= y); case 0x60: return +(x >= y);
    case 0x92: return nonNaN(Math.fround(x + y)); case 0x93: return nonNaN(Math.fround(x - y)); case 0x94: return nonNaN(Math.fround(x * y)); case 0x95: return nonNaN(Math.fround(x / y));
    case 0x96: return Number.isNaN(x) || Number.isNaN(y) ? undefined : bitsOf(x === y ? (Object.is(x, -0) || Object.is(y, -0) ? -0 : x) : Math.min(x, y));
    case 0x97: return Number.isNaN(x) || Number.isNaN(y) ? undefined : bitsOf(x === y ? (Object.is(x, 0) || Object.is(y, 0) ? 0 : x) : Math.max(x, y));
    case 0x98: return (a & 0x7fffffff) | (b & 0x80000000);
  }
  return undefined;
}

// a folded f32 result, unless it is NaN (whose bits wasm leaves open: the solver's encoding takes it)
const nonNaN = (x: number) => Number.isNaN(x) ? undefined : bitsOf(x);
function foldUn(o: number, a: number): number | undefined {
  const x = fl(a);
  switch (o) {
    case 0x67: return Math.clz32(a); case 0x68: return a === 0 ? 32 : 31 - Math.clz32(a & -a);
    case 0x69: { let c = 0; for (let v = a >>> 0; v; v >>>= 1) c += v & 1; return c; }
    case 0x8b: return a & 0x7fffffff; case 0x8c: return a ^ 0x80000000;
    case 0x8e: return Number.isNaN(x) ? undefined : bitsOf(Math.floor(x));
    case 0x91: return nonNaN(Math.fround(Math.sqrt(x)));
    case 0xb2: return bitsOf(a); case 0xb3: return bitsOf(a >>> 0);
    case 0xfc00: return Number.isNaN(x) ? 0 : x >= 2147483647 ? 2147483647 : x <= -2147483648 ? -2147483648 : Math.trunc(x) | 0;
  }
  return undefined;
}

// the LEB128 numbers of an immediate (unsigned), and a signed one
function leb(imm: number[]): number[] {
  const out: number[] = [];
  for (let p = 0; p < imm.length;) { let r = 0, sh = 0, b; do { b = imm[p++]; r += (b & 0x7f) * 2 ** sh; sh += 7; } while (b & 0x80); out.push(r); }
  return out;
}
function sleb(imm: number[]): number {
  let r = 0, sh = 0, b, p = 0;
  do { b = imm[p++]; r |= (b & 0x7f) << sh; sh += 7; } while (b & 0x80);
  return sh < 32 && (b & 0x40) ? r | (-1 << sh) : r | 0;
}
