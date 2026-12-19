// The agent guide: kiln/SKILL.md (the core) then the kiln/skill/*.md files in the order its index links them.
// Every file in skill/ must be linked from SKILL.md, so a new topic file can't be missed by an agent or the tests.
import { readFileSync, readdirSync } from "fs";

const KILN = new URL("..", import.meta.url).pathname;
export type Doc = { file: string; text: string };
// prove: a ```kiln prove block is also proved (test/prove-docs.test.ts): "" every obligation proved, or the K-code it shows
export type Block = { file: string; line: number; src: string; expect?: string; prove?: string };

export function skillDocs(): Doc[] {
  const core = readFileSync(`${KILN}SKILL.md`, "utf8");
  const linked = [...new Set([...core.matchAll(/\]\((skill\/[\w-]+\.md)\)/g)].map(m => m[1]))];
  const present = readdirSync(`${KILN}skill`).filter(f => f.endsWith(".md")).map(f => `skill/${f}`);
  const unlinked = present.filter(f => !linked.includes(f)), missing = linked.filter(f => !present.includes(f));
  if (unlinked.length || missing.length) throw new Error(`SKILL.md index: unlinked ${unlinked.join(" ")} missing ${missing.join(" ")}`);
  return [{ file: "SKILL.md", text: core }, ...linked.map(file => ({ file, text: readFileSync(`${KILN}${file}`, "utf8") }))];
}

export const docBlocks = (d: Doc): Block[] => [...d.text.matchAll(/^```kiln(?: expect=(K\d+))?( prove(?:=(K\d+))?)?\n([\s\S]*?)^```$/gm)].map(m => ({
  file: d.file, expect: m[1], src: m[4], line: d.text.slice(0, m.index).split("\n").length, ...(m[2] ? { prove: m[3] ?? "" } : {}),
}));

export const skillBlocks = (): Block[] => skillDocs().flatMap(docBlocks);
