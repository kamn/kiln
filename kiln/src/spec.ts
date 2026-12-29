// Specifications that kiln prove checks and builds erase (skill/proofs.md):
//
//   refine Slot i32 [ :> s  s 0 i>=  s 16 i<  and ]     a refinement type: an i32 that satisfies the predicate
//   ghost : tri ( n:i32 -- i32 ) ... ;                   a pure word only specs, asserts and lemmas may call
//   lemma tri-pos ( n:i32 -- ) requires [ ... ] ensures [ ... ] decreases [ n ] body ;   a theorem; its body is the proof
//   [ i 0 i>= ] assert   [ ... ] assume   [ 3 tri-pos ] ghost        inside words: proof steps, erased
//   [ inv ] invariant [ m ] decreases  n [ body ] times              loop invariant / measure for the next loop
//   lo hi [ :> i ... ] forall   lo hi [ ... ] exists                 bounded quantifiers (they also run)
//
// Refinements are contracts: a word's input of a refined type gets a `requires`, an output an `ensures` (checked in
// debug builds like any contract, erased in release, proved by kiln prove), so a caller proves the refinement of
// what it passes. A resource field or a component of a refined type becomes a generated invariant
// (refine-<Res>-<field>, refine-<Comp>): reset must establish it and every tick keep it (kiln prove --induct).
// Everything else is compiled only in a proof build (compile opts.proof, which kiln prove uses): an assert is a
// check like a contract's, an assume a check whose failure kiln prove assumes away, a loop invariant a check at the
// loop head that the prover treats inductively (src/smt.ts), a decreases a measure the prover compares. The
// markers are calls of two empty functions (MARK, DEC below) that only the prover reads; nothing else changes.
import type { Contract, Node, Program, Tok, Word } from "./parse";
import { memberDot } from "./names";
import { op, type Module, type Slot } from "./wasm";

export const SCALARS = new Set(["i32", "u32", "f32", "bool", "Entity", "int"]);
export const MARK_LOOP = 1, MARK_LOOP_END = 2, MARK_FORALL = 3, MARK_EXISTS = 4;

type Report = (tok: Tok, fix: string, code?: string) => void;
const namesIn = (body: Node[], out = new Set<string>()): Set<string> => {
  for (const n of body) if (n.kind === "word") out.add(n.tok.text); else if (n.kind === "quot") namesIn(n.body, out); else if (n.kind === "arms") n.arms.forEach(a => namesIn(a.body, out));
  return out;
};

// the refinements a type carries at the value itself (a refinement and the ones it refines)
export function chain(prog: Program, t: string): string[] {
  const out: string[] = [];
  for (let r = prog.refines.find(x => x.name === t); r && out.length < 8; r = prog.refines.find(x => x.name === r!.base)) out.push(r.name);
  return out;
}
// refined values inside a value of type t: [path suffix, refinement]; path "" is the value itself
export function refinedPaths(prog: Program, t: string, depth = 0, includeContainers = false): [string, string][] {
  if (depth > prog.typedefs.length + prog.components.length) return []; // cyclic declaration, reported by the type checker
  const own = chain(prog, t).map(r => ["", r] as [string, string]);
  if (own.length) return own;
  const rec = prog.typedefs.find(d => d.kind === "record" && d.name === t), comp = prog.components.find(c => c.name === t);
  const fields = rec?.kind === "record" ? rec.fields : comp?.fields;
  const nested = (prefix: string, type: string, level = depth + 1) =>
    refinedPaths(prog, type, level, includeContainers).map(([p, r]) => [prefix + p, r] as [string, string]);
  if (fields) return fields.flatMap(f => nested("." + f.name, f.type));
  if (comp?.type) return refinedPaths(prog, comp.type, depth + 1, includeContainers);
  // Diagnostic paths only. A fixed field projection cannot express a
  // check guarded by an array's active length or an enum's current tag.
  if (includeContainers) {
    const a = /^(.+)\[\w+\]$/.exec(t);
    if (a) return nested("[]", a[1], depth);
    if (rec?.kind === "enum") return rec.variants.flatMap(v => v.fields.flatMap(f => nested(`[${v.name}].${f.name}`, f.type)));
  }
  return [];
}
export const uncheckedRefinements = (prog: Program, t: string) =>
  refinedPaths(prog, t, 0, true).filter(([path]) => path.includes("["));
const isQuotType = (t: string) => t.startsWith("[");

export function desugarSpecs(prog: Program, report: Report) {
  const W = (tok: Tok, text: string): Node => ({ kind: "word", tok: { ...tok, text } });
  addNat(prog);
  // lemma L ... pattern [ n f ]: the trigger term, a ghost word L/pattern/<k> ( inputs -- T ) (src/vc.ts makes the
  // lemma an axiom with that pattern)
  for (const w of [...prog.words]) {
    const pats = (w.contracts ?? []).filter(c => c.kind === "pattern");
    if (!pats.length) continue;
    w.contracts = w.contracts!.filter(c => c.kind !== "pattern");
    pats.forEach((c, k) => {
      const body = c.pred.kind === "quot" ? c.pred.body : [], last = body.at(-1), head = last?.kind === "word" ? prog.words.find(x => x.name === last.tok.text) : undefined;
      if (!w.lemma) return report(c.tok, `pattern goes on a lemma: lemma ${w.name} ( n:int -- ) ... pattern [ n f ] (Z3 then uses the lemma wherever a term n f appears)`);
      if (!head?.ghost || head.lemma || head.sig.outs.length !== 1) return report(c.pred.tok, `a pattern is one call of a ghost word with one output on the lemma's inputs, e.g. pattern [ n tri ]; it ends with ${last?.kind === "word" ? last.tok.text : "no word"}`);
      const miss = w.sig.ins.find(p => !p.name || !namesIn(body).has(p.name));
      if (miss) return report(c.pred.tok, `a pattern must mention every input of the lemma (by name), or Z3 can't instantiate it; ${miss.name ?? "an unnamed input"} is missing`);
      prog.words.push({ kind: "word", name: `${w.name}/pattern/${k}`, tok: c.tok, ghost: true, body,
        sig: { ins: w.sig.ins, outs: [{ type: head.sig.outs[0].type, tok: c.tok }], needs: [], fails: [] } });
    });
  }
  for (const d of [...prog.resources, ...prog.components, ...prog.typedefs]) {
    const ts = "fields" in d && d.fields ? d.fields.map(f => f.type) : "type" in d && typeof d.type === "string" ? [d.type] : [];
    if (ts.some(t => isInt(prog, t))) report(d.tok, `int is for specifications only (it never runs): a field of ${d.name} can't be an int; use i32 and state facts about it with i32>int in contracts`, "K226");
  }
  for (const r of prog.refines) {
    if (prog.refines.filter(x => x.name === r.name).length > 1) report(r.tok, `refine ${r.name} is declared twice; rename one`);
    if (!SCALARS.has(r.base) && !prog.refines.some(x => x.name === r.base))
      report(r.baseTok, `a refinement's base is i32 u32 f32 bool Entity or another refinement; ${r.base} is not (refine fields of a record one by one: record Cell { kind:Slot })`);
    // R/refine ( Base -- bool ): the predicate, a ghost word
    prog.words.push({ kind: "word", name: `${r.name}/refine`, tok: r.tok, ghost: true, body: r.pred,
      sig: { ins: [{ type: r.base, tok: r.baseTok }], outs: [{ type: "bool", tok: r.tok }], needs: [], fails: [] } });
  }
  for (const w of prog.words) {
    if (w.lemma) {
      if (w.sig.outs.length) report(w.tok, `a lemma has no outputs: lemma ${w.name} ( inputs -- ) requires [ ... ] ensures [ ... ] proof ;`);
      if (w.sig.needs.length || w.sig.fails.length) report(w.tok, `a lemma is pure: remove the effects from ${w.name} (state what it says about resources as inputs)`);
      w.ghost = true;
    }
    if (w.ghost && (w.sig.needs.length || w.sig.fails.length)) report(w.tok, `a ghost word is pure: remove the effects from ${w.name}`);
    const decs = (w.contracts ?? []).filter(c => c.kind === "decreases");
    if (decs.length > 1) report(decs[1].tok, `one decreases clause per word`);
    if (!prog.refines.length || w.kind === "ui" || w.name.endsWith("/refine") || w.sig.vars || [...w.sig.ins, ...w.sig.outs].some(p => isQuotType(p.type) || p.type.endsWith("[*]"))) continue;
    const add: Contract[] = [];
    const clause = (kind: "requires" | "ensures", name: string, path: string, r: string, tok: Tok) =>
      add.push({ kind, tok, names: true, refine: r, pred: { kind: "quot", tok, body: [W(tok, name + path), W(tok, `${r}/refine`)] } });
    w.sig.ins.forEach((p, i) => { for (const [path, r] of refinedPaths(prog, p.type)) clause("requires", p.name ?? `in/${i}`, path, r, p.tok); });
    w.sig.outs.forEach((p, j) => { for (const [path, r] of refinedPaths(prog, p.type)) clause("ensures", p.name ?? `out/${j}`, path, r, p.tok); });
    if (add.length) w.contracts = [...add, ...(w.contracts ?? [])];
  }
  // the world: refined resource fields and components are invariants
  for (const res of prog.resources) for (const f of res.fields) {
    const ps = refinedPaths(prog, f.type);
    if (!ps.length) continue;
    const at = res.scalar ? `${res.name}.get` : `${res.name}.${f.name}`;
    prog.invariants.push({ name: `refine-${res.name}${res.scalar ? "" : "-" + f.name}`, tok: f.tok, body: and(ps.map(([p, r]) => [W(f.tok, at + p), W(f.tok, `${r}/refine`)]), f.tok) });
  }
  for (const c of prog.components) {
    const ps = refinedPaths(prog, c.name);
    if (!ps.length) continue;
    const sys = `refine-${c.name}-ok`;
    prog.words.push({ kind: "system", name: sys, tok: c.tok, ghost: true, body: and(ps.map(([p, r]) => [W(c.tok, "c" + p), W(c.tok, `${r}/refine`)]), c.tok),
      sig: { ins: [{ name: "c", type: c.name, tok: c.tok }], outs: [{ type: "bool", tok: c.tok }], needs: [], fails: [] } });
    prog.invariants.push({ name: `refine-${c.name}`, tok: c.tok, body: [{ kind: "quot", tok: c.tok, body: [W(c.tok, sys)] }, W(c.tok, "all")] });
  }
}
const and = (parts: Node[][], tok: Tok): Node[] => parts.flatMap((p, k) => [...p, ...(k ? [{ kind: "word" as const, tok: { ...tok, text: "and" } }] : [])]);

// words only spec code may call, and the words that are spec code
export const isGhost = (w: Word) => !!w.ghost;
export const specWord = (name: string) => /\/(requires|ensures|decreases|pattern)\/\d+$|\/refine$|^invariant\/|^refine-.*-ok$/.test(name);

// `[ Res.field ] old` inside an ensures clause: the field's value before the call. Rewrites the clause body in
// place (each pair becomes old/<k>) and returns the fields read, in order.
export function olds(body: Node[], prog: Program, report: Report, k = { n: 0, list: [] as { name: string; read: string; type: string }[] }) {
  for (let i = 0; i < body.length; i++) {
    const n = body[i], nx = body[i + 1];
    if (n.kind === "quot" && nx?.kind === "word" && nx.tok.text === "old") {
      const t = n.body.every((x, i) => x.kind === "word" && (!i || x.tok.text.startsWith("."))) ? n.body.map(x => x.tok.text).join("") : "";
      const dot = memberDot(t, name => prog.resources.some(r => r.name === name));
      const res = prog.resources.find(r => r.name === t.slice(0, dot)), [fn, ...path] = t.slice(dot + 1).split(".");
      let type = res?.fields.find(x => res.scalar ? fn === "get" : x.name === fn)?.type;
      for (const field of path) {
        const rec = prog.typedefs.find(d => d.name === type);
        type = rec?.kind === "record" ? rec.fields.find(f => f.name === field)?.type
          : (type === "v2" || type === "v3") && field.length === 1 && (type === "v2" ? "xy" : "xyz").includes(field) ? "f32" : undefined;
      }
      if (!type || dot < 1) { report(n.tok, `old takes one resource field: [ Score.points ] old is its value before the call`); continue; }
      const name = `old/${k.n++}`;
      k.list.push({ name, read: t, type });
      body.splice(i, 2, { kind: "word", tok: { ...n.tok, text: name } });
    } else if (n.kind === "quot") olds(n.body, prog, report, k);
  }
  return k.list;
}

// ---------------------------------------------------------------- int: unbounded integers, for specs only
//
// `int` is a mathematical integer (Z3 Int): ghost words, lemmas, contracts, asserts, loop invariants and measures,
// quantifier bounds and refinements (`nat` is int{>= 0}) may use it; code that runs may not (K226). Literals are
// digits and an n (`0n`, `-3n`, `4294967296n`); the words are int+ int- int* int/ intmod intmin intmax intneg intabs,
// int= int< int<= int> int>=, and the exact conversions i32>int u32>int and int>i32 (an obligation: the value is in
// i32 range). int/ and intmod are Euclidean, as in F* and SMT-LIB: intmod is in 0..|b|-1 and a = b*(a int/ b) + a intmod b
// (-7n 2n int/ is -4n, -7n 2n intmod is 1n); a divisor of 0 is an obligation. In a proof build an int is one i64
// slot and every int operation is a call of a marker function (specOps: its body traps, nothing runs it) that the
// prover reads as Z3 Int arithmetic (src/smt.ts). Other builds never compile int code: a ghost word, lemma or
// contract clause that uses int is type-checked and then left out (no function, no check), so a build is the same
// bytes as without it.
export const INT = { lit: 0, add: 1, sub: 2, mul: 3, div: 4, mod: 5, min: 6, max: 7, eq: 8, lt: 9, le: 10, gt: 11, ge: 12, neg: 13, abs: 14,
  fromI32: 15, fromU32: 16, toI32: 17, inI32: 18, nonzero: 19, trig: 20, dec: 21 } as const;
export const INT_OPS: Record<string, [string[], string, number]> = {
  "int+": [["int", "int"], "int", INT.add], "int-": [["int", "int"], "int", INT.sub], "int*": [["int", "int"], "int", INT.mul],
  "int/": [["int", "int"], "int", INT.div], intmod: [["int", "int"], "int", INT.mod], intmin: [["int", "int"], "int", INT.min], intmax: [["int", "int"], "int", INT.max],
  "int=": [["int", "int"], "bool", INT.eq], "int<": [["int", "int"], "bool", INT.lt], "int<=": [["int", "int"], "bool", INT.le], "int>": [["int", "int"], "bool", INT.gt], "int>=": [["int", "int"], "bool", INT.ge],
  intneg: [["int"], "int", INT.neg], intabs: [["int"], "int", INT.abs],
  "i32>int": [["i32"], "int", INT.fromI32], "u32>int": [["u32"], "int", INT.fromU32], "int>i32": [["int"], "i32", INT.toI32],
};
export const intLit = (x: string) => /^-?\d+n$/.test(x);
// the scalar a type rests on (through refinements)
const baseOf = (prog: Program, t: string) => { for (let k = 0, r = prog.refines.find(x => x.name === t); r && k < 8; k++, r = prog.refines.find(x => x.name === t)) t = r.base; return t; };
export const isInt = (prog: Program, t: string) => baseOf(prog, t) === "int";
const PROOF_ONLY = new Set(["assert", "assume", "ghost", "calc", "invariant", "decreases", "pattern"]);
// does code use int (outside proof-only quotations, which only proof builds compile)?
export function usesInt(body: Node[], ints: Set<string>): boolean {
  return body.some((n, i) => n.kind === "word" ? !!INT_OPS[n.tok.text] || intLit(n.tok.text) || (ints.has(n.tok.text) && !specWord(n.tok.text)) // a wrapper calling its clause is not int code
    : n.kind === "quot" ? !(body[i + 1]?.kind === "word" && PROOF_ONLY.has(body[i + 1].tok.text)) && usesInt(n.body, ints)
    : n.kind === "arms" ? n.arms.some(a => usesInt(a.body, ints)) : false);
}
// the words that use int (signature, code or measure), transitively: only proof builds compile them
export function intWords(prog: Program): Set<string> {
  const out = new Set<string>();
  const uses = (w: Word) => [...w.sig.ins, ...w.sig.outs].some(p => isInt(prog, p.type)) || usesInt(w.body, out)
    || (w.contracts ?? []).some(c => c.kind === "decreases" && c.pred.kind === "quot" && usesInt(c.pred.body, out));
  for (let changed = true; changed;) {
    changed = false;
    for (const w of prog.words) if (!out.has(w.name) && uses(w)) { out.add(w.name); changed = true; }
  }
  return out;
}
// nat: int{>= 0}, declared when a program names it and doesn't declare its own
export function addNat(prog: Program) {
  if (prog.refines.some(r => r.name === "nat")) return;
  const tok = [...prog.words.flatMap(w => [...w.sig.ins, ...w.sig.outs]), ...prog.refines.map(r => ({ type: r.base, tok: r.baseTok }))].find(p => p.type === "nat")?.tok;
  if (!tok) return;
  const W = (text: string): Node => ({ kind: "word", tok: { ...tok, text } });
  prog.refines.unshift({ name: "nat", tok, base: "int", baseTok: tok, pred: [W("0n"), W("int>=")] });
}
// proof builds: marker functions, one per wasm signature, called as ( args... op -- result ); their bodies trap
// (nothing runs int code); src/smt.ts reads each call as the operation op (INT)
export function specOps(m: Module) {
  const fns = new Map<string, number>();
  return {
    code(params: Slot[], results: Slot[], code: number): number[] {
      const key = JSON.stringify([params, results]);
      if (!fns.has(key)) fns.set(key, m.funcs.push({ type: m.type([...params, "i32"], results), nparams: params.length + 1, locals: [...params, "i32"], code: [0x00] }) - 1);
      return [...op.i32(code), ...op.call(fns.get(key)!)];
    },
    fns: () => [...fns.values()],
  };
}
