// Build real browser and SDL packages, then replay identical input records.
// Chromium runs headlessly. SDL uses dummy drivers and a hidden readback.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, type Browser } from "playwright";
import { buildNative } from "../native/build";
import { bind } from "../runtime/bind";
import { Session, type Rec } from "../runtime/session";
import { BOX3D } from "../src/host";
import { compileGame, pack, project, scaffold, type Project } from "../src/project";

const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== "--recordings" || !args[1]))
  throw Error("Usage: bun run spatial:test [--recordings directory]");
const recordings = args.length ? resolve(args[1]) : undefined;
const root = resolve(import.meta.dir, ".."),
  temp = mkdtempSync(join(tmpdir(), "spatial-test-"));
const target = process.platform === "darwin" ? "macos" : "linux";
const hex = (n: number) => n.toString(16).padStart(8, "0");

async function recording(p: Project) {
  const g = await compileGame(p.main, { drawCursor: true });
  const s = await Session.open(g.c.bytes!, g.meta, p.config.session, { box3d: await Bun.file(BOX3D).bytes() });
  const rec = s.startRecording(),
    k = bind(s.sim, s.m);
  let sounds = 0;
  function step(input: Rec, edges = true) {
    s.step(input, edges);
    if (s.m.audio) sounds += k.audio().plays.length;
  }
  if (p.name === "playground") {
    for (let t = 0; t < 480; ++t)
      step({
        "move-x": t % 100 < 45 ? 1 : 0,
        "move-z": t % 90 > 50 ? -1 : 1,
        jump: t % 30 === 2,
        drop: t % 45 === 1,
        zap: t % 70 === 4,
        moon: t === 15,
        cut: t === 90,
        pop: t === 162,
      });
  } else {
    // The final command in each game's scenario is restart. Stop before
    // that so the captured frame reflects the impact or victory.
    const scenario = await Bun.file(join(p.dir, "game.play.scenario.json")).json();
    assert(scenario.script.at(-1).input.restart);
    for (const part of scenario.script.slice(0, -1))
      for (let t = 0; t < part.ticks; ++t) step(part.input ?? {}, t === 0);
    if (p.name === "knockdown") {
      assert.equal(k.resources["Range.score"], 15);
      assert.equal(k.resources["Range.shots"], 3);
    }
    assert(sounds > 0);
  }
  return { bytes: Buffer.concat(rec.ticks), hash: hex(s.hash()), ticks: s.tick, sounds };
}

async function inBrowser(browser: Browser, path: string, bytes: Buffer) {
  const page = await browser.newPage({ hasTouch: true, viewport: { width: 667, height: 375 } });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  try {
    await page.goto(pathToFileURL(resolve(path)).href);
    await page.waitForFunction(() => (window as any).kilnGame?.session.tick > 2);
    await page.evaluate(() => {
      (window as any).kilnGame.paused = true;
    });
    const read = () => page.evaluate(() => (window as any).kilnGame.input.take(null));
    const canvas = await page.locator("canvas#gl").boundingBox();
    assert(canvas && canvas.height > 225);
    const controls = await page.locator("#touch button").all();
    assert(controls.length >= 6);
    for (const button of controls) {
      const bounds = await button.boundingBox(),
        label = (await button.getAttribute("aria-label"))!;
      assert(bounds && bounds.y >= canvas.y + canvas.height && bounds.y + bounds.height <= 375.1);
      const axis = /-(neg|pos)$/.exec(label);
      if (axis) {
        await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
        await page.mouse.down();
        const name = label.slice(0, -4);
        assert.equal((await read())[name], axis[1] === "neg" ? -1 : 1);
        await page.mouse.up();
        assert.equal((await read())[name], 0);
      } else {
        await button.tap();
        assert.equal((await read())[label], true);
        assert.equal((await read())[label], false);
      }
    }
    await page.keyboard.press("Space");
    const result = await page.evaluate(async (records) => {
      const w = window as any,
        game = w.kilnGame;
      game.paused = true;
      await game.restart();
      const s = game.session,
        data = w.Kiln.b64(records),
        stride = s.m.record;
      for (let i = 0; i < data.length; i += stride) s.stepBytes(data.subarray(i, i + stride));
      await new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));
      const c = game.ctx2d;
      const pixels = new Uint32Array(c.getImageData(0, 0, c.canvas.width, c.canvas.height).data.buffer);
      let frame = 0x811c9dc5;
      for (const color of pixels) frame = Math.imul(frame ^ color, 0x01000193);
      return {
        hash: s.hash(),
        frame: frame >>> 0,
        colors: new Set(pixels).size,
        width: c.canvas.width,
        height: c.canvas.height,
      };
    }, bytes.toString("base64"));
    assert.deepEqual(errors, []);
    return result;
  } finally {
    await page.close();
  }
}

async function verify(p: Project, browser: Browser) {
  const app = await buildNative(p, target),
    html = await pack(p);
  const { bytes, hash, sounds, ticks } = await recording(p);
  const path = join(temp, p.name + ".bin");
  await Bun.write(path, bytes);
  const player = (...args: string[]) => {
    const r = Bun.spawnSync([resolve(app.out), ...args], { cwd: temp, stdout: "pipe", stderr: "pipe" });
    assert.equal(r.exitCode, 0, r.stderr.toString());
    return JSON.parse(r.stdout.toString());
  };
  const smoke = player("--self-test");
  assert.equal(smoke.ok, true);
  const hold = (key: string) => player("--headless", "40", "--hold", key);
  assert.deepEqual(hold("Space"), hold("pad:0"));
  const args = ["--headless", String(ticks), "--inputs", path];
  const result = player(...args);
  assert.deepEqual(result, player(...args));
  assert.equal(result.hash, hash);
  assert.equal(result.sounds, sounds);
  if (sounds) assert(result.peak > 0 && result.peak <= 1);
  assert.notEqual(result.frame, smoke.frame);
  const web = await inBrowser(browser, html.out, bytes);
  assert.equal(hex(web.hash), hash);
  assert.equal(web.width, result.width);
  assert.equal(web.height, result.height);
  assert(web.colors > 10);
  // These scenes use opaque fills and the shared Kiln rasterizers. Compare
  // the entire presented frame, including the Canvas HUD.
  assert.equal(hex(web.frame), result.frame);
  const report = { name: p.name, target, ...result, browser: hex(web.hash), browserFrame: hex(web.frame) };
  if (recordings) {
    await Bun.write(join(recordings, p.name + ".bin"), bytes);
    await Bun.write(join(recordings, p.name + ".json"), JSON.stringify(report, null, 2) + "\n");
  }
  console.log(JSON.stringify(report));
}

try {
  const starter = join(temp, "knockdown");
  await scaffold(starter, "3d");
  const browser = await chromium.launch({ headless: true });
  try {
    for (const game of [join(root, "examples/physics2d"), join(root, "examples/physics"), starter]) {
      await verify(await project(game, join(temp, "out")), browser);
    }
  } finally {
    await browser.close();
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
