// Module tests in the entry's test run: `kiln test game.kiln --all`.
//
// Linking drops an imported module's tests and props (src/modules.ts), and a module's tests are written against
// that module as the entry: its first layer is their default layer and its own imports are all they see. So
// --all runs each imported non-std module exactly as `kiln test <module>` would (compiled as its own entry, its
// tests and props), after the entry's, and names its results `<module>:<test>`, the module being its path from
// the entry's directory without .kiln (`sim/combat:graze`). std modules have their own suite (test/modules.test.ts).
// A project tool can call collectTests/runAll with any entry file.
import { readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { compile, type Compiled } from "./compile";
import { isStd } from "./modules";
import { parse } from "./parse";
import { clearFault, fault } from "./contracts";
import { runProps } from "./prop";
import { testInstance } from "./extern";
import { matchEmits, emitted } from "./audio";
import { readAudio } from "../runtime/audio";
import { readEvents, matchEvents } from "./events";
import { runScenarios, type Seen } from "./scenario";

const eq = (a: number, b: number) => a === b || (Number.isNaN(a) && Number.isNaN(b));
const list = (r: unknown) => (Array.isArray(r) ? r : r === undefined ? [] : [r]) as number[];

// Runs each Kiln test: call test:<name> and expect:<name>, compare the returned stacks exactly.
// Each test starts from the module's initial state. A failed contract (debug builds trap) is reported as the test's K201.
export async function runTests(c: Compiled) {
  const { ex, reset } = await testInstance(c.bytes!, c.memory!); // extern ports trap in tests
  return c.tests.map(name => {
    let got, want;
    let heard: string | null = null;
    try {
      reset(); clearFault(ex); got = list(ex[`test:${name}`]());
      const em = c.emits?.[name]; // read the audio list before the expectation side resets it
      if (em) heard = matchEmits(em, readAudio(ex.memory, c.memory!.audio!).records.map(emitted));
      const ev = c.eventEmits?.[name]; // pending events: what this test's quotation emitted
      if (ev) heard = matchEvents(ev, readEvents(ex.memory, c.memory!.events!, ev.event).records);
      want = list(ex[`expect:${name}`]());
    }
    catch (e) {
      if (String((e as Error)?.message).includes("K210 extern-in-test")) return { test: name, status: "fail", ...JSON.parse((e as Error).message) }; // a stub port (src/extern.ts)
      if (!(e instanceof WebAssembly.RuntimeError)) throw e;
      return { test: name, status: "fail", ...(fault(ex, c.contracts ?? [], c.ranges) ?? { error: "trap", message: e.message }) };
    }
    const pass = got.length === want.length && got.every((v, i) => eq(v, want[i]));
    if (pass && heard) return { test: name, status: "fail", error: "emits", message: heard };
    return pass ? { test: name, status: "pass" } : { test: name, status: "fail", expected: want, actual: got };
  });
}


type Opts = { includeModules?: boolean; maxEntities?: number; contracts?: boolean; compiled?: Compiled }; // compiled: the entry, already built with tests
export type Suite = { module: string | null; file: string; compiled: Compiled }; // module: null for the entry file

const name = (entry: string, file: string) => relative(dirname(resolve(entry)), file).replace(/\.kiln$/, "");
const build = (file: string, o: Opts) => compile(readFileSync(file, "utf8"), { tests: true, dir: dirname(resolve(file)), maxEntities: o.maxEntities, contracts: o.contracts });

// the entry file's suite, then (includeModules) one per imported non-std module, in import order
export function collectTests(entry: string, o: Opts = {}): Suite[] {
  const c = o.compiled ?? build(entry, o), out: Suite[] = [{ module: null, file: entry, compiled: c }];
  if (o.includeModules) for (const f of c.files ?? []) if (!isStd(f) && !c.shaderFiles?.includes(f)) out.push({ module: name(entry, f), file: f, compiled: build(f, o) });
  return out;
}

// imported non-std modules with tests or props that a run without --all leaves out: for the hint line
export function skippedModules(entry: string, c: Compiled) {
  return (c.files ?? []).filter(f => !isStd(f) && !c.shaderFiles?.includes(f)).map(f => { try { const p = parse(readFileSync(f, "utf8"), f); return { module: name(entry, f), tests: p.tests.length + p.props.length }; } catch { return { module: name(entry, f), tests: 0 }; } }).filter(m => m.tests);
}

type Result = { test?: string; prop?: string; scenario?: string; status: string; [k: string]: unknown };
// every suite's tests, props and scenario files (src/scenario.ts); a module that doesn't compile is one failed result carrying its errors
// seen: what the entry's scenario runs touched (src/scenario.ts unexercised)
export async function runAll(entry: string, o: Opts & { seed?: number; runs?: number; seen?: Seen } = {}): Promise<Result[]> {
  const out: Result[] = [];
  for (const s of collectTests(entry, o)) {
    const tag = (r: Result): Result => s.module === null ? r : { ...r, ...(r.test !== undefined && { test: `${s.module}:${r.test}` }), ...(r.prop !== undefined && { prop: `${s.module}:${r.prop}` }),
      ...(r.scenario !== undefined && { scenario: `${s.module}:${r.scenario}` }) };
    if (s.compiled.errors.length) { out.push({ test: `${s.module ?? name(entry, entry)}:*`, status: "fail", error: "compile", file: s.file, errors: s.compiled.errors }); continue; }
    out.push(...(await runTests(s.compiled)).map(tag), ...(await runProps(s.compiled, { seed: o.seed, runs: o.runs, file: s.file })).map(r => tag(r as Result)),
      ...(await runScenarios(s.file, { c: s.compiled, seen: s.module === null ? o.seen : undefined })).map(tag));
  }
  return out;
}
