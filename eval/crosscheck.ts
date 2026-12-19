// bun eval/crosscheck.ts <task> <candidate.kiln> [--seeds N]: play eval/models/<task>.ts (a TypeScript model
// written from the spec) and the candidate on the same random scripts, through `kiln grade` (a temporary suite
// with one scenario per seed that checks every key the model reports on every tick). Prints the first mismatches.
// Use it to check that a reference, or an alternative design, implements the spec, not just the held-out suite.
// Scripts: the model's randomScript, and (odd seeds) its mineScript if it has one (purposeful play).
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grade } from "../kiln/src/grade";
import { rng } from "../kiln/runner/cubes";
import { expectOf } from "./models/build";

const [task, file] = process.argv.slice(2), si = process.argv.indexOf("--seeds"), seeds = si < 0 ? 5 : +process.argv[si + 1];
if (!task || !file) { console.error("usage: bun eval/crosscheck.ts <task> <candidate.kiln> [--seeds N]"); process.exit(2); }
const M = await import(`./models/${task}.ts`);
const suite = mkdtempSync(join(tmpdir(), "kiln-xcheck-"));
try {
  const { modules: _m, ...cfg } = JSON.parse(readFileSync(join(import.meta.dir, "heldout", task, "suite.json"), "utf8"));
  writeFileSync(join(suite, "suite.json"), JSON.stringify({ ...cfg, critic: { seeds: 1, ticks: 10 } }));
  let checks = 0;
  for (let seed = 1; seed <= seeds; seed++) {
    const r = rng(seed * 7919);
    for (let k = 0; k < 20; k++) r(); // xorshift from a small seed starts with small numbers
    const script = (seed % 2 && M.mineScript ? M.mineScript : M.randomScript)(r), s = M.reset(), expect: object[] = [];
    let t = 0;
    for (const seg of script) for (let k = 0; k < seg.ticks; k++) {
      M.step(s, M.tickInput(seg.input ?? {}, k));
      t++;
      for (const [key, value] of Object.entries(M.columns(s) as Record<string, unknown>)) expect.push({ label: `t${t}-${key}`, at: t, ...expectOf(key, value) });
    }
    checks += expect.length;
    writeFileSync(join(suite, `seed${seed}.scenario.json`), JSON.stringify({ script, expect }));
  }
  const s = await grade(file, suite), bad = s.checks.filter(c => c.group === "heldout" && c.status === "fail");
  const first = new Map<string, unknown>();
  for (const c of bad) { const seed = c.id.split("/")[1]; if (!first.has(seed)) first.set(seed, { id: c.id, detail: c.detail }); }
  console.log(JSON.stringify({ candidate: s.candidate, compile: s.groups.compile, heldout: s.groups.heldout, checks, firstFailures: [...first.values()] }));
  process.exit(bad.length || !s.groups.compile.passed ? 1 : 0);
} finally { rmSync(suite, { recursive: true, force: true }); }
