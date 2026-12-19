// Bakes a static glTF binary (.glb) into a .kmesh: one interleaved vertex buffer, u32 indices and at most
// one base-colour texture, ready to upload as-is (kiln/runtime/assets.ts parseKmesh reads it).
//   bun run scripts/bake-mesh.ts in.glb -o out.kmesh
//
// .kmesh (little-endian):
//   0  u32 magic "KMSH"   4 u32 version (1)   8 u32 vertex count   12 u32 index count   16 u32 image bytes
//   20 f32 min x y z      32 f32 max x y z
//   44 vertices, 36 bytes each: f32 position xyz, f32 normal xyz, f32 uv, u8 rgba colour (the material's
//      base colour factor). uv.x < 0 marks a vertex whose material has no texture: draw the colour alone.
//   then u32 indices, then the image file bytes (PNG or JPEG, as stored in the .glb).
//   Version 2 (a skinned model) then has 8 bytes per vertex: u8 joints x4, unorm8 weights x4 (a vertex of
//   an unskinned primitive has weight 0: drawn as baked), and the rig as UTF-8 JSON to the end of the file
//   (src/rig.ts Rig: joints, parents, rest pose, inverse bind matrices, clips). Version 1 readers that
//   check the file size reject it.
//
// What is baked: every triangle primitive of the default scene, with node transforms applied (a skinned
// node's transform is ignored, as glTF says, so a skinned model comes out in its bind pose). Missing
// normals are computed per triangle. The first material texture found is the mesh's texture; a primitive
// with another texture is drawn with its colour only. A skinned model also gets its joints, weights and clips
// (version 2, runtime/kinds/skinned.ts draws it). Not baked: morph targets, animations of non-joint nodes,
// cameras, other textures (normal, metallic-roughness), vertex colours, KHR extensions that a file requires.

import { mul, openGlb, readRig, trs, type Rig } from "../src/rig";

export const MAGIC = 0x48534d4b, STRIDE = 36, SKIN_STRIDE = 8;

// vs: per vertex [px py pz nx ny nz u v rgba(u32)]
// skinned: per vertex [j0 j1 j2 j3 w0 w1 w2 w3] and the rig (src/rig.ts), written as version 2
export function encodeKmesh(vs: number[][], indices: number[], image?: Uint8Array, skinned?: { skin: number[][]; rig: Rig }): Uint8Array {
  const img = image ?? new Uint8Array(0), n = vs.length, rig = skinned ? new TextEncoder().encode(JSON.stringify(skinned.rig, (_, v) => typeof v === "number" ? +v.toPrecision(7) : v)) : new Uint8Array(0);
  const end = 44 + n * STRIDE + indices.length * 4 + img.length;
  const out = new ArrayBuffer(end + (skinned ? n * SKIN_STRIDE + rig.length : 0)), dv = new DataView(out);
  const min = [0, 1, 2].map(k => vs.reduce((a, v) => Math.min(a, v[k]), Infinity)), max = [0, 1, 2].map(k => vs.reduce((a, v) => Math.max(a, v[k]), -Infinity));
  [MAGIC, skinned ? 2 : 1, n, indices.length, img.length].forEach((x, k) => dv.setUint32(k * 4, x, true));
  [...min, ...max].forEach((x, k) => dv.setFloat32(20 + k * 4, x, true));
  vs.forEach((v, i) => {
    const at = 44 + i * STRIDE;
    for (let k = 0; k < 8; k++) dv.setFloat32(at + k * 4, v[k], true);
    dv.setUint32(at + 32, v[8] >>> 0, true);
  });
  indices.forEach((x, k) => dv.setUint32(44 + n * STRIDE + k * 4, x, true));
  new Uint8Array(out, 44 + n * STRIDE + indices.length * 4).set(img);
  skinned?.skin.forEach((v, i) => {
    const sum = v[4] + v[5] + v[6] + v[7] || 1; // weights as unorm8, normalised again in the shader
    for (let k = 0; k < 4; k++) { dv.setUint8(end + i * SKIN_STRIDE + k, v[k]); dv.setUint8(end + i * SKIN_STRIDE + 4 + k, Math.round(v[4 + k] / sum * 255)); }
  });
  new Uint8Array(out, end + n * (skinned ? SKIN_STRIDE : 0)).set(rig);
  return new Uint8Array(out);
}

type M4 = number[]; // column-major
const point = (m: M4, p: number[]) => [0, 1, 2].map(r => m[r] * p[0] + m[4 + r] * p[1] + m[8 + r] * p[2] + m[12 + r]);
// normals: the cofactor matrix of the upper 3x3 (det times the inverse transpose), then normalised
const cof = (m: M4) => {
  const a = (r: number, c: number) => m[c * 4 + r];
  return [0, 1, 2].map(r => [0, 1, 2].map(c => {
    const r1 = (r + 1) % 3, r2 = (r + 2) % 3, c1 = (c + 1) % 3, c2 = (c + 2) % 3;
    return a(r1, c1) * a(r2, c2) - a(r1, c2) * a(r2, c1);
  }));
};
const norm = (v: number[]) => { const l = Math.hypot(...v) || 1; return v.map(x => x / l); };
const rgba = (c: number[]) => c.reduce((a, x, k) => a | (Math.round(Math.min(1, Math.max(0, x)) * 255) << (k * 8)), 0) >>> 0; // r in the low byte: unorm8x4

export function bakeGlb(glb: Uint8Array): Uint8Array {
  const { json, view, accessor } = openGlb(glb);
  if (json.extensionsRequired?.length) throw new Error(`unsupported required extensions: ${json.extensionsRequired.join(", ")}`);
  const rig = json.skins?.length ? readRig(glb) : undefined, skin: number[][] = [];
  const texOf = (mat: any) => mat?.pbrMetallicRoughness?.baseColorTexture?.index;
  let tex: number | undefined;
  const vs: number[][] = [], idx: number[] = [];
  const visit = (ni: number, parent: M4) => {
    const node = json.nodes[ni], m = mul(parent, trs(node));
    if (node.mesh !== undefined) {
      const mm = node.skin !== undefined ? trs({}) : m, nm = cof(mm), flip = (mm[0] * nm[0][0] + mm[4] * nm[0][1] + mm[8] * nm[0][2]) < 0;
      for (const p of json.meshes[node.mesh].primitives) {
        if ((p.mode ?? 4) !== 4) continue; // triangles only
        const mat = json.materials?.[p.material], t = texOf(mat);
        if (t !== undefined) tex ??= t;
        const textured = t !== undefined && t === tex, colour = rgba(mat?.pbrMetallicRoughness?.baseColorFactor ?? [1, 1, 1, 1]);
        const pos = accessor(p.attributes.POSITION), nrm = p.attributes.NORMAL !== undefined ? accessor(p.attributes.NORMAL) : undefined;
        const uv = textured && p.attributes.TEXCOORD_0 !== undefined ? accessor(p.attributes.TEXCOORD_0) : undefined;
        const ids = p.indices !== undefined ? accessor(p.indices).map(x => x[0]) : pos.map((_, k) => k);
        const base = vs.length;
        const js = rig && node.skin !== undefined && p.attributes.JOINTS_0 !== undefined ? accessor(p.attributes.JOINTS_0) : undefined;
        const ws = js && accessor(p.attributes.WEIGHTS_0);
        if (rig) pos.forEach((_, k) => skin.push(js ? [...js[k], ...ws![k]] : [0, 0, 0, 0, 0, 0, 0, 0])); // no joints: weight 0, drawn unskinned
        pos.forEach((q, k) => vs.push([...point(mm, q), ...(nrm ? norm(nm.map(r => r[0] * nrm[k][0] + r[1] * nrm[k][1] + r[2] * nrm[k][2])) : [0, 0, 0]), ...(uv ? uv[k] : [-1, -1]), colour]));
        for (let k = 0; k + 2 < ids.length; k += 3) {
          const tri = flip ? [ids[k], ids[k + 2], ids[k + 1]] : [ids[k], ids[k + 1], ids[k + 2]];
          idx.push(...tri.map(x => x + base));
          if (nrm) continue;
          // no normals in the file: add the face normal to each corner (flat when corners aren't shared)
          const [a, b, c] = tri.map(x => vs[x + base]), u = [0, 1, 2].map(j => b[j] - a[j]), w = [0, 1, 2].map(j => c[j] - a[j]);
          const n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
          for (const v of [a, b, c]) for (let j = 0; j < 3; j++) v[3 + j] += n[j];
        }
        if (!nrm) for (let k = base; k < vs.length; k++) vs[k].splice(3, 3, ...norm(vs[k].slice(3, 6)));
      }
    }
    for (const c of node.children ?? []) visit(c, m);
  };
  for (const n of json.scenes[json.scene ?? 0].nodes) visit(n, trs({}));
  if (!idx.length) throw new Error("no triangles in the default scene");
  const img = tex !== undefined ? json.images[json.textures[tex].source] : undefined;
  if (img && img.bufferView === undefined) throw new Error("the texture is an external file; embed it in the .glb");
  return encodeKmesh(vs, idx, img && view(img.bufferView).bytes, rig && { skin, rig });
}

if (import.meta.main) {
  const [src, flag, out] = process.argv.slice(2);
  if (!src || flag !== "-o" || !out) { console.error("usage: bun run scripts/bake-mesh.ts in.glb -o out.kmesh"); process.exit(2); }
  const bytes = bakeGlb(new Uint8Array(await Bun.file(src).arrayBuffer()));
  await Bun.write(out, bytes);
  const d = new DataView(bytes.buffer);
  console.log(JSON.stringify({ ok: true, out, bytes: bytes.length, vertices: d.getUint32(8, true), indices: d.getUint32(12, true), image: d.getUint32(16, true) }));
}
