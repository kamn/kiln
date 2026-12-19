// Kiln.game (runtime/game.ts) on the ported tiles page, headless (Playwright, Chromium): default keys from the
// program's actions move the hero, a save in localStorage restores the exact state, and a save from another
// layout is refused with K203 before anything is restored. Skipped without Playwright's browsers.
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { existsSync } from "node:fs";
import { defaultKeys } from "../runtime/game";
import { compileGame } from "../src/project";

const pw = await import("playwright").catch(() => null);
const ready = !!pw && existsSync(pw.chromium.executablePath());
const docs = new URL("../../docs/", import.meta.url).pathname, root = new URL("../", import.meta.url).pathname;

test("default keys: arrows, WASD, the gamepad and a touch code per action; axes on the sticks", async () => {
  const tiles = (await compileGame(root + "examples/tiles/tiles.kiln")).meta;
  expect(defaultKeys(tiles)).toEqual({ left: ["ArrowLeft", "KeyA", "pad:14", "touch:left"], right: ["ArrowRight", "KeyD", "pad:15", "touch:right"],
    jump: ["Space", "ArrowUp", "KeyW", "pad:0", "touch:jump"] });
  const ast = (await compileGame(root + "examples/asteroids/asteroids.kiln")).meta;
  expect(defaultKeys(ast).turn).toEqual({ neg: ["ArrowLeft", "KeyA", "touch:left"], pos: ["ArrowRight", "KeyD", "touch:right"], axis: 0 });
});

describe.skipIf(!ready)("Kiln.game (Playwright)", () => {
  let browser: any;
  beforeAll(async () => { browser = await pw!.chromium.launch(); });
  afterAll(async () => { await browser?.close(); });

  test("tiles: keys move the hero; save, load and a refused save from another layout", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } }), errors: string[] = [];
    page.on("pageerror", (e: Error) => errors.push(e.message));
    page.on("console", (m: any) => { if (m.type() === "error") errors.push(m.text()); });
    await page.goto("file://" + docs + "kiln-tiles.html");
    await page.waitForFunction(() => (window as any).kilnTiles?.game.session.tick > 5);
    const x = () => page.evaluate(() => (window as any).kilnTiles.game.bind.columns["Pos.x"][0]);
    const x0 = await x();
    await page.click(".stage"); await page.keyboard.down("KeyD"); await page.waitForTimeout(500); await page.keyboard.up("KeyD");
    expect(await x()).toBeGreaterThan(x0 + 20);
    await page.setChecked("#pause", true);
    const saved = await page.evaluate(() => { const g = (window as any).kilnTiles.game; return { ...g.save("one"), hash: g.session.hash() }; });
    await page.setChecked("#pause", false);
    await page.keyboard.down("KeyA"); await page.waitForTimeout(300); await page.keyboard.up("KeyA");
    await page.setChecked("#pause", true);
    const back = await page.evaluate(() => { const g = (window as any).kilnTiles.game; const ok = g.load("one"); return { ok, hash: g.session.hash(), tick: g.session.tick, saves: g.saves() }; });
    expect(back).toMatchObject({ ok: true, hash: saved.hash, tick: saved.tick, saves: [{ slot: "one", compatible: true }] });
    const refused = await page.evaluate(() => {
      const g = (window as any).kilnTiles.game, k = "kiln:" + document.title + ":one", v = JSON.parse(localStorage.getItem(k)!);
      localStorage.setItem(k, JSON.stringify({ ...v, layout: v.layout ^ 1 }));
      try { g.load("one"); return "loaded"; } catch (e: any) { return JSON.parse(e.message); }
    });
    expect(refused).toMatchObject({ error: "K203 snapshot-mismatch", slot: "one" });
    expect(await page.evaluate(() => (window as any).kilnTiles.game.load("missing"))).toBe(false);
    expect(errors).toEqual([]);
    await page.close();
  }, 60_000);
});
