// The normal command is exploratory. In strict mode every selected claim
// needs a result, and a caller cannot earn credit from an unverified callee.
import type { WordProof, Induction } from "./vc";
import type { ExploreResult } from "./explore";
import type { Program } from "./parse";
import { uncheckedRefinements } from "./spec";

type Line = Record<string, unknown>;
type Scope = {
  words: WordProof[]; selected?: string[]; explored?: ExploreResult; induction?: Induction[]; world?: Program;
};

export function strictResult(lines: Line[], summary: Line, { words, selected, explored, induction, world }: Scope) {
  const issue = (why: string, fix: string, extra: Line = {}) =>
    lines.push({ status: "unknown", error: "K227 incomplete-proof", why, fix, ...extra });
  const byName = new Map(words.map(w => [w.word, w]));
  const skipped = words.filter(w => !w.complete).map(w => w.word);
  const withoutChecks = words.filter(w => w.complete && !w.obligations.length).map(w => w.word);
  const assumptions = words.reduce((n, w) => n + (w.assumes?.length ?? 0), 0);
  const invalid = new Set(words.filter(w => !w.complete || w.assumes?.length || w.obligations.some(o => o.status !== "proved")).map(w => w.word));
  // A pattern lemma may itself use a different lemma. Propagate failures
  // across those edges as well as through ordinary calls, including cycles.
  for (let changed = true; changed;) {
    changed = false;
    for (const w of words) if (!invalid.has(w.word) && w.dependencies?.some(d => invalid.has(d))) {
      invalid.add(w.word);
      changed = true;
    }
  }
  const conditional = new Set<string>();
  for (const line of lines) {
    const w = typeof line.word === "string" ? byName.get(line.word) : undefined;
    if (w?.file) line.file = w.file;
    if (w && line.status === "proved") {
      if (w.requires?.length) line.requires = w.requires;
      if (w.dependencies?.length) line.dependencies = w.dependencies;
      const dependencies = w.dependencies?.filter(d => invalid.has(d)) ?? [];
      if (invalid.has(w.word)) {
        conditional.add(w.word);
        Object.assign(line, { status: "conditional", error: "K227 incomplete-proof", dependencies,
          why: dependencies.length ? "a dependency is unverified" : w.assumes?.length ? "the proof trusts an assumption" : "other checks on the same word are unresolved",
          fix: "Resolve the failed or incomplete checks and remove any assumptions before relying on this proof" });
      }
    }
    if (line.error === "K225 assume-used") line.status = "fails";
    if (line.induction === "not-inductive") {
      line.error ??= "K217 not-inductive";
      line.fix ??= "Strengthen the invariant or correct the transition that breaks it";
    }
    if (line.status === "unknown" || line.induction === "unknown") {
      line.error ??= "K224 not-proved";
      line.fix ??= w && !w.complete ? "Check the word name and signature, or split the word into smaller checks"
        : "Supply a stronger contract or a smaller proof that the solver can finish";
    }
  }
  for (const word of new Set(selected)) if (withoutChecks.includes(word))
    issue("the selected word has no proof obligations", "Add an ensures or assert clause, or select a word with checks", { word });
  if (world) {
    const check = (name: string, type: string) => {
      for (const [path, refine] of uncheckedRefinements(world, type))
        issue("no invariant is generated for this array element or enum payload",
          "Add an explicit invariant over the active elements or variants. Automatic coverage of this field is unavailable", { field: name + path, refine });
    };
    for (const r of world.resources) for (const f of r.fields) check(r.scalar ? r.name : `${r.name}.${f.name}`, f.type);
    for (const c of world.components) check(c.name, c.name);
  }
  if (explored && !explored.complete) {
    const limit = explored.truncated ?? "depth";
    issue(`exploration stopped at the ${limit} limit`, `Increase --${limit} or select --words --induct if you only need contracts and induction`, { limit });
  }

  const obs = words.flatMap(w => w.obligations);
  const invariants = new Set([...(explored?.invariants.map(v => v.name) ?? []), ...(induction?.map(v => v.invariant) ?? [])]);
  if (!obs.length && !invariants.size && !lines.some(l => l.error && l.status !== "warning"))
    issue("no proof obligations or invariants were checked", "Add a contract, assertion or invariant, or select a mode with a claim to prove");

  const blocked = obs.filter(o => o.status === "proved" && conditional.has(o.word));
  if (summary.obligations) {
    const totals = summary.obligations as Record<string, number>;
    totals.proved -= blocked.length;
    totals.conditional = blocked.length;
  }
  if (summary.spec) {
    const spec = summary.spec as Record<string, number>, n = blocked.filter(o => o.spec).length;
    spec.proved -= n;
    spec.not_proved += n;
  }
  const failed = invalid.size > 0 || lines.some(l => l.status === "fails" || l.status === "counterexample" || l.status === "conditional" ||
    l.status === "unknown" || l.induction === "unknown" || l.induction === "not-inductive");
  Object.assign(summary, { strict: true, failed, coverage: {
    words: words.length, skipped, withoutChecks, assumptions, invariants: invariants.size,
    ...(induction && { induction: {
      inductive: induction.filter(r => r.status === "inductive").length,
      notInductive: induction.filter(r => r.status === "not-inductive").length,
      unknown: induction.filter(r => r.status === "unknown").length,
    } }),
  } });
  return failed;
}
