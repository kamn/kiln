// Every scenario example in the agent guide (SKILL.md, skill/*.md) is played and passes: a ```json block that is a
// scenario ({ script, expect }) must say what it runs on, ```json scenario=<file under kiln/ | a program below>.
// (testing.md once showed `"never": true` with `"op": "finite"`, which fails at tick 0 on every finite game.)
import { test, expect } from "bun:test";
import { dirname } from "node:path";
import { compile } from "../src/compile";
import { game, runScenario, type Scenario } from "../src/scenario";
import { skillDocs } from "../scripts/skill-docs";

const root = new URL("..", import.meta.url).pathname;
const PROGRAMS: Record<string, string> = {
  walker: `const MAX-ENTITIES 4
component Pos v2
input Pad { right:held  jump:pressed  push:axis  aim:point }
resource Stats { jumps:i32 }
event Jumped { } cap 4
device Cmd { spawn ( Pos -- ) }
layer Host  Cmd world ;
: reset ( World -- World ) +Cmd +Stats  drop empty-world  Stats.reset  0.0 0.0 Pos Cmd.spawn ;
system walk ( p:Pos -- Pos ) +Pad  p.x  Pad.right? [ 1.0 f+ ] when  Pad.push f+  p.y Pos ;
: tick ( World -- World ) +Pad +Stats +Jumped
  [ walk ] each  Pad.jump-pressed? [ Stats.jumps 1 i+ Stats.set-jumps  Jumped.emit ] when ;
export reset tick
`,
};

const blocks = skillDocs().flatMap(d => [...d.text.matchAll(/^```json( scenario=(\S+))?\n([\s\S]*?)^```$/gm)].map(m => {
  let json: unknown; try { json = JSON.parse(m[3]); } catch { json = undefined; }
  return { file: d.file, line: d.text.slice(0, m.index).split("\n").length, on: m[2], json: json as Scenario | undefined };
})).filter(b => b.on || (Array.isArray(b.json?.script) && Array.isArray(b.json?.expect)));

test("the guide has scenario examples, and each one names what it runs on", () => {
  expect(blocks.length).toBeGreaterThanOrEqual(3);
  expect(blocks.filter(b => !b.on).map(b => `${b.file}:${b.line}`)).toEqual([]);
});

for (const b of blocks) test(`${b.file} line ${b.line}: the scenario passes on ${b.on}`, async () => {
  const file = PROGRAMS[b.on!] === undefined ? root + b.on : undefined;
  const src = file ? await Bun.file(file).text() : PROGRAMS[b.on!], dir = file ? dirname(file) : root;
  const c = compile(src, { dir, contracts: true });
  expect(c.errors).toEqual([]);
  const rs = await runScenario(game(src, dir, c), b.json!, { entities: Math.min(100, c.memory!.max) }); // runScenarios' default n
  expect(rs.filter(r => !r.ok)).toEqual([]);
  expect(rs.length).toBeGreaterThanOrEqual(b.json!.expect.length);
});
