// docs/kiln-guide.html is generated (scripts/build-guide.ts) and must be fresh; every Kiln block in it compiles and
// its tests pass, fails with its data-expect code, or is marked data-roadmap / data-sketch and skipped.
// Roadmap blocks may only appear in the Roadmap part, so a plan can never sit among the features.
import { test, expect } from "bun:test";
import { compile } from "../src/compile";
import { runTests } from "../src/cli";
import { buildGuide, OUT } from "../scripts/build-guide";

const dir = new URL("..", import.meta.url).pathname;
const html = await buildGuide();
const unesc = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const blocks = [...html.matchAll(/<code data-k([^>]*)>([\s\S]*?)<\/code>/g)].map(m => ({
  attrs: m[1], src: unesc(m[2]), at: m.index!, line: html.slice(0, m.index).split("\n").length,
  expect: m[1].match(/data-expect="(K\d+)"/)?.[1],
}));
const roadmapAt = html.indexOf('id="roadmap"');

test("docs/kiln-guide.html is up to date (run: bun run guide)", async () => {
  expect(await Bun.file(OUT).text()).toBe(html);
});

test("the guide has compiled examples, failing examples and a roadmap", () => {
  expect(roadmapAt).toBeGreaterThan(0);
  expect(blocks.filter(b => !/data-(roadmap|sketch)/.test(b.attrs) && !b.expect).length).toBeGreaterThanOrEqual(12);
  expect(blocks.filter(b => b.expect).length).toBeGreaterThanOrEqual(6);
});

test("roadmap blocks sit only in the Roadmap part", () => {
  const early = blocks.filter(b => b.attrs.includes("data-roadmap") && b.at < roadmapAt).map(b => b.line);
  expect(early).toEqual([]);
  const live = blocks.filter(b => !/data-(roadmap|sketch)/.test(b.attrs) && b.at > roadmapAt).map(b => b.line);
  expect(live).toEqual([]);
});

for (const b of blocks.filter(b => !/data-(roadmap|sketch)/.test(b.attrs))) {
  test(`guide line ${b.line}${b.expect ? ` fails with ${b.expect}` : " compiles and its tests pass"}`, async () => {
    const c = compile(b.src, { tests: true, dir });
    if (b.expect) {
      expect(c.errors[0]?.error.split(" ")[0]).toBe(b.expect);
      return;
    }
    expect(c.errors).toEqual([]);
    expect((await runTests(c)).filter(r => r.status !== "pass")).toEqual([]);
  });
}
