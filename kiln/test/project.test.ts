// kiln project build|test|package and kiln new (src/project.ts), through the CLI: JSON lines, K-codes and exit 1
// on failure. The packaged pages (tiles from examples/tiles/kiln.json, the scaffold with its 2D host hooks, the UI
// menu by convention) open from disk headless (Playwright, Chromium) with zero errors and run.
import { test, expect, describe } from "bun:test";
import { existsSync, rmSync, mkdirSync } from "node:fs";

const root = new URL("../", import.meta.url).pathname, tmp = root + "build/project-test/";
const kiln = (...args: string[]) => {
  const r = Bun.spawnSync(["bun", "src/cli.ts", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, lines: r.stdout.toString().trim().split("\n").filter(Boolean).map(l => JSON.parse(l)), err: r.stderr.toString() };
};
rmSync(tmp, { recursive: true, force: true }); mkdirSync(tmp, { recursive: true });

test("build and test a project from kiln.json; a broken one fails with K-codes", async () => {
  const b = kiln("project", "build", "examples/tiles", "--out", tmp + "tiles");
  expect(b).toMatchObject({ code: 0, lines: [{ ok: true, project: "tiles", bytes: expect.any(Number) }] });
  expect(existsSync(tmp + "tiles/tiles.wasm") && existsSync(tmp + "tiles/tiles.meta.json")).toBe(true);
  const t = kiln("project", "test", "examples/tiles");
  expect(t.code).toBe(0);
  expect(t.lines.at(-1)).toEqual({ project: "tiles", passed: 17, failed: 0 });

  await Bun.write(tmp + "broken/game.kiln", ": f ( -- i32 ) 1.0 ;\n");
  const bad = kiln("project", "build", tmp + "broken");
  expect(bad.code).toBe(1);
  expect(bad.lines[0].error).toMatch(/^K\d+ /);
  await Bun.write(tmp + "failing/game.kiln", ": two ( -- i32 ) 2 ;\ntest two-is-three { } [ two ] => { 3 } ;\n");
  const fail = kiln("project", "test", tmp + "failing");
  expect(fail.code).toBe(1);
  expect(fail.lines).toEqual([{ test: "two-is-three", status: "fail", expected: [3], actual: [2] }, { project: "failing", passed: 0, failed: 1 }]);
  expect(kiln("project", "build", tmp + "nowhere").lines[0]).toMatchObject({ error: "usage" });
}, 60_000);

test("package with a page template: the game goes where it says <!--KILN-->; a template without it is refused", async () => {
  await Bun.write(tmp + "paged/game.kiln", ": tick ( World -- World ) ;\nexport tick\n");
  await Bun.write(tmp + "paged/kiln.json", JSON.stringify({ page: "page.html" }));
  await Bun.write(tmp + "paged/page.html", "<!doctype html><title>Own</title><canvas id=gl></canvas>\n");
  expect(kiln("project", "package", tmp + "paged").lines[0]).toMatchObject({ error: "page-template", page: "page.html" });
  await Bun.write(tmp + "paged/page.html", "<!doctype html><title>Own</title><canvas id=gl></canvas><!--KILN-->\n");
  expect(kiln("project", "package", tmp + "paged").lines[0]).toMatchObject({ ok: true, page: "page.html" });
  const html = await Bun.file(tmp + "paged/build/paged.html").text();
  expect(html.startsWith("<!doctype html><title>Own</title><canvas id=gl></canvas><script id=\"kiln-runtime\">")).toBe(true);
  expect(html).toContain("window.kilnGame = g");
}, 60_000);

test("kiln new: a project whose tests pass and which builds its bindings; a second new refuses the folder", () => {
  expect(kiln("new", tmp + "starter").lines[0]).toMatchObject({ ok: true, files: ["kiln.json", "game.kiln", "host.ts"] });
  expect(kiln("project", "test", tmp + "starter").lines.at(-1)).toEqual({ project: "starter", passed: 2, failed: 0 });
  expect(kiln("project", "build", tmp + "starter").lines[0]).toMatchObject({ ok: true, bindings: "build/game.bindings.ts" });
  expect(existsSync(tmp + "starter/build/game.bindings.ts")).toBe(true);
  expect(kiln("new", tmp + "starter")).toMatchObject({ code: 2, lines: [{ error: "usage" }] });
}, 60_000);

const pw = await import("playwright").catch(() => null);
describe.skipIf(!pw || !existsSync(pw.chromium.executablePath()))("packaged pages (Playwright)", () => {
  test("tiles, the scaffold and the UI menu: one HTML file each, opened from disk, zero errors, running", async () => {
    const pages = [
      kiln("project", "package", "examples/tiles", "--out", tmp + "tiles").lines[0],
      kiln("project", "package", tmp + "starter").lines[0],
      kiln("project", "package", "examples/ui/menu.kiln", "--out", tmp + "ui").lines[0],
    ];
    for (const p of pages) expect(p).toMatchObject({ ok: true });
    const browser = await pw!.chromium.launch();
    try {
      for (const p of pages) {
        const page = await browser.newPage({ viewport: { width: 800, height: 600 } }), errors: string[] = [];
        page.on("pageerror", (e: Error) => errors.push(e.message));
        page.on("console", (m: any) => { if (m.type() === "error") errors.push(m.text()); });
        await page.goto("file://" + root + p.out);
        await page.waitForFunction(() => (window as any).kilnGame?.session.tick > 10);
        await page.keyboard.down("ArrowRight"); await page.waitForTimeout(300); await page.keyboard.up("ArrowRight");
        const s = await page.evaluate(() => { const g = (window as any).kilnGame; return { renderer: g.renderer?.name ?? (g.ctx2d ? "2d" : null), tiles: g.frame.tiles?.draws,
          a11y: [...document.querySelectorAll(".kiln-a11y > button")].map(b => b.textContent), x: g.bind.columns["Pos.x"]?.[0] }; });
        if (p.project === "tiles") expect(s).toMatchObject({ renderer: expect.stringMatching(/WebGL2|WebGPU/), tiles: 1 });
        if (p.project === "starter") {
          expect(s).toMatchObject({ renderer: "2d" });
          expect(s.x).toBeGreaterThan(160);                          // the arrow key moved the square from the centre it was reset to
          const amber = await page.evaluate(() => { const c = document.querySelector("canvas")!, d = c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data;
            let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i] === 0xff && d[i + 1] === 0xb0 && d[i + 2] === 0) n++; return n; });
          expect(amber).toBeGreaterThan(500);                        // the box host.ts drew from the decoded Screen.box records
        }
        if (p.project === "menu") expect(s.a11y).toEqual(["Play", "Settings", "Quit"]);   // the UI pass and its ARIA mirror
        expect(errors).toEqual([]);
        await page.close();
      }
    } finally { await browser.close(); }
  }, 120_000);
});
