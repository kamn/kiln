// End-to-end target test, separate from the offline unit suite. The packaged
// builds run silently with no physical display, controllers or sound device.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { compileGame, pack, project, scaffold, type Project } from "../src/project";
import { bind } from "../runtime/bind";
import { Session, type Rec } from "../runtime/session";
import { buildNative } from "../native/build";

const target = process.platform === "darwin" ? "macos" : "linux";
const root = resolve(import.meta.dir, "..");
const tmp = mkdtempSync(join(tmpdir(), "kiln-verify-"));
const hex = (n: number) => n.toString(16).padStart(8, "0");

async function open(p: Project, file = p.main) {
  const g = await compileGame(file);
  return Session.open(g.c.bytes!, g.meta, p.config.session);
}

async function replay(p: Project) {
  const s = await open(p),
    r = s.startRecording();
  const k = bind(s.sim, s.m);
  let sounds = 0;
  const step = (input: Rec) => {
    s.step(input);
    sounds += k.audio().plays.length;
  };
  if (p.name === "asteroids") {
    for (let t = 0; t < 7461; t++) step({ thrust: t % 66 < 26, fire: t % 8 === 0, turn: t % 220 < 170 ? 0.75 : -0.5 });
    assert.deepEqual([k.resources["Score.points"], k.resources["Score.deaths"]], [156, 9]);
  } else {
    // The Kiln rehearsal steers the production game via ordinary inputs.
    const driver = await open(p, join(p.dir, "demo.kiln"));
    const actions = bind(driver.sim, driver.m).draw;
    for (let t = 0; t < 18000; t++) {
      const input: Rec = {};
      let done = false;
      driver.args = { "Trial.tick": t, "Trial.idle": 0, "Trial.gun": 0 };
      driver.call("demo");
      actions.each({
        "Driver.done"() {
          done = true;
        },
        "Driver.press"(k) {
          input[k] = true;
        },
        "Driver.axis"(k, v) {
          input[k] = v;
        },
      });
      if (done) break;
      driver.step(input);
      step(input);
    }
    assert.equal(k.resources["Run.kills"], 167);
    assert.equal(s.tick, 7461);
  }
  const data = Buffer.concat(r.ticks);
  return { data, ticks: s.tick, hash: hex(s.hash()), sounds };
}

function player(file: string, ...args: string[]) {
  const r = Bun.spawnSync([resolve(file), ...args], { cwd: tmp, stdout: "pipe", stderr: "pipe" });
  assert.equal(r.exitCode, 0, r.stderr.toString());
  return JSON.parse(r.stdout.toString());
}

async function verify(p: Project) {
  const app = await buildNative(p, target);
  const smoke = player(app.out, "--self-test");
  assert.equal(smoke.ok, true);
  const hold = (key: string) => player(app.out, "--headless", "24", "--hold", key);
  if (p.name === "starter") {
    const idle = player(app.out, "--headless", "24");
    const key = hold("ArrowRight");
    assert.deepEqual(key, hold("pad:15"));
    assert.notEqual(key.hash, idle.hash);
    assert.notEqual(key.frame, idle.frame);
    console.log(JSON.stringify({ game: p.name, target, keyboardAndPad: key.hash, idle: idle.hash }));
    return;
  }
  const { data, ticks, hash, sounds } = await replay(p);
  const input = join(tmp, p.name + ".bin");
  await Bun.write(input, data);
  const args = ["--headless", String(ticks), "--inputs", input];
  const run = player(app.out, ...args);
  assert.equal(run.hash, hash);
  assert.equal(run.sounds, sounds);
  assert(run.peak > 0 && run.peak <= 1);
  assert.notEqual(run.frame, smoke.frame);
  assert.deepEqual(run, player(app.out, ...args));

  const html = await pack(p);
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(pathToFileURL(resolve(html.out)).href);
    await page.waitForFunction(() => !!(window as any).kilnGame);
    await page.waitForFunction(() => (window as any).kilnGame.session.tick > 2);
    const webHash = await page.evaluate(
      async ({ records, ticks }) => {
        const w = window as any,
          game = JSON.parse(document.getElementById("kiln-game")!.textContent!);
        const s = await w.Kiln.Session.open(w.Kiln.b64(game.wasm), game.meta, game.config.session);
        const bytes = w.Kiln.b64(records),
          size = game.meta.record;
        for (let i = 0; i < ticks; ++i) s.stepBytes(bytes.subarray(i * size, (i + 1) * size));
        return s.hash();
      },
      { records: data.toString("base64"), ticks },
    );
    assert.equal(hex(webHash), hash);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ game: p.name, target, ...run, web: hex(webHash) }));
  } finally {
    await browser.close();
  }
}

try {
  const starter = join(tmp, "starter");
  await scaffold(starter, true);
  for (const game of [starter, join(root, "examples/asteroids")]) {
    const p = await project(game, join(tmp, "out"));
    delete p.config.bindings;
    await verify(p);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
