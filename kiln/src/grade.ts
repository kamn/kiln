// kiln grade <game.kiln> --suite grading/<game>: grade a candidate against a held-out suite it never saw.
//
// The candidate's source (that one file, nothing else from its tree) is copied into a fresh temp
// directory and compiled there. Then, all with this checkout's compiler and runner:
//   heldout  every test in <suite>/*.tests.kiln, compiled together with the candidate (its own tests
//            stripped, so names can't collide), and every expectation in <suite>/*.scenario.json
//   own      the candidate's own test blocks
//   critic   seeded random input on every action, each seed run twice: non-finite f32 columns,
//            columns frozen for `window` ticks while input changes, nondeterminism (snapshot hash)
// The scorecard is one JSON object; it holds no paths, times or temp names, so it is deterministic.
// Formats: grading/README.md.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { compile, type KilnError } from "./compile";
import { parse } from "./parse";
import { imports, isStd } from "./modules";
import { collectTests, runTests, skippedModules } from "./tests";
import { blocks, stripTests } from "./guard";
import { critic, type CriticCfg } from "./critic";
import { game, labelOf, runScenario, runScenarios, scenarioFiles, type Run, type Scenario } from "./scenario";
export { runScenario, type Cond, type Expect, type Segment, type Run, type Scenario } from "./scenario"; // moved to src/scenario.ts

// modules: entry-relative module paths the candidate must import, each with at least that many test blocks, all
// passing when run as `kiln test <entry> --all` does (one held-out check per module)
export type SuiteConfig = Run & { critic?: CriticCfg; pass?: { heldout?: number }; modules?: Record<string, number> };
export type Check = { id: string; group: "compile" | "heldout" | "own" | "critic"; status: "pass" | "fail"; detail?: unknown };

// ---------------------------------------------------------------- the grade

const read = (p: string) => readFileSync(p, "utf8");
const files = (dir: string, ext: string) => readdirSync(dir).filter(f => f.endsWith(ext)).sort();
const stem = (f: string, ext: string) => f.slice(0, -ext.length);

export async function grade(candidate: string, suiteDir: string) {
  const name = basename(candidate);
  // the clean copy: the file and its import closure (std modules excluded: they come from this checkout),
  // at the same relative paths in a fresh directory; fonts resolve to this checkout's kiln/fonts
  const files = [resolve(candidate), ...imports(candidate).filter(f => !isStd(f))];
  let root = dirname(files[0]);
  while (files.some(f => relative(root, f).startsWith(".." + sep))) root = dirname(root);
  const tmp = mkdtempSync(join(tmpdir(), "kiln-grade-")), dir = join(tmp, dirname(relative(root, files[0])));
  try {
    for (const f of files) {
      const to = join(tmp, relative(root, f)); mkdirSync(dirname(to), { recursive: true }); writeFileSync(to, read(f));
      let data: string[] = []; // data tables' files are part of the program (src/data.ts): copy them along
      try { data = parse(read(f)).data.flatMap(d => d.src.kind === "literal" ? [] : [d.src.path.text.slice(1, -1)]); } catch { /* compile reports it */ }
      for (const d of data) { const from = join(dirname(f), d), dest = join(dirname(to), d); if (existsSync(from)) { mkdirSync(dirname(dest), { recursive: true }); copyFileSync(from, dest); } }
      for (const sc of scenarioFiles(f)) copyFileSync(sc, join(dirname(to), basename(sc))); // its own scenario files (src/scenario.ts)
    }
    return await gradeIn(dir, name, suiteDir);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

async function gradeIn(dir: string, name: string, suiteDir: string) {
  const src = read(join(dir, name));
  const cfg: SuiteConfig = JSON.parse(read(join(suiteDir, "suite.json")));
  const { critic: criticCfg, pass, modules: _m, ...base } = cfg;
  const checks: Check[] = [];
  const add = (id: string, group: Check["group"], ok: boolean, detail?: unknown) => checks.push({ id, group, status: ok ? "pass" : "fail", ...(detail !== undefined && { detail }) });
  const errLine = (e: KilnError) => ({ error: e.error, word: e.word, at: e.at, fix: e.fix });

  const c = compile(src, { dir });
  add("compile", "compile", !c.errors.length, c.errors.length ? c.errors.map(errLine) : undefined);
  const g = c.errors.length ? undefined : game(src, dir, c);

  // held-out Kiln tests: candidate (own tests stripped) + suite file, compiled as one source
  const stripped = stripTests(src), lines = stripped.split("\n").length;
  for (const f of files(suiteDir, ".tests.kiln")) {
    const t = read(join(suiteDir, f)), names = blocks(t).filter(b => b.kind === "test").map(b => b.name), id = (n: string) => `heldout/${stem(f, ".tests.kiln")}/${n}`;
    const tc = g ? compile(stripped + "\n" + t, { tests: true, dir }) : undefined;
    if (!tc || tc.errors.length) {
      const why = tc ? tc.errors.map(e => ({ ...errLine(e), in: (e.at as any)?.line > lines ? f : name })) : "the candidate does not compile";
      for (const n of names) add(id(n), "heldout", false, why);
      continue;
    }
    for (const r of await runTests(tc)) add(id(r.test), "heldout", r.status === "pass", r.status === "pass" ? undefined : { expected: (r as any).expected, actual: (r as any).actual });
  }

  // held-out scenarios
  for (const f of files(suiteDir, ".scenario.json")) {
    const sc: Scenario = JSON.parse(read(join(suiteDir, f))), id = (l: string) => `heldout/${stem(f, ".scenario.json")}/${l}`;
    if (!g) { sc.expect.forEach((e, i) => add(id(labelOf(e, i)), "heldout", false, "the candidate does not compile")); continue; }
    for (const r of await runScenario(g, sc, base)) add(id(r.label), "heldout", r.ok, r.detail);
  }

  // the candidate's own tests, and those of every module it imports (std excluded), as `kiln test --all` runs them
  const modTests = new Map<string, { total: number; failed: number }>();
  if (g) {
    // modules without tests or props are left out (they may not compile on their own, e.g. a device declared elsewhere)
    const suites = collectTests(join(dir, name), { includeModules: true }), tested = new Set(skippedModules(join(dir, name), suites[0].compiled).map(m => m.module));
    for (const s of suites) {
      if (s.module !== null && !tested.has(s.module)) continue;
      const tag = (t: string) => s.module === null ? `own/${t}` : `own/${s.module}:${t}`;
      if (s.compiled.errors.length) { add(tag("compile"), "own", false, s.compiled.errors.map(errLine)); if (s.module) modTests.set(s.module, { total: 0, failed: 1 }); continue; }
      const rs = await runTests(s.compiled);
      if (s.module) modTests.set(s.module, { total: rs.length, failed: rs.filter(r => r.status !== "pass").length });
      for (const r of rs) add(tag(r.test), "own", r.status === "pass", r.status === "pass" ? undefined : { expected: (r as any).expected, actual: (r as any).actual, ...((r as any).error && { error: (r as any).error }) });
      for (const r of await runScenarios(s.file, { c: s.compiled })) { const { scenario, status, ...why } = r; add(tag(`scenario:${scenario}`), "own", status === "pass", status === "pass" ? undefined : why); }
    }
  }
  // required modules: imported by the candidate, with at least that many tests, all passing
  for (const [m, min] of Object.entries(cfg.modules ?? {})) {
    const got = modTests.get(m.replace(/\.kiln$/, ""));
    add(`heldout/modules/${m}`, "heldout", !!got && got.total >= min && got.failed === 0,
      !g ? "the candidate does not compile" : !got ? `${m} is not imported by ${name} (or has no tests)` : got.total < min || got.failed ? { tests: got.total, failed: got.failed, need: min } : undefined);
  }

  // critic
  const cr = g ? await critic(g, criticCfg ?? {}, base) : undefined;
  for (const k of ["non-finite", "frozen-state", "nondeterminism"])
    add(`critic/${k}`, "critic", !!cr && !cr.findings.some(f => f.kind === k), cr ? undefined : "the candidate does not compile");

  const by = (grp: Check["group"]) => { const cs = checks.filter(x => x.group === grp); return { passed: cs.filter(x => x.status === "pass").length, total: cs.length }; };
  const passed = checks.filter(x => x.status === "pass").length, held = by("heldout");
  // verdict: compiles, critic clean, own tests green, and at least pass.heldout (default all) of the held-out checks
  const need = Math.ceil((pass?.heldout ?? 1) * held.total);
  const verdict = by("compile").passed === 1 && by("own").passed === by("own").total && by("critic").passed === 3 && held.passed >= need ? "pass" : "fail";
  return {
    candidate: name,
    sha256: new Bun.CryptoHasher("sha256").update(src).digest("hex"),
    suite: basename(suiteDir),
    verdict,
    score: Math.round((passed / checks.length) * 1000) / 10,
    groups: { compile: by("compile"), heldout: held, own: by("own"), critic: by("critic") },
    failed: checks.filter(x => x.status === "fail").map(x => x.id),
    checks,
    critic: cr ?? null,
    compileErrors: c.errors.map(errLine),
  };
}
export type Scorecard = Awaited<ReturnType<typeof grade>>;

// kiln grade <game.kiln> --suite <dir>: one JSON scorecard; exit 0 on a pass verdict, 1 on a fail
export async function main(args: string[]) {
  const i = args.indexOf("--suite"), suite = i < 0 ? undefined : args[i + 1], file = args.find((x, k) => k !== i && k !== i + 1);
  if (!suite || !file) { console.log(JSON.stringify({ error: "usage", fix: "kiln grade <game.kiln> --suite grading/<game>" })); return 2; }
  const s = await grade(file, suite);
  console.log(JSON.stringify(s));
  return s.verdict === "pass" ? 0 : 1;
}
