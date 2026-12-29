// asset declarations, tagged draw records (mesh, sprite, camera), interpolated components, and the baked
// mesh format. The meadow demo (examples/assets/assets.kiln) hashes the same with and without interpolation.
import { test, expect } from "bun:test";
import { compile } from "../src/compile";
import { runTests } from "../src/cli";
import { hash } from "../src/snapshot";
import { bakeGlb } from "../scripts/bake-mesh";
import { parseKmesh } from "../runtime/assets";
import { readRecords } from "../runtime/records";
import { gameCamera } from "../runtime/records";

const root = new URL("../", import.meta.url).pathname;
const inst = async (bytes: Uint8Array) => (await WebAssembly.instantiate(bytes)).instance.exports as any;

const SCENE = `
asset ship "art/ship.png"
asset hull "models/hull.glb"
asset rock "art/rock.kmesh"
component Pos v3 interpolated
component Rot v3 interpolated
component Vel v3
device Screen { mesh ( Pos Rot v3 Asset u32 -- )  sprite ( Pos f32 f32 Asset u32 -- ) }
device Camera { look ( Pos Pos f32 -- ) }
layer Host  Screen draw-list  Camera draw-list ;
system move ( p:Pos r:Rot v:Vel -- Pos Rot )  p v v3.add  r 0.0 0.5 0.0 v3 v3.add ;
system draw-ship ( p:Pos r:Rot -- ) +Screen  p r  1.0 2.0 3.0 v3  hull 0x11223344 Screen.mesh ;
system draw-dot ( p:Pos -- ) +Screen  p 0.25 2.0 ship 0xffffffff Screen.sprite ;
system aim ( p:Pos -- ) +Camera  p 0.0 4.0 -8.0 v3 v3.add  p 60.0 Camera.look ;
: tick ( World -- World )  [ move ] each ;
: draw ( World -- World ) +Screen +Camera
  [ aim ] each  [ draw-ship ] each  [ draw-dot ] each  1.0 2.0 3.0 Pos 0.0 1.0 rock 0x00ff00ff Screen.sprite ;
export tick draw
test handles { }  [ ship rock ]  =>  { 1u Asset 3u Asset } ;
`;

test("asset declarations: u32 handles from 1 in declaration order, listed with path and kind", async () => {
  const c = compile(SCENE, { tests: true });
  expect(c.errors).toEqual([]);
  expect(c.assets).toEqual([
    { handle: 1, name: "ship", path: "art/ship.png", kind: "image" },
    { handle: 2, name: "hull", path: "models/hull.glb", kind: "gltf" },
    { handle: 3, name: "rock", path: "art/rock.kmesh", kind: "mesh" },
  ]);
  expect((await runTests(c)).map(r => r.status)).toEqual(["pass"]);
  // an Asset passes where a u32 is wanted, not the other way round
  expect(compile(`asset a "a.png"\n: h ( -- u32 )  a ;`).errors).toEqual([]);
  expect(compile(`asset a "a.png"\n: h ( x:u32 -- Asset )  x ;`).errors[0].error).toBe("K101 stack-mismatch");
  expect(compile(`asset a "a.txt"`).errors[0].error).toBe("K100 syntax");
  expect(compile(`asset a a.png`).errors[0].error).toBe("K100 syntax");
  expect(compile(`asset a "a.png"\nasset a "b.png"`).errors[0].error).toBe("K100 syntax");
  expect(compile(`component Hp i32 interpolated`).errors[0].fix).toContain("only f32 components");
});

test("tagged records: mesh, sprite and camera bytes, prev then cur for interpolated fields, draw_end", async () => {
  const c = compile(SCENE), m = c.memory!, e = await inst(c.bytes!);
  expect(m.tagged).toBe(true);
  expect(m.records!.map(r => [r.tag, `${r.device}.${r.port}`, r.bytes])).toEqual([[1, "Screen.mesh", 72], [2, "Screen.sprite", 44], [3, "Camera.look", 56]]);
  expect(m.records![0].fields).toEqual([
    { type: "Pos", slots: 3, at: 16, prev: 4 }, { type: "Rot", slots: 3, at: 40, prev: 28 },
    { type: "v3", slots: 3, at: 52 }, { type: "Asset", slots: 1, at: 64 }, { type: "u32", slots: 1, at: 68 }]);
  const f = new Float32Array(e.memory.buffer), u = new Uint32Array(e.memory.buffer), col = (name: string) => m.columns.indexOf(name) * m.max;
  f[col("Pos.x")] = 1; f[col("Pos.y")] = 2; f[col("Pos.z")] = 3; f[col("Vel.x")] = 0.5; f[col("Vel.z")] = -1;
  e.tick(1); e.tick(1);   // Pos 1,2,3 -> 1.5,2,2 -> 2,2,1; Rot.y 0 -> 0.5 -> 1
  e.draw(1);
  const d = m.draw / 4, words = (n: number) => [...u.slice(d + n, d + n + 1)];
  const at = (k: number) => f.slice(d + k, d + k + 3);
  // camera: tag 3, eye = Pos + (0, 4, -8) moves with the entity, target = Pos
  expect(words(0)).toEqual([3]);
  expect([...at(1), ...at(4)]).toEqual([1.5, 6, -6, 2, 6, -7]);
  expect([...at(7), ...at(10), f[d + 13]]).toEqual([1.5, 2, 2, 2, 2, 1, 60]);
  // mesh: tag 1, Pos prev/cur, Rot prev/cur, scale, asset 2, tint
  const k = 14;
  expect(u[d + k]).toBe(1);
  expect([...at(k + 1), ...at(k + 4), ...at(k + 7), ...at(k + 10), ...at(k + 13)]).toEqual([1.5, 2, 2, 2, 2, 1, 0, 0.5, 0, 0, 1, 0, 1, 2, 3]);
  expect([u[d + k + 16], u[d + k + 17]]).toEqual([2, 0x11223344]);
  // sprite: tag 2, Pos prev/cur, rotation, height, asset 1, tint
  const s = k + 18;
  expect(u[d + s]).toBe(2);
  expect([...at(s + 1), ...at(s + 4), f[d + s + 7], f[d + s + 8]]).toEqual([1.5, 2, 2, 2, 2, 1, 0.25, 2]);
  expect([u[d + s + 9], u[d + s + 10]]).toEqual([1, 0xffffffff]);
  // outside any each there is no entity: prev = cur
  const t = s + 11;
  expect([u[d + t], ...at(t + 1), ...at(t + 4), u[d + t + 9], u[d + t + 10]]).toEqual([2, 1, 2, 3, 1, 2, 3, 3, 0x00ff00ff]);
  expect(e.draw_end.value).toBe(m.draw + 56 + 72 + 44 + 44);
  // the runtime reads the same list
  const recs = readRecords(e.memory.buffer, m.draw, e.draw_end.value, m.records!);
  expect([...recs.values()].map(a => a.length)).toEqual([1, 2, 1]);
  const cam = gameCamera(f, recs.get(3)!, m.records![2], 0.5)!;
  expect(cam).toEqual({ eye: [1.75, 6, -6.5], at: [1.75, 2, 1.5], fov: 60 });
});

test("one draw-list port keeps the untagged layout and the old exports", () => {
  const c = compile(`component Pos v3\ndevice Screen { cube ( Pos f32 -- ) }\nlayer Host Screen draw-list ;\nsystem d ( p:Pos -- ) +Screen  p 1.0 Screen.cube ;\n: draw ( World -- World ) +Screen [ d ] each ;\nexport draw`);
  expect(c.memory!.tagged).toBe(false);
  expect(c.memory!.records![0]).toEqual({ tag: 1, device: "Screen", port: "cube", bytes: 16, fields: [{ type: "Pos", slots: 3, at: 0 }, { type: "f32", slots: 1, at: 12 }] });
  expect(WebAssembly.Module.exports(new WebAssembly.Module(c.bytes!)).map(x => x.name)).toEqual(["memory", "draw"]);
});

test("interpolation columns: outside the state, copied at the start of a tick, written by spawns", async () => {
  const src = `
component Pos v2 interpolated
component Vel v2
device Cmd { spawn ( Pos Vel -- ) }
layer Host Cmd world ;
system move ( p:Pos v:Vel -- Pos )  p v v2.add ;
: tick ( World -- World )  [ move ] each ;
: reset ( World -- World ) +Cmd  drop empty-world  5.0 6.0 Pos 1.0 0.0 Vel Cmd.spawn ;
: grow ( World -- World ) +Cmd  9.0 9.0 Pos 0.0 1.0 Vel Cmd.spawn ;
export reset tick grow`;
  const c = compile(src), m = c.memory!, e = await inst(c.bytes!);
  expect(m.columns).toEqual(["Pos.x", "Pos.y", "Vel.x", "Vel.y"]);              // no prev columns in the state
  expect(m.prev).toEqual({ Pos: 4 * m.max * 4 });                                // right after the columns
  const f = new Float32Array(e.memory.buffer), prev = (j: number, i: number) => f[(m.prev!.Pos + j * m.max * 4) / 4 + i];
  const cur = (j: number, i: number) => f[j * m.max + i];
  e.reset(4);
  expect([prev(0, 0), prev(1, 0), cur(0, 0), cur(1, 0)]).toEqual([5, 6, 5, 6]);  // a spawn writes prev too
  e.tick(4);
  expect([prev(0, 0), cur(0, 0)]).toEqual([5, 6]);
  e.grow(4);                                                                      // prev := cur, then the spawn
  expect([prev(0, 0), cur(0, 0), prev(0, 1), prev(1, 1)]).toEqual([6, 6, 9, 9]);
  e.tick(4);
  expect([prev(0, 0), cur(0, 0), prev(1, 1), cur(1, 1)]).toEqual([6, 7, 9, 10]);
  // the same program without interpolated: same columns, same state hash
  const p = compile(src.replace(" interpolated", "")), q = await inst(p.bytes!);
  q.reset(4); q.tick(4); q.grow(4); q.tick(4);
  expect(p.memory!.snapshot.hash).toBe(m.snapshot.hash);
  expect(hash({ memory: q.memory, layout: p.memory!.snapshot })).toBe(hash({ memory: e.memory, layout: m.snapshot }));
});

test("the meadow: Kiln tests pass, and 600 ticks hash the same with and without interpolation", async () => {
  const src = await Bun.file(root + "examples/assets/assets.kiln").text(), dir = root + "examples/assets";
  const c = compile(src, { dir, tests: true });
  expect(c.errors).toEqual([]);
  expect((await runTests(c)).filter(r => r.status !== "pass")).toEqual([]);
  const run = async (s: string) => {
    const k = compile(s, { dir }), e = await inst(k.bytes!), N = k.memory!.max;
    e.reset(N);
    for (let t = 0; t < 600; t++) { e.tick(N); e.draw(N); }
    return { h: hash({ memory: e.memory, layout: k.memory!.snapshot }), k, e };
  };
  const on = await run(src), off = await run(src.replace(/^(component \S+ .*?) interpolated/gm, "$1"));
  expect(off.k.memory!.prev).toBeUndefined();
  expect(on.h).toBe(off.h);
  // every record kind is there: 256 tiles + 12 rocks, 36 trees + 24 fireflies + the tail glow, 4 skinned foxes, 24 firefly lights, the lantern, 1 camera
  const m = on.k.memory!, recs = readRecords(on.e.memory.buffer, m.draw, on.e.draw_end.value, m.records!);
  expect(m.records!.map(r => `${r.device}.${r.port}:${recs.get(r.tag)!.length}`)).toEqual(["Screen.mesh:268", "Screen.sprite:61", "Screen.skinned:4", "Screen.light:24", "Screen.spot:1", "Camera.look:1"]);
});

test("bake-mesh: the Fox .glb becomes a .kmesh that parses back, with its texture", async () => {
  const glb = new Uint8Array(await Bun.file(root + "examples/assets/models/Fox/Fox.glb").arrayBuffer());
  const k = parseKmesh(bakeGlb(glb));
  expect([k.vertices, k.indexCount]).toEqual([1728, 1728]);
  expect([...k.image!.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);       // the embedded PNG
  expect(k.min.map(x => Math.round(x) + 0)).toEqual([-13, 0, -88]);
  expect(k.max.map(Math.round)).toEqual([13, 79, 67]);
  const f = new Float32Array(k.data.buffer, k.data.byteOffset, k.vertices * 9);
  for (let i = 0; i < k.vertices; i++) {
    expect(Math.abs(Math.hypot(f[i * 9 + 3], f[i * 9 + 4], f[i * 9 + 5]) - 1)).toBeLessThan(1e-4); // computed normals
    expect(f[i * 9 + 6]).toBeGreaterThanOrEqual(0);                                                  // textured uvs
  }
  expect(Math.max(...k.indices)).toBe(k.vertices - 1);
  const tile = parseKmesh(new Uint8Array(await Bun.file(root + "examples/assets/art/tile.kmesh").arrayBuffer()));
  expect([tile.vertices, tile.indexCount, tile.min, tile.max]).toEqual([4, 6, [-0.5, 0, -0.5], [0.5, 0, 0.5]]);
  expect(() => parseKmesh(new Uint8Array(64))).toThrow("not a .kmesh");
});

test("shader assets link only declared includes and preserve handles", async () => {
  const { loadAssets } = await import("../runtime/assets");
  const stage = compile(`
asset meshVS "fx/mesh.vert"
asset meshFS "fx/mesh.frag"
asset colour "fx/shared.glsl"
: shader ( -- Asset ) meshFS ;
`);
  expect(stage.errors).toEqual([]);
  expect(stage.assets!.map(a => a.kind)).toEqual(["shader", "shader", "shader"]);
  const files: Record<string, string> = {
    "fx/mesh.vert": "void main(){}",
    "fx/mesh.frag": '#include "shared.glsl"\nvoid main(){}',
    "fx/shared.glsl": "const float grey = .5;",
  };
  const get = (path: string) => new TextEncoder().encode(files[path]);
  const set = await loadAssets(stage.assets!, get);
  expect(set.get(2)).toEqual({ kind: "shader", source: "const float grey = .5;\nvoid main(){}" });
  files["fx/shared.glsl"] = '#include "mesh.frag"';
  await expect(loadAssets(stage.assets!, get)).rejects.toThrow("cyclic shader include");
  files["fx/shared.glsl"] = '#include "other.glsl"';
  await expect(loadAssets(stage.assets!, get)).rejects.toThrow("undeclared shader include");
});
