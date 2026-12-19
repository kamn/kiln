// Writes the playground's level mesh: a half-pipe of flat panels along z (0, 20, 40 and 60 degree slopes on each
// side), as pipe.glb (a glTF binary with one triangle mesh, which playground.kiln loads with data ... mesh and
// gives Box3D as a static mesh collider) and pipe-panels.json (each panel's centre, half extents and tilt about z,
// for drawing it as a thin box). Run: bun run examples/physics/make-level.ts
const here = new URL("./", import.meta.url).pathname, HALF_LEN = 4, W = 1.2;
type Panel = { at: number[]; half: number[]; angle: number };
const panels: Panel[] = [], quads: number[][][] = [];
const add = (x0: number, y0: number, x1: number, y1: number) => {
  const a = [x0, y0, -HALF_LEN], b = [x1, y1, -HALF_LEN], c = [x1, y1, HALF_LEN], d = [x0, y0, HALF_LEN];
  quads.push([a, c, b, a, d, c]);   // x0 < x1: counter-clockwise seen from above, so the normals point up
  panels.push({ at: [(x0 + x1) / 2, (y0 + y1) / 2, 0], half: [W / 2, 0.02, HALF_LEN], angle: Math.atan2(y1 - y0, x1 - x0) });
};
add(-W / 2, 0, W / 2, 0);
for (const side of [1, -1]) {
  let x = side * W / 2, y = 0;
  for (const deg of [20, 40, 60]) {
    const t = deg * Math.PI / 180, nx = x + side * W * Math.cos(t), ny = y + W * Math.sin(t);
    side > 0 ? add(x, y, nx, ny) : add(nx, ny, x, y);
    x = nx; y = ny;
  }
}
const pos = new Float32Array(quads.flat(2)), n = pos.length / 3;
const idx = new Uint32Array(Array.from({ length: n }, (_, k) => k));
const lo = [0, 1, 2].map(k => Math.min(...quads.flat().map(p => p[k]))), hi = [0, 1, 2].map(k => Math.max(...quads.flat().map(p => p[k])));
const json = {
  asset: { version: "2.0", generator: "kiln make-level.ts" }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ name: "pipe", mesh: 0 }],
  meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
  accessors: [{ bufferView: 0, componentType: 5126, count: n, type: "VEC3", min: lo, max: hi }, { bufferView: 1, componentType: 5125, count: n, type: "SCALAR" }],
  bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: pos.byteLength }, { buffer: 0, byteOffset: pos.byteLength, byteLength: idx.byteLength }],
  buffers: [{ byteLength: pos.byteLength + idx.byteLength }],
};
const pad = (b: Uint8Array, fill: number) => { const out = new Uint8Array(Math.ceil(b.length / 4) * 4).fill(fill); out.set(b); return out; };
const js = pad(new TextEncoder().encode(JSON.stringify(json)), 0x20), bin = pad(new Uint8Array([...new Uint8Array(pos.buffer), ...new Uint8Array(idx.buffer)]), 0);
const glb = new Uint8Array(12 + 8 + js.length + 8 + bin.length), dv = new DataView(glb.buffer);
dv.setUint32(0, 0x46546c67, true); dv.setUint32(4, 2, true); dv.setUint32(8, glb.length, true);
dv.setUint32(12, js.length, true); dv.setUint32(16, 0x4e4f534a, true); glb.set(js, 20);
dv.setUint32(20 + js.length, bin.length, true); dv.setUint32(24 + js.length, 0x004e4942, true); glb.set(bin, 28 + js.length);
await Bun.write(here + "pipe.glb", glb);
const r = (x: number) => Math.round(x * 1e6) / 1e6;
await Bun.write(here + "pipe-panels.json", "[\n" + panels.map(p => " " + JSON.stringify({ at: p.at.map(r), half: p.half.map(r), angle: r(p.angle) })).join(",\n") + "\n]\n");
console.log(JSON.stringify({ ok: true, triangles: n / 3, panels: panels.length, glbBytes: glb.length }));
