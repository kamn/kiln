// The formatter core, free of the vscode API so bun tests can drive it: run `kiln fmt --stdin` on the buffer
// text, then turn the result into small line edits. kiln fmt only changes whitespace and drops blank lines, so
// every old line either maps to a new line with the same tokens, or is a blank line that goes away.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { homedir } from "node:os";

export type Pos = { line: number; character: number };
export type Edit = { range: { start: Pos; end: Pos }; newText: string };
export type Cli = { bun: string; cli: string };

// bun: the setting, else PATH, else the usual install spots (VS Code started from the Dock has a short PATH)
export function findBun(setting?: string): string | undefined {
  if (setting) return existsSync(setting) ? setting : undefined;
  const dirs = [...(process.env.PATH ?? "").split(delimiter), join(homedir(), ".bun/bin"), "/opt/homebrew/bin", "/usr/local/bin"];
  return dirs.filter(Boolean).map(d => join(d, "bun")).find(p => existsSync(p));
}

// cli.ts: the setting if set, else kiln/src/cli.ts or src/cli.ts (a kiln/ folder opened directly) in a workspace folder
export function findCli(setting: string | undefined, folders: string[]): string | undefined {
  if (setting) return existsSync(setting) ? setting : undefined;
  for (const f of folders) for (const c of [join(f, "kiln/src/cli.ts"), join(f, "src/cli.ts")])
    if (existsSync(c) && existsSync(join(dirname(c), "fmt.ts"))) return c;
}

export type FmtResult = { text: string } | { error: string };

export function runFmt(c: Cli, src: string): Promise<FmtResult> {
  return new Promise(resolve => {
    const p = spawn(c.bun, ["run", c.cli, "fmt", "--stdin"], { cwd: dirname(dirname(c.cli)) });
    let out = "", err = "";
    p.stdout.setEncoding("utf8").on("data", s => (out += s));
    p.stderr.setEncoding("utf8").on("data", s => (err += s));
    p.on("error", e => resolve({ error: `kiln fmt could not start ${c.bun}: ${e.message}` }));
    p.on("close", code => {
      if (code === 0) return resolve({ text: out });
      try {
        const j = JSON.parse(out.trim().split("\n")[0]);
        resolve({ error: `${j.error} at line ${j.at?.line}:${j.at?.col} (${j.at?.token}): ${j.message}. ${j.fix ?? ""}`.trim() });
      } catch { resolve({ error: `kiln fmt failed (exit ${code}): ${(err || out).trim().slice(0, 500)}` }); }
    });
    p.stdin.end(src);
  });
}

const same = (a: string, b: string) => a.trim().split(/\s+/).join(" ") === b.trim().split(/\s+/).join(" ");

// Line edits that turn `old` into `formatted`; one full replace if the lines don't line up as expected.
// Only edits touching lines [from, to] are kept when a range is given (range formatting).
export function edits(old: string, formatted: string, range?: { from: number; to: number }): Edit[] {
  if (old === formatted) return [];
  const a = old.split("\n"), b = formatted.split("\n");
  const end = (i: number): Pos => ({ line: i, character: a[i].length });
  const full = [{ range: { start: { line: 0, character: 0 }, end: end(a.length - 1) }, newText: formatted }];
  const to: (string[] | null)[] = []; // per old line: null keeps it, else the new lines replacing it
  let j = 0;
  for (let i = 0; i < a.length; i++) {
    if (j < b.length && (a[i].trim() === "" ? b[j] === "" : same(a[i], b[j]))) { to.push(a[i] === b[j] ? null : [b[j]]); j++; }
    else if (a[i].trim() === "") to.push([]);
    else return full;
  }
  if (j < b.length) to[a.length - 1] = [...(to[a.length - 1] ?? [a[a.length - 1]]), ...b.slice(j)]; // e.g. the final newline
  const out: Edit[] = [];
  let tail = a.length; // the changed lines that run to the end of the file form one edit
  while (tail > 0 && to[tail - 1]) tail--;
  for (let i = 0; i < a.length;) {
    if (!to[i]) { i++; continue; }
    const s = i, lines: string[] = [];
    do lines.push(...to[i++]!); while (i < a.length && i > tail);
    if (range && (s > range.to || i - 1 < range.from)) continue;
    if (i < a.length) out.push({ range: { start: { line: s, character: 0 }, end: { line: i, character: 0 } }, newText: lines.map(l => l + "\n").join("") });
    else if (lines.length || s === 0) out.push({ range: { start: { line: s, character: 0 }, end: end(a.length - 1) }, newText: lines.join("\n") });
    else out.push({ range: { start: end(s - 1), end: end(a.length - 1) }, newText: "" }); // trailing blank lines
  }
  return out;
}

// apply edits to text (tests; vscode applies them itself)
export function apply(text: string, es: Edit[]): string {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  const off = (p: Pos) => starts[p.line] + p.character;
  return [...es].sort((x, y) => off(y.range.start) - off(x.range.start))
    .reduce((t, e) => t.slice(0, off(e.range.start)) + e.newText + t.slice(off(e.range.end)), text);
}
