// Builds docs/kiln-guide.html from docs/kiln-guide.template.html. The narrative is hand-written in the template;
// everything a reader could copy is filled in here from the truth, at build time:
// "The skill" is kiln/SKILL.md followed by the kiln/skill/*.md files in its index order (scripts/skill-docs.ts).
//   <!-- kiln:skill "needle" -->    the first ```kiln block in the skill that contains needle (expect=Kxxx kept)
//   <!-- kiln:file path -->         a whole .kiln file from kiln/ (compiled by test/guide.test.ts)
//   <!-- kiln:table "Header" -->    the first table in the skill whose first header cell is Header
//   <!-- kiln:error-json "needle" --> the real first error of that skill expect= block, as the compiler prints it
//   <!-- kiln:errors -->            error codes: names from the compiler sources, causes and fixes from skill/errors.md
//   <!-- kiln:notyet -->            SKILL.md's "Not implemented yet" list
//   <!-- kiln:trace -->             the tracer's data: stack types after each token, from the checker itself
// A needle or table that no longer exists fails the build, so the guide can't quietly keep a stale example.
// Run: bun run guide (from kiln/). test/guide.test.ts checks the output is fresh and every block compiles.
import { readFileSync } from "fs";
import { compile } from "../src/compile";
import { lex } from "../src/parse";
import { U32_OPS } from "../src/lang";
import { skillDocs, docBlocks, type Block, type Doc } from "./skill-docs";

const KILN = new URL("..", import.meta.url).pathname;
const DOCS = new URL("../../docs/", import.meta.url).pathname;
export const OUT = `${DOCS}kiln-guide.html`;

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
// inline markdown: `code` and **bold**, nothing else
const md = (s: string) => s.split(/(`[^`]*`)/).map(p =>
  p.startsWith("`") ? `<code>${esc(p.slice(1, -1))}</code>` : esc(p).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")).join("");
const fail = (msg: string): never => { throw new Error(`build-guide: ${msg}`); };

function skillTable(docs: Doc[], header: string) {
  const cells = (l: string) => l.trim().slice(1, -1).split("|").map(c => c.trim());
  for (const d of docs) {
    const lines = d.text.split("\n"), at = lines.findIndex(l => l.startsWith("|") && cells(l)[0] === header);
    if (at < 0) continue;
    const rows: string[][] = [];
    for (let i = at + 2; lines[i]?.startsWith("|"); i++) rows.push(cells(lines[i]));
    return { head: cells(lines[at]), rows };
  }
  return fail(`no skill file has a table with header "${header}"`);
}

const table = (head: string[], rows: string[][], raw = false) =>
  `<div class="tbl"><table>\n    <thead><tr>${head.map(h => `<th>${md(h)}</th>`).join("")}</tr></thead>\n    <tbody>\n${
    rows.map(r => `      <tr>${r.map(c => `<td>${raw ? c : md(c)}</td>`).join("")}</tr>`).join("\n")}\n    </tbody>\n  </table></div>`;

function codeBlock(b: { src: string; expect?: string }, from: string) {
  const label = b.expect ? `Fails with ${b.expect} · ${from}` : `Compiles, tests pass · ${from}`;
  return `<p class="label src">${label}</p>\n<pre><code data-k${b.expect ? ` data-expect="${b.expect}"` : ""}>${esc(b.src.trimEnd())}</code></pre>`;
}

// built-in words: the SKILL.md table, after checking each word against the compiler
function builtins(docs: Doc[]) {
  const { head, rows } = skillTable(docs, "Words");
  const seen = new Set<string>(), uniq = rows.filter(r => !seen.has(r.join("|")) && seen.add(r.join("|")));
  const listed = new Set(uniq.flatMap(r => [...r[0].matchAll(/`([^`]+)`/g)].flatMap(m => m[1].split(/\s+/))));
  const unknown = (w: string, pre = "") => compile(`${pre}: kiln-probe ( -- )  ${w} ;`, { dir: KILN }).errors
    .some(e => e.error.startsWith("K110") && (e.at as { token: string }).token === w);
  const uiOnly: string[] = [];
  for (const w of listed) {
    if (w === "n" || w.includes("*") || /^T[@!]$/.test(w)) continue; // placeholders in the table, not words
    if (!unknown(w)) continue;
    if (unknown(w, `font body "fonts/InstrumentSans.ttf" 14\n`)) fail(`SKILL.md lists built-in ${w}, but the compiler doesn't know it`);
    uiOnly.push(w); // known only once the program has UI
  }
  // the other direction: arithmetic words the compiler has that the table doesn't list
  const ops = OPS_SRC.match(/const OPS[\s\S]*?\n};/)?.[0] ?? fail("OPS table not found in src/compile.ts");
  const known = [...ops.matchAll(/"?([\w+\-*/=<>]+)"?: \[\[/g)].map(m => m[1]).concat(Object.keys(U32_OPS));
  const extra = known.filter(w => !listed.has(w));
  const out = extra.length ? [...uniq, [extra.map(w => `\`${w}\``).join(" "), "also built in; not described in SKILL.md yet"]] : uniq;
  const note = uiOnly.length ? `\n  <p class="note">Checked against the compiler: ${uiOnly.map(w => `<code>${esc(w)}</code>`).join(" ")} ${uiOnly.length > 1 ? "are" : "is"} only known in programs that declare a <code>font</code> (a UI); elsewhere it is K110.</p>` : "";
  return table(head, out) + note;
}

// error codes: every code the compiler sources define, with skill/errors.md's cause and fix
function errors(docs: Doc[]) {
  const codes = new Map<string, { name: string; file: string }>();
  const table0 = OPS_SRC.match(/const CODES[\s\S]*?\n};/)?.[0] ?? fail("CODES table not found in src/compile.ts");
  for (const m of table0.matchAll(/(K\d{3}): "([a-z-]+)"/g)) codes.set(m[1], { name: m[2], file: "compile.ts" });
  for (const f of [...new Bun.Glob("*.ts").scanSync(`${KILN}src`)].sort()) { // sorted: scan order differs by OS
    const text = readFileSync(`${KILN}src/${f}`, "utf8");
    for (const m of text.matchAll(/"(K\d{3}) ([a-z]+(?:-[a-z]+)+)/g))
      if (!codes.has(m[1])) codes.set(m[1], { name: m[2], file: f });
      else if (codes.get(m[1])!.name !== m[2]) fail(`${m[1]} is "${codes.get(m[1])!.name}" in one file and "${m[2]}" in src/${f}`);
  }
  const { rows } = skillTable(docs, "Code");
  const doc = new Map(rows.map(r => [r[0], r]));
  for (const [code, r] of doc) {
    if (!codes.has(code)) fail(`skill/errors.md documents ${code}, which no file in src/ defines`);
    if (r[1] !== codes.get(code)!.name) fail(`skill/errors.md calls ${code} "${r[1]}", the compiler calls it "${codes.get(code)!.name}"`);
  }
  const out = [...codes].sort(([a], [b]) => a.localeCompare(b)).map(([code, { name, file }]) => {
    const r = doc.get(code);
    return [`<code>${code}</code>`, esc(name), `<code>src/${esc(file)}</code>`,
      r ? md(r[2]) : `<span class="muted">not in skill/errors.md; see <code>kiln/README.md</code></span>`, r ? md(r[3]) : ""];
  });
  return table(["Code", "Name", "Defined in", "Typical cause", "Fix"], out, true);
}

function notYet(skill: string) {
  const m = skill.match(/^## (?:\d+\. )?Not implemented yet[^\n]*\n+([\s\S]*?)(?=\n## |\s*$)/m) ?? fail("SKILL.md has no \"Not implemented yet\" section");
  return `<ul class="plain notyet">\n${m[1].trim().split(/;\s+/).map(i => `    <li>${md(i.replace(/\.$/, ""))}</li>`).join("\n")}\n  </ul>`;
}

// The tracer: the stack after each token of a real word, read from the checker. For a prefix of the body, an
// unknown sentinel word after it makes the checker stop there with K110, and that error carries the stack.
function trace(blocks: Block[]) {
  const re = /^(system move \([^)]*\)(?:\s+[+!]\S+)*)\s+(.+?)\s+;$/m;
  const b = blocks.find(b => !b.expect && re.test(b.src)) ?? fail("no skill block has a one-line `system move ( ... ) ... ;` for the tracer");
  const [line, sig, body] = b.src.match(re)!;
  const run = (toks: string[]) => {
    const stacks = toks.map((_, k) => {
      const e = compile(b.src.replace(line, `${sig}  ${toks.slice(0, k + 1).join(" ")} kiln-probe ;`)).errors
        .find(e => (e.at as { token: string }).token === "kiln-probe") ?? fail(`tracer probe after "${toks[k]}" didn't report a stack`);
      return e.stack as string[];
    });
    const needs = toks.map((_, k) => [...new Set(toks.slice(0, k + 1).filter(t => /^[A-Z]\w*\./.test(t)).map(t => t.split(".")[0]))]);
    const errs = compile(b.src.replace(line, `${sig}  ${toks.join(" ")} ;`)).errors;
    return { toks: [...toks, ";"], stacks: [...stacks, stacks.at(-1)], needs: [...needs, needs.at(-1)], sig, error: errs[0] ?? null };
  };
  const toks = lex(body).map(t => t.text);
  const ok = run(toks), bad = run([toks[1], toks[0], ...toks.slice(2)]);
  if (ok.error) fail(`the tracer's word doesn't compile: ${JSON.stringify(ok.error)}`);
  if (!bad.error) fail("the tracer's broken word (first two tokens swapped) compiles; pick another break");
  const data = JSON.stringify({ file: b.file, line: b.line, ok, bad });
  return `<script type="application/json" id="trace-data">${data.replace(/</g, "\\u003c")}</script>`;
}

let OPS_SRC = "";

export async function buildGuide(): Promise<string> {
  const docs = skillDocs(), skill = docs[0].text;
  OPS_SRC = await Bun.file(`${KILN}src/compile.ts`).text();
  const tpl = await Bun.file(`${DOCS}kiln-guide.template.html`).text();
  const blocks = docs.flatMap(docBlocks);
  const find = (needle: string) => blocks.find(b => b.src.includes(needle)) ?? fail(`no \`\`\`kiln block in the skill contains "${needle}"`);
  const html = tpl.replace(/<!-- kiln:([\w-]+)(?: (?:"([^"]*)"|(\S+)))? -->/g, (_, kind: string, q?: string, path?: string) => {
    const arg = q ?? path ?? "";
    switch (kind) {
      case "skill": { const b = find(arg); return codeBlock(b, `${b.file} line ${b.line}`); }
      case "file": return codeBlock({ src: readFileSync(`${KILN}${arg}`, "utf8"), line: 1 }, `kiln/${arg}`);
      case "table": { const t = skillTable(docs, arg); return table(t.head, t.rows); }
      case "builtins": return builtins(docs);
      case "errors": return errors(docs);
      case "error-json": {
        const b = find(arg), e = compile(b.src).errors[0] ?? fail(`skill block "${arg}" compiles; expected an error`);
        return `<p class="label src">Real compiler output for ${b.file} line ${b.line}</p>\n<pre><code>${esc(JSON.stringify(e))}</code></pre>`;
      }
      case "notyet": return notYet(skill);
      case "trace": return trace(blocks);
      default: return fail(`unknown marker kiln:${kind}`);
    }
  });
  return `<!-- GENERATED by kiln/scripts/build-guide.ts from docs/kiln-guide.template.html, kiln/SKILL.md and kiln/skill/*.md. Edit those, then run: bun run guide -->\n${html}`;
}

if (import.meta.main) {
  await Bun.write(OUT, await buildGuide());
  console.log(JSON.stringify({ ok: true, out: "docs/kiln-guide.html" }));
}
