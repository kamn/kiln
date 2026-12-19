// kiln mutate: break a program in one small way at a time, re-run its test blocks, report what no test noticed.
// Mutants are source edits at token positions found by walking the parsed AST, so every mutant goes through
// the real parser and checker: a mutant the checker rejects is counted as "rejected", not as killed or survived.
// With opts.file, its scenario files (src/scenario.ts) also run for every mutant the test blocks miss: they play
// the game (reset, ticks, input, UI), so they can kill mutants in World and ui words.
import { lex, parse, type Node, type Program, type Tok, type Word } from "./parse";
import { compile } from "./compile";
import { runTests } from "./cli";
import { runScenarios, scenarioFiles, scenarioName } from "./scenario";

type Edit = { start: number; end: number; text: string };
export type Mutant = { word: string; system: boolean; line: number; col: number; operator: string; original: string; mutant: string; hint: string; edits: Edit[] };
export type MutantResult = Mutant & { status: "rejected" | "killed" | "survived"; killedBy?: string[]; rejectedBy?: string };

const SWAP_PAIRS: Record<string, string[]> = { "f+": ["f-"], "f-": ["f+"], "f*": ["f/"], "f/": ["f*"], "i+": ["i-"], "i-": ["i+"], fmin: ["fmax"], fmax: ["fmin"],
  "n+": ["n-"], "n-": ["n+"], "n*": ["n/"], "n/": ["n*"], nmin: ["nmax"], nmax: ["nmin"] }; // n...: generic number words (src/generics.ts)
// each comparison: [its negation, its boundary shift]
const COMPARE: Record<string, string[]> = { "<": [">=", "<="], ">": ["<=", ">="], "<=": [">", "<"], ">=": ["<", ">"] };
// binary words whose argument order matters: a swap before them is a real change (before f+ it would be equivalent)
const ORDERED = new Set(["f-", "f/", "fcopysign", "f<", "f>", "f<=", "f>=", "i-", "i/", "imod", "i<", "i>", "i<=", "i>=", "shl", "shr", "n-", "n/", "n<", "n>", "n<=", "n>="]);

const HINTS: Record<string, string> = {
  arith: "a test whose expected value depends on this operation, with inputs where the two operations differ (avoid 0 and 1)",
  "compare-negate": "tests with inputs on both sides of this comparison",
  "compare-boundary": "a boundary test: inputs where the two sides are exactly equal",
  literal: "a test whose expected output depends on this constant's exact value",
  bool: "a test whose expected output depends on this flag",
  "if-swap": "tests that reach both the then-branch and the else-branch and check what each leaves",
  "when-empty": "a test where the condition holds and the quotation's effect shows in the expected output",
  swap: "a test with different values for the two arguments, so their order matters",
  "drop-system": "a test that runs this word and checks the dropped system's effect",
  variant: "a test that checks which variant this produces",
  "drop-call": "a test whose expected output changes when this call is skipped",
};

// Literal mutants: 0 -> 1, x -> -x, x -> x+1, keeping the literal's spelling (float, int, u32, hex, a/b).
function literalMutants(x: string): string[] {
  let r;
  const out = new Set<string>();
  const neg = (s: string) => (s.startsWith("-") ? s.slice(1) : "-" + s);
  if ((r = /^(-?)(\d+)(?:\.(\d+))?$/.exec(x))) {
    const v = +x, dec = r[3]?.length ?? 0, fmt = (n: number) => (dec ? n.toFixed(dec) : String(n));
    if (v === 0) out.add(fmt(1));
    else { out.add(neg(x)); out.add(fmt(v + 1)); }
  } else if ((r = /^(\d+)u$/.exec(x))) out.add(`${+r[1] + 1}u`);
  else if ((r = /^0x([0-9a-fA-F]+)(u?)$/.exec(x))) out.add(`0x${((parseInt(r[1], 16) + 1) >>> 0).toString(16)}${r[2]}`);
  else if (/^-?\d+(\.\d+)?\/-?\d+(\.\d+)?$/.test(x)) out.add(neg(x)); // ponytail: a/b only negates; x+1 would need refolding
  out.delete(x);
  return [...out];
}

// played: the program has scenario files, so World and ui words can be tested (src/scenario.ts)
export function generate(src: string, prog: Program = parse(src), played = false): { mutants: Mutant[]; skipped: string[] } {
  const toks = lex(src), lineStart = [0];
  for (let i = 0; i < src.length; i++) if (src[i] === "\n") lineStart.push(i + 1);
  const off = (t: Tok) => lineStart[t.line - 1] + t.col - 1;
  const index = new Map(toks.map((t, i) => [off(t), i]));
  const closeOf = (open: Tok) => { // the ] matching a [ token
    let d = 0;
    for (let i = index.get(off(open))!; i < toks.length; i++) {
      if (toks[i].text === "[") d++;
      else if (toks[i].text === "]" && --d === 0) return toks[i];
    }
    throw new Error("unbalanced quotation");
  };
  const span = (from: Tok, to: Tok) => ({ start: off(from), end: off(to) + to.text.length });
  const text = (s: { start: number; end: number }) => src.slice(s.start, s.end).replace(/\s+/g, " ");

  const variants = new Map<string, string[]>(); // variant name -> its enum's variants
  for (const t of prog.typedefs) if (t.kind === "enum") for (const v of t.variants) variants.set(v.name, t.variants.map(v => v.name));
  for (const s of prog.scenes) variants.set(s.name, prog.scenes.map(s => s.name));
  const arity = new Map(prog.words.map(w => [w.name, w.sig.ins.length]));
  // ( T.. -- T.. ) calls can be deleted and still type-check: statement deletion for a stack language
  const sameShape = new Set(["fabs", "fneg", "fsqrt", "ffloor", "not", "clear", ...prog.words
    .filter(w => w.sig.ins.length && w.sig.ins.length === w.sig.outs.length && w.sig.ins.every((p, i) => p.type === w.sig.outs[i].type && p.type !== "World"))
    .map(w => w.name)]);

  const mutants: Mutant[] = [], skipped: string[] = [];
  let word = "", system = false, world = false;
  const add = (tok: Tok, operator: string, original: string, mutant: string, edits: Edit[], hint = HINTS[operator]) =>
    mutants.push({ word, system, line: tok.line, col: tok.col, operator, original, mutant, edits,
      hint: world && !played ? `${hint}; ${word} takes World, which Kiln test blocks can't build: add a scenario file that plays the game (skill/testing.md)` : hint });
  const replace = (tok: Tok, operator: string, to: string, hint?: string) =>
    add(tok, operator, tok.text, to, [{ start: off(tok), end: off(tok) + tok.text.length, text: to }], hint);

  const token = (tok: Tok) => {
    const x = tok.text, cmp = /^([fin])(<=|>=|<|>)$/.exec(x);
    for (const y of SWAP_PAIRS[x] ?? []) replace(tok, "arith", y);
    if (cmp) COMPARE[cmp[2]].forEach((y, k) => replace(tok, k ? "compare-boundary" : "compare-negate", cmp[1] + y));
    for (const y of literalMutants(x)) replace(tok, "literal", y);
    if (x === "true" || x === "false") replace(tok, "bool", x === "true" ? "false" : "true");
    for (const y of variants.get(x) ?? []) if (y !== x) replace(tok, "variant", y);
    if (sameShape.has(x)) add(tok, "drop-call", x, "(removed)", [{ start: off(tok), end: off(tok) + x.length, text: "" }]);
    if (ORDERED.has(x) || (arity.get(x) ?? 0) >= 2)
      add(tok, "swap", x, `swap ${x}`, [{ start: off(tok), end: off(tok), text: "swap " }]);
  };
  const walk = (ns: Node[]) => ns.forEach((n, i) => {
    const a = ns[i + 1], b = ns[i + 2];
    const isWord = (m: Node | undefined, ...ts: string[]) => m?.kind === "word" && ts.includes(m.tok.text);
    if (n.kind === "word") token(n.tok);
    else if (n.kind === "arms") n.arms.forEach(arm => walk(arm.body));
    else if (n.kind === "quot") {
      const q = span(n.tok, closeOf(n.tok));
      if (a?.kind === "quot" && isWord(b, "if")) {
        const r = span(a.tok, closeOf(a.tok));
        add(b!.tok, "if-swap", `${text(q)} ${text(r)} if`, `${text(r)} ${text(q)} if`,
          [{ ...r, text: src.slice(q.start, q.end) }, { ...q, text: src.slice(r.start, r.end) }]);
      }
      if (isWord(a, "when", "unless") && n.body.length)
        add(a!.tok, "when-empty", `${text(q)} ${a!.tok.text}`, `[ ] ${a!.tok.text}`, [{ ...q, text: "[ ]" }]);
      if (isWord(a, "each"))
        add(n.tok, "drop-system", `${text(q)} each`, "(removed)", [{ start: q.start, end: off(a!.tok) + 4, text: "" }],
          `a test that runs ${word} and checks ${text(q).slice(2, -2)}'s effect`);
      if (!isWord(a, "each")) walk(n.body); // [ sys ] each only takes a system name: nothing else to mutate
    }
  });

  const body = (w: Word, name: string) => { word = name; system = w.kind === "system"; world = w.sig.ins.some(p => p.type === "World"); walk(w.body); };
  for (const [name, c] of prog.consts) if (name !== "MAX-ENTITIES") { word = `const ${name}`; system = false; world = false; for (const y of literalMutants(c.value.text)) replace(c.value, "literal", y); }
  for (const w of prog.words) {
    if (w.kind === "ui" && !played) { skipped.push(`${w.name}: ui words can't run in Kiln test blocks; a scenario file can play them (skill/testing.md)`); continue; }
    body(w, w.name);
  }
  for (const h of prog.handlers) for (const w of h.words) body(w, `${h.name}.${w.name}`);
  for (const d of prog.data) skipped.push(`data ${d.name}: a table is constant data, not code; its values are not mutated (the words that read it are)`);
  mutants.sort((x, y) => x.line - y.line || x.col - y.col); // stable: operators keep their order at one token
  return { mutants, skipped };
}

const wordsIn = (ns: Node[]): string[] => ns.flatMap(n =>
  n.kind === "word" ? [n.tok.text] : n.kind === "quot" ? wordsIn(n.body) : n.kind === "arms" ? n.arms.flatMap(a => wordsIn(a.body)) : []);

// K112 vacuous-test, decided from the source: an expectation that can't fail on its own. Kiln has no _ wildcard
// (it is K110 unknown-word); if one is added, an all-_ expectation lands here too.
export function vacuousTest(t: Program["tests"][number], prog: Program): string | null {
  const exp = wordsIn(t.expect);
  if (exp.every(x => x === "_") && !t.emits) return `${t.name} expects ${exp.length ? "only wildcards" : "an empty stack"}, so it checks no value`;
  const user = new Set(prog.words.map(w => w.name)), q = new Set(wordsIn(t.quot));
  const again = exp.find(x => user.has(x) && q.has(x));
  return again ? `${t.name} computes its expectation with ${again}, the word it tests, so a bug in ${again} changes both sides` : null;
}

export const apply = (src: string, m: Mutant) =>
  [...m.edits].sort((a, b) => b.start - a.start).reduce((s, e) => s.slice(0, e.start) + e.text + s.slice(e.end), src);

export type Report = {
  generated: number; rejected: number; killed: number; survived: number;
  score: number | null;            // killed / (killed + survived): what the tests catch
  scoreWithTypes: number | null;   // (killed + rejected) / generated: what tests and the checker catch together
  results: MutantResult[]; skipped: string[];
  testKills: Record<string, number>;
  diagnostics: { error: string; word?: string; test?: string; at?: object; survived?: number; fix: string }[];
};

// opts.dir: where fonts are looked up (as in compile). opts.max: stop after this many mutants (in source order).
// opts.file: the source's path; its scenario files (src/scenario.ts) run for every mutant the test blocks miss.
export async function mutate(src: string, opts: { dir?: string; max?: number; file?: string } = {}): Promise<Report> {
  // the same build as kiln test: the program's own MAX-ENTITIES (a test that spawns sees the real capacity)
  const build = (s: string) => compile(s, { tests: true, dir: opts.dir });
  const base = build(src);
  if (base.errors.length) throw Object.assign(new Error("the unmutated program does not compile"), { errors: base.errors });
  // K210: a test that reaches an extern port (Physics: Box3D) can't run without it, so it can't tell a mutant apart
  // (with Box3D linked the result might match). Such a run is unknown, not a kill; the scenarios, which link Box3D, decide.
  const extern = (r: { error?: unknown }) => r.error === "K210 extern-in-test";
  const baseRuns = await runTests(base);
  const unrunnable = new Set(baseRuns.filter(extern).map(r => r.test));
  const red = baseRuns.filter(r => r.status !== "pass" && !extern(r));
  if (red.length) throw Object.assign(new Error("the unmutated program fails its tests; mutation needs a green baseline"), { errors: red });
  const played = !!opts.file && scenarioFiles(opts.file).length > 0;
  const scenarios = async (s: string) => played ? (await runScenarios(opts.file!, { src: s })).filter(r => r.status !== "pass").map(r => `scenario:${r.scenario.split("/")[0]}`) : [];
  const redPlay = await scenarios(src);
  if (redPlay.length) throw Object.assign(new Error("the unmutated program fails its scenarios; mutation needs a green baseline"), { errors: redPlay });

  const prog = parse(src);
  const { mutants, skipped } = generate(src, prog, played);
  for (const t of unrunnable) skipped.push(`test ${t}: reaches an extern port (K210) unmutated, so it can't run without Box3D; skipped for every mutant (scenario files link Box3D)`);
  const results: MutantResult[] = [], reachedPort = new Map<string, number>();
  for (const m of mutants.slice(0, opts.max ?? Infinity)) {
    const c = build(apply(src, m));
    if (c.errors.length) { results.push({ ...m, status: "rejected", rejectedBy: c.errors[0].error }); continue; }
    const runs = (await runTests(c)).filter(r => !unrunnable.has(r.test));
    for (const r of runs.filter(extern)) reachedPort.set(r.test, (reachedPort.get(r.test) ?? 0) + 1);
    let failed = runs.filter(r => r.status !== "pass" && !extern(r)).map(r => r.test);
    if (!failed.length) failed = [...new Set(await scenarios(apply(src, m)))];
    results.push(failed.length ? { ...m, status: "killed", killedBy: failed } : { ...m, status: "survived" });
  }

  for (const [t, k] of reachedPort) skipped.push(`test ${t}: reached an extern port (K210) under ${k} mutant${k > 1 ? "s" : ""}; those runs count as unknown, not kills${played ? " (the scenarios decided)" : ""}`);
  const diagnostics: Report["diagnostics"] = [];
  const vacuous = new Set<string>();
  for (const t of prog.tests) {
    const why = vacuousTest(t, prog);
    if (!why) continue;
    vacuous.add(t.name);
    diagnostics.push({ error: "K112 vacuous-test", test: t.name, at: { line: t.tok.line, col: t.tok.col, token: t.name },
      fix: `${why}; it doesn't count toward K109. Write the expected values out as literals` });
  }
  // a vacuous test gets no K109 credit even if a mutant happens to make it fail (a trap, say)
  for (const r of results) if (r.killedBy) {
    r.killedBy = r.killedBy.filter(t => !vacuous.has(t));
    if (!r.killedBy.length) { r.status = "survived"; delete r.killedBy; }
  }
  const killers = [...base.tests, ...(played ? scenarioFiles(opts.file!).map(f => `scenario:${scenarioName(f)}`) : [])];
  const testKills = Object.fromEntries(killers.map(t => [t, results.filter(r => r.killedBy?.includes(t)).length]));
  // K109: a system is tested only if some test kills at least one mutant inside it
  for (const w of prog.words) if (w.kind === "system") {
    const mine = results.filter(r => r.word === w.name);
    if (mine.some(r => r.status === "killed")) continue;
    if (opts.max !== undefined && mine.length === 0) continue; // the cap may have cut its mutants off
    const live = mine.filter(r => r.status === "survived").length;
    diagnostics.push({ error: "K109 untested-system", word: w.name, at: { line: w.tok.line, col: w.tok.col, token: w.name }, survived: live,
      fix: live ? `add a test that calls ${w.name} directly and checks its outputs: none of its ${live} mutant${live > 1 ? "s" : ""} is caught`
        : mine.length ? `every mutant of ${w.name} is rejected by the checker, so no test can show it is checked`
        : !w.body.length ? `${w.name} has an empty body (a contract-only system), so there is nothing to mutate; its requires/ensures are checked by tests and debug builds. Nothing to fix`
        : `no mutation operator applies inside ${w.name} (its body only composes words or built-ins like v2.add, or passes values to a device), so no test can show it checks ${w.name}; test the words it calls, or leave it if it is a one-line composition` });
  }
  const count = (s: string): number => results.filter(r => r.status === s).length;
  const killed = count("killed"), survived = count("survived"), rejected = count("rejected");
  const ratio = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 1000 : null);
  return { generated: results.length, rejected, killed, survived, score: ratio(killed, killed + survived), scoreWithTypes: ratio(killed + rejected, results.length), results, skipped, testKills, diagnostics };
}
