// kiln fmt: the canonical layout of a .kiln file. Only whitespace changes; tokens, their order and their line
// breaks stay, so the program compiles to the same code (test/fmt.test.ts compares the wasm of every example,
// std module and SKILL.md block before and after, custom sections aside since they record source lines).
//   - a top-level item starts in column 1; every other line is indented 2 spaces per level: one for being
//     inside an item, plus one per bracket ( [ { ( ) still open from an earlier line, counted from the line that
//     opened it; a line that starts with closers is indented like the line that opened them
//   - between two tokens: one space where there was one, two where there were two or more (the grouping
//     separator); two spaces before a trailing # comment; a comment-only line is indented like the next code line
//   - no trailing whitespace, no blank lines at the start, at most one blank line in a row, one newline at the end
import { parse, ParseError, type Tok } from "./parse";

const TOKEN = /"[^"]*"|\S+/g, OPEN = new Set(["[", "{", "("]), CLOSE = new Set(["]", "}", ")"]);

export function format(src: string): string {
  const starts = new Set<string>();
  parse(src, undefined, t => starts.add(`${t.line}:${t.col}`)); // throws ParseError: only valid programs are formatted
  type Line = { toks: { text: string; col: number }[]; comment?: string; gaps: number[] };
  const lines: Line[] = src.split("\n").map(raw => {
    const toks: Line["toks"] = [];
    let comment: string | undefined;
    for (const m of raw.matchAll(TOKEN)) {
      if (m[0].startsWith("#")) { comment = raw.slice(m.index!).trimEnd(); break; }
      toks.push({ text: m[0], col: m.index! + 1 });
    }
    const gaps = toks.slice(1).map((t, k) => t.col - (toks[k].col + toks[k].text.length));
    if (comment !== undefined && toks.length) gaps.push(2);
    return { toks, comment, gaps };
  });
  // levels: a stack of the levels of the lines that opened each bracket still open
  const open: number[] = [], level: (number | undefined)[] = [];
  lines.forEach((l, n) => {
    if (!l.toks.length) return;
    let lv = starts.has(`${n + 1}:${l.toks[0].col}`) && !open.length ? 0 : open.length ? open.at(-1)! + 1 : 1;
    for (const t of l.toks) { if (!CLOSE.has(t.text)) break; lv = open.pop() ?? lv; }
    level[n] = lv;
    let past = true; // leading closers were handled above
    for (const t of l.toks) {
      if (past && CLOSE.has(t.text)) continue;
      past = false;
      if (OPEN.has(t.text)) open.push(lv);
      else if (CLOSE.has(t.text)) open.pop();
    }
  });
  const out: string[] = [];
  let next: number | undefined;
  for (let n = lines.length - 1; n >= 0; n--) { // comment-only lines take the level of the next code line
    const l = lines[n];
    if (l.toks.length) next = level[n];
    const pad = "  ".repeat(l.toks.length ? level[n]! : l.comment !== undefined ? next ?? 0 : 0);
    const body = l.toks.map((t, k) => (k ? " ".repeat(Math.min(2, l.gaps[k - 1])) : "") + t.text).join("") + (l.comment === undefined ? "" : (l.toks.length ? "  " : "") + l.comment);
    out.push(body ? pad + body : "");
  }
  out.reverse();
  return out.join("\n").replace(/\n{3,}/g, "\n\n").replace(/^\n+/, "").replace(/\n*$/, "\n");
}

// K004 not-formatted: the first line that differs, or null when the file is already canonical
export function check(src: string, file?: string): object | null {
  let f: string;
  try { f = format(src); } catch (e) { if (e instanceof ParseError) return null; throw e; } // the compiler reports K100
  if (f === src) return null;
  const a = src.split("\n"), b = f.split("\n");
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return { ...(file ? { file } : {}), error: "K004 not-formatted", at: { line: i + 1 }, found: a[i] ?? "", expected: b[i] ?? "", fix: "run kiln fmt on the file (it only changes whitespace)" };
}
export type { Tok };
