// The regular suite checks project negotiation and on-wire layouts offline.
// bun run native:test also links real executables and replays both examples.
import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compileGame, project, scaffold } from "../src/project";
import { bind } from "../runtime/bind";
import { runAll } from "../src/tests";
import { Session } from "../runtime/session";
import { buildNative, prepare } from "../native/build";
import { header, settings } from "../native/abi";
import { recordTypes } from "../native/ports";

const root = resolve(import.meta.dir, "..");
const dir = mkdtempSync(join(tmpdir(), "kiln-native-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const out = join(dir, "out");
const cli = (...args: string[]) => {
  const r = Bun.spawnSync(["bun", "src/cli.ts", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, result: JSON.parse(r.stdout.toString().trim()) };
};

test("kiln new leaves the input record intact when a single entity draws multiple records", async () => {
  await scaffold(join(dir, "starter"));
  const p = await project(join(dir, "starter"), out);
  const g = await compileGame(p.main);
  const s = await Session.open(g.c.bytes!, g.meta, p.config.session);
  s.step({ right: true });
  const record = s.record();
  s.call("draw");
  expect(s.record()).toEqual(record);
  const commands = bind(s.sim, s.m).draw.list();
  expect(commands.map((d) => d.port)).toEqual(["Screen.clear", "Screen.box"]);
  const h = header(p, s, 0);
  expect(h).toContain("capacity=1,");
  expect(h).toContain('{"pad:15",');
  expect(h).toContain("V prev_pos;");
  expect(h).toContain("KILN_RASTER 0");
  expect(h).toContain("KILN_SHELL 0");
});

test("single-port draw_end is opt-in and writing past capacity cannot corrupt input", async () => {
  const path = join(dir, "overflow.kiln");
  await Bun.write(
    path,
    `const MAX-ENTITIES 1
input Pad { right:held }
device Screen { clear ( color:u32 -- ) }
layer Host Screen draw-list ;
: tick ( World -- World ) +Pad Pad.right? drop ;
: draw ( World -- World ) +Screen 6000 [ drop 0x01020304u Screen.clear ] times ;
export tick draw
`,
  );
  const plain = await compileGame(path);
  const legacy = await Session.open(plain.c.bytes!, plain.meta);
  expect(legacy.sim.exports.draw_end).toBeUndefined();
  const g = await compileGame(path, { drawCursor: true });
  const s = await Session.open(g.c.bytes!, g.meta, { per_tick: ["tick"] });
  s.write({ right: true });
  const record = s.record();
  s.call("draw");
  expect(s.record()).toEqual(record);
  expect(s.sim.exports.draw_end.value).toBeGreaterThan(s.m.input);
  expect(() => bind(s.sim, s.m).draw.list()).toThrow(/draw list overflow/);
});

test("derive a project with its own exports, art size, tick rate, bindings and optional resources", async () => {
  const p = await project(join(root, "examples/asteroids"), out);
  const g = await compileGame(p.main);
  const s = await Session.open(g.c.bytes!, g.meta, { ...p.config.session, dt: 0.02, args: { "Boot.seed": 77 } });
  const h = header(p, s, 1);
  expect(h).toContain("width=320, height=180");
  expect(h).toContain("capacity=128,");
  expect(h).toContain("w2c_game_tick(game,capacity,float(0.02))");
  expect(h).toContain("w2c_game_reset(game,capacity,77u)");
  expect(h).toContain("w2c_game_paint(game,capacity)");
  expect(h).toContain('"pad:14"');
  expect(h).toContain('"sounds/bang.wav"');
  const original = s.m.records!;
  expect(() => recordTypes({ ...s.m, records: [{ ...original[0], port: "custom" }] }, false)).toThrow(/Canvas.custom/);
  expect(() => recordTypes({ ...s.m, records: [{ ...original[0], bytes: 4 }] }, false)).toThrow(/expects/);
  p.config.keys.thrust = ["pad:32"];
  expect(() => header(p, s, 0)).toThrow(/pad:16/);
  p.config.native.width = 0;
  expect(() => settings(p)).toThrow(/native.width/);
});

test("reject unsafe extras, invalid targets, unsupported rendering and unmanaged output before linking", async () => {
  const game = join(dir, "plain");
  await scaffold(game);
  const p = await project(game, out);
  p.config.native = { extras: { "../escape.txt": "game.kiln" } };
  await expect(prepare(p, "linux", join(dir, "extra"))).rejects.toThrow(/Invalid asset path/);
  p.config.native.extras = { "data/game.kiln": "game.kiln" };
  await expect(prepare(p, "linux", join(dir, "extra"))).rejects.toThrow(/reserved/);
  const foreign = join(out, "linux/plain");
  mkdirSync(foreign, { recursive: true });
  await Bun.write(join(foreign, "keep"), "user data");
  await expect(buildNative(p, "linux")).rejects.toThrow(/not managed/);
  expect(await Bun.file(join(foreign, "keep")).text()).toBe("user data");
  expect(cli("build", game, "--target", "other")).toMatchObject({ code: 2, result: { error: "usage" } });
  expect(cli("build", "examples/tiles", "--target", "linux", "--out", out)).toMatchObject({
    code: 1,
    result: { error: "native-project", fix: expect.stringContaining("2D") },
  });
  const web = cli("project", "package", game, "--target", "web", "--out", out);
  expect(web).toMatchObject({ code: 0, result: { target: "web", project: "plain" } });
  expect(await Bun.file(join(out, "plain.html")).exists()).toBe(true);
});

test("portable starter needs only Kiln source and a manifest on both targets", async () => {
  const dest = join(dir, "portable");
  expect(cli("new", dest, "--2d")).toMatchObject({ code: 0, result: { files: ["game.kiln", "kiln.json"] } });
  expect((await runAll(join(dest, "game.kiln"))).map((t) => t.status)).toEqual(["pass", "pass"]);
  const p = await project(dest, out);
  const plan = await prepare(p, "macos", join(dir, "portable-stage"));
  expect(plan).toMatchObject({ raster: true, width: 320, height: 180, assets: 0 });
  const single = await project(join(dest, "game.kiln"), out);
  expect(await prepare(single, "linux", join(dir, "single-stage"))).toMatchObject({
    width: 320,
    height: 180,
    raster: true,
  });
  single.config.native = { width: 321 };
  await expect(prepare(single, "linux", join(dir, "bad-stage"))).rejects.toThrow(/Canvas.size requests/);
  const web = cli("build", dest, "--target", "web", "--out", out);
  expect(web).toMatchObject({ code: 0, result: { ok: true, raster: "std.raster" } });
  expect(await Bun.file(join(dir, "portable-stage/game.wasm")).bytes()).toEqual(
    await Bun.file(join(out, "portable.wasm")).bytes(),
  );
});

test("android target plans one APK, a valid package id and PNG-only images", async () => {
  const dest = join(dir, "my-game");
  expect(cli("new", dest, "--2d")).toMatchObject({ code: 0 });
  const p = await project(dest, out);
  expect(await prepare(p, "android", join(dir, "android-stage"))).toMatchObject({
    target: "android",
    binary: "my-game-android-arm64.apk",
    archive: "my-game-android-arm64.apk",
    package: "local.kiln.my_game",
    orientation: "landscape",
  });
  expect(settings({ ...p, name: "1abc" } as typeof p).package).toBe("local.kiln.g1abc");
  for (const bad of ["bad..id", "1abc.x", "single", "a.b-c", 7]) {
    p.config.native = { package: bad };
    expect(() => settings(p)).toThrow(/native.package/);
  }
  p.config.native = { package: "com.example.Game_2" };
  expect(settings(p).package).toBe("com.example.Game_2");
  p.config.native = { width: 180, height: 320 };
  expect(settings(p).orientation).toBe("portrait");

  const art = join(dir, "webp-game");
  await scaffold(art);
  await Bun.write(join(art, "tree.webp"), await new Bun.Image(await Bun.file(join(root, "examples/assets/art/tree.png")).bytes()).webp().bytes());
  await Bun.write(join(art, "game.kiln"), (await Bun.file(join(art, "game.kiln")).text()).replace(/^/, 'asset tree "tree.webp"\n'));
  const plan = await prepare(await project(art, out), "android", join(dir, "webp-stage"));
  expect(plan.webp).toBe(false);
  expect(await Bun.file(join(dir, "webp-stage/data/tree.webp.png")).exists()).toBe(true);

  const usage = cli("build", dest, "--target", "ios");
  expect(usage).toMatchObject({ code: 2, result: { error: "usage", fix: expect.stringContaining("android") } });
});

test("standard Kiln raster module tests still run independently of the games", async () => {
  const files = new Bun.Glob("*.kiln").scanSync(join(root, "std/raster"));
  const all = [];
  for (const file of files) all.push(...(await runAll(join(root, "std/raster", file), { contracts: true })));
  expect(all.filter((t) => t.status !== "pass")).toEqual([]);
  expect(all.length).toBeGreaterThan(15);
});
