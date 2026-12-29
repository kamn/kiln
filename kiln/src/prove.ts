// kiln prove <file.kiln>: what can be shown about a program without running its tests.
//   --words (src/vc.ts over src/smt.ts, Z3): requires/ensures and array bounds of every word: proved, counterexample, unknown
//   --explore (src/explore.ts): invariants checked in every state reachable from reset, up to a depth; soft-locks
//   --induct (src/vc.ts): is each invariant inductive (kept by every tick from any state where it holds)? A
//     counterexample to induction is triaged with the explorer: is that state reachable?
// Default: all three.
// --strict requires complete, trusted results for the selected modes and their dependencies.
// One JSON object per line: each finding, then a summary. Exit 1 when something fails.
import { writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { compile } from "./compile";
import { program } from "./modules";
import { game } from "./scenario";
import { explore, exploreLimits, type ExploreOpts, type ExploreResult } from "./explore";
import { proveWords, proveInductive, elidable, PROOF_LIMITS, type WordProof, type Obligation } from "./vc";
import { strictResult } from "./proof-strict";

export type ProveOpts = ExploreOpts & { save?: boolean; modes?: Mode[]; words?: string[] };
type Line = Record<string, unknown>;

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "");

// the findings of an exploration as output lines; saved: where --save wrote each scenario
export function exploreLines(file: string, r: ExploreResult, save = false): Line[] {
  const stem = basename(file).replace(/\.kiln$/, ""), lines: Line[] = [];
  const saved = (name: string, sc: unknown) => {
    if (!save) return {};
    const to = join(dirname(resolve(file)), `${stem}.${slug(name)}.scenario.json`);
    writeFileSync(to, JSON.stringify(sc, null, 2) + "\n");
    return { saved: to };
  };
  const bound = r.complete ? "every reachable state" : `depth ${r.depth}`;
  for (const v of r.invariants)
    lines.push(v.status === "holds"
      ? { invariant: v.name, status: "holds", up_to: bound, complete: r.complete, states: v.checked }
      : { invariant: v.name, status: "fails", error: "K214 invariant-failed", depth: v.depth, ticks: v.ticks, scenario: v.scenario, ...saved(`prove-${v.name}`, v.scenario),
          fix: `the scenario is a shortest input script from reset to a state where ${v.name} is false; replay it (save it as ${stem}.<name>.scenario.json; kiln test runs it), find the tick that breaks it, fix the code` });
  for (const f of r.faults)
    lines.push({ status: "fails", ...(f.fault as object), depth: f.depth, ticks: f.ticks, scenario: f.scenario, ...saved(`prove-${(f.fault as any)?.error?.split(" ")[0] ?? "trap"}`, f.scenario),
      fix: "a trap is reachable from reset with this input script; replay the scenario and fix the code (or the contract) it names" });
  for (const s of r.softlocks)
    lines.push({ status: "warning", error: "K215 soft-lock", certain: s.certain, depth: s.depth, ticks: s.ticks, scenario: s.scenario, ...saved("prove-soft-lock", s.scenario),
      fix: s.certain ? "from this state no input of the alphabet changes anything, ever: add a way out (restart, a button that stays enabled)"
        : `from this state no input changed anything for ${r.depth > 0 ? "the next steps looked at" : "a while"}; if that is a timer (a cutscene, a countdown) ignore it, else add a way out` });
  lines.push({ explored: true, states: r.states, expanded: r.expanded, depth: r.depth, hold: r.hold, alphabet: r.alphabet, complete: r.complete, truncated: r.truncated, ms: r.ms });
  return lines;
}

// the word obligations as output lines: proved ones folded into one line per word
// K-codes of the obligations a program states to be proved (src/spec.ts)
const CODE = (o: Obligation) => o.refine ? "K220 refinement-refuted" : o.kind === "invariant" ? "K222 loop-invariant-refuted" : o.kind === "decreases" ? "K223 no-termination"
  : o.spec ? "K221 assertion-refuted" : "K216 contract-refuted";
const HINT: Record<string, string> = {
  K220: "a value of a refined type that is not in it: guard it (or add requires to the word, so callers prove it), or fix the refinement",
  K221: "fix the word, or give the proof more structure: an assert of an intermediate fact, a case split (if/match) in the lemma, a lemma call for the step SMT can't see",
  K222: "the loop invariant is false on entry, or not kept by one iteration: fix it, or strengthen it with what the loop keeps true about the values it changes (bounds of the index and the accumulator)",
  K223: "give the recursion (or the while loop) an i32 measure that is >= 0 and smaller each time: decreases [ n ]",
  K224: "kiln prove could not decide it: split it with asserts, add a lemma or a loop invariant, narrow the inputs with requires; f32: assert a range first",
};

// the word obligations as output lines: proved ones folded into one line per word
export function wordLines(words: WordProof[]): Line[] {
  const lines: Line[] = [];
  for (const w of words) {
    const proved = w.obligations.filter(o => o.status === "proved").map(o => o.check);
    if (proved.length) lines.push({ word: w.word, status: "proved", checks: proved });
    for (const o of w.obligations) {
      if (o.status === "proved") continue;
      const { word, check, status, why, inputs, prop, fault } = o, code = CODE(o);
      if (status === "counterexample") lines.push({ word, check, status, error: code, inputs, ...(prop && { prop, fault }),
        fix: code === "K216 contract-refuted" ? `these inputs break it: fix ${word} (or the contract), then add the prop to the file so it stays fixed` : `${HINT[code.slice(0, 4)]}${prop ? "; the prop replays it" : ""}` });
      else lines.push({ word, check, status, ...(o.spec && { error: "K224 not-proved" }), why, ...(inputs && { witness: inputs }), ...(o.spec && { fix: o.kind === "invariant" || o.kind === "decreases" ? HINT[CODE(o).slice(0, 4)] : HINT.K224 }) });
    }
    for (const a of w.assumes ?? []) lines.push({ word: w.word, status: "warning", error: "K225 assume-used", check: a, fix: "an assume is trusted, not proved: every proof that uses it depends on it. Prove it (assert, lemma) and remove the assume" });
    if (!w.complete && w.why) lines.push({ word: w.word, status: "unknown", why: w.why });
  }
  return lines;
}

export type Mode = "words" | "explore" | "induct";

export async function prove(file: string, o: ProveOpts = {}): Promise<{ lines: Line[]; failed: boolean }> {
  if (!o.strict) return runProof(file, o);
  const incomplete = { summary: true, strict: true, failed: true, incomplete: true };
  try {
    const r = await runProof(file, o);
    // Compilation errors precede the proof pass and its normal summary.
    if (r.failed && r.lines[0]?.error !== "usage" && !r.lines.at(-1)?.summary) r.lines.push(incomplete);
    return r;
  } catch (err) {
    // In particular, a trap during reset or evaluating the base case must
    // fail the CLI and MCP request with a machine-readable finding.
    const trap = err instanceof WebAssembly.RuntimeError;
    return { failed: true, lines: [
      { file, error: "K227 incomplete-proof", status: trap ? "fails" : "unknown", why: String(err),
        fix: trap ? "Check reset and invariant evaluation for a runtime trap" : "Resolve the reported error and rerun the proof" },
      incomplete,
    ] };
  }
}

async function runProof(file: string, o: ProveOpts): Promise<{ lines: Line[]; failed: boolean }> {
  const src = await Bun.file(file).text(), dir = dirname(resolve(file)), modes = o.modes ?? ["words", "explore", "induct"];
  const c = compile(src, { dir, contracts: true });
  if (c.errors.length) return { lines: c.errors.map(e => ({ file, ...e })), failed: true };
  if (o.strict) {
    const invalid = (fix: string) => ({ lines: [{ error: "usage", fix }], failed: true });
    if (!modes.length || modes.some(m => !["words", "explore", "induct"].includes(m)) ||
        (o.words && (!modes.includes("words") || !o.words.length || o.words.some(n => !n.trim()))))
      return invalid("Select at least one proof mode. --word needs --words and a nonempty list of word names");
    for (const [k, n] of Object.entries({ depth: o.depth, states: o.states, ms: o.ms, entities: o.entities, hold: o.hold })) {
      const min = k === "states" || k === "hold" ? 1 : 0;
      if (n !== undefined && (!Number.isSafeInteger(n) || n < min)) return invalid(`--${k} needs an integer of at least ${min}`);
    }
    if (o.entities !== undefined && o.entities > c.memory!.max) return invalid(`--entities exceeds MAX-ENTITIES ${c.memory!.max}`);
    if (o.ignore?.length && modes.includes("explore")) return invalid("Strict exploration needs the full state. Remove --ignore");
  }
  const g = game(src, dir, c), explored = modes.includes("explore") ? await explore(g, o) : undefined;
  const induction = modes.includes("induct") && c.memory ? await proveInductive(src, dir, o.strict ? o : { entities: o.entities }) : undefined;
  // A model only lists a subset of memory and can even be empty. Matching
  // that subset is not a replay. Strict triage looks for a real violation
  // and shares one search across all failed induction steps.
  const triage = o.strict && induction?.some(r => r.status === "not-inductive");
  const base = explored ?? (triage ? await explore(g, o)
    : induction?.some(r => r.status === "inductive") ? await explore(g, { ...o, depth: 0 }) : undefined);
  const established = (name: string) => {
    const v = base?.invariants.find(v => v.name === name);
    return v?.status === "holds" || (v?.depth ?? 0) > 0;
  };
  const lines: Line[] = [];
  let words: WordProof[] = [];
  if (modes.includes("words")) {
    // A checked refinement can be used at word entry only after both
    // halves of induction pass. Standalone strict proofs start without it.
    const verifiedWorld = induction?.every(r => !r.invariant.startsWith("refine-") ||
      (r.status === "inductive" && base?.invariants.some(v => v.name === r.invariant && v.status === "holds")));
    const r = await proveWords(src, dir, { words: o.words, strict: o.strict, verifiedWorld });
    if (o.strict && r.c.errors.length) return { lines: r.c.errors.map(e => ({ file, ...e })), failed: true };
    words = r.words;
    lines.push(...wordLines(words));
  }
  if (explored) lines.push(...exploreLines(file, explored, o.save).slice(0, -1));
  for (const r of induction ?? []) {
    const line: Line = { invariant: r.invariant, induction: r.status, ...(r.why && { why: r.why }), ...(r.cti && { cti: r.cti }) };
    const failing = (o.strict ? base : explored)?.invariants.find(v => v.name === r.invariant && v.status === "fails");
    if (r.status === "inductive") { // with the base case (after reset), it holds in every reachable state
      if (o.strict && failing) Object.assign(line, { error: "K214 invariant-failed", status: "fails", why: "a reachable state violates this invariant", scenario: failing.scenario });
      else Object.assign(line, established(r.invariant) ? { holds: "every reachable state", by: "reset establishes it and every tick keeps it" }
        : { error: "K214 invariant-failed", status: "fails", why: "false right after reset", scenario: base?.invariants.find(v => v.name === r.invariant)?.scenario });
    }
    if (r.status === "not-inductive" && failing) // the explorer already broke it: its last step is a reachable counterexample to induction
      Object.assign(line, { error: "K217 not-inductive", reachable: true, scenario: failing.scenario, fix: "Replay the scenario and correct the code that violates the invariant" });
    else if (r.status === "not-inductive" && o.strict && base)
      Object.assign(line, { error: "K217 not-inductive", reachable: false, up_to: base.complete ? "every reachable state in the input alphabet" : `depth ${base.depth}`,
        fix: "No explored state violated the invariant. Strengthen the invariant to rule out the counterexample to induction" });
    else if (r.status === "not-inductive" && r.cti) { // triage: can the game get into that state?
      const cti = r.cti, p = await explore(g, { ...o, match: p => Object.entries(cti).every(([k, v]) => {
        const col = /^(.*)\[(\d+)\]$/.exec(k);
        return col ? p.column(col[1])(+col[2]) === v : p.resource(k) === v;
      }) });
      Object.assign(line, p.matched ? { error: "K217 not-inductive", reachable: true, scenario: p.matched.scenario, fix: "the game reaches this state, so the next tick can break the invariant: replay the scenario one tick further" }
        : { error: "K217 not-inductive", reachable: false, up_to: p.complete ? "every reachable state" : `depth ${p.depth}`,
            fix: `no explored state looks like the cti; the invariant may still hold (the explorer checks it), but induction needs it stronger: add what rules the cti out (e.g. a bound on ${Object.keys(cti).slice(0, 2).join(", ")}) to the invariant or as another one` });
    }
    lines.push(line);
  }
  const n = (s: string) => words.flatMap(w => w.obligations).filter(x => x.status === s).length;
  const summary: Line = { summary: true, ...(modes.includes("words") && { obligations: { proved: n("proved"), counterexample: n("counterexample"), unknown: n("unknown") } }),
    ...(explored && { explored: { states: explored.states, depth: explored.depth, complete: explored.complete, truncated: explored.truncated, hold: explored.hold, alphabet: explored.alphabet, ms: explored.ms } }) };
  const spec = words.flatMap(w => w.obligations).filter(x => x.spec);
  if (spec.length) summary.spec = { proved: spec.filter(x => x.status === "proved").length, not_proved: spec.filter(x => x.status !== "proved").length };
  if (o.strict) {
    summary.modes = modes;
    if (explored || induction) summary.entities = o.entities ?? Math.min(100, g.meta.max);
    summary.limits = {
      ...(modes.includes("words") && { words: PROOF_LIMITS.words }),
      ...(induction && { induct: PROOF_LIMITS.induct }),
      ...(explored && { explore: exploreLimits(o) }),
      ...((induction || modes.includes("words")) && { solverMemoryMB: PROOF_LIMITS.solverMemoryMB }),
    };
  }
  const failed = o.strict ? strictResult(lines, summary, { words, selected: o.words, explored, induction, world: explored || induction ? program(src, dir) : undefined })
    : lines.some(l => l.status === "fails" || l.status === "counterexample") || spec.some(x => x.status !== "proved");
  lines.push(summary);
  return { lines, failed };
}

// the K204 sites a build may leave unchecked (kiln build --elide-proved)
export async function provedSites(src: string, dir: string) {
  // Elision needs the same dependency and assumption checks as strict
  // proofs. It still decides each site independently.
  const r = await proveWords(src, dir, { replay: false, strict: true });
  return r.c.errors.length ? new Set<string>() : elidable(r.words, r.c, src, dir);
}

// kiln prove <file.kiln> [--strict] [--words] [--explore] [--induct] (default: all three) [--word a,b] [--depth D] [--states N] [--ms T]
//   [--hold K] [--entities N] [--ignore Store.time,...] [--save]
export async function main(args: string[]) {
  const file = args.find(a => a.endsWith(".kiln")), flag = (f: string) => { const k = args.indexOf(f); return k < 0 ? undefined : args[k + 1]; };
  const num = (f: string) => flag(f) === undefined ? undefined : Number(flag(f));
  const strict = args.includes("--strict");
  const usage = (fix: string) => { console.log(JSON.stringify({ error: "usage", fix })); return 2; };
  if (!file) return usage("kiln prove <file.kiln> [--strict] [--words] [--explore] [--induct] [--word a,b] [--depth D] [--states N] [--ms T] [--hold K] [--entities N] [--ignore Res.field,Col.x] [--save]");
  if (strict) {
    const seen = new Set<string>();
    for (let i = 0; i < args.length; i++) {
      const key = args[i];
      if (seen.has(key)) return usage(`Duplicate argument ${key}`);
      seen.add(key);
      if (key === file || ["--strict", "--words", "--explore", "--induct", "--save"].includes(key)) continue;
      if (!["--word", "--depth", "--states", "--ms", "--hold", "--entities", "--ignore"].includes(key)) return usage(`Unknown argument ${key}`);
      const value = args[++i];
      if (!value || value === file || value.startsWith("--")) return usage(`Missing value for ${key}`);
    }
  }
  const modes = (["words", "explore", "induct"] as Mode[]).filter(m => args.includes(`--${m}`));
  const r = await prove(file, { strict, modes: modes.length ? modes : undefined, words: flag("--word")?.split(",").map(w => w.trim()), depth: num("--depth"), states: num("--states"), ms: num("--ms"), hold: num("--hold"),
    entities: num("--entities"), ignore: flag("--ignore")?.split(","), save: args.includes("--save") });
  for (const l of r.lines) console.log(JSON.stringify(l));
  return r.lines[0]?.error === "usage" ? 2 : r.failed ? 1 : 0;
}

