// Every ```kiln prove block of the skill docs is proved by kiln prove (every obligation `proved`), and every
// ```kiln prove=Kxxx block shows that code: the tutorial in skill/proofs.md can't drift from the prover.
import { test, expect } from "bun:test";
import { proveWords } from "../src/vc";
import { wordLines } from "../src/prove";
import { skillBlocks } from "../scripts/skill-docs";

const dir = new URL("..", import.meta.url).pathname;
const blocks = skillBlocks().filter(b => b.prove !== undefined);

test("the proofs tutorial has proved and refuted examples", () => {
  expect(blocks.filter(b => b.prove === "").length).toBeGreaterThanOrEqual(6);
  expect(blocks.filter(b => b.prove).length).toBeGreaterThanOrEqual(4);
});

for (const b of blocks) test(`${b.file} line ${b.line} ${b.prove ? `shows ${b.prove}` : "is proved"}`, async () => {
  const r = await proveWords(b.src, dir);
  expect(r.c.errors).toEqual([]);
  const lines = wordLines(r.words);
  if (b.prove) expect(lines.map(l => String(l.error ?? "").split(" ")[0])).toContain(b.prove);
  else expect(lines.filter(l => l.status !== "proved")).toEqual([]);
}, 30000);
