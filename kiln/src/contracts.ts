// Contracts: requires / ensures on words and systems.
//
//   : wrap ( x:f32 max:f32 -- f32 )
//     requires [ drop 0.0 f> ]        # sees the inputs on the stack (and the named inputs by name)
//     ensures  [ 0.0 W within ]       # sees the outputs on the stack (and the named inputs by name)
//     ... ;
//
// A named predicate takes the inputs (requires), or the outputs or the inputs then the outputs (ensures),
// and returns bool. Each clause desugars to a predicate word `wrap/requires/0 ( x:f32 max:f32 -- bool )`
// (`ensures` ones take the inputs then the outputs), which is type-checked in every build. A predicate
// may not use a device or fail (K113): debug and release builds must compute the same state.
//
// Debug build (contracts on): wrap becomes a wrapper around `wrap/body`:
//   x max wrap/requires/0 contract/0   x max wrap/body :> out/0   x max out/0 wrap/ensures/1 contract/1   out/0
// contract/<id> ( bool -- ): on false it sets the fault globals and traps (unreachable). The host
// catches the RuntimeError and reads the record from the exported globals (see fault() below).
// Release build (contracts off): no wrapper, nothing calls the predicate words, no fault globals.
import type { Node, Param, Program, Tok } from "./parse";
import { op, type Module } from "./wasm";
import type { KilnError } from "./compile";
import type { RangeSite } from "./arrays";
import { olds, usesInt, isInt } from "./spec";

// clause: requires/ensures (and decreases) of a word; assert, assume, invariant (a loop's), measure (a loop's decreases)
// only in proof builds (src/spec.ts). refine: the refinement type a generated clause checks
export type ContractInfo = { word: string; clause: "requires" | "ensures" | "decreases" | "assert" | "assume" | "invariant" | "measure"; pred: string; refine?: string; line?: number };

const text = (n: Node): string => n.kind === "quot" ? `[ ${n.body.map(text).join(" ")} ]` : n.kind === "bind" ? `:> ${n.name}` : n.kind === "arms" ? "{ ... }" : n.tok.text;

// rewrites prog.words in place; returns the contract table (index = contract id)
// A quotation clause that names an input or output (named outputs too: `( x:i32 -- r:i32 )`) starts with an EMPTY
// stack and reads values by name; one that names none starts with the inputs (requires) or outputs (ensures) on its
// stack, as before. Old clauses that name values and first drop/bind every stack copy (`drop drop  lo hi i<=`,
// `:> r  r lo i>=`) keep that meaning; a clause that names values and consumes only some of the copies is K100.
export const namesUsed = (body: Node[], names: Set<string>): boolean => body.some(n => n.kind === "word" ? names.has(n.tok.text) || names.has(n.tok.text.split(".")[0])
  : n.kind === "quot" ? namesUsed(n.body, names) : n.kind === "arms" ? n.arms.some(a => namesUsed(a.body, names)) : false);
// how a clause body starts: "stack" (the values on its stack) or "names" (empty); a string: the K100 fix
export function clauseStart(body: Node[], names: Set<string>, items: number, outs = false): "stack" | "names" | string {
  if (!namesUsed(body, names)) return "stack";
  let k = 0;
  while (k < body.length && (body[k].kind === "bind" || (body[k].kind === "word" && body[k].tok.text === "drop"))) k++;
  if (k === 0 || k === items && items > 0) return k ? "stack" : "names";
  return `this clause uses names, so it starts with an empty stack: remove the ${k} leading drop/:> (read every value by its name${outs ? "; name the outputs in the signature, e.g. ( x:i32 -- r:i32 ), and read r" : ""})`;
}

// proof: a proof build (src/spec.ts): decreases clauses get their measure code (a DEC marker) in the wrapper
// ints: the words that use int (src/spec.ts intWords). A clause that uses int is checked only by kiln prove: other
// builds type-check its predicate word (and then leave it out) but neither call it nor list it
export function desugarContracts(prog: Program, on: boolean, report: (tok: Tok, fix: string) => void = () => {}, proof = false, ints = new Set<string>()): ContractInfo[] {
  const table: ContractInfo[] = [];
  for (const w of [...prog.words]) {
    if (!w.contracts) continue;
    const t = w.tok, W = (s: string): Node => ({ kind: "word", tok: { ...t, text: s } });
    const ins: Param[] = w.sig.ins.map((p, i) => ({ ...p, name: p.name ?? `in/${i}` }));
    const outs: Param[] = w.sig.outs.map((p, j) => ({ ...p, name: p.name ?? `out/${j}` }));
    const clash = outs.find(o => ins.some(p => p.name === o.name));
    if (clash) report(clash.tok, `the output ${clash.name} has the name of an input; rename it (e.g. ${clash.name}2 or r)`);
    const names = new Set([...w.sig.ins, ...w.sig.outs].flatMap(p => p.name ? [p.name] : []));
    const push = (ps: Param[]) => ps.map(p => W(p.name!));
    const oldVals: Param[] = [], oldReads: Node[] = [];
    const checks = w.contracts.map((c, k) => {
      const name = `${w.name}/${c.kind}/${k}`, req = c.kind === "requires", dec = c.kind === "decreases";
      const intNames = new Set(w.sig.ins.filter(p => p.name && isInt(prog, p.type)).map(p => p.name!));
      const int = c.pred.kind === "quot" ? usesInt(c.pred.body, ints) || namesUsed(c.pred.body, intNames) : ints.has(c.pred.tok.text), dropped = int && !proof;
      // a measure is an int when it reads int inputs or computes with int (and doesn't end converting to i32)
      const intDec = dec && int && c.pred.kind === "quot" && c.pred.body.at(-1)?.tok.text !== "int>i32";
      const named = c.pred.kind === "word" ? prog.words.find(x => x.name === c.pred.tok.text) : undefined;
      const both = !req && !dec && named?.sig.ins.length === ins.length + outs.length && outs.length > 0;
      const mine: Param[] = []; // [ Res.f ] old in an ensures: the value before the call, an extra input (src/spec.ts)
      if (c.kind === "ensures" && c.pred.kind === "quot") {
        const before = oldVals.length;
        for (const o of olds(c.pred.body, prog, report, { n: before, list: [] })) {
          const p = { name: o.name, type: o.type, tok: c.tok };
          mine.push(p);
          if (!dropped) { oldVals.push(p); oldReads.push(W(o.read), { kind: "bind", tok: t, name: o.name }); }
        }
      }
      let start = c.names || dec ? "names" : c.pred.kind === "quot" ? clauseStart(c.pred.body, names, (req ? ins : outs).length, !req) : "stack";
      const bad = start !== "stack" && start !== "names";
      if (bad) report(c.pred.tok, start);
      const body = bad ? [W(dec ? "0" : "true")] : c.pred.kind === "quot" ? [...(start === "stack" ? push(req ? ins : outs) : []), ...c.pred.body] : [...push(req || both ? ins : []), ...(req ? [] : push(outs)), c.pred];
      const sigIns = req || dec ? ins : [...ins, ...outs, ...mine];
      prog.words.push({ kind: "word", name, tok: c.tok, body, sig: { ins: sigIns, outs: [{ type: dec ? (intDec ? "int" : "i32") : "bool", tok: c.tok }], needs: [], fails: [] } });
      if (!dropped) table.push({ word: w.name, clause: c.kind as ContractInfo["clause"], pred: text(c.pred), ...(c.refine && { refine: c.refine }), ...(dec && { line: c.tok.line }) });
      return { req, dec, name, id: table.length - 1, sigIns, dropped };
    }).filter(c => !c.dropped);
    delete w.contracts;
    if (!on || !checks.length) continue;
    prog.words.push({ ...w, kind: "word", name: `${w.name}/body` });
    const check = (c: (typeof checks)[number]) => [...push(c.sigIns), W(c.name), W(c.dec ? `spec-dec/${c.id}` : `contract/${c.id}`)];
    w.sig = { ...w.sig, ins };
    w.body = [
      ...checks.filter(c => c.req).flatMap(check),
      ...(proof ? checks.filter(c => c.dec).flatMap(check) : []),
      ...oldReads,
      ...push(ins), W(`${w.name}/body`),
      ...[...outs].reverse().map((o): Node => ({ kind: "bind", tok: t, name: o.name! })),
      ...checks.filter(c => !c.req && !c.dec).flatMap(check),
      ...push(outs),
    ];
  }
  return table;
}

// the fault record: four i32 globals, exported only from debug builds that have contracts
export function contractRuntime(m: Module, table: ContractInfo[], on: boolean, proof = false) {
  const live = on && (table.length > 0 || proof);
  const g = live ? { code: m.globals.push("i32") - 1, id: m.globals.push("i32") - 1, entity: m.globals.push("i32") - 1, tick: m.globals.push("i32") - 1 } : undefined;
  if (g) { m.ginit[g.entity] = -1; m.ginit[g.id] = -1; }
  const trap = (id: number) => [0x45, 0x04, 0x40, ...op.i32(201), ...op.gset(g!.code), ...op.i32(id), ...op.gset(g!.id), 0x00, 0x0b]; // eqz if: record, unreachable
  // proof builds: two empty functions whose calls mark spec code for the prover (src/spec.ts, src/smt.ts)
  let mark = -1, dec = -1;
  const marker = (k: "mark" | "dec") => {
    if (mark < 0) {
      mark = m.funcs.push({ type: m.type(["i32", "i32"], []), nparams: 2, locals: ["i32", "i32"], code: [] }) - 1;
      dec = m.funcs.push({ type: m.type(["i32", "i32"], []), nparams: 2, locals: ["i32", "i32"], code: [] }) - 1;
    }
    return k === "mark" ? mark : dec;
  };
  return {
    // contract/<id> ( bool -- ) and spec-dec/<id> ( i32 -- ): code for the token, or undefined if it isn't one
    check(x: string): number[] | undefined {
      const r = /^contract\/(\d+)$/.exec(x);
      if (r && g) return trap(+r[1]);
      const d = /^spec-dec\/(\d+)$/.exec(x);
      if (d && proof) return [...op.i32(+d[1]), ...op.call(marker("dec"))];
      return undefined;
    },
    // a check the compiler adds in a proof build (assert, assume, a loop invariant): its id and its code ( bool -- )
    add(info: ContractInfo) { const id = table.push(info) - 1; return { id, code: trap(id) }; },
    // ( i32 -- ) a loop's measure; mark(kind, id) a marker call
    measure: (id: number) => [...op.i32(id), ...op.call(marker("dec"))],
    mark: (kind: number, id: number) => [...op.i32(kind), ...op.i32(id), ...op.call(marker("mark"))],
    markers: () => mark < 0 ? undefined : { mark, dec },
    // inside [ sys ] each: the entity index (o is the byte offset local), and -1 again after the loop
    entity: (o: number[]) => g ? [...o, ...op.i32(2), 0x76, ...op.gset(g.entity)] : [],
    noEntity: () => g ? [...op.i32(-1), ...op.gset(g.entity)] : [],
    // at the start of the exported tick: count ticks (1 = the first tick)
    tick: () => g ? [...op.gget(g.tick), ...op.i32(1), 0x6a, ...op.gset(g.tick)] : [],
    finish() {
      if (!g) return;
      m.exports.push(["fault.code", 3, g.code], ["fault.contract", 3, g.id], ["fault.entity", 3, g.entity], ["fault.tick", 3, g.tick]);
      m.custom.push(["kiln.contracts", new TextEncoder().encode(JSON.stringify(table))]);
    },
  };
}

// errors inside generated words are reported against the user's word; a predicate that uses a device or fails is K113
export function contractErrors(errors: KilnError[]) {
  for (const e of errors) {
    const r = typeof e.word === "string" ? /^(.*)\/(?:(requires|ensures)\/\d+|body)$/.exec(e.word) : null;
    if (!r) continue;
    e.word = r[1];
    if (!r[2]) continue;
    e.clause = r[2];
    if (/^K10[23]/.test(e.error)) {
      const token = (e.at as { token?: string })?.token;
      Object.assign(e, { error: "K113 impure-contract", fix: `contracts must be pure: the ${r[2]} clause of ${r[1]} uses ${token}, which ${e.error.startsWith("K102") ? "needs a device" : "can fail"}; debug and release builds must compute the same state, so check only the values (pass what you need as inputs)` });
      delete e.declared; delete e.actual;
    }
  }
}

// ---- host side ----

export type Fault = { error: "K201 contract-failed"; word: string; clause: string; contract: string; entity: number | null; tick: number }
  | { error: "K204 out-of-range"; word: string; op: string; index: number; len: number; at: { line: number; col: number } } // src/arrays.ts
  | { error: "K207 loop-bound"; word: string; max: number; at: { line: number; col: number } } // src/combinators.ts
  | { error: "K208 parent-chain"; entity: number }; // src/hierarchy.ts
type Exports = Record<string, any>;

export const contractTable = (mod: WebAssembly.Module): ContractInfo[] => {
  const [s] = WebAssembly.Module.customSections(mod, "kiln.contracts");
  return s ? JSON.parse(new TextDecoder().decode(s)) : [];
};
// clear before a call, so a fault read after it belongs to that call
export const clearFault = (ex: Exports) => { if (ex["fault.code"]) ex["fault.code"].value = 0; if (ex["fault.range"]) ex["fault.range"].value = 0; if (ex["fault.loop"]) ex["fault.loop"].value = 0; if (ex["fault.parent"]) ex["fault.parent"].value = 0; };
export const rangeTable = (mod: WebAssembly.Module): RangeSite[] => {
  const [s] = WebAssembly.Module.customSections(mod, "kiln.ranges");
  return s ? JSON.parse(new TextDecoder().decode(s)) : [];
};
// after a trap: the K201 record, or null if the trap was not a contract (or the build has none)
// ranges: compile().ranges or rangeTable(module), for K204 out-of-range (an array index outside 0..len-1)
export function fault(ex: Exports, table: ContractInfo[], ranges: RangeSite[] = []): Fault | null {
  const pc = ex["fault.parent"]?.value;
  if (pc) return { error: "K208 parent-chain", entity: pc - 1 };
  const l = ex["fault.loop"]?.value;
  if (l) { const s = ranges[l - 1]; return { error: "K207 loop-bound", word: s?.word ?? "?", max: s?.max ?? 0, at: { line: s?.line ?? 0, col: s?.col ?? 0 } }; }
  const r = ex["fault.range"]?.value;
  if (r) { const s = ranges[r - 1]; return { error: "K204 out-of-range", word: s?.word ?? "?", op: s?.op ?? "?", index: ex["fault.index"].value, len: ex["fault.len"].value, at: { line: s?.line ?? 0, col: s?.col ?? 0 } }; }
  if (!ex["fault.code"]?.value) return null;
  const c = table[ex["fault.contract"].value], entity = ex["fault.entity"].value;
  return { error: "K201 contract-failed", word: c.word, clause: c.clause, contract: c.pred, entity: entity < 0 ? null : entity, tick: ex["fault.tick"].value };
}
