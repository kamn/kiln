// bun eval/score.ts <runs-dir> [--compiler <frozen-dir>] [--set v4|v5|all] [--tasks a,b]: grade every
// <runs-dir>/<task>-<i>/solution.kiln (with the files it imports) on eval/heldout/<task>, read <task>-<i>/attempts.jsonl
// (written by eval/kiln-logged.sh), print a table per run and per task, then one JSON object. The JSON is also
// written to <runs-dir>/scores.json.
// Grades with the frozen compiler (--compiler, else $KILN_FROZEN: a dir made by eval/freeze-compiler.sh), the
// same copy the solvers' wrapper ran. Without one it uses this checkout's kiln/src and says so in "compiler".
// --set / --tasks pick which task dirs to grade (default: every <task>-<i> with a held-out suite).
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { SETS } from "./tasks";

const HELDOUT = join(import.meta.dir, "heldout");
// contracts the spec requires (the held-out suite can't see them): task -> word -> clause kind
const CONTRACTS: Record<string, Record<string, "requires" | "ensures">> = {
  swarm: { "clamp-arena": "ensures", "steer-to": "requires" },
};

type Attempt = { ts: string; cmd: string; file: string; exit: number; codes: string[]; passed: number | null; failed: number | null };

const args = process.argv.slice(2), opt = (f: string) => { const k = args.indexOf(f); return k < 0 ? undefined : args[k + 1]; };
const runs = args.find((a, k) => !a.startsWith("--") && !args[k - 1]?.startsWith("--"));
if (!runs || !existsSync(runs)) { console.error("usage: bun eval/score.ts <runs-dir> [--compiler <frozen-dir>] [--set v4|v5|all] [--tasks a,b]   (with <task>-<i>/solution.kiln and attempts.jsonl)"); process.exit(2); }
const only = opt("--tasks")?.split(",") ?? (opt("--set") ? SETS[opt("--set")!] : undefined);
if (opt("--set") && !only) { console.error(`unknown set ${opt("--set")}; sets: ${Object.keys(SETS).join(" ")}`); process.exit(2); }
const frozen = opt("--compiler") ?? process.env.KILN_FROZEN;
if (frozen && !existsSync(join(frozen, "FROZEN.json"))) { console.error(`${frozen} is not a frozen compiler (no FROZEN.json); make one with eval/freeze-compiler.sh`); process.exit(2); }
const src = frozen ? join(resolve(frozen), "kiln/src") : join(import.meta.dir, "../kiln/src");
const { grade } = await import(join(src, "grade.ts")) as typeof import("../kiln/src/grade");
const { parse } = await import(join(src, "parse.ts")) as typeof import("../kiln/src/parse");
const { imports, isStd } = await import(join(src, "modules.ts")) as typeof import("../kiln/src/modules");
const compiler = frozen
  ? { frozen: true, path: resolve(frozen), ...JSON.parse(readFileSync(join(frozen, "FROZEN.json"), "utf8")) }
  : { frozen: false, path: src, commit: Bun.spawnSync(["git", "-C", import.meta.dir, "rev-parse", "HEAD"]).stdout.toString().trim(), note: "graded with the live checkout, not a frozen copy" };
if (!frozen) console.error(`warning: no --compiler/KILN_FROZEN; grading with the live compiler at ${src}`);

// a compiling check/test: `check` exit 0, or a `test` whose output had no compile error (K111 is a warning)
const clean = (a: Attempt) => (a.cmd === "check" && a.exit === 0) || (a.cmd === "test" && !a.codes.some(c => c.startsWith("K1") && c !== "K111"));
const secs = (a: Attempt, b: Attempt) => Math.round((Date.parse(b.ts) - Date.parse(a.ts)) / 1000);
// the solution's own files: the entry and every non-std module it imports (missing imports are skipped)
function size(sol: string) {
  let files = [sol];
  try { files = [resolve(sol), ...imports(sol).filter(f => !isStd(f))]; } catch { /* doesn't parse: the entry alone */ }
  const texts = files.filter(existsSync).map(f => readFileSync(f, "utf8"));
  return { files: texts.length, lines: texts.reduce((a, t) => a + t.split("\n").filter(l => l.trim() && !l.trim().startsWith("#")).length, 0), bytes: texts.reduce((a, t) => a + t.length, 0),
    tests: texts.reduce((a, t) => a + (t.match(/^\s*test\s/gm)?.length ?? 0), 0), modules: files.slice(1).map(f => relative(join(sol, ".."), f)) };
}

const rows = [];
for (const dir of readdirSync(runs).sort()) {
  const m = dir.match(/^(.+)-(\d+)$/);
  if (!m || !existsSync(join(HELDOUT, m[1])) || !statSync(join(runs, dir)).isDirectory() || (only && !only.includes(m[1]))) continue;
  const task = m[1], sol = join(runs, dir, "solution.kiln"), log = join(runs, dir, "attempts.jsonl");
  const attempts: Attempt[] = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)) : [];
  const checks = attempts.filter(a => a.cmd === "check" || a.cmd === "test");
  const firstClean = checks.findIndex(clean);
  const histogram: Record<string, number> = {};
  for (const c of attempts.flatMap(a => a.codes)) histogram[c] = (histogram[c] ?? 0) + 1;
  const base = { run: dir, task, invocations: attempts.length, checksBeforeClean: firstClean < 0 ? null : firstClean,
    secondsToClean: firstClean < 0 || !attempts.length ? null : secs(attempts[0], checks[firstClean]),
    seconds: attempts.length ? secs(attempts[0], attempts.at(-1)!) : null, errorCodes: histogram };
  if (!existsSync(sol)) { rows.push({ ...base, verdict: "missing", score: 0, heldout: "0/0", heldoutPassed: 0, heldoutTotal: 0, compiles: false, contracts: null, size: null, failed: [] as string[] }); continue; }
  const s = await grade(sol, join(HELDOUT, task));
  const want = CONTRACTS[task], words = s.groups.compile.passed ? parse(readFileSync(sol, "utf8")).words : [];
  const contracts = want ? Object.fromEntries(Object.entries(want).map(([w, k]) => [`${w}:${k}`, !!words.find(x => x.name === w)?.contracts?.some(c => c.kind === k)])) : null;
  rows.push({ ...base, verdict: s.verdict, score: s.score, heldout: `${s.groups.heldout.passed}/${s.groups.heldout.total}`, heldoutPassed: s.groups.heldout.passed, heldoutTotal: s.groups.heldout.total,
    compiles: s.groups.compile.passed === 1, contracts, size: size(sol), failed: s.failed });
}

const r1 = (x: number) => Math.round(x * 10) / 10, mean = (xs: number[]) => xs.length ? r1(xs.reduce((a, b) => a + b, 0) / xs.length) : null;
const tasks = [...new Set(rows.map(r => r.task))].map(task => {
  const rs = rows.filter(r => r.task === task), errs: Record<string, number> = {};
  for (const r of rs) for (const [k, v] of Object.entries(r.errorCodes)) errs[k] = (errs[k] ?? 0) + v;
  const passes = rs.filter(r => r.verdict === "pass").length;
  return { task, runs: rs.length, passes, passRate: r1(passes / rs.length * 100), meanScore: mean(rs.map(r => r.score)), minScore: Math.min(...rs.map(r => r.score)),
    meanHeldout: mean(rs.map(r => r.heldoutTotal ? r.heldoutPassed / r.heldoutTotal * 100 : 0)), meanCalls: mean(rs.map(r => r.invocations)),
    meanSecondsToClean: mean(rs.flatMap(r => r.secondsToClean ?? [])), meanLines: mean(rs.flatMap(r => r.size?.lines ?? [])), errorCodes: errs };
});
const all = rows.length ? { runs: rows.length, passes: rows.filter(r => r.verdict === "pass").length, meanScore: mean(rows.map(r => r.score)), minScore: Math.min(...rows.map(r => r.score)) } : null;

const pad = (s: unknown, n: number) => String(s).padEnd(n);
console.log([pad("run", 14), pad("verdict", 8), pad("score", 6), pad("heldout", 8), pad("calls", 6), pad("to-clean", 9), pad("secs", 6), pad("lines", 6), pad("contracts", 10), "errors / failed"].join(" "));
for (const r of rows) {
  const ct = r.contracts ? Object.values(r.contracts).filter(Boolean).length + "/" + Object.keys(r.contracts).length : "-";
  const errs = Object.entries(r.errorCodes).map(([k, v]) => `${k}x${v}`).join(" ") || "-";
  console.log([pad(r.run, 14), pad(r.verdict, 8), pad(r.score, 6), pad(r.heldout, 8), pad(r.invocations, 6), pad(r.checksBeforeClean ?? "never", 9), pad(r.secondsToClean ?? "-", 6), pad(r.size?.lines ?? "-", 6), pad(ct, 10), errs, "|",
    r.compiles ? r.failed.join(", ") || "-" : r.verdict === "missing" ? "no solution.kiln" : "does not compile"].join(" "));
}
console.log();
console.log([pad("task", 12), pad("runs", 5), pad("pass", 6), pad("mean", 6), pad("min", 6), pad("heldout%", 9), pad("calls", 6), pad("secs", 6), "lines"].join(" "));
for (const t of tasks) console.log([pad(t.task, 12), pad(t.runs, 5), pad(`${t.passes}/${t.runs}`, 6), pad(t.meanScore, 6), pad(t.minScore, 6), pad(t.meanHeldout, 9), pad(t.meanCalls, 6), pad(t.meanSecondsToClean ?? "-", 6), t.meanLines ?? "-"].join(" "));
const out = { compiler, all, tasks, runs: rows };
console.log(JSON.stringify(out));
writeFileSync(join(runs, "scores.json"), JSON.stringify(out, null, 2) + "\n");
