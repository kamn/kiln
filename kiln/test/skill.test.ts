// Every ```kiln block in SKILL.md and skill/*.md compiles and its tests pass; ```kiln expect=Kxxx blocks fail with that code first.
import { test, expect } from "bun:test";
import { compile } from "../src/compile";
import { runTests } from "../src/cli";
import { skillDocs, skillBlocks } from "../scripts/skill-docs";

const dir = new URL("..", import.meta.url).pathname;
const docs = skillDocs(), blocks = skillBlocks();

test("the skill files have kiln examples, passing and failing", () => {
  expect(blocks.filter(b => !b.expect).length).toBeGreaterThanOrEqual(58);
  expect(blocks.filter(b => b.expect).length).toBeGreaterThanOrEqual(28);
});

test("SKILL.md's short error table only names codes skill/errors.md documents", () => {
  const core = docs[0].text.match(/^\| Error \|[\s\S]*?\n\n/m)![0];
  const full = docs.find(d => d.file === "skill/errors.md")!.text;
  for (const [, code, name] of core.matchAll(/^\| (K\d{3}) ([a-z-]+) \|/gm)) expect(full).toContain(`| ${code} | ${name} |`);
});

test("cross-references name skill files that exist, not old section numbers", () => {
  const files = new Set(docs.map(d => d.file));
  for (const d of docs) {
    expect(d.text.match(/\bsection \d+/g) ?? []).toEqual([]);
    for (const [, ref] of d.text.matchAll(/`(skill\/[\w-]+\.md)`/g)) expect(files.has(ref)).toBe(true);
  }
});

for (const b of blocks) {
  test(`${b.file} line ${b.line}${b.expect ? ` fails with ${b.expect}` : " compiles and its tests pass"}`, async () => {
    const c = compile(b.src, { tests: true, dir });
    if (b.expect) {
      expect(c.errors[0]?.error.split(" ")[0]).toBe(b.expect);
      return;
    }
    expect(c.errors).toEqual([]);
    expect((await runTests(c)).filter(r => r.status !== "pass")).toEqual([]);
  });
}
