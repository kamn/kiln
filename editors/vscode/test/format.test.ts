// The format provider's core against the real CLI: text in, edits out (src/format.ts).
import { test, expect } from "bun:test";
import { readdirSync, statSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { apply, edits, findBun, findCli, runFmt } from "../src/format";

const repo = join(import.meta.dir, "../../..");
const c = { bun: findBun()!, cli: findCli(undefined, [repo])! };
const files = (d: string): string[] => readdirSync(d).flatMap(f => statSync(join(d, f)).isDirectory() ? (f === "deadring" ? [] : files(join(d, f))) : f.endsWith(".kiln") ? [join(d, f)] : []);
const examples = files(join(repo, "kiln/examples"));

test("finds bun and the workspace CLI", () => {
  expect(c.cli).toBe(join(repo, "kiln/src/cli.ts"));
  expect(c.bun).toBeTruthy();
  expect(findCli("/nope/cli.ts", [repo])).toBeUndefined();
});

test(`every example: no edits when already formatted, else the edits give kiln fmt's output (${examples.length} files)`, async () => {
  expect(examples.length).toBeGreaterThan(10);
  for (const f of examples) {
    const src = readFileSync(f, "utf8"), r = await runFmt(c, src);
    if (!("text" in r)) throw new Error(`${f}: ${r.error}`);
    const es = edits(src, r.text);
    expect([f, es.length === 0]).toEqual([f, r.text === src]);
    expect(apply(src, es)).toBe(r.text);
  }
}, 60_000);

const messy = "\n\n#   head\nconst   X 1\n: alive? ( s:i32 -- bool )\n        s 0 i>   [ true ]\n   [ false ] if ;    # trailing   \n\n\n\ndevice Cmd {\n      spawn ( -- )\n}";
const tidy = "#   head\nconst  X 1\n: alive? ( s:i32 -- bool )\n  s 0 i>  [ true ]\n  [ false ] if ;  # trailing\n\ndevice Cmd {\n  spawn ( -- )\n}\n";

test("a messy file becomes formatted with small line edits", async () => {
  const r = await runFmt(c, messy);
  expect(r).toEqual({ text: tidy });
  const es = edits(messy, tidy);
  expect(apply(messy, es)).toBe(tidy);
  expect(es.every(e => e.newText !== tidy)).toBe(true); // not a full replace
  expect(edits(tidy, tidy)).toEqual([]);
});

test("range formatting keeps only the edits on the selected lines", () => {
  const es = edits(messy, tidy, { from: 5, to: 5 });
  expect(es).toEqual([{ range: { start: { line: 5, character: 0 }, end: { line: 6, character: 0 } }, newText: "  s 0 i>  [ true ]\n" }]);
});

test("a parse error gives the K100 message and no text", async () => {
  const r = await runFmt(c, ": f ( -- f32 )\n  1.0");
  expect(r).toEqual({ error: expect.stringContaining("K100 syntax") });
  expect((r as any).error).toContain("close the open definition with ;");
});

test("trailing newline cases", () => {
  for (const [a, b] of [["a", "a\n"], ["a\n\n\n", "a\n"], ["\n\na\n", "a\n"], ["x  y\n\n", "x  y\n"]]) expect(apply(a, edits(a, b))).toBe(b);
});
