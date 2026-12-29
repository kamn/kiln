// Claude Code PostToolUse hook: after Edit/Write of a .kiln file, run `kiln check`, then `kiln test`.
// Reads the hook JSON on stdin ({ tool_name, tool_input: { file_path }, tool_response, cwd, ... }).
// Not a .kiln file, the file is gone, or it is outside $CLAUDE_PROJECT_DIR (e.g. an eval solver's
// directory, whose feedback must go through eval/kiln-logged.sh): exit 0, no output.
// Pass: exit 0 with one JSON line on stdout (Claude Code shows it only in the transcript view).
// Fail: the compiler's JSON lines on stderr and exit 2, which Claude Code feeds back to the model.
// Modules: the edited file is checked on its own, then every kiln/examples/**/*.kiln that imports it
// (directly or through another module) is checked and tested too, so breaking an importer fails the edit.
import { compileSource } from "../src/compile";
import { runTests } from "../src/cli";
import { imports } from "../src/modules";
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const fail = (lines: object[]) => {
  for (const l of lines) console.error(JSON.stringify(l));
  console.error("Kiln: fix the errors above (each has a fix field; codes are explained in kiln/skill/errors.md), then save again.");
  process.exit(2);
};

let input: { tool_input?: { file_path?: string }; tool_response?: { filePath?: string }; cwd?: string } = {};
try { input = JSON.parse(await Bun.stdin.text()); } catch { process.exit(0); } // not hook JSON: nothing to check
const path = input.tool_input?.file_path ?? input.tool_response?.filePath;
if (!path || !path.endsWith(".kiln")) process.exit(0);
const file = resolve(input.cwd ?? process.cwd(), path);
if (!existsSync(file)) process.exit(0);
const root = process.env.CLAUDE_PROJECT_DIR;
if (root && existsSync(root)) {
  const rel = relative(realpathSync(root), realpathSync(file));
  if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) process.exit(0);
}

async function checkAndTest(file: string, importer?: string) {
  const tag = importer ? { importer: file, imports: importer } : {};
  let c;
  try { c = compileSource(readFileSync(file, "utf8"), { tests: true, dir: dirname(file) }); }
  catch (e) { fail([{ file, error: "compiler crash", message: String(e), fix: "the compiler threw instead of reporting a K-code; simplify the last edit and report this" }]); }
  if (c!.errors.length) fail([{ file, step: "check", ...tag }, ...c!.errors.map(e => ({ file, ...e }))]);
  if (c!.shader) return 0;
  const rs = await runTests(c!), bad = rs.filter(r => r.status === "fail");
  if (bad.length) fail([{ file, step: "test", ...tag, passed: rs.length - bad.length, failed: bad.length }, ...bad]);
  return rs.length;
}

const tests = await checkAndTest(file);
const examples = resolve(import.meta.dir, "../examples"), real = realpathSync(file);
const importers = (readdirSync(examples, { recursive: true }) as string[]).filter(f => f.endsWith(".kiln")).map(f => join(examples, f))
  .filter(f => imports(f).some(i => realpathSync(i) === real)).sort();
for (const f of importers) await checkAndTest(f, file);
console.log(JSON.stringify({ ok: true, file, tests, ...(importers.length && { importers: importers.map(f => relative(dirname(examples), f)) }) }));
