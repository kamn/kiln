// Verification conditions for words (kiln prove, stage 2a), over the symbolic executor in src/smt.ts.
//
// Each word with a function of its own is run on symbolic inputs (any values of its input types: a bool is 0/1,
// an enum tag names a variant, an array's length is at most its capacity) in a contracts-on build. Obligations:
//   ensures   each ensures clause of the word, given its requires (its own requires checks are assumptions)
//   requires  each requires clause of a word it calls directly, at every call
//   at/set/swap-remove   every array index of the word in 0..len-1 (K204); while max N never runs out (K207)
// Checks inside deeper callees are theirs (proved when they are analyzed), so here they are assumed.
// Per obligation: proved (no path reaches the check), counterexample (inputs that break it, replayed as a
// `prop` with those inputs before it is called one), or unknown (budget, an approximation on the way, or a
// witness the replay didn't confirm). Unknown changes nothing: the runtime checks stay.
import type { Node, Program } from "./parse";
import { program } from "./modules";
import { compile, type Compiled, type TypeDef } from "./compile";
import { runProps } from "./prop";
import { Exec, Z3, type Ex, type St, type Trap, type V, type Spec } from "./smt";
import type { ContractInfo } from "./contracts";
import { desugarSpecs, refinedPaths, uncheckedRefinements } from "./spec";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RangeSite } from "./arrays";
import { decode } from "./opt";
import type { Run } from "./scenario";
import { meta } from "../runtime/meta";

export type Status = "proved" | "counterexample" | "unknown";
export const PROOF_LIMITS = {
  words: { executionMs: 3000, queryMs: 4000 },
  induct: { executionMs: 10000, queryMs: 10000 },
  solverMemoryMB: 512,
};
// spec: an obligation the program states only to be proved (a refinement, assert, lemma, loop invariant, decreases):
// kiln prove fails until it is proved. The others (ensures, requires, bounds) are also checked at run time
export type Obligation = { word: string; check: string; kind: "ensures" | "requires" | "bounds" | "loop" | "assert" | "invariant" | "decreases" | "div" | "trap"; site?: string; op?: string; status: Status;
  why?: string; inputs?: Record<string, string>; prop?: string; fault?: unknown; spec?: boolean; refine?: string };

const generated = (w: string) => w.includes("/");

// a type's slots as symbolic values, their constraints, and back to a Kiln literal
type Shape = { vals: V[]; pc: Ex[]; lit: (xs: number[]) => string | undefined };
function shape(Z: Ex, types: Map<string, TypeDef>, prog: Program, t: string, name: string): Shape {
  let k = 0;
  const go = (t: string): { vals: V[]; pc: Ex[]; lit: (xs: number[], at: number) => string | undefined } => {
    const d = types.get(t);
    const one = (kind: "i32" | "bool" | "f32" | "int"): ReturnType<typeof go> => {
      const s = kind === "bool" ? { b: Z.Bool.const(`${name}.${k++}`) } : kind === "int" ? { int: Z.Int.const(`${name}.${k++}`) } : { bv: Z.BitVec.const(`${name}.${k++}`, 32) };
      return { vals: [s], pc: [], lit: (xs, at) => kind === "bool" ? (xs[at] ? "true" : "false") : kind === "f32" ? f32lit(xs[at]) : kind === "int" ? `${xs[at]}n` : t === "u32" ? `${xs[at] >>> 0}u` : `${xs[at]}` };
    };
    if (t === "World") return { vals: [], pc: [], lit: () => undefined }; // runs, but can't be replayed in a prop
    const rf = prog.refines.find(r => r.name === t);
    if (rf) return go(rf.base); // a refinement: its base (its predicate is the word's requires)
    if (t === "bool") return one("bool");
    if (t === "f32") return one("f32");
    if (t === "int") return one("int"); // a spec input (src/spec.ts): never replayed
    if (t === "i32" || t === "u32") return one("i32");
    if (t === "Entity") { const r = one("i32"); return { ...r, lit: (xs, at) => `${xs[at]} Entity` }; }
    if (t === "EntityRef") return { vals: [one("i32"), one("i32"), one("i32")].flatMap(x => x.vals), pc: [], lit: () => undefined };
    if (!d) throw new Error(`no literal for ${t}`);
    if (d.array) {
      const len = one("i32"), el = Array.from({ length: d.array.cap }, () => go(d.array!.elem)), cap = d.array.cap;
      const L = (len.vals[0] as { bv: Ex }).bv;
      return { vals: [...len.vals, ...el.flatMap(e => e.vals)], pc: [L.ule(cap), ...el.flatMap(e => e.pc)],
        lit: (xs, at) => { const n = xs[at], w = d.array!.elem === "Entity" ? 1 : types.get(d.array!.elem)!.slots.length, es: string[] = [];
          for (let i = 0; i < n; i++) { const e = el[i].lit(xs, at + 1 + i * w); if (e === undefined) return undefined; es.push(e); }
          return `[ ${es.join(" ")} ] ${t}`; } };
    }
    const en = prog.typedefs.find(x => x.kind === "enum" && x.name === (d.under ?? t));
    if (en?.kind === "enum") {
      const ed = types.get(en.name)!, nI = ed.slots.filter(s => s === "i32").length - 1;
      const slots = ed.slots.map(s => one(s === "f32" ? "f32" : "i32")), tag = (slots[0].vals[0] as { bv: Ex }).bv;
      return { vals: slots.flatMap(s => s.vals), pc: [tag.ult(en.variants.length)], lit: (xs, at) => {
        const v = en.variants[xs[at]];
        if (!v) return undefined;
        let ci = 0, cf = 0;
        const parts = v.fields.map(f => { // payload fields: i32 slots from 1, f32 slots after the i32 union
          const fs = f.type === "Entity" ? ["i32"] : types.get(f.type)!.slots;
          if (fs.length !== 1) return undefined;
          return go(f.type).lit(xs, at + (fs[0] === "f32" ? 1 + nI + cf++ : 1 + ci++));
        });
        if (parts.some(p => p === undefined)) return undefined;
        return [...parts, v.name, ...(d.under ? [t] : [])].join(" ");
      } };
    }
    if (d.fields || (d.under && types.get(d.under)?.fields)) { // a record, v2/v3, a record component or a v2 alias: the fields, then the name
      const fields = d.fields ?? types.get(d.under!)!.fields!, parts = fields.map(f => go(f.type));
      return { vals: parts.flatMap(p => p.vals), pc: parts.flatMap(p => p.pc), lit: (xs, at) => {
        const out: string[] = [];
        let a = at;
        for (const [j, p] of parts.entries()) { const s = p.lit(xs, a); if (s === undefined) return undefined; out.push(s); a += fields[j].type === "Entity" ? 1 : types.get(fields[j].type)!.slots.length; }
        return [...out, t].join(" ");
      } };
    }
    if (d.under) { const r = go(d.under); return { ...r, lit: (xs, at) => { const s = r.lit(xs, at); return s === undefined ? undefined : `${s} ${t}`; } }; }
    throw new Error(`no literal for ${t}`);
  };
  const r = go(t);
  return { vals: r.vals, pc: r.pc, lit: xs => r.lit(xs, 0) };
}
// an exact Kiln literal for an f32 (literals have no exponent: tiny and huge values are m/2^k or digits)
export const f32lit = (bits: number) => {
  const x = new Float32Array(new Int32Array([bits]).buffer)[0];
  if (Number.isNaN(x)) return "0.0 0.0 f/";
  if (!Number.isFinite(x)) return x > 0 ? "1.0 0.0 f/" : "-1.0 0.0 f/";
  if (Object.is(x, -0)) return "-0.0";
  const s = String(x);
  if (!s.includes("e") && Math.fround(+s) === x) return s.includes(".") ? s : `${s}.0`;
  if (Number.isInteger(x)) return `${BigInt(x)}.0`;
  let m = x, k = 0n;
  while (!Number.isInteger(m)) { m *= 2; k++; }
  return `${m}.0/${2n ** k}.0`;
};

export type WordProof = {
  word: string; complete: boolean; obligations: Obligation[]; why?: string; assumes?: string[];
  // Strict runs keep the transitive proof dependencies, including imported
  // callees and pattern lemmas whose axioms the solver was allowed to use.
  dependencies?: string[]; requires?: string[]; file?: string;
};

// a proof build's spec tables for the executor (src/smt.ts Spec)
export function specOf(c: Compiled): Spec | undefined {
  const mk = c.proof?.markers, fns = c.fns!, table = c.contracts ?? [];
  if (!c.proof) return undefined;
  const wrappers = new Set(Object.keys(fns).filter(k => fns[`${k}/body`] !== undefined).map(k => fns[k]));
  return { mark: mk?.mark ?? -1, dec: mk?.dec ?? -1, quants: c.proof.quants, wrappers, clause: id => table[id] && `${table[id].clause} line ${table[id].line ?? 0}`,
    ops: new Set(c.proof.ints?.fns ?? []), lits: c.proof.ints?.lits ?? [] };
}

// lemma L ( xs -- ) requires [ r ] ensures [ e ] pattern [ t ]: the axiom "for all xs, r implies e", with the term t
// (a ghost word call, src/spec.ts L/pattern/<k>) as its SMT pattern, like F*'s SMTPat: Z3 instantiates it for every
// term that matches t, with no call. The pattern's ghost word becomes a function symbol (opaque) so the term exists.
// Every word gets the axioms; a ghost word or lemma only those of pattern lemmas declared before it (no circular
// proofs). An axiom must be exact: a clause whose run makes a fresh value (an approximation) gives none (K224).
function patternAxioms(ex: Exec, Z: Ex, c: Compiled, prog: Program, types: Map<string, TypeDef>) {
  const fns = c.fns!, order = new Map(prog.words.map((w, i) => [w.name, i]));
  const axioms: { lemma: string; at: number; pattern: string; ax?: Ex; why?: string; syms?: string[] }[] = [];
  const lemmas = prog.words.filter(w => w.lemma && w.contracts?.some(k => k.kind === "pattern"));
  const text = (n: Node): string => n.kind === "quot" ? `[ ${n.body.map(text).join(" ")} ]` : n.kind === "bind" ? `:> ${n.name}` : n.kind === "arms" ? "{ ... }" : n.tok.text;
  if (lemmas.length) ex.spec!.opaque = new Set(lemmas.flatMap(w => w.contracts!.filter(k => k.kind === "pattern" && k.pred.kind === "quot").map(k => {
    const body = (k.pred as { body: Node[] }).body, head = body.at(-1)?.tok.text ?? "";
    return fns[`${head}/body`] ?? fns[head];
  }).filter(f => f !== undefined)));
  for (const w of lemmas) w.contracts!.filter(k => k.kind === "pattern").forEach((k, j) => {
    const a: (typeof axioms)[number] = { lemma: w.name, at: order.get(w.name)!, pattern: text(k.pred) };
    axioms.push(a);
    try {
      const ins = w.sig.ins.map((p, i) => shape(Z, types, prog, p.type, `${w.name}:${p.name ?? i}`)), vals = ins.flatMap(s => s.vals);
      const vars = vals.map(v => typeof v === "object" && ("int" in v ? v.int : "bv" in v ? v.bv : v.b));
      const pol = ex.policy;
      ex.policy = () => {};
      Object.assign(ex, { steps: 0, paths: 0, over: false, deadline: performance.now() + PROOF_LIMITS.words.executionMs });
      const run = (f: string) => {
        const [r] = ex.call(fns[f], vals, { stack: [], locals: [], g: new Map(), mem: ex.memory("axmem"), pc: [] }, 1);
        if (!r || r.s.approx || ex.over) throw new Error(`its ${f.split("/")[1]} is not modeled exactly (${r?.s.approx ?? "budget"})`);
        return r.res[0];
      };
      const clauses = (kind: string) => Object.keys(fns).filter(f => f.startsWith(`${w.name}/${kind}/`)).map(f => { const t = ex.truth(run(f)); return typeof t === "boolean" ? Z.Bool.val(t) : t; });
      const req = clauses("requires"), ens = clauses("ensures"), t = run(`${w.name}/pattern/${j}`);
      ex.policy = pol;
      const term = typeof t === "object" && "int" in t ? t.int : ex.bv(t);
      if (!/^\(?f\d+_\d+[\s)]/.test(String(term.sexpr()))) throw new Error(`its term ${String(term.sexpr())} is not a call of a ghost word (a function symbol)`);
      const ax = ex.quant(true, vars, Z.Implies(Z.And(...ins.flatMap(s => s.pc), ...req), Z.And(...ens)), [term]);
      if (/\b(h|nan|mem)\d+\b|\bg\d+@/.test(String(ax.sexpr()))) throw new Error(`it depends on a value the prover does not model`);
      a.ax = ax;
      a.syms = [...new Set(String(ax.sexpr()).match(/\bf\d+_/g) ?? [])];
    } catch (e) { a.why = `the lemma can't be an axiom: ${(e as Error).message}`; }
  });
  // the axioms a word may use, and needs: those about a function it reaches, or that one it gets mentions (a
  // quantifier the solver can't instantiate only makes it slower, and a satisfiable query come back unknown)
  const axiomsFor = (name: string, reach: Set<number>): Ex[] => {
    const d = prog.words.find(w => w.name === name), lim = d && (d.ghost || d.lemma) ? order.get(name)! : Infinity;
    const ok = axioms.filter(a => a.ax && a.at < lim), syms = new Set([...reach].map(f => `f${f}_`)), out: Ex[] = [];
    for (let grew = true; grew;) {
      grew = false;
      for (const a of ok) if (!out.includes(a.ax) && a.syms!.some(x => syms.has(x))) { out.push(a.ax); a.syms!.forEach(x => syms.add(x)); grew = true; }
    }
    return out;
  };
  return { axioms, axiomsFor };
}

// analyze every word of src that has a function of its own; c: a proof build (contracts on, unoptimized, keep)
export async function proveWords(src: string, dir: string, o: { words?: string[]; replay?: boolean; ms?: number; strict?: boolean; verifiedWorld?: boolean } = {}): Promise<{ words: WordProof[]; c: Compiled }> {
  const c = compile(src, { dir, proof: true, opt: false, keep: true });
  if (c.errors.length) return { words: [], c };
  const Z = await Z3(), m = c.module!, types = c.types!, fns = c.fns!, prog = program(src, dir);
  const decls = new Map(prog.words.filter(w => o.strict || !w.tok.file).map(w => [w.name, w]));
  const ranges = c.ranges ?? [], contracts = c.contracts ?? [];
  const newSolver = () => {
    const s = new Z.Solver();
    s.set("timeout", PROOF_LIMITS.words.queryMs);
    if (o.strict) s.set("max_memory", PROOF_LIMITS.solverMemoryMB);
    return s;
  };
  const out: WordProof[] = [], ex = new Exec(Z, m, () => {}, new Set(), c.readOnly);
  ex.spec = specOf(c);
  // A standalone strict word proof cannot borrow a world invariant that
  // this invocation never checks. Explicit input preconditions still apply.
  const worldFacts = !o.strict || o.verifiedWorld;
  const systems = new Set(prog.words.filter(w => worldFacts && w.kind === "system").map(w => w.name));
  const lemma = (w: string) => !!decls.get(w)?.lemma;
  // proof cache: a word's result is reused while the code it reaches, the contracts and range sites of those words,
  // its input types, the world refinements and this prover are unchanged (kiln prove re-checks only what changed)
  const cache = o.strict ? undefined : loadCache();
  const functionName = new Map(Object.entries(fns).map(([k, f]) => [f, k]));
  const nameOf = new Map([...functionName].map(([f, k]) => [f, k.replace(/\/(body|requires\/\d+|ensures\/\d+|decreases\/\d+)$/, "")]));
  const reaches = (name: string, fi: number) => {
    const reach = new Set<number>([fi]), todo = [fi];
    for (const f of [fns[`${name}/body`]].filter(x => x !== undefined)) { reach.add(f); todo.push(f); }
    while (todo.length) { const f = todo.pop()!; if (m.funcs[f].import) continue; for (const x of decode(m.funcs[f].code)) if (x.o === 0x10 && !reach.has(x.x!)) { reach.add(x.x!); todo.push(x.x!); } }
    return reach;
  };
  const cacheKey = (name: string, fi: number) => {
    const reach = reaches(name, fi);
    const words = new Set([...reach].map(f => nameOf.get(f)).filter(Boolean));
    const fx = [...new Set([...reach, ...worldCode])].sort((a, b) => a - b)
      .map(f => [f, m.funcs[f].code, m.funcs[f].locals, m.funcs[f].import]);
    return String(Bun.hash(JSON.stringify([PROVER, dir, name, decls.get(name)?.sig.ins.map(p => p.type), fx, contracts.filter(k => words.has(k.word)), ranges.filter(r => words.has(r.word)), refinedFields, o.replay !== false, m.data.map(([a, b]) => [a, String(Bun.hash(b))]), axiomsFor(name, reach).map(x => String(x.sexpr()))])));
  };
  // a refined resource field holds at a word's entry: that is the world invariant refine-<Res>-<field>, which kiln
  // prove --induct proves (reset establishes it, every tick keeps it) and scenarios check after every tick
  const refinedFields = Object.values(c.memory?.resources ?? {}).flatMap(f => refinedPaths(prog, f.type).map(([path, r]) => {
    // Use the same paths as the generated invariants, and the compiler's
    // actual slot offsets. A nested value need not be the first field.
    let { type, at } = f;
    for (const name of path.split(".").slice(1)) {
      const field = types.get(type)!.fields!.find(x => x.name === name)!;
      at += 4 * field.at;
      type = field.type;
    }
    return { at, fn: fns[`${r}/refine`] };
  })).filter(x => x.fn !== undefined);
  // Resource invariants are assumed on entry, even if the word never
  // calls their predicates. Changing a predicate or a helper it reaches
  // must invalidate a proof even when its address and function index stay put.
  const worldCode = new Set<number>();
  for (const { fn } of refinedFields) if (!worldCode.has(fn))
    for (const f of reaches(nameOf.get(fn) ?? "", fn)) worldCode.add(f);
  const worldRefinements = (st: St) => {
    for (const f of refinedFields) {
      const pol = ex.policy;
      ex.policy = () => {};
      const [r] = ex.call(f.fn, [{ bv: st.mem.select(Z.BitVec.val(f.at >>> 2, 32)) }], st, 1);
      ex.policy = pol;
      const t = r && ex.truth(r.res[0]);
      if (t !== undefined && typeof t !== "boolean") st.pc.push(t);
    }
  };
  const { axioms, axiomsFor } = patternAxioms(ex, Z, c, prog, types);
  const dependencies = new Map<string, string[]>();
  if (o.strict) {
    // Apply --word to roots only. Walk the compiled calls (including contract
    // predicates) rather than guessing from token spelling or import aliases.
    const selected = new Set(o.words ?? decls.keys());
    for (const name of selected) {
      const w = decls.get(name);
      if (!w || !Object.hasOwn(fns, name)) {
        out.push({ word: name, complete: false, obligations: [],
          why: !w ? "no such word in the linked program" : "no standalone function for this inline or generic word" });
        continue;
      }
      const reach = reaches(name, fns[name]);
      if (worldFacts) for (const f of worldCode) reach.add(f);
      const deps = new Set<string>();
      for (const f of reach) {
        const other = nameOf.get(f);
        if (other && other !== name && decls.has(other)) deps.add(other);
      }
      const allowed = axiomsFor(name, reach);
      for (const a of axioms) if (a.ax && allowed.includes(a.ax)) deps.add(a.lemma);
      dependencies.set(name, [...deps]);
      for (const dependency of deps) selected.add(dependency);
    }
  }
  for (const [name, fi] of Object.entries(fns)) {
    const w = decls.get(name);
    if (!w || (o.strict ? !dependencies.has(name) : generated(name) || (o.words && !o.words.includes(name)))) continue;
    const scope = o.strict ? {
      dependencies: dependencies.get(name), ...(w.tok.file && { file: w.tok.file }),
      requires: contracts.filter(k => k.word === name && k.clause === "requires").map(k => k.pred),
    } : {};
    const own = new Set([fi, ...(fns[`${name}/body`] !== undefined ? [fns[`${name}/body`]] : [])]);
    // Generated predicates have no separate word proof. Attribute their
    // checks to the word using them, or an assume inside an ensures could
    // make the entire postcondition pass without a warning.
    const owned = new Set([name]);
    if (o.strict) for (const f of own) for (const x of decode(m.funcs[f].code)) {
      if (x.o !== 0x10) continue;
      const child = functionName.get(x.x!);
      if (child && (nameOf.get(x.x!) === name || child.endsWith("/refine"))) {
        own.add(x.x!);
        owned.add(child);
      }
    }
    const key = cache ? cacheKey(name, fi) : "";
    if (cache?.has(key)) { out.push(cache.get(key)!); continue; }
    type Raw = { key: string; s: St };
    const raws: Raw[] = [], assumes = new Set<number>();
    const policy = (t: Trap, s: St, lvl: number) => {
      const k = contracts[t.id];
      if (t.kind === "contract") {
        if (!k) return;
        if (k.clause === "assume") { if (lvl === 0) assumes.add(t.id); return; } // assumed away: reported loudly below
        if (lvl === 0 && owned.has(k.word) && (k.clause === "ensures" || k.clause === "assert")) raws.push({ key: `c${t.id}`, s });
        else if (lvl === 1 && k.clause === "requires" && !(k.refine && systems.has(k.word))) raws.push({ key: `c${t.id}`, s }); // a system's refined component: the world invariant refine-<Comp>
      } else if ((t.kind === "inv-entry" || t.kind === "inv-keep") && lvl === 0) raws.push({ key: `${t.kind === "inv-entry" ? "ie" : "ik"}${t.id}`, s });
      else if (t.kind === "dec-word" && lvl <= 1 && k?.word === name) raws.push({ key: `d${t.id}`, s });
      else if (t.kind === "dec-loop" && lvl === 0) raws.push({ key: `d${t.id}`, s });
      else if ((t.kind === "range" || t.kind === "loop") && lvl === 0) raws.push({ key: `${t.kind}${t.id}`, s });
      else if (t.kind === "div" && lvl === 0) raws.push({ key: `div${t.id}`, s });
      else if (o.strict && lvl === 0 && (t.kind === "trap" || t.kind === "parent")) raws.push({ key: t.kind, s });
    };
    let ins: ReturnType<typeof shape>[];
    try { ins = w.sig.ins.map((p, j) => shape(Z, types, prog, p.type, p.name ?? `in${j}`)); }
    catch (e) { out.push({ word: name, ...scope, complete: false, obligations: [], why: String((e as Error).message) }); continue; }
    Object.assign(ex, { policy, own, steps: 0, paths: 0, over: false, intUsed: false, ufUsed: false, leaves: new Map(), bridge: [], deadline: performance.now() + (o.ms ?? PROOF_LIMITS.words.executionMs) });
    const start: St = { stack: [], locals: [], g: new Map(), mem: ex.memory("mem"), pc: ins.flatMap(s => s.pc) };
    if (worldFacts) worldRefinements(start);
    ex.call(fi, ins.flatMap(s => s.vals), start, 0);
    // statically present sites of the word that no path reached are proved (when the run was complete)
    const byKey = new Map<string, Raw[]>();
    for (const r of raws) byKey.set(r.key, [...(byKey.get(r.key) ?? []), r]);
    const add = (key: string) => { if (!byKey.has(key)) byKey.set(key, []); };
    const called = new Set([...own].flatMap(f => decode(m.funcs[f].code).filter(x => x.o === 0x10).map(x => x.x!)));
    for (const [id, k] of contracts.entries()) {
      if (o.strict && k.clause === "assume" && (owned.has(k.word) || k.word.startsWith(`${name}/pattern/`)
        || (worldFacts && worldCode.has(fns[k.word]) && k.word.endsWith("/refine")))) assumes.add(id);
      if (owned.has(k.word) && (k.clause === "ensures" || k.clause === "assert" || k.clause === "decreases" || k.clause === "measure")) add(`${k.clause === "decreases" || k.clause === "measure" ? "d" : "c"}${id}`);
      if (owned.has(k.word) && k.clause === "invariant") { add(`ie${id}`); add(`ik${id}`); }
      if (k.clause === "requires" && called.has(fns[k.word]) && !(k.refine && systems.has(k.word))) add(`c${id}`);
    }
    for (const [id, r] of ranges.entries()) if (owned.has(r.word) && !byKey.has(`range${id + 1}`) && !byKey.has(`loop${id + 1}`))
      byKey.set(`${r.op === "while" ? "loop" : "range"}${id + 1}`, []);
    const obligations: Obligation[] = [];
    if (o.strict) for (const kind of ["requires", "ensures"] as const) {
      const params = kind === "requires" ? w.sig.ins : w.sig.outs;
      for (const p of params) for (const [path, refine] of uncheckedRefinements(prog, p.type))
        obligations.push({ word: name, kind, spec: true, status: "unknown", refine,
          check: `${kind} ${p.name ?? p.type}${path} is a ${refine}`,
          why: "automatic refinement checks do not cover array elements or enum payloads" });
    }
    const incremental = newSolver();
    const known = byKey.size ? axiomsFor(name, reaches(name, fi)) : [];
    const recursive = [...own].some(f => ex.recursive(f));
    if (recursive && !contracts.some(k => k.word === name && k.clause === "decreases"))
      obligations.push({ word: name, check: "terminates (it calls itself)", kind: "decreases", status: "unknown", spec: true, why: `${name} is recursive and has no decreases: add decreases [ m ] (an i32 of the inputs, >= 0, smaller at each recursive call)` });
    for (const [key, rs] of byKey) {
      const id = +key.replace(/^\D+/, ""), k = /^(c|ie|ik|d)\d/.test(key) ? contracts[id] : undefined;
      const meta = describe(key, id, k, ranges, name);
      const ob: Obligation = { word: name, ...meta, ...(lemma(name) || meta.kind === "assert" || meta.kind === "invariant" || meta.kind === "decreases" || k?.refine ? { spec: true } : {}),
        status: ex.over ? "unknown" : "proved", ...(ex.over ? { why: "path or step budget" } : {}) };
      if (meta.kind === "requires" && k && lemma(k.word)) ob.spec = true;
      for (const r of rs) {
        // A refinement may sit behind an unrelated float guard. Asserting
        // that path up front lets Z3 simplify both together. Pattern lemmas
        // and integer proofs benefit from the word's incremental solver.
        const standalone = k?.refine && !ex.intUsed && !known.length;
        const solver = standalone ? newSolver() : incremental;
        const query = [...known, ...ex.bridge, ...r.s.pc];
        if (standalone) solver.add(...query);
        const res = await solver.check(...(standalone ? [] : query));
        if (res === "unsat") continue;
        if (res === "unknown") {
          const reason = o.strict ? solver.reasonUnknown() : "timeout";
          Object.assign(ob, { status: "unknown", why: `solver gave up (${reason}${r.s.pc.some(p => /fp\./.test(String(p))) ? "; f32 arithmetic is expensive for it" : ""})` });
          continue;
        }
        const model = solver.model(), vals = (v: V) => typeof v === "number" ? v : "b" in v ? +(model.eval(v.b, true).toString() === "true") : "int" in v ? model.eval(v.int, true).toString() as unknown as number : Number(BigInt.asIntN(32, BigInt(model.eval(v.bv, true).value())));
        const inputs: Record<string, string> = {}, lits: string[] = [];
        w.sig.ins.forEach((p, j) => { const l = ins[j].lit(ins[j].vals.map(vals)); inputs[p.name ?? `in${j}`] = l ?? "?"; lits.push(l ?? "?"); });
        if (ob.kind === "decreases" || ob.kind === "div" || ob.kind === "trap") { // no check of ours to replay: exact paths are counterexamples
          Object.assign(ob, r.s.approx && !r.s.approx.startsWith("loop invariant") ? { status: "unknown", why: `not modeled exactly (${r.s.approx}); a witness`, inputs } : { status: "counterexample", inputs, why: undefined });
          break;
        }
        if (ex.intUsed) { // int code never runs, so no replay: a model of an exact path (no fresh values, no function symbol) is a counterexample
          const exact = !ex.ufUsed && (!r.s.approx || (r.s.approx.startsWith("loop invariant") && r.key.startsWith("ik")));
          Object.assign(ob, exact ? { status: "counterexample", inputs, why: undefined }
            : { status: "unknown", why: `${r.s.approx ? `not modeled exactly (${r.s.approx})` : "a function symbol (a recursive or pattern ghost word) is unfolded once, so the model may not be its real value"}; a witness, not replayed (int specs never run)`, inputs });
          break;
        }
        Object.assign(ob, { status: "unknown", why: r.s.approx ? `not modeled exactly (${r.s.approx}); a witness, not replayed` : "a witness that can't be replayed as a prop (a World or table input)", inputs });
        if (lits.includes("?") || o.replay === false) break;
        const prop = `prop prove-${name.replace(/[^\w-]/g, "_")} given { ${lits.join(" ")} } [ ${name} ] runs 1 ;`;
        const fault = await replay(src, dir, prop) as any;
        const same = fault && (ob.kind === "bounds" || ob.kind === "loop" ? `${fault.at?.line}:${fault.at?.col}` === ob.site
          : fault.error?.startsWith("K201") && k && fault.word === k.word && fault.clause === k.clause && fault.contract === k.pred);
        if (same) Object.assign(ob, { status: "counterexample", prop, fault, why: undefined });
        else if (fault?.error?.startsWith("stack overflow") && !r.s.approx) Object.assign(ob, { status: "counterexample", why: "exact (no approximation on its path); the replay ran out of stack in the recursion before reaching the check" });
        else if (fault) ob.why = `the witness below trapped earlier when replayed (${fault.error} in ${fault.word}), so this check was not reached`;
        else if (r.s.approx?.startsWith("loop invariant") && r.key.startsWith("ik")) Object.assign(ob, { status: "counterexample", why: `an iteration that starts in a state where the invariant holds ends in one where it does not (with these inputs; that state may not be reachable): it is not inductive. Strengthen it with what the loop keeps true` });
        else if (r.s.approx?.startsWith("loop invariant")) ob.why = `${r.s.approx}; the witness below did not trap when replayed: the invariant is too weak to prove this, or false. Strengthen it (say what the loop keeps true about the values it changes)`;
        else ob.why = r.s.approx ? `not modeled exactly (${r.s.approx}); the solver's witness below did not trap when replayed`
          : "the witness below did not trap when replayed: the check depends on state (resources, memory) the inputs don't set";
        break;
      }
      if (ob.why === undefined) delete ob.why;
      obligations.push(ob);
    }
    for (const a of axioms.filter(a => a.lemma === name))
      obligations.push({ word: name, check: `pattern ${a.pattern}: used by every word (and every ghost word and lemma after it) without a call`, kind: "assert", spec: true, status: a.ax ? "proved" : "unknown", ...(a.why ? { why: a.why } : {}) });
    out.push({ word: name, ...scope, complete: !ex.over, obligations, ...(o.strict && ex.over && { why: "path, step or time budget exhausted" }),
      ...(assumes.size ? { assumes: [...assumes].map(id => `assume ${contracts[id].pred} (line ${contracts[id].line})`) } : {}) });
    if (!ex.over && !obligations.some(x => x.status === "unknown" && /timeout|gave up/.test(x.why ?? ""))) cache?.set(key, out[out.length - 1]); // budgets and timeouts: try again next time
  }
  if (cache) saveCache(cache);
  return { words: out, c };
}

// an obligation's kind and text from its key (c<contract id>, ie/ik<id>, d<id>, range<n>, loop<n>)
function describe(key: string, id: number, k: ContractInfo | undefined, ranges: RangeSite[], name: string): Pick<Obligation, "kind" | "check" | "site" | "op" | "refine"> {
  const ln = k?.line ? ` (line ${k.line})` : "";
  if (key === "trap" || key === "parent") return { kind: "trap", check: key === "parent" ? "parent chain is valid (K208)" : "no unclassified runtime trap" };
  if (key.startsWith("ie") || key.startsWith("ik")) return { kind: "invariant", check: `loop invariant ${k!.pred} ${key.startsWith("ie") ? "holds when the loop starts" : "is kept by every iteration"}${ln}` };
  if (key.startsWith("div")) return { kind: "div", check: `i/ or imod never divides by 0 (nor i/ -2147483648 by -1): they trap` };
  if (key.startsWith("d")) return { kind: "decreases", check: k!.clause === "measure" ? `loop measure ${k!.pred} is >= 0 and smaller after every iteration${ln}` : `decreases ${k!.pred}: >= 0 and smaller at every recursive call` };
  if (key.startsWith("c")) {
    const ref = k!.refine ? { refine: k!.refine } : {};
    if (k!.clause === "ensures") return { kind: "ensures", ...ref, check: k!.refine ? `output is a ${k!.refine} (refinement)` : `ensures ${k!.pred}` };
    if (k!.clause === "assert") return { kind: "assert", check: `assert ${k!.pred}${ln}` };
    return { kind: "requires", ...ref, check: k!.refine ? `calls ${k!.word}: input is a ${k!.refine} (refinement)` : `calls ${k!.word}: requires ${k!.pred}` };
  }
  const r = ranges[id - 1];
  return { kind: key.startsWith("loop") ? "loop" : "bounds", site: `${r.line}:${r.col}`, op: r.op,
    check: key.startsWith("loop") ? `while max ${r.max} is enough (line ${r.line})` : `${r.op} index in 0..len-1 (line ${r.line})` };
}

// the proof cache: one JSON file in the temp directory, word results by key (PROVER: bump when the prover changes);
// KILN_PROVE_CACHE=0 turns it off
const PROVER = "spec-3";
const CACHE = join(tmpdir(), "kiln-prove-cache.json");
function loadCache(): Map<string, WordProof> {
  if (process.env.KILN_PROVE_CACHE === "0") return new Map();
  try { return new Map(Object.entries(JSON.parse(readFileSync(CACHE, "utf8")))); } catch { return new Map(); }
}
function saveCache(c: Map<string, WordProof>) {
  if (process.env.KILN_PROVE_CACHE === "0") return;
  try { writeFileSync(CACHE, JSON.stringify(Object.fromEntries([...c].slice(-5000)))); } catch { /* a read-only temp dir: no cache */ }
}

// run a one-case prop in a proof build; the fault it hits, or null if it passed (or could not run)
async function replay(src: string, dir: string, prop: string) {
  const c = compile(`${src}\n${prop}\n`, { dir, tests: true, proof: true, opt: false });
  if (c.errors.length) return null;
  const name = prop.split(" ")[1];
  let r;
  try { [r] = await runProps(c, { only: name, seed: 1, runs: 1, maxShrinks: 0 }); }
  catch (e) { if (e instanceof RangeError) return { error: "stack overflow (deep recursion)", word: name }; throw e; }
  return r && r.status === "fail" ? Object.fromEntries(Object.entries(r).filter(([k]) => ["error", "word", "clause", "contract", "op", "index", "len", "at"].includes(k))) : null;
}

// ---------------------------------------------------------------- bounds checks a build may drop

// The K204 sites (word:line:col:op, as src/arrays.ts names them) whose check can go: proved in a word W whose
// proof assumed nothing unproved. W's run was complete; every word W reaches (callees, transitively) was complete
// with every obligation proved (their ensures, requires and checks were assumed in W's proof); W needs nothing
// but resources and World (so every per-layer copy of W is the same code); and if W has requires, every call
// of W is in a word that proved them and meets these rules itself. Callers outside the analyzed words (exports,
// tests, props) keep W's checks.
export function elidable(words: WordProof[], c: Compiled, src: string, dir?: string): Set<string> {
  const m = c.module!, fns = c.fns!, prog = program(src, dir), byName = new Map(words.map(w => [w.word, w]));
  const nameOf = new Map<number, string>();
  for (const [k, f] of Object.entries(fns)) nameOf.set(f, k.replace(/\/(body|requires\/\d+|ensures\/\d+)$/, ""));
  const code = (f: number) => m.funcs[f].import ? [] : decode(m.funcs[f].code);
  const callees = new Map<string, Set<number>>();
  for (const f of Object.values(fns)) { const w = nameOf.get(f)!; for (const x of code(f)) if (x.o === 0x10) callees.set(w, (callees.get(w) ?? new Set()).add(x.x!)); }
  const callers = new Map<number, Set<number>>(); // function -> the functions that call it
  m.funcs.forEach((_, k) => { for (const x of code(k)) if (x.o === 0x10) callers.set(x.x!, (callers.get(x.x!) ?? new Set()).add(k)); });
  // Even a folded assumption or a cached result must never authorize
  // removal of a runtime check, directly or through a caller or callee.
  const assumed = new Set(c.contracts?.filter(k => k.clause === "assume").map(k => k.word));
  const clean = (w: string) => {
    const p = byName.get(w);
    return !!p && p.complete && !assumed.has(w) && !p.assumes?.length && p.obligations.every(o => o.status === "proved");
  };
  const closed = (w: string, seen = new Set<string>()): boolean => { // everything w reaches is clean
    if (seen.has(w)) return true;
    seen.add(w);
    for (const n of byName.get(w)?.dependencies ?? []) if (!clean(n) || !closed(n, seen)) return false;
    for (const f of callees.get(w) ?? []) {
      const n = nameOf.get(f);
      if (n === undefined) { if (code(f).some(x => x.o === 0x00)) return false; continue; } // a helper with a trap of its own
      if (n !== w && (!clean(n) || !closed(n, seen))) return false;
    }
    return true;
  };
  const pureNeeds = (w: string) => {
    const d = prog.words.find(x => x.name === w), inferred = c.inferred?.[w]?.needs ?? [];
    return !!d && [...d.sig.needs.map(t => t.text), ...inferred].every(n => n === "World" || prog.resources.some(r => r.name === n));
  };
  const memo = new Map<string, boolean>();
  const trusted = (w: string, path: string[] = []): boolean => { // w's requires hold at every call
    if (memo.has(w)) return memo.get(w)!;
    if (!c.contracts?.some(k => k.word === w && k.clause === "requires")) return true;
    if (path.includes(w)) return false;
    const ok = [...(callers.get(fns[w]) ?? [])].every(f => {
      const cn = nameOf.get(f);
      if (cn === undefined || cn === w) return false;
      const p = byName.get(cn);
      return clean(cn) && !!p?.obligations.some(o => o.kind === "requires" && o.check.startsWith(`calls ${w}:`))
        && closed(cn) && trusted(cn, [...path, w]);
    });
    memo.set(w, ok);
    return ok;
  };
  const out = new Set<string>();
  for (const p of words) {
    if (!clean(p.word) || !pureNeeds(p.word) || !closed(p.word) || !trusted(p.word)) continue;
    for (const o of p.obligations) if (o.kind === "bounds" && o.status === "proved") out.add(`${p.word}:${o.site}:${o.op}`);
  }
  return out;
}

// ---------------------------------------------------------------- inductive invariants

export type Induction = { invariant: string; status: "inductive" | "not-inductive" | "unknown"; why?: string; cti?: Record<string, number> };

// For each invariant: does every per-tick export (with any input record) keep it, from any state where it holds?
// inv(s) and tick(s) = s' imply inv(s'), over all memory s (resources, columns, input record), n entities.
// The base case (reset establishes it) is the explorer's depth-0 check. A counterexample to induction (CTI) is
// the state the solver found: the resource fields and column entries it had to pick.
export async function proveInductive(src: string, dir: string, o: Run & { strict?: boolean } = {}): Promise<Induction[]> {
  // A failing debug contract prunes its path. For a strict invariant proof
  // follow the actual release transition and check the remaining traps.
  const c = compile(src, { dir, contracts: !o.strict, opt: false, keep: true });
  if (o.strict && c.errors.length) throw new Error(`Cannot build the induction model: ${c.errors[0].fix}`);
  if (c.errors.length) return [];
  const Z = await Z3(), m = c.module!, prog = program(src, dir), L = c.memory!;
  desugarSpecs(prog, () => {}); // the generated invariants too (refine-<Res>-<field>, refine-<Comp>)
  const fnOf = (name: string) => m.exports.find(e => e[0] === name && e[1] === 0)?.[2];
  const names = prog.exports.map(e => e.text);
  const init = o.init ?? (names.includes("reset") ? "reset" : "none");
  const perTick = o.per_tick ?? [...names.filter(x => x === "steer"), ...names.filter(x => x !== "steer" && x !== init)]; // runtime/session.ts order
  const ports = meta(prog, c).exports, seed = typeof init === "object" ? init.seed : 0;
  const steps = perTick.map(name => {
    const f = fnOf(name);
    if (f === undefined || !Object.hasOwn(ports, name)) throw new Error(`per_tick: ${name} is not exported`);
    const args = ports[name].args.map(a => {
      const v = o.args?.[a.port] ?? (a.slot === "f32" ? 1 / 60 : seed);
      return a.slot === "f32" ? new Int32Array(new Float32Array([v]).buffer)[0] : v | 0;
    });
    return { f, args };
  });
  const n = o.entities ?? Math.min(100, L.max), ex = new Exec(Z, m, () => {}, new Set(), c.readOnly);
  const solver = new Z.Solver();
  solver.set("timeout", PROOF_LIMITS.induct.queryMs);
  if (o.strict) solver.set("max_memory", PROOF_LIMITS.solverMemoryMB);
  const out: Induction[] = [];
  for (const v of prog.invariants) {
    const inv = fnOf(`invariant:${v.name}`)!;
    const traps: St[] = [];
    if (o.strict) ex.policy = (_, s) => { traps.push(s); };
    Object.assign(ex, { steps: 0, paths: 0, over: false, deadline: performance.now() + PROOF_LIMITS.induct.executionMs });
    const mem0 = ex.memory("mem");
    let states: St[] = ex.call(inv, [n], { stack: [], locals: [], g: new Map(), mem: mem0, pc: [] }, 1).flatMap(r => {
      const t = ex.truth(r.res[0]);
      if (t === false) return [];
      if (t !== true) r.s.pc.push(t);
      return [r.s];
    });
    for (const { f, args } of steps) states = states.flatMap(s => ex.call(f, [n, ...args], s, 1).map(r => r.s));
    const bad = states.flatMap(s => ex.call(inv, [n], s, 1).map(r => ({ s: r.s, t: ex.truth(r.res[0]) }))).filter(r => r.t !== true);
    const res: Induction = { invariant: v.name, status: ex.over ? "unknown" : "inductive", ...(ex.over ? { why: "path or step budget" } : {}) };
    for (const b of bad) {
      if (o.strict && ex.over) break;
      const r = await solver.check(...b.s.pc, ...(b.t === false ? [] : [Z.Not(b.t)]));
      if (r === "unsat") continue;
      if (r === "unknown") { Object.assign(res, { status: "unknown", why: o.strict ? `solver gave up (${solver.reasonUnknown()})` : "solver timeout" }); continue; }
      const model = solver.model(), at = (a: number) => Number(BigInt.asIntN(32, BigInt(model.eval(mem0.select(Z.BitVec.val(a >>> 2, 32)), true).value())));
      const fl = (x: number) => new Float32Array(new Int32Array([x]).buffer)[0];
      const picked = arrayEntries(model.eval(mem0, true)), cti: Record<string, number> = {}, st = L.snapshot.state;
      st.slots.forEach((s, k) => { const a = st.at + 4 * k; if (k > 0 && !s.includes("@") && picked.has(a >>> 2)) cti[s.slice(0, s.lastIndexOf(":"))] = s.endsWith(":f32") ? fl(at(a)) : at(a); });
      L.columns.forEach((col, k) => { for (let i = 0; i < n; i++) { const a = (k * L.max + i) * 4; if (picked.has(a >>> 2)) cti[`${col}[${i}]`] = at(a); } });
      Object.assign(res, b.s.approx ? { status: "unknown", why: `not modeled exactly (${b.s.approx}); a possible counterexample to induction` } : { status: "not-inductive", why: undefined }, { cti });
      if (!b.s.approx) break;
    }
    for (const s of traps) {
      if (res.status !== "inductive") break;
      if (await solver.check(...s.pc) !== "unsat")
        Object.assign(res, { status: "unknown", why: "could not rule out a trap in the invariant or tick" });
    }
    if (res.why === undefined) delete res.why;
    out.push(res);
  }
  return out;
}

// the word addresses a model's array value stores explicitly: store(store(K(d), i, v), j, w) -> {i, j}
function arrayEntries(e: Ex): Set<number> {
  const out = new Set<number>();
  for (let x = e; x && typeof x.decl === "function" && x.decl().name() === "store"; x = x.arg(0)) out.add(Number(x.arg(1).value()));
  return out;
}
