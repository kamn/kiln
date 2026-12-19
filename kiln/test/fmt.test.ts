// kiln fmt (src/fmt.ts): idempotent, whitespace only, and it never changes the code: every example, std module,
// eval reference and skill block (SKILL.md, skill/*.md) compiles to the same wasm before and after formatting (custom sections
// aside: they record source lines and columns, which formatting may move).
import { test, expect } from "bun:test";
import { readdirSync, statSync } from "node:fs";
import { compile } from "../src/compile";
import { format, check } from "../src/fmt";
import { lex } from "../src/parse";
import { skillBlocks } from "../scripts/skill-docs";

const root = new URL("../", import.meta.url).pathname;
const files = (d: string): string[] => readdirSync(d).flatMap(f => statSync(d + f).isDirectory() ? files(d + f + "/") : f.endsWith(".kiln") ? [d + f] : []);
const progs: { name: string; src: string; dir: string }[] = [];
for (const d of ["examples/", "std/", "../eval/reference/"]) for (const f of files(root + d)) progs.push({ name: f.slice(root.length), src: await Bun.file(f).text(), dir: f.replace(/[^/]+$/, "") });
for (const b of skillBlocks()) if (!b.expect) progs.push({ name: `${b.file} line ${b.line}`, src: b.src, dir: root });

// the module without its custom sections (id 0)
export function code(b: Uint8Array): number[] {
  const out = [...b.slice(0, 8)];
  for (let i = 8; i < b.length;) {
    const id = b[i];
    let n = 0, shift = 0, j = i + 1;
    for (;;) { const x = b[j++]; n |= (x & 0x7f) << shift; shift += 7; if (!(x & 0x80)) break; }
    if (id !== 0) out.push(...b.slice(i, j + n));
    i = j + n;
  }
  return out;
}

test(`fmt keeps the code of all ${progs.length} programs, keeps their tokens, and is idempotent`, () => {
  expect(progs.length).toBeGreaterThan(80);
  let changed = 0;
  for (const p of progs) {
    const f = format(p.src);
    expect(format(f)).toBe(f);
    expect(lex(f).map(t => t.text)).toEqual(lex(p.src).map(t => t.text));
    if (f !== p.src) changed++;
    for (const tests of [false, true]) {
      const a = compile(p.src, { dir: p.dir, tests }), b = compile(f, { dir: p.dir, tests });
      expect(b.errors).toEqual([]);
      expect([p.name, code(b.bytes!)]).toEqual([p.name, code(a.bytes!)]);
    }
  }
  expect(changed).toBeGreaterThan(0); // the corpus isn't all canonical already, so the check above means something
}, 30000); // ~6 s for 184 programs; grows with every eval reference

test("layout rules and K004", () => {
  const src = "\n\n#   head\nconst   X 1\n: alive? ( s:i32 -- bool )\n        s 0 i>   [ true ]\n   [ false ] if ;    # trailing\n\n\n\ndevice Cmd {\n      spawn ( -- )\n}\n";
  const want = "#   head\nconst  X 1\n: alive? ( s:i32 -- bool )\n  s 0 i>  [ true ]\n  [ false ] if ;  # trailing\n\ndevice Cmd {\n  spawn ( -- )\n}\n";
  expect(format(src)).toBe(want);
  expect(check(want)).toBeNull();
  expect(check(src, "a.kiln")).toMatchObject({ file: "a.kiln", error: "K004 not-formatted", at: { line: 1 } });
  expect(format(': f ( -- )\n  s {\n  A [ "a  b" ]\n      } match ;\n')).toBe(': f ( -- )\n  s {\n    A [ "a  b" ]\n  } match ;\n'); // strings untouched
  expect(check(": f ( -- ) [ ;")).toBeNull(); // a parse error is the compiler's K100, not K004
});

test("kiln fmt --stdin prints the formatted text, or one K100 line and exit 1", async () => {
  const run = async (src: string) => {
    const p = Bun.spawn(["bun", "run", root + "src/cli.ts", "fmt", "--stdin"], { stdin: new TextEncoder().encode(src), stdout: "pipe" });
    return { out: await new Response(p.stdout).text(), code: await p.exited };
  };
  expect(await run(": f ( -- f32 )\n     1.0   ;")).toEqual({ out: ": f ( -- f32 )\n  1.0  ;\n", code: 0 });
  const bad = await run(": f ( -- f32 ");
  expect(bad.code).toBe(1);
  expect(JSON.parse(bad.out)).toMatchObject({ error: "K100 syntax" });
});
