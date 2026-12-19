// Offline tests for the portable 2D and 3D backends. Run the same projects
// through the packaged SDL and browser players with bun run spatial:test.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { bind } from "../runtime/bind";
import { makeInput } from "../runtime/input";
import { Session } from "../runtime/session";
import { Spatial } from "../runtime/spatial";
import { prepare } from "../native/build";
import { BOX3D } from "../src/host";
import { compileGame, page, project, scaffold } from "../src/project";
import { scenePackage, spatialLayout } from "../src/spatial";
import { runAll } from "../src/tests";

const root = resolve(import.meta.dir, "..");
const dir = mkdtempSync(join(tmpdir(), "kiln-spatial-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("all Kiln collision, impulse, camera, clipping and depth tests pass independently", async () => {
  let count = 0;
  const files = ["physics2d.kiln", "physics3d.kiln", "scene3d.kiln", "raster3d.kiln"];
  for (const folder of ["physics2d", "spatial"]) {
    for (const file of new Bun.Glob("*.kiln").scanSync(join(root, "std", folder))) files.push(folder + "/" + file);
  }
  for (const file of files) {
    const result = await runAll(join(root, "std", file), { contracts: true });
    expect(result.filter((t) => t.status !== "pass")).toEqual([]);
    count += result.length;
  }
  expect(count).toBeGreaterThanOrEqual(32);
});

test("2D has no external imports, a three-storey pile settles, and rollback reproduces launches", async () => {
  const p = await project(join(root, "examples/physics2d"));
  const g = await compileGame(p.main);
  expect(WebAssembly.Module.imports(new WebAssembly.Module(g.c.bytes! as BufferSource))).toEqual([]);
  const s = await Session.open(g.c.bytes!, g.meta, p.config.session);
  const col = (name: string, i: number) => s.sim.f32[s.m.columns.indexOf(name) * s.cap + i];
  for (let t = 0; t < 600; ++t) s.step({});
  expect(s.sim.physics).toBeUndefined();
  expect(col("Body2.pos.y", 6)).toBeCloseTo(10.78, 2);
  expect(col("Body2.pos.y", 14)).toBeCloseTo(8.3, 2);
  expect(Math.abs(col("Body2.velocity.y", 14))).toBeLessThan(0.05);
  const before = s.hash(),
    rec = s.startRecording();
  for (let t = 0; t < 160; ++t) s.step({ move: t < 32 ? -1 : 0, switch: t === 4, release: t === 33, burst: t === 80 });
  s.stopRecording();
  const after = s.hash();
  expect(after).not.toBe(before);
  expect(Math.abs(col("Body2.angle", 14))).toBeGreaterThan(0.01);
  s.call("draw");
  expect(s.hash()).toBe(after);
  s.replay(rec);
  expect(s.hash()).toBe(after);
  const plan = await prepare(p, "linux", join(dir, "drop-stage"));
  expect(plan).toMatchObject({ physics: false, spatial: false, raster: true });
});

test("the 2D example survives a full crane, blasts and repeated releases without a draw overflow", async () => {
  const p = await project(join(root, "examples/physics2d"));
  const g = await compileGame(p.main);
  const s = await Session.open(g.c.bytes!, g.meta, p.config.session);
  for (let t = 0; t < 700; ++t) {
    s.step({ release: t % 19 === 0, switch: t === 0, burst: t % 47 === 5, move: t % 300 < 150 ? 1 : -1 });
    if (t % 25 === 0) {
      s.call("draw");
      expect(s.sim.exports.draw_end.value).toBeLessThanOrEqual(s.m.input);
    }
  }
  for (const [i, kind] of s.m.kinds.entries())
    if (kind === "f32") expect(s.sim.f32.subarray(i * s.cap, (i + 1) * s.cap).every(Number.isFinite)).toBe(true);
  expect(s.sim.f32.subarray(s.cap + 6, 2 * s.cap).every((y) => y >= 2.4 && y < 11.1)).toBe(true);
});

test("3D scaffold runs its complete three-shot win and restart, binds Box3D and accepts both sticks", async () => {
  const starter = join(dir, "knockdown");
  await scaffold(starter, "3d");
  const p = await project(starter);
  const rs = await runAll(p.main, { includeModules: true });
  expect(rs.length).toBeGreaterThanOrEqual(8);
  expect(rs.filter((t) => t.status !== "pass")).toEqual([]);
  const input = makeInput(p.config.keys, { edges: ["shoot", "restart"] });
  const pad = { axes: [0.9, -1, 0.7, 0], buttons: [] };
  expect(input.take(pad)).toMatchObject({ slide: 0.9, lift: -1, orbit: 0.7 });
  expect(input.take(null)).toMatchObject({ slide: 0, lift: 0, orbit: 0 });
  const stage = join(dir, "knock-stage"),
    plan = await prepare(p, "linux", stage);
  expect(plan).toMatchObject({ spatial: true, raster: true, record: 20 });
  expect(plan.physics).toMatch(/^[a-f0-9]{64}$/);
  expect(await Bun.file(join(stage, "Physics.wasm")).bytes()).toEqual(await Bun.file(BOX3D).bytes());
  expect(await Bun.file(join(stage, "layout.hpp")).text()).toContain("maxBodies=32");
  p.config.session.dt = 1 / 30;
  const slow = join(dir, "speed-stage");
  await prepare(p, "macos", slow);
  expect(await Bun.file(join(slow, "layout.hpp")).text()).toContain("double dt=" + 1 / 30);
});

test("an untagged 3D list has a checked cursor and rendering cannot affect Box3D state", async () => {
  const p = await project(join(root, "examples/physics"));
  const g = await compileGame(p.main, { drawCursor: true });
  expect(!!g.meta.tagged).toBe(false);
  const s = await Session.open(g.c.bytes!, g.meta, p.config.session, { box3d: await Bun.file(BOX3D).bytes() });
  const scene = new Spatial(s.m, await scenePackage(s.m, g.dir, 320, 180));
  const draw = () => {
    s.call("draw");
    return scene.render(s.sim).slice();
  };
  const start = draw();
  expect(new Set(new Uint32Array(start.buffer)).size).toBeGreaterThan(200);
  const snap = s.snapshot();
  for (let i = 0; i < 90; ++i) s.step({ jump: i === 14, "move-x": 1, drop: i === 8 });
  const hash = s.hash(),
    end = draw();
  expect(hash).toBe(s.hash());
  expect(end).not.toEqual(start);
  expect(draw()).toEqual(end);
  s.restore(snap);
  expect(draw()).toEqual(start);
  s.sim.exports.draw_end.value = g.meta.input + 4;
  expect(() => scene.render(s.sim)).toThrow(/draw list/);
});

test("depth order, near-plane clipping, camera and model handles work without physics", async () => {
  await Bun.write(join(dir, "rock.kmesh"), Bun.file(join(root, "examples/assets/art/rock.kmesh")));
  const path = join(dir, "scene.kiln");
  await Bun.write(
    path,
    `
const MAX-ENTITIES 1
use std.scene3d
asset rock "rock.kmesh"
layer Host Camera draw-list Scene3D draw-list ;
: setup ( -- ) +Camera +Scene3D
  0.0 0.0 3.0 v3 0.0 0.0 0.0 v3 60.0 Camera.look
  0x000000ffu 0x000000ffu Scene3D.sky
  0.0 0.0 0.0 v3 0.0 Scene3D.shadows ;
: near-object ( -- ) +Scene3D  0.0 0.0 1.0 v3 0.42 0.42 0.42 v3 0xff3322ffu box3 ;
: far-object ( -- ) +Scene3D   0.0 0.0 0.0 v3 0.9 0x2211ffffu sphere3 ;
: draw ( World -- World ) +Camera +Scene3D  setup near-object far-object ;
: reverse-order ( World -- World ) +Camera +Scene3D  setup far-object near-object ;
: clipped ( World -- World ) +Camera +Scene3D
  setup -0.1 -0.1 2.7 v3 0.1 -0.1 2.7 v3 0.0 0.24 3.3 v3 0xffffffffu Scene3D.triangle ;
: model ( World -- World ) +Camera +Scene3D
  setup rock 0.0 -0.3 0.0 v3 1.0 1.0 1.0 v3 0.0 up3 0xffffffffu Scene3D.model ;
: slope ( World -- World ) +Camera +Scene3D
  setup 1.0 0.03 0.15 v3 0.4 Scene3D.light
  -1.0 -1.0 0.0 v3 1.0 -1.0 0.0 v3 0.0 1.0 0.0 v3 0xffcc11ffu Scene3D.triangle ;
: sunlit ( World -- World ) +Camera +Scene3D
  slope 0.0 0.0 0.0 v3 3.0 Scene3D.shadows ;
export draw reverse-order clipped model slope sunlit
`,
  );
  const g = await compileGame(path);
  const s = await Session.open(g.c.bytes!, g.meta, { entities: 1, per_tick: [] });
  const package3 = await scenePackage(s.m, g.dir, 160, 90),
    gfx = new Spatial(s.m, package3);
  expect(new WebAssembly.Module(package3.wasm as BufferSource)).toBeInstanceOf(WebAssembly.Module);
  const draw = (name: string) => {
    s.call(name);
    return gfx.render(s.sim).slice();
  };
  const image = draw("draw"),
    center = (45 * 160 + 80) * 4;
  expect(image[center]).toBeGreaterThan(image[center + 2]);
  expect(image).toEqual(draw("reverse-order"));
  // A single plane seen at grazing incidence should never shade itself.
  expect(draw("slope")).toEqual(draw("sunlit"));
  for (const entry of ["model", "clipped"]) {
    const pixels = new Uint32Array(draw(entry).buffer);
    const lit = pixels.filter((x) => x !== 0xff000000).length;
    expect(lit).toBeGreaterThan(30);
    expect(lit).toBeLessThan(pixels.length);
  }
  expect(bind(s.sim, s.m).draw.ports).toContain("Scene3D.model");
  const bad = structuredClone(s.m);
  bad.records!.find((r) => r.port === "solid")!.fields[0].type = "v3";
  expect(() => spatialLayout(bad)).toThrow(/solid expects/);
  await expect(scenePackage(s.m, g.dir, 4096, 4096)).rejects.toThrow(/32 MiB/);
  const p = await project(path, join(dir, "model-web"));
  p.config.renderer = "3d";
  p.config.session = { entities: 1, per_tick: [] };
  const stage = join(dir, "model-stage");
  expect(await prepare(p, "macos", stage)).toMatchObject({ spatial: true, physics: false, raster: false });
  expect(await Bun.file(join(stage, "data", "scene.kbin")).bytes()).toEqual(new Uint8Array(package3.meshes));
  const { report } = await page(p);
  expect(report.assets).toBe(1);
  expect(report.box3d).toBeUndefined();
  const missing = structuredClone(s.m);
  missing.assets![0].path = "missing.kmesh";
  await expect(scenePackage(missing, g.dir, 160, 90)).rejects.toThrow(/Missing mesh missing.kmesh/);
  await Bun.write(join(g.dir, "missing.kmesh"), "truncated");
  await expect(scenePackage(missing, g.dir, 160, 90)).rejects.toThrow(/Cannot load missing.kmesh/);
  const rock = await Bun.file(join(g.dir, "rock.kmesh")).bytes();
  new DataView(rock.buffer, rock.byteOffset, rock.byteLength).setUint32(rock.byteLength - 4, 0xffffffff, true);
  await Bun.write(join(g.dir, "missing.kmesh"), rock);
  await expect(scenePackage(missing, g.dir, 160, 90)).rejects.toThrow(/Invalid triangle indices/);
});

test("a small Canvas overlay selects one art size, interpolated 3D positions are blended in Kiln", async () => {
  const path = join(dir, "slide.kiln");
  await Bun.write(
    path,
    `
const MAX-ENTITIES 1
use std.canvas
component Pos v3 interpolated
device Screen { cube ( Pos f32 v3 f32 -- ) }
device Camera { look ( v3 v3 f32 -- ) }
layer Host Canvas draw-list Screen draw-list Camera draw-list ;
system move ( p:Pos -- Pos )  p 1.0 0.0 0.0 v3 v3.add ;
system paint ( p:Pos -- ) +Screen  p 0.0 0.0 1.0 0.0 v3 0.0 Screen.cube ;
: tick ( World -- World )  [ move ] each ;
: draw ( World -- World ) +Canvas +Screen +Camera
  212.0 126.0 v2 Canvas.size
  0.0 0.0 3.0 v3 0.0 0.0 0.0 v3 60.0 Camera.look
  [ paint ] each ;
export tick draw
`,
  );
  const p = await project(path, join(dir, "slide-web"));
  p.config.renderer = "3d";
  const { html } = await page(p);
  const game = JSON.parse(html.match(/<script id="kiln-game" type="application\/json">([^<]*)<\/script>/)![1]);
  const size = { width: 212, height: 126 };
  expect(game.spatial).toMatchObject(size);
  expect(await prepare(p, "macos", join(dir, "slide-stage"))).toMatchObject({ ...size, spatial: true, physics: false });
  const s = await Session.open(Buffer.from(game.wasm, "base64"), game.meta, game.config.session);
  const renderer = new Spatial(game.meta, game.spatial);
  s.step({});
  s.call("draw");
  function center(alpha: number) {
    const image = renderer.render(s.sim, alpha);
    let sum = 0,
      count = 0;
    for (let i = 0; i < image.length; i += 4)
      if (image[i] > image[i + 2]) {
        sum += (i / 4) % size.width;
        count++;
      }
    expect(count).toBeGreaterThan(100);
    return sum / count;
  }
  const x0 = center(0),
    x1 = center(0.5),
    x2 = center(1);
  expect(x0).toBeCloseTo(105.5, 0);
  expect(x1 - x0).toBeGreaterThan(12);
  expect(x2 - x1).toBeGreaterThan(12);
  p.config.native = { width: 640 };
  await expect(page(p)).rejects.toThrow(/Canvas.size requests/);
});
