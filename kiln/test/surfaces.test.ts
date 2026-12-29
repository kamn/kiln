import { expect, test } from "bun:test";
import { compile } from "../src/compile";
import { program } from "../src/modules";
import { meta } from "../runtime/meta";
import { Session } from "../runtime/session";
import { bind } from "../runtime/bind";
import { toB64 } from "../runtime/load";
import { Library, type Archive } from "../runtime/library";
import { Node, Paint, Stage, View } from "../runtime/stage";
import { stream, Target, type Surfaces, type Uniforms, type Material } from "../runtime/surfaces";
import { pathPorts } from "../runtime/canvas2d";

async function stageBindings() {
  const src = `use std.stage
layer Test Store 2 buffers ;
expose composeStage stageLayout`;
  const c = compile(src), m = meta(program(src), c);
  expect(c.errors).toEqual([]);
  const session = await Session.open(c.bytes!, m, { per_tick: [] });
  return bind(session.sim, m);
}

test("stage composes parent poses in Kiln, culls, sorts glass and filters shadow casters", async () => {
  const k = await stageBindings(), draws: number[][] = [];
  const device = {
    prepare: () => ({ bindings: [] }), begin() {}, end() {},
    draw(_: unknown, __: Material, ___: Uniforms, ____: unknown, shared: Uniforms) {
      draws.push(Array.from((shared.modelMatrix as Float32Array).subarray(12, 15)));
    },
  } as unknown as Surfaces;
  const stage = new Stage(device, k, 0, 8);
  const view = new View(1, 0.1, 30);
  view.position.z = 8;
  view.update();
  const root = new Node();
  root.position.x = 1;
  const geo = { attributes: stream(new Float32Array([0,0,0, 1,0,0, 0,1,0]), { position: 3 }) };
  const solid = new Paint({ vertex: "", fragment: "" });
  const glass = new Paint({ ...solid.program, blend: "alpha" });
  for (const [x, z, paint] of [[0, 1, glass], [1, -1, glass], [-1, 0, solid], [30, 0, solid]] as const) {
    const child = new Node(geo, paint);
    child.position.set(x, 0, z);
    child.casts = paint === solid;
    root.add(child);
  }
  stage.render(root, view, null);
  expect(draws.splice(0)).toEqual([[0,0,0], [2,0,-1], [1,0,1]]);
  stage.render(root, view, null, true);
  expect(draws.splice(0)).toEqual([[0,0,0]]);
  root.visible = false;
  stage.render(root, view, null);
  expect(draws).toHaveLength(0);
  root.visible = true;
  expect(() => new Stage(device, k, 1, 2).render(root, view, null)).toThrow("capacity");
});

test("orthographic scale is independent of depth and viewport offsets match perspective", () => {
  const view = new View(Math.PI / 2, 1, 100, 2);
  view.position.z = 10;
  view.update();
  expect(view.project(2, 0, 5).x).toBeCloseTo(2 * view.project(2, 0, 0).x);
  view.halfHeight = 5;
  view.update();
  expect(view.project(2, 0, 5).x).toBeCloseTo(0.2);
  expect(view.project(2, 0, 0).x).toBeCloseTo(0.2);
  for (const height of [5, undefined]) {
    view.halfHeight = height;
    view.offsetX = 0.1;
    view.offsetY = -0.25;
    view.update();
    expect(view.project(0, 0, 0).x).toBeCloseTo(-0.2);
    expect(view.project(0, 0, 0).y).toBeCloseTo(-0.5);
  }
  const target = new Target(64, 64), old = target.color;
  target.resize(16, 32);
  expect(target.color).toBe(old);
  expect([target.depth?.width, target.depth?.height]).toEqual([16, 32]);
});

test("archive shares a part handle, preserves interleaved attributes and sign-extends compact buffers", async () => {
  const k = await stageBindings();
  const src = new Float32Array([0,1,2,0,1, 3,4,5,1,0, 6,7,8,0,0]);
  const data = toB64(new Uint8Array(src.buffer)), indices = toB64(new Uint8Array(new Uint16Array([0,2,1]).buffer));
  const part = { layer: 2, streams: [{ data, fields: { position: 3, uv: 2 } }], indices };
  const archive: Archive = {
    images: {}, models: { props: [{ name: "tin", parts: [part, { ...part, layer: 3 }] }] },
    buffers: { samples: { type: "i8", data: toB64(new Uint8Array([128, 255, 0, 127])) } },
  };
  const lib = new Library(archive, k.buffers), p = lib.ports;
  const id = p["Library.named"]("props", "tin");
  expect(p["Library.model"]("props", 0)).toBe(id);
  expect(p["Library.parts"](id)).toBe(2);
  const first = p["Library.part"](id, 0);
  expect(p["Library.part"](id, 0)).toEqual(first);
  expect(p["Library.part"](id, 1).layer).toBe(3);
  const copy = new Library(archive, k.buffers);
  expect(copy.ports["Library.part"](id, 0)).toEqual(first);
  const geo = lib.shapes.at(first.shape);
  expect(geo.indices).toEqual(new Uint16Array([0,2,1]));
  expect(geo.attributes.uv.offset).toBe(3);
  expect(geo.attributes.position.stream).toBe(geo.attributes.uv.stream);
  expect(geo.attributes.position.stream.data).toEqual(src);
  p["Library.copy"]("samples", 4);
  expect(Array.from(k.buffers.ints(4))).toEqual([-128, -1, 0, 127]);
  expect(() => stream(src, { position: 2 })).toThrow("stride");
  expect(() => stream(src, { normal: 5 })).toThrow("width");
});

test("path commands follow the active canvas and use the supplied image from that page", () => {
  const calls: string[] = [];
  const make = (id: string) => ({ drawImage: (img: unknown) => calls.push(id + ":" + img) }) as unknown as CanvasRenderingContext2D;
  let active = make("a");
  const paths = pathPorts(() => active, { 4: "texture" as unknown as CanvasImageSource });
  const draw = () => paths["Path.image"](4, { x: 1, y: 2 }, { x: 3, y: 4 });
  draw();
  active = make("b");
  draw();
  expect(calls).toEqual(["a:texture", "b:texture"]);
});
