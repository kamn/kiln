// Byte-identity check: hash the wasm of every example, std module, eval reference and skill block (SKILL.md, skill/*.md).
//   bun run scripts/wasm-hashes.ts [compiler-kiln-dir] > hashes.json     (default: this kiln/)
//   bun run scripts/wasm-hashes.ts --diff a.json b.json                  (exit 1 when any hash differs)
// Builds each program twice (release, and with tests), so test-only code is covered too. Freeze a baseline
// compiler with `git archive main kiln | tar -x -C /tmp/base` and pass /tmp/base/kiln.
import { readdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";

const here = new URL("..", import.meta.url).pathname;
if (process.argv[2] === "--diff") {
  const [a, b] = await Promise.all(process.argv.slice(3, 5).map(f => Bun.file(f).json()));
  // a program only in b is new (a new example or SKILL.md block); one in a must be in b with the same bytes
  // and one the baseline can't compile ("no-bytes") uses a new feature
  const fresh = (k: string) => !(k in a) || a[k] === "no-bytes no-bytes";
  const bad = Object.keys(a).filter(k => !fresh(k) && a[k] !== b[k]), added = Object.keys(b).filter(fresh);
  for (const k of bad) console.log(JSON.stringify({ differs: k, a: a[k], b: b[k] ?? null }));
  console.log(JSON.stringify({ programs: Object.keys(b).length, identical: Object.keys(b).length - added.length - bad.length, differ: bad.length, added: added.length }));
  process.exit(bad.length ? 1 : 0);
}
const root = (process.argv[2] ?? here).replace(/\/?$/, "/");
const { compile } = await import(root + "src/compile.ts");
const files = (d: string): string[] => readdirSync(d).flatMap(f => statSync(d + f).isDirectory() ? files(d + f + "/") : f.endsWith(".kiln") ? [d + f] : []);
const progs: { key: string; src: string; dir: string }[] = [];
for (const d of ["examples/", "std/", "../eval/reference/"]) for (const f of files(here + d)) progs.push({ key: f.slice(here.length), src: await Bun.file(f).text(), dir: f.replace(/[^/]+$/, "") });
const { skillBlocks } = await import(here + "scripts/skill-docs.ts");
for (const b of skillBlocks()) if (!b.expect) progs.push({ key: `SKILL.md:${b.file}:${b.line}`, src: b.src, dir: here });
const out: Record<string, string> = {};
const h = (b?: Uint8Array) => b ? createHash("sha256").update(b).digest("hex").slice(0, 16) : "no-bytes";
for (const p of progs) {
  // skill blocks (SKILL.md, skill/*.md) move when the docs are edited, so key them by content instead of position
  const key = p.key.startsWith("SKILL.md") ? `SKILL.md#${h(new TextEncoder().encode(p.src))}` : p.key;
  out[key] = `${h(compile(p.src, { dir: p.dir }).bytes)} ${h(compile(p.src, { dir: p.dir, tests: true }).bytes)}`;
}
console.log(JSON.stringify(out, null, 1));
