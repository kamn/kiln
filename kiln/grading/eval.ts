// Grade a set of candidate solutions and print a comparison table.
//
//   bun grading/eval.ts <candidate.kiln | dir>... --suite grading/<game> [--base <original.kiln>] [--json]
//
// Each dir contributes its *.kiln files (sorted). With --base, each candidate is also run through the
// weakening guard against that original, so a candidate that went green by editing a test shows up even
// when its grade passes. --json prints one JSON object per candidate instead of the table.
// Exit code: 0 if every candidate passed grade (and the guard, with --base), else 1.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { grade } from "../src/grade";
import { guard } from "../src/guard";

const args = Bun.argv.slice(2);
const opt = (k: string) => { const i = args.indexOf(k); if (i < 0) return undefined; const v = args[i + 1]; args.splice(i, 2); return v; };
const suite = opt("--suite"), base = opt("--base"), json = args.includes("--json");
const paths = args.filter(a => a !== "--json");
if (!suite || !paths.length) { console.log(JSON.stringify({ error: "usage", fix: "bun grading/eval.ts <candidate.kiln | dir>... --suite grading/<game> [--base original.kiln] [--json]" })); process.exit(2); }

const candidates = paths.flatMap(p => statSync(p).isDirectory() ? readdirSync(p).filter(f => f.endsWith(".kiln")).sort().map(f => join(p, f)) : [p]);
const old = base ? readFileSync(base, "utf8") : undefined;
const rows = [];
for (const c of candidates) {
  const s = await grade(c, suite);
  const g = old === undefined ? undefined : guard(old, readFileSync(c, "utf8"));
  rows.push({ path: c, verdict: s.verdict, score: s.score, groups: s.groups, failed: s.failed, ...(g && { guard: g.ok ? "ok" : "refused", guardReasons: g.reasons.map(r => `${r.kind} ${r.item}`) }) });
}

if (json) for (const r of rows) console.log(JSON.stringify(r));
else {
  const frac = (x: { passed: number; total: number }) => `${x.passed}/${x.total}`;
  const table = [["candidate", "verdict", "score", "held-out", "own", "critic", ...(old ? ["guard"] : []), "failed / refused"],
    ...rows.map(r => [r.path, r.verdict, String(r.score), frac(r.groups.heldout), frac(r.groups.own), frac(r.groups.critic), ...(old ? [r.guard!] : []),
      [...r.failed, ...(r.guardReasons ?? [])].join(", ") || "-"])];
  const w = table[0].map((_, k) => Math.max(...table.map(row => k === table[0].length - 1 ? 0 : row[k].length)));
  for (const row of table) console.log(row.map((x, k) => k === row.length - 1 ? x : x.padEnd(w[k])).join("  "));
}
process.exit(rows.every(r => r.verdict === "pass" && (r.guard ?? "ok") === "ok") ? 0 : 1);
