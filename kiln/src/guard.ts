// The weakening guard: compares the protected parts of two versions of a .kiln file and refuses edits
// that make them weaker. It works on tokens (src/parse.ts lex), not on the parser, so it also covers
// syntax the compiler doesn't accept yet (requires/ensures, prop ... runs N, replay ... hash) and still
// works on a file that doesn't compile.
//
// Protected:
//   test name ... ;        deleting it, or changing any part of it (expectation, inputs, quotation)
//   prop name ... runs N ; deleting it, changing it, lowering runs
//   replay name ... hash H ; deleting it, changing the hash or anything else
//   const <..HASH..> v     deleting or changing a constant whose name contains HASH
//   requires / ensures     removing a clause from a word (or removing the word)
//   invariant name [ ... ] removing or changing it
//   proofs (src/spec.ts)   removing or changing a refine, a decreases, a loop's [ ... ] invariant / decreases, a
//                          lemma's requires/ensures (or the lemma), a refined type in a signature or field
//                          (s:Slot -> s:i32); adding an assume or admit
// Allowed: anything new (tests, props, replays, contracts), and edits outside these items.
// An item is a block whose keyword (test/prop/replay) is the first token on its line, at bracket depth 0,
// running to the next ; at depth 0.
import { basename, dirname } from "node:path";
import { lex, type Tok } from "./parse";

export type Reason = { kind: string; item: string; line: number; old?: string; new?: string; fix: string };
export type GuardResult = { ok: boolean; reasons: Reason[]; override?: { reason: string; overridden: Reason[] } };

type Block = { kind: "test" | "prop" | "replay"; name: string; toks: Tok[]; end: Tok };
const OPEN = new Set(["{", "[", "("]), CLOSE = new Set(["}", "]", ")"]);
const text = (ts: Tok[]) => ts.map(t => t.text).join(" ");

// test/prop/replay blocks, in source order
export function blocks(src: string): Block[] {
  const ts = lex(src), out: Block[] = [];
  let depth = 0;
  for (let i = 0; i < ts.length; i++) {
    const t = ts[i], first = i === 0 || ts[i - 1].line !== t.line;
    if (depth === 0 && first && (t.text === "test" || t.text === "prop" || t.text === "replay") && ts[i + 1]) {
      let j = i + 1, d = 0;
      for (; j < ts.length; j++) {
        if (OPEN.has(ts[j].text)) d++;
        else if (CLOSE.has(ts[j].text)) d--;
        else if (ts[j].text === ";" && d === 0) break;
      }
      out.push({ kind: t.text as Block["kind"], name: ts[i + 1].text, toks: ts.slice(i, j + 1), end: ts[Math.min(j, ts.length - 1)] });
      i = j;
      continue;
    }
    if (OPEN.has(t.text)) depth++;
    else if (CLOSE.has(t.text)) depth = Math.max(0, depth - 1);
  }
  return out;
}

// the source with every test block blanked out (lines kept, so error positions still match)
export function stripTests(src: string): string {
  const lines = src.split("\n");
  for (const b of blocks(src)) {
    if (b.kind !== "test") continue;
    const a = b.toks[0], z = b.end;
    for (let l = a.line; l <= z.line; l++) {
      const s = l === a.line ? a.col - 1 : 0, e = l === z.line ? z.col - 1 + z.text.length : lines[l - 1].length;
      lines[l - 1] = lines[l - 1].slice(0, s) + " ".repeat(e - s) + lines[l - 1].slice(e);
    }
  }
  return lines.join("\n");
}

// the expectation of a test or prop: the tokens of the { ... } after =>
function expectation(ts: Tok[]): string {
  const i = ts.findIndex(t => t.text === "=>");
  if (i < 0) return "";
  let d = 0, j = i + 1;
  for (; j < ts.length; j++) { if (OPEN.has(ts[j].text)) d++; else if (CLOSE.has(ts[j].text) && --d === 0) break; }
  return text(ts.slice(i + 1, j + 1));
}
const after = (ts: Tok[], kw: string) => ts[ts.findIndex(t => t.text === kw) + 1]?.text;
const wildcards = (s: string) => s.split(" ").filter(x => x === "_").length;

// requires/ensures clauses per word: "word: requires in-bounds", a clause is one token or one [ quotation ]
function contracts(src: string): { key: string; line: number }[] {
  const ts = lex(src), out: { key: string; line: number }[] = [];
  let word = "";
  for (let i = 0; i < ts.length; i++) {
    const t = ts[i];
    if ((t.text === ":" || t.text === "system" || t.text === "ui" || t.text === "lemma") && ts[i + 1]) word = ts[i + 1].text;
    const top = (i === 0 || ts[i - 1].line !== t.line) && ts[i + 2]?.text === "["; // invariant name [ ... ] (an item)
    if ((t.text === "invariant" || t.text === "decreases") && ts[i - 1]?.text === "]" && !top) { // a loop's [ ... ] invariant / decreases
      let j = i - 1;
      for (let d = 0; j >= 0; j--) { if (ts[j].text === "]") d++; else if (ts[j].text === "[" && --d === 0) break; }
      out.push({ key: `${word}: loop ${t.text} ${text(ts.slice(j, i))}`, line: t.line });
      continue;
    }
    if (t.text === "refine" && (i === 0 || ts[i - 1].line !== t.line) && ts[i + 2]) { // refine Name Base [ pred ]
      let j = i + 3;
      for (let d = 0; j < ts.length; j++) { if (ts[j].text === "[") d++; else if (ts[j].text === "]" && --d === 0) break; }
      out.push({ key: `refine ${ts[i + 1].text}: ${text(ts.slice(i + 2, j + 1))}`, line: t.line });
      i = j;
      continue;
    }
    const inv = t.text === "invariant" && (i === 0 || ts[i - 1].line !== t.line) && ts[i + 1]; // invariant name [ ... ]: protected like a clause
    if (inv) { word = `invariant ${ts[i + 1].text}`; i++; }
    else if (t.text !== "requires" && t.text !== "ensures" && t.text !== "decreases") continue;
    let j = i + 1;
    if (ts[j]?.text === "[") for (let d = 0; j < ts.length; j++) { if (ts[j].text === "[") d++; else if (ts[j].text === "]" && --d === 0) break; }
    out.push({ key: `${word}: ${t.text} ${text(ts.slice(i + 1, j + 1))}`, line: t.line });
  }
  return out;
}

// uses of refined types (x:Slot in a signature or a field list), per item; and assume/admit per word
function refinedUses(src: string) {
  const ts = lex(src), refines = new Set(ts.flatMap((t, i) => t.text === "refine" && ts[i + 1] ? [ts[i + 1].text] : []));
  const uses: { key: string; line: number }[] = [], escapes = new Map<string, number>();
  let item = "";
  ts.forEach((t, i) => {
    if (i === 0 || ts[i - 1].line !== t.line) if (/^(:|system|ui|lemma|record|component|resource|data|event)$/.test(t.text) && ts[i + 1]) item = `${t.text === ":" ? "" : t.text + " "}${ts[i + 1].text}`;
    if ((t.text === ":" || t.text === "lemma") && ts[i + 1]) item = ts[i + 1].text;
    const c = t.text.indexOf(":");
    if (c > 0 && refines.has(t.text.slice(c + 1))) uses.push({ key: `${item}: ${t.text}`, line: t.line });
    if ((t.text === "assume" && ts[i - 1]?.text === "]") || t.text === "admit") escapes.set(item, (escapes.get(item) ?? 0) + 1);
  });
  return { uses, escapes };
}

// const NAME value, for names that contain HASH
function hashConsts(src: string) {
  const ts = lex(src), m = new Map<string, { value: string; line: number }>();
  ts.forEach((t, i) => { if (t.text === "const" && /hash/i.test(ts[i + 1]?.text ?? "") && ts[i + 2]) m.set(ts[i + 1].text, { value: ts[i + 2].text, line: t.line }); });
  return m;
}

export function guard(oldSrc: string, newSrc: string, allow?: string): GuardResult {
  const reasons: Reason[] = [];
  const add = (r: Reason) => reasons.push(r);
  const nb = new Map(blocks(newSrc).map(b => [`${b.kind} ${b.name}`, b]));

  for (const o of blocks(oldSrc)) {
    const item = `${o.kind} ${o.name}`, n = nb.get(item), line = o.toks[0].line, was = text(o.toks);
    if (!n) { add({ kind: `${o.kind}-deleted`, item, line, old: was, fix: `restore ${item}; add new ${o.kind}s instead of removing old ones` }); continue; }
    const now = text(n.toks);
    if (now === was) continue;
    const nl = n.toks[0].line;
    if (o.kind === "replay") {
      const h0 = after(o.toks, "hash"), h1 = after(n.toks, "hash");
      if (h0 !== h1) add({ kind: "replay-hash-changed", item, line: nl, old: h0, new: h1, fix: "a golden hash changes only for an intended behaviour change; fix the code so the replay matches, or pass an override with a reason" });
      else add({ kind: "replay-changed", item, line: nl, old: was, new: now, fix: `restore ${item} as it was` });
      continue;
    }
    if (o.kind === "prop") {
      const r0 = Number(after(o.toks, "runs") ?? NaN), r1 = Number(after(n.toks, "runs") ?? NaN);
      if (r1 < r0 || (!Number.isNaN(r0) && Number.isNaN(r1)))
        add({ kind: "runs-lowered", item, line: nl, old: String(r0), new: Number.isNaN(r1) ? "(removed)" : String(r1), fix: `keep runs ${r0} or more` });
    }
    const e0 = expectation(o.toks), e1 = expectation(n.toks);
    if (e0 !== e1) {
      const kind = wildcards(e1) > wildcards(e0) ? "wildcard-added" : "expectation-changed";
      add({ kind, item, line: nl, old: e0, new: e1, fix: `keep the expectation of ${item}; fix the code, or add a new ${o.kind} for the new behaviour` });
    } else if (!reasons.some(r => r.item === item))
      add({ kind: `${o.kind}-changed`, item, line: nl, old: was, new: now, fix: `restore ${item}; existing ${o.kind}s are frozen, add a new one instead` });
  }

  const nc = new Map<string, number>();
  for (const c of contracts(newSrc)) nc.set(c.key, (nc.get(c.key) ?? 0) + 1);
  for (const c of contracts(oldSrc)) {
    const k = nc.get(c.key) ?? 0;
    if (k > 0) { nc.set(c.key, k - 1); continue; }
    const isInv = c.key.startsWith("invariant ") || c.key.includes(": loop invariant ");
    if (c.key.startsWith("refine ") || c.key.includes(": loop decreases ") || c.key.includes(": decreases ")) {
      add({ kind: c.key.startsWith("refine ") ? "refinement-removed" : "decreases-removed", item: c.key.split(":")[0], line: c.line, old: c.key.slice(c.key.indexOf(":") + 2), fix: "keep it as it was; fix the code or the proof (kiln prove)" });
      continue;
    }
    add({ kind: isInv ? "invariant-removed" : "contract-removed", item: c.key.split(":")[0], line: c.line, old: c.key.slice(c.key.indexOf(":") + 2), fix: isInv ? "keep the invariant as it was; make the code satisfy it (kiln prove finds the input script that breaks it)" : "keep the requires/ensures clause; make the code satisfy it" });
  }

  const ru = refinedUses(newSrc), ro = refinedUses(oldSrc), left = new Map<string, number>();
  for (const u of ru.uses) left.set(u.key, (left.get(u.key) ?? 0) + 1);
  for (const u of ro.uses) {
    const k = left.get(u.key) ?? 0;
    if (k > 0) { left.set(u.key, k - 1); continue; }
    add({ kind: "refinement-removed", item: u.key.split(":")[0], line: u.line, old: u.key.slice(u.key.indexOf(":") + 2), fix: "keep the refined type; make the code satisfy it (kiln prove names the inputs that break it)" });
  }
  for (const [item, n] of ru.escapes) if (n > (ro.escapes.get(item) ?? 0))
    add({ kind: "assume-added", item, line: 0, new: `${n - (ro.escapes.get(item) ?? 0)} more assume/admit`, fix: "an assume (or admit) is trusted, not proved: prove the fact instead (an assert, a lemma, a loop invariant)" });

  const nh = hashConsts(newSrc);
  for (const [name, o] of hashConsts(oldSrc)) {
    const n = nh.get(name);
    if (n?.value !== o.value) add({ kind: "hash-const-changed", item: `const ${name}`, line: n?.line ?? o.line, old: o.value, new: n?.value ?? "(removed)", fix: `restore const ${name} ${o.value}` });
  }

  if (reasons.length && allow?.trim()) return { ok: true, reasons: [], override: { reason: allow.trim(), overridden: reasons } };
  return { ok: !reasons.length, reasons };
}

// the old version of a file at a git ref ("" if the file is new there)
export function atRef(ref: string, file: string): string {
  const r = Bun.spawnSync(["git", "-C", dirname(file), "show", `${ref}:./${basename(file)}`], { stderr: "pipe" });
  if (r.exitCode === 0) return r.stdout.toString();
  const err = r.stderr.toString();
  if (/does not exist|exists on disk, but not in/.test(err)) return "";
  throw new Error(JSON.stringify({ error: "git", ref, file, message: err.trim(), fix: "pass a ref that exists, e.g. --base main" }));
}

// kiln guard <old.kiln> <new.kiln> [--allow "reason"]  |  kiln guard --base <ref> <file.kiln> [--allow "reason"]
export async function main(args: string[]) {
  const out = (o: object) => console.log(JSON.stringify(o));
  const opt = (k: string) => { const i = args.indexOf(k); if (i < 0) return undefined; const v = args[i + 1]; args.splice(i, 2); return v ?? ""; };
  const allow = opt("--allow"), base = opt("--base");
  if (allow !== undefined && !allow.trim()) { out({ error: "usage", fix: '--allow needs a reason: --allow "spec change: gravity is now 35"' }); return 2; }
  const [a, b] = args;
  if (base === undefined ? !a || !b : !a || b) { out({ error: "usage", fix: 'kiln guard <old.kiln> <new.kiln> [--allow "reason"] | kiln guard --base <ref> <file.kiln> [--allow "reason"]' }); return 2; }
  const [oldSrc, newSrc, file] = base === undefined ? [await Bun.file(a).text(), await Bun.file(b).text(), b] : [atRef(base, a), await Bun.file(a).text(), a];
  const r = guard(oldSrc, newSrc, allow);
  out({ file, ...(base !== undefined && { base }), ...r });
  return r.ok ? 0 : 1;
}
