// prop: property tests over generated inputs, with shrinking and replay seeds.
//
//   prop wrap-stays-in-range
//     given x:f32 range 0.0 400.0   max:f32 range 200.0 400.0
//     { x max } [ wrap ]                 # no =>: the words' own contracts are the check
//     runs 1000 ;
//   prop double given x:i32 range -1000 1000  { x } [ double ] => { x x i+ } ;
//
// Generators come from the types: f32/i32/u32 (range lo hi applies to every numeric leaf), bool, records
// (each field), enums (a uniform variant, then its payload). There is no `where` filter: rejection
// sampling hides how few inputs get through; constrain with range or with the type's structure.
// Case i of a run with seed S uses its own PRNG, seeded with S + i*0x9e3779b9 (mod 2^32), so seeds S and S+1
// share no cases, and `--seed <that case seed> --runs 1` replays exactly that case.
import type { Node, Program, Tok } from "./parse";
import type { Func, Module, Slot } from "./wasm";
import type { KilnError, TypeDef } from "./compile";
import { clearFault, fault, type ContractInfo } from "./contracts";
import { testInstance } from "./extern";
import type { SnapLayout } from "./snap";

export type PropDecl = { name: string; tok: Tok; gens: { name: string; type: string; tok: Tok; range?: [number, number] }[]; input: Node[]; quot: Node[]; expect?: Node[]; runs: number };
export type Shape =
  | { k: "f32" | "i32" | "u32"; lo: number; hi: number }
  | { k: "bool" }
  | { k: "rec"; fields: { name: string; s: Shape }[] }
  | { k: "enum"; slots: number; variants: { name: string; fields: { name: string; s: Shape }[]; map: number[] }[] };
export type PropInfo = { name: string; gens: { name: string; shape: Shape }[]; runs: number; expect: boolean };

export function parseProp(next: () => Tok, peek: () => Tok, nodes: (end: string) => Node[], fail: (t: Tok, msg: string, fix: string) => Error): PropDecl {
  const n = next(), p: PropDecl = { name: n.text, tok: n, gens: [], input: [], quot: [], runs: 100 };
  const k = next();
  if (k.text !== "given") throw fail(k, `expected "given" in prop ${n.text}`, "write prop name given x:f32 range -1.0 1.0 { x } [ word ] ;");
  while (peek().text !== "{") {
    const g = next(), c = g.text.indexOf(":");
    if (c <= 0) throw fail(g, `bad generator "${g.text}"`, "write name:type, e.g. x:f32 range -1.0 1.0, s:ShipState");
    const gen: PropDecl["gens"][number] = { name: g.text.slice(0, c), type: g.text.slice(c + 1), tok: g };
    if (peek().text === "where") throw fail(peek(), "filtered generators are not supported", "constrain with range lo hi, or with a record or enum type whose values are all valid; rejection sampling hides how few inputs get through");
    if (peek().text === "range") {
      next();
      const lo = next(), hi = next();
      if (isNaN(+lo.text) || isNaN(+hi.text) || +lo.text > +hi.text) throw fail(lo, `bad range ${lo.text} ${hi.text}`, "write range lo hi with number literals, lo <= hi");
      gen.range = [+lo.text, +hi.text];
    }
    p.gens.push(gen);
  }
  next();
  p.input = nodes("}");
  const q = next();
  if (q.text !== "[") throw fail(q, `expected "[" in prop ${n.text}`, "write { inputs } [ quotation ]");
  p.quot = nodes("]");
  if (peek().text === "=>") { next(); const b = next(); if (b.text !== "{") throw fail(b, `expected "{" after =>`, "write => { outputs }"); p.expect = nodes("}"); }
  if (peek().text === "runs") { next(); const r = next(); p.runs = +r.text; if (!Number.isInteger(p.runs) || p.runs < 1) throw fail(r, `bad runs ${r.text}`, "write runs <positive integer>"); }
  const e = next();
  if (e.text !== ";") throw fail(e, `unexpected "${e.text}" in prop ${n.text}`, "end the prop with ; (with clauses are not supported)");
  return p;
}

// default ranges when a generator has none
const DEF: Record<string, [number, number]> = { f32: [-1000, 1000], i32: [-1000, 1000], u32: [0, 0xffffffff] };

export function shapeOf(prog: Program, types: Map<string, TypeDef>, t: string, range?: [number, number]): Shape {
  if (t === "bool") return { k: "bool" };
  if (t === "f32" || t === "i32" || t === "u32") {
    const [lo, hi] = range ?? DEF[t];
    return t === "f32" ? { k: t, lo: Math.fround(lo), hi: Math.fround(hi) } : { k: t, lo: Math.ceil(lo), hi: Math.floor(hi) };
  }
  const d = types.get(t);
  if (!d) throw new Error(`unknown type ${t}`);
  if (d.fields) return { k: "rec", fields: d.fields.map(f => ({ name: f.name, s: shapeOf(prog, types, f.type, range) })) };
  if (d.under) return shapeOf(prog, types, d.under, range);
  const en = prog.typedefs.find(x => x.kind === "enum" && x.name === t);
  if (en?.kind !== "enum") throw new Error(`no generator for ${t}`);
  const nI = d.slots.filter(s => s === "i32").length - 1; // enum slots: tag, i32 union, f32 union (src/lang.ts)
  return { k: "enum", slots: d.slots.length, variants: en.variants.map(v => {
    let ci = 0, cf = 0;
    const map = v.fields.flatMap(f => types.get(f.type)!.slots).map(s => (s === "i32" ? 1 + ci++ : 1 + nI + cf++));
    return { name: v.name, map, fields: v.fields.map(f => ({ name: f.name, s: shapeOf(prog, types, f.type, range) })) };
  }) };
}

// compile each prop to prop:<name>(...generated slots) returning its stack, and prop-expect:<name> for =>
export type PropApi = {
  m: Module; types: Map<string, TypeDef>; errors: KilnError[]; exportFns: boolean;
  newCtx: (word: string, f: Func, tok: Tok) => any; setup: (f: Func) => void; nodes: (ctx: any, ns: Node[]) => void;
  slots: (ts: string[]) => Slot[]; mk: (code: string, word: string | null, at: { tok: Tok; stack: string[] }, fix: string, extra?: object) => KilnError;
  KErr: new (e: KilnError) => unknown; guard: (f: () => void) => void; uncovered: (needs: Map<string, any>, word: string) => KilnError[];
};
export function compileProps(prog: Program, a: PropApi): PropInfo[] {
  const out: PropInfo[] = [];
  for (const p of prog.props) a.guard(() => {
    const params = a.slots(p.gens.map(g => {
      if (/\[\d*\]$/.test(g.type)) throw new a.KErr(a.mk("K100", `prop ${p.name}`, { tok: g.tok, stack: [] }, `props can't generate ${g.type} yet; generate the elements (x:i32 y:i32) and build the array in the quotation: { [ x y ] i32[4] } [ ... ]`));
      if (!a.types.has(g.type)) throw new a.KErr(a.mk("K110", `prop ${p.name}`, { tok: g.tok, stack: [] }, `unknown type ${g.type}`));
      return g.type;
    }));
    const side = (ns: Node[], name: string) => {
      const f: Func = { type: 0, nparams: params.length, locals: [...params], code: [] };
      const ctx = a.newCtx(`prop ${p.name}`, f, p.tok);
      let li = 0;
      for (const g of p.gens) ctx.scope.set(g.name, { type: g.type, locals: a.types.get(g.type)!.slots.map(() => li++) });
      a.setup(f);
      a.nodes(ctx, ns);
      for (const [e, at] of ctx.fails) a.errors.push(a.mk("K103", ctx.word, at, `catch it inside the prop: [ ... ] ${e} [ handler ] catch`));
      a.errors.push(...a.uncovered(ctx.needs, ctx.word));
      f.type = a.m.type(params, a.slots(ctx.stack.items));
      if (a.exportFns) a.m.exports.push([name, 0, a.m.funcs.push(f) - 1]);
      return ctx.stack.items as string[];
    };
    const got = side([...p.input, ...p.quot], `prop:${p.name}`);
    if (p.expect) {
      const want = side(p.expect, `prop-expect:${p.name}`);
      if (got.join() !== want.join())
        throw new a.KErr(a.mk("K101", `prop ${p.name}`, { tok: p.tok, stack: got }, `the quotation leaves ( ${got.join(" ")} ) but the prop expects ( ${want.join(" ")} )`, { expected: want, found: got }));
    }
    const gens = p.gens.map(g => { // arrays and data tables have no generator yet (src/arrays.ts)
      try { return { name: g.name, shape: shapeOf(prog, a.types, g.type, g.range) }; }
      catch { throw new a.KErr(a.mk("K100", `prop ${p.name}`, { tok: g.tok, stack: [] }, `props can't generate ${g.type} yet; generate the elements (x:i32 y:i32) and build the array in the quotation: { [ x y ] i32[4] } [ ... ]`)); }
    });
    out.push({ name: p.name, runs: p.runs, expect: !!p.expect, gens });
  });
  return out;
}

// ---- runtime: generate, run, shrink ----

// values: scalars are numbers/booleans, records are arrays in field order, enums are { tag, fields }
export type Val = number | boolean | Val[] | { tag: number; fields: Val[] };

export const prng = (seed: number) => { // mulberry32
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
};

export function gen(s: Shape, r: () => number): Val {
  switch (s.k) {
    case "f32": return Math.fround(s.lo + r() * (s.hi - s.lo));
    case "i32": case "u32": return Math.min(s.hi, s.lo + Math.floor(r() * (s.hi - s.lo + 1)));
    case "bool": return r() < 0.5;
    case "rec": return s.fields.map(f => gen(f.s, r));
    case "enum": { const tag = Math.floor(r() * s.variants.length); return { tag, fields: s.variants[tag].fields.map(f => gen(f.s, r)) }; }
  }
}

const target = (s: { lo: number; hi: number }) => Math.min(s.hi, Math.max(s.lo, 0));
const simplest = (s: Shape): Val =>
  s.k === "bool" ? false : s.k === "rec" ? s.fields.map(f => simplest(f.s)) : s.k === "enum" ? { tag: 0, fields: s.variants[0].fields.map(f => simplest(f.s)) } : target(s);

// candidates simpler than v, simplest first: toward 0 (or the range end nearest it), integers before fractions,
// false before true, earlier variants before later ones
export function shrinks(s: Shape, v: Val): Val[] {
  if (s.k === "bool") return v ? [false] : [];
  if (s.k === "rec") return s.fields.flatMap((f, i) => shrinks(f.s, (v as Val[])[i]).map(c => (v as Val[]).map((x, j) => (j === i ? c : x))));
  if (s.k === "enum") {
    const e = v as { tag: number; fields: Val[] }, fs = s.variants[e.tag].fields;
    return [
      ...s.variants.slice(0, e.tag).map((vr, tag) => ({ tag, fields: vr.fields.map(f => simplest(f.s)) })),
      ...fs.flatMap((f, i) => shrinks(f.s, e.fields[i]).map(c => ({ tag: e.tag, fields: e.fields.map((x, j) => (j === i ? c : x)) }))),
    ];
  }
  const x = v as number, t = target(s), out: number[] = [];
  if (x === t) return [];
  const add = (c: number) => { if (c >= s.lo && c <= s.hi && c !== x && !out.includes(c)) out.push(c); };
  add(t);
  const integral = s.k !== "f32" || Number.isInteger(x);
  if (!integral) { add(t + Math.trunc(x - t)); add(Math.round(x)); }
  for (let k = 1; k < 64; k++) { // x - d/2, x - d/4, ...: a binary search toward t when taken greedily
    const step = (x - t) / 2 ** k, c = integral ? x - Math.trunc(step) : Math.fround(x - step);
    if (c === x) break;
    add(c);
  }
  return out;
}

// the wasm arguments for a value: the type's slots, flattened (an enum's payload goes to its union slots)
export function flat(s: Shape, v: Val): number[] {
  if (s.k === "bool") return [v ? 1 : 0];
  if (s.k === "rec") return s.fields.flatMap((f, i) => flat(f.s, (v as Val[])[i]));
  if (s.k === "enum") {
    const e = v as { tag: number; fields: Val[] }, vr = s.variants[e.tag], o = Array(s.slots).fill(0);
    o[0] = e.tag;
    vr.fields.flatMap((f, i) => flat(f.s, e.fields[i])).forEach((x, j) => (o[vr.map[j]] = x));
    return o;
  }
  return [v as number];
}

// for reports: { x: 1, y: 2 } for records, "Dot" or { Box: { w, h } } for enums
export function show(s: Shape, v: Val): unknown {
  if (s.k === "rec") return Object.fromEntries(s.fields.map((f, i) => [f.name, show(f.s, (v as Val[])[i])]));
  if (s.k === "enum") {
    const e = v as { tag: number; fields: Val[] }, vr = s.variants[e.tag];
    return vr.fields.length ? { [vr.name]: Object.fromEntries(vr.fields.map((f, i) => [f.name, show(f.s, e.fields[i])])) } : vr.name;
  }
  return v;
}

const list = (r: unknown) => (Array.isArray(r) ? r : r === undefined ? [] : [r]) as number[];
const eq = (a: number, b: number) => a === b || (Number.isNaN(a) && Number.isNaN(b));

export type PropResult = Record<string, unknown> & { prop: string; status: "pass" | "fail" | "skip" };
export async function runProps(c: { bytes?: Uint8Array; props?: PropInfo[]; contracts?: ContractInfo[]; memory?: { pages: number; snapshot?: SnapLayout } },
  o: { seed?: number; runs?: number; only?: string; file?: string; maxShrinks?: number } = {}): Promise<PropResult[]> {
  const { ex, reset } = await testInstance(c.bytes!, c.memory); // extern ports trap, as in kiln test; each case starts fresh
  const seed = (o.seed ?? (Math.random() * 2 ** 32)) >>> 0;
  return (c.props ?? []).filter(p => !o.only || p.name === o.only).map(p => {
    if (!p.expect && c.contracts?.length && !ex["fault.code"]) return { prop: p.name, status: "skip", reason: "built with contracts off, and a prop without => has only the contracts to check" } as PropResult;
    const check = (vals: Val[]) => {
      const args = p.gens.flatMap((g, i) => flat(g.shape, vals[i]));
      reset(); clearFault(ex);
      try {
        const got = list(ex[`prop:${p.name}`](...args));
        if (!p.expect) return null;
        const want = list(ex[`prop-expect:${p.name}`](...args));
        return got.length === want.length && got.every((v, i) => eq(v, want[i])) ? null : { expected: want, actual: got };
      } catch (e) {
        if (!(e instanceof WebAssembly.RuntimeError)) throw e;
        return fault(ex, c.contracts ?? [], c.ranges) ?? { error: "trap", message: e.message };
      }
    };
    const runs = o.runs ?? p.runs, named = (vals: Val[]) => Object.fromEntries(p.gens.map((g, i) => [g.name, show(g.shape, vals[i])]));
    const caseSeed = (i: number) => (seed + Math.imul(i, 0x9e3779b9)) >>> 0;
    for (let i = 0; i < runs; i++) {
      const r = prng(caseSeed(i)), vals = p.gens.map(g => gen(g.shape, r));
      let why = check(vals);
      if (!why) continue;
      // greedy shrink: take the first simpler candidate that still fails, start again from it
      let cur = vals, steps = 0, budget = o.maxShrinks ?? 5000;
      shrink: while (budget > 0) {
        for (let g = 0; g < p.gens.length; g++) for (const cand of shrinks(p.gens[g].shape, cur[g])) {
          if (--budget < 0) break shrink;
          const next = cur.map((x, j) => (j === g ? cand : x)), w = check(next);
          if (w) { cur = next; why = w; steps++; continue shrink; }
        }
        break;
      }
      return { prop: p.name, status: "fail", runs: i + 1, seed, case: caseSeed(i), ...why, shrunk: named(cur), original: named(vals), shrinks: steps,
        replay: `kiln test ${o.file ?? "<file>"} --prop ${p.name} --seed ${caseSeed(i)} --runs 1` } as PropResult;
    }
    return { prop: p.name, status: "pass", runs, seed };
  });
}
