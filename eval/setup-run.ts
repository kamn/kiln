// bun eval/setup-run.ts <runs-dir> [--set v4|v5|all] [--tasks a,b] [--runs N] [--label "run 4"]
// Makes one solver directory per task and run, <runs-dir>/<task>-<i> (i = 1..N, default 1), each holding the
// frozen compiler's solver docs (SKILL.md, skill/), the task's spec.md and .claude/settings.json (the permissions
// eval/README.md recommends), then writes <runs-dir>/PROMPTS.md: the README's solver instructions, one copy per
// directory with the paths filled in. <runs-dir>/compiler must be a frozen compiler (eval/freeze-compiler.sh).
// Existing run directories are left alone (and still listed in PROMPTS.md).
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { SETS } from "./tasks";

const args = process.argv.slice(2), opt = (f: string) => { const k = args.indexOf(f); return k < 0 ? undefined : args[k + 1]; };
const dir = args[0] && !args[0].startsWith("--") ? resolve(args[0]) : undefined;
const tasks = opt("--tasks")?.split(",") ?? SETS[opt("--set") ?? "v5"];
const n = +(opt("--runs") ?? 1), label = opt("--label") ?? "eval run";
if (!dir || !tasks || !(n >= 1)) { console.error("usage: bun eval/setup-run.ts <runs-dir> [--set v4|v5|all] [--tasks a,b] [--runs N] [--label text]"); process.exit(2); }
const compiler = join(dir, "compiler"), wrapper = join(compiler, "kiln-logged.sh"), // the main checkout (a worktree lives inside it, so denying it covers both)
  repo = resolve(Bun.spawnSync(["git", "-C", import.meta.dir, "rev-parse", "--path-format=absolute", "--git-common-dir"]).stdout.toString().trim(), "..");
if (!existsSync(join(compiler, "FROZEN.json"))) { console.error(`${compiler} is not a frozen compiler: run eval/freeze-compiler.sh ${compiler} first`); process.exit(2); }
for (const t of tasks) if (!existsSync(join(import.meta.dir, "tasks", t, "spec.md"))) { console.error(`no eval/tasks/${t}/spec.md`); process.exit(2); }

const settings = { permissions: {
  allow: [`Bash(${wrapper}:*)`],
  deny: [`Read(${repo}/**)`, `Grep(${repo}/**)`, `Glob(${repo}/**)`, `Read(${compiler}/**)`, `Grep(${compiler}/**)`, `Glob(${compiler}/**)`, "WebFetch", "WebSearch"] } };
// the README's solver instructions (eval/README.md, "Solver instructions"), with the run directory named first
const prompt = (run: string) => `Your working directory is \`${run}\`: \`cd\` there first and run every command below from it. Don't read, list or search the other run directories in \`${dir}\`.

You are writing a small game in Kiln, a typed stack language that compiles to WebAssembly.

Your working directory has:
- \`SKILL.md\`, the Kiln reference (the core), and the \`skill/\` folder of topic files it indexes. Read \`SKILL.md\` first; open a \`skill/\` file when your task touches its topic (its index says when). They are the only Kiln documentation you may use.
- \`spec.md\` is the game to build. Follow the parts of its interface that it says are fixed, exactly (names, types, field and variant order, constants, the order of steps in a tick: whatever it lists); everything else is your choice. A hidden test suite calls the fixed words by name, if the spec has any, and plays your game with scripted input.

Write your solution in \`./solution.kiln\`, the entry file, including your own \`test\` blocks. If \`spec.md\` asks for more files (modules under \`lib/\`), write them too, next to it as the spec says; otherwise use one file.

Run the Kiln compiler **only** through this wrapper, from this directory:

\`\`\`
${wrapper} check solution.kiln
${wrapper} test solution.kiln --all
${wrapper} mutate solution.kiln
${wrapper} build solution.kiln -o out.wasm
\`\`\`

Where \`SKILL.md\` or a \`skill/\` file says \`bun run src/cli.ts <cmd> ...\`, use the wrapper instead. You may check scratch files with it too. Don't run \`bun\`, \`cli.ts\` or the compiler any other way, and don't edit or delete \`attempts.jsonl\` (the wrapper writes it). \`kiln grade\`, \`kiln guard\`, the MCP tools and the editor hook that the docs mention are not available to you.

Do not read, list or search anything under \`${repo}/\` or under \`${compiler}/\` (you may only execute the wrapper). That includes \`kiln/src\`, \`kiln/examples\`, \`kiln/test\`, \`kiln/grading\`, \`docs\`, \`eval/heldout\`, \`eval/reference\`, \`eval/models\` and the other tasks. Don't search the web for Kiln.

You are done when your solution meets \`spec.md\` and \`${wrapper} test solution.kiln --all\` passes. Then stop and say so.`;

const sections: string[] = [];
for (const t of tasks) for (let i = 1; i <= n; i++) {
  const run = join(dir, `${t}-${i}`);
  if (!existsSync(run)) {
    mkdirSync(join(run, ".claude"), { recursive: true });
    cpSync(join(compiler, "solver-docs"), run, { recursive: true });
    cpSync(join(import.meta.dir, "tasks", t, "spec.md"), join(run, "spec.md"));
    writeFileSync(join(run, ".claude", "settings.json"), JSON.stringify(settings, null, 2) + "\n");
  }
  sections.push(`## ${t}-${i}\n\nWorking directory: \`${run}\`\n\n---\n\n${prompt(run)}\n\n---\n`);
}
const frozen = JSON.parse(readFileSync(join(compiler, "FROZEN.json"), "utf8"));
writeFileSync(join(dir, "PROMPTS.md"), `# ${label} solver prompts (${dir})

One fresh agent per run directory, nothing else in its context. Give each the prompt under its directory,
verbatim (the text between the \`---\` lines). The body is \`eval/README.md\`'s solver instructions with the wrapper
and the compiler filled in; the first paragraph names the working directory, since a subagent doesn't start there.
Every prompt is the same template; only the directory differs.

- Compiler: \`${compiler}\` (frozen at commit \`${frozen.commit}\`${frozen.dirty ? ", with uncommitted changes" : ""}); wrapper: \`${wrapper}\`.
- Tasks: ${tasks.join(", ")}; ${n} run${n > 1 ? "s" : ""} each (\`<task>-1\` .. \`<task>-${n}\`).
- Each run dir holds \`SKILL.md\`, \`skill/\` and \`spec.md\`, plus \`.claude/settings.json\` (the permissions \`eval/README.md\`
  recommends, used when the agent is started with that dir as its project).
- Score afterwards, from the repo: \`bun eval/score.ts ${dir} --compiler ${compiler}\` (per run, and per task: mean, min, pass rate).

${sections.join("\n")}`);
console.log(JSON.stringify({ dir, tasks, runs: n, dirs: tasks.length * n, prompts: join(dir, "PROMPTS.md") }));
