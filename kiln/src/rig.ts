// Skeletal animation data from a glTF binary: the skin (joints, parents, rest pose, inverse bind matrices)
// and the clips (translation/rotation/scale channels, LINEAR or STEP), plus the samplers that turn a clip
// and a time into a pose. Browser-safe (no Node imports): the compiler (src/anim.ts, clip names and baked
// bone tracks), the mesh baker (scripts/bake-mesh.ts writes the rig into a .kmesh) and the renderer
// (runtime/kinds/skinned.ts, bone matrices every frame) all use it.
//
// Names: a clip or joint name becomes a Kiln key by lowercasing it and turning every run of other
// characters than a-z 0-9 into "-" ("Walk" -> walk, "b_Head_05" -> b-head-05).
// Time: clips loop. sample() wraps t into [0, duration) first, the same way the wasm bone sampler does.
// Pose space: the glTF scene root (non-joint ancestors of the skeleton included), before the entity's
// position, rotation and scale.

export class RigError extends Error { constructor(msg: string, public fix: string) { super(msg); } }
export const MAX_JOINTS = 64; // the renderer's per-instance joint row (runtime/kinds/skinned.ts)

export type Channel = { joint: number; path: "translation" | "rotation" | "scale"; step: boolean; times: number[]; values: number[] };
export type Clip = { name: string; key: string; duration: number; channels: Channel[] };
// rest: per joint [tx ty tz, qx qy qz qw, sx sy sz]; base: for a joint whose parent is not a joint, the
// global transform of that parent (column-major), else null; order: parents before children
export type Rig = { joints: string[]; keys: string[]; parents: number[]; rest: number[][]; base: (number[] | null)[]; ibm: number[]; order: number[]; clips: Clip[] };

export const keyOf = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

// ---- the .glb container: JSON chunk, BIN chunk, accessors (also used by scripts/bake-mesh.ts) ----
const SIZE: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
const READ: Record<number, [number, (d: DataView, o: number) => number, number]> = { // bytes, reader, normalisation divisor
  5126: [4, (d, o) => d.getFloat32(o, true), 1], 5125: [4, (d, o) => d.getUint32(o, true), 4294967295],
  5123: [2, (d, o) => d.getUint16(o, true), 65535], 5121: [1, (d, o) => d.getUint8(o), 255],
};
export function openGlb(glb: Uint8Array) {
  const dv = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  if (glb.length < 12 || dv.getUint32(0, true) !== 0x46546c67 || dv.getUint32(4, true) !== 2) throw new RigError("not a glTF 2.0 binary (.glb)", "export the model as .glb (glTF 2.0 binary)");
  let json: any, bin = new Uint8Array(0);
  for (let at = 12; at < dv.getUint32(8, true); ) {
    const len = dv.getUint32(at, true), type = dv.getUint32(at + 4, true), body = glb.subarray(at + 8, at + 8 + len);
    if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(body)); else if (type === 0x004e4942) bin = body;
    at += 8 + len;
  }
  const view = (i: number) => { const bv = json.bufferViews[i]; return { bytes: bin.subarray(bv.byteOffset ?? 0, (bv.byteOffset ?? 0) + bv.byteLength), stride: bv.byteStride }; };
  const accessor = (i: number): number[][] => {
    const a = json.accessors[i], k = SIZE[a.type], [bytes, read, div] = READ[a.componentType] ?? [];
    if (!k || !read || a.sparse || a.bufferView === undefined) throw new RigError(`accessor ${i}: unsupported (${a.type} ${a.componentType}${a.sparse ? ", sparse" : ""})`, "re-export without sparse accessors");
    const v = view(a.bufferView), d = new DataView(v.bytes.buffer, v.bytes.byteOffset, v.bytes.byteLength), stride = v.stride ?? k * bytes;
    return Array.from({ length: a.count }, (_, n) => Array.from({ length: k }, (_, c) => {
      const x = read(d, (a.byteOffset ?? 0) + n * stride + c * bytes);
      return a.normalized ? x / div : x;
    }));
  };
  return { json, view, accessor };
}

// a .glb's triangles in its default scene, in world space: 3 corners per triangle, counter-clockwise seen from the
// front (a mirroring node transform is undone). For collision meshes: data level v3[] mesh "level.glb" (src/data.ts).
export function glbTriangles(glb: Uint8Array): number[][] {
  const { json, accessor } = openGlb(glb), out: number[][] = [];
  const visit = (ni: number, parent: M4) => {
    const node = json.nodes[ni], m = mul(parent, trs(node));
    const det = m[0] * (m[5] * m[10] - m[9] * m[6]) - m[4] * (m[1] * m[10] - m[9] * m[2]) + m[8] * (m[1] * m[6] - m[5] * m[2]);
    for (const p of node.mesh !== undefined ? json.meshes[node.mesh].primitives : []) {
      if ((p.mode ?? 4) !== 4) continue; // triangles only
      const pos = accessor(p.attributes.POSITION).map(q => [0, 1, 2].map(r => m[r] * q[0] + m[4 + r] * q[1] + m[8 + r] * q[2] + m[12 + r]));
      const ids = p.indices !== undefined ? accessor(p.indices).map(x => x[0]) : pos.map((_, k) => k);
      for (let k = 0; k + 2 < ids.length; k += 3) out.push(pos[ids[k]], pos[ids[det < 0 ? k + 2 : k + 1]], pos[ids[det < 0 ? k + 1 : k + 2]]);
    }
    for (const c of node.children ?? []) visit(c, m);
  };
  for (const n of json.scenes[json.scene ?? 0].nodes) visit(n, compose([0, 0, 0], [0, 0, 0, 1], [1, 1, 1]));
  return out;
}

// ---- matrices (column-major 4x4) ----
type M4 = number[];
export const mul = (a: M4, b: M4) => Array.from({ length: 16 }, (_, i) => { const c = i >> 2, r = i & 3; let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k]; return s; });
export const compose = (t: number[], q: number[], s: number[]): M4 => {
  const [x, y, z, w] = q, [sx, sy, sz] = s;
  return [(1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
          2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
          2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0, t[0], t[1], t[2], 1];
};
export const trs = (n: any): M4 => n.matrix ?? compose(n.translation ?? [0, 0, 0], n.rotation ?? [0, 0, 0, 1], n.scale ?? [1, 1, 1]);
const I4 = trs({});

// the skin of the default scene's skinned mesh node, and every animation that drives its joints
export function readRig(glb: Uint8Array): Rig {
  const { json, accessor } = openGlb(glb);
  const skins: any[] = json.skins ?? [];
  if (!skins.length) throw new RigError("the model has no skin", "rig the mesh (an armature with JOINTS_0/WEIGHTS_0) or draw it with a static mesh port");
  if (skins.length > 1) throw new RigError(`the model has ${skins.length} skins; one is supported`, "join the meshes onto one armature before exporting");
  const skin = skins[0], nodes: number[] = skin.joints;
  if (nodes.length > MAX_JOINTS) throw new RigError(`the skin has ${nodes.length} joints; at most ${MAX_JOINTS} are supported`, `simplify the armature to ${MAX_JOINTS} joints or fewer`);
  const parentOf = new Map<number, number>();
  json.nodes.forEach((n: any, i: number) => (n.children ?? []).forEach((c: number) => parentOf.set(c, i)));
  const global = (i: number | undefined): M4 => i === undefined ? I4 : mul(global(parentOf.get(i)), trs(json.nodes[i]));
  const jointOf = new Map(nodes.map((n, j) => [n, j]));
  const parents = nodes.map(n => jointOf.get(parentOf.get(n)!) ?? -1);
  const base = nodes.map((n, j) => parents[j] < 0 ? global(parentOf.get(n)) : null);
  const rest = nodes.map(n => {
    const d = json.nodes[n];
    if (d.matrix) throw new RigError(`joint ${d.name ?? n} has a matrix transform`, "export joints with translation/rotation/scale (TRS), not matrices");
    return [...(d.translation ?? [0, 0, 0]), ...(d.rotation ?? [0, 0, 0, 1]), ...(d.scale ?? [1, 1, 1])];
  });
  const ibm = skin.inverseBindMatrices !== undefined ? accessor(skin.inverseBindMatrices).flat() : nodes.flatMap(() => I4);
  const order: number[] = [], seen = new Set<number>();
  const visit = (j: number) => { if (seen.has(j)) return; if (parents[j] >= 0) visit(parents[j]); seen.add(j); order.push(j); };
  nodes.forEach((_, j) => visit(j));
  const joints = nodes.map((n, j) => json.nodes[n].name ?? `joint${j}`);
  const clips = (json.animations ?? []).map((a: any, k: number): Clip => {
    const name = a.name ?? `clip${k}`;
    const channels = a.channels.filter((c: any) => jointOf.has(c.target.node) && c.target.path !== "weights").map((c: any): Channel => {
      const s = a.samplers[c.sampler], interp = s.interpolation ?? "LINEAR";
      if (interp === "CUBICSPLINE") throw new RigError(`clip ${name} uses CUBICSPLINE interpolation`, "re-export the animation with LINEAR (or STEP) interpolation, e.g. bake/resample it in Blender");
      return { joint: jointOf.get(c.target.node)!, path: c.target.path, step: interp === "STEP", times: accessor(s.input).map(x => x[0]), values: accessor(s.output).flat() };
    });
    return { name, key: keyOf(name), duration: Math.max(0, ...channels.map((c: Channel) => c.times.at(-1)!)), channels };
  });
  const rig: Rig = { joints, keys: joints.map(keyOf), parents, rest, base, ibm, order, clips };
  const names = [...rig.keys, ...clips.map((c: Clip) => c.key)], dup = names.find((k, i) => !k || names.indexOf(k) !== i);
  if (dup !== undefined) throw new RigError(`two clips or joints share the Kiln name "${dup}" (or a name is empty)`, "rename the clips/joints in the model so their lowercase names differ");
  return rig;
}

// ---- sampling ----
// t into [0, duration): t - floor(t / d) * d. Bind pose (no clip) for an unknown id or an empty clip.
export const wrap = (t: number, d: number) => d > 0 ? t - Math.floor(t / d) * d : 0;

function channel(c: Channel, t: number, out: number[], o: number) {
  const n = c.path === "rotation" ? 4 : 3, ts = c.times;
  let k = 0;
  while (k + 1 < ts.length && ts[k + 1] <= t) k++;
  if (c.step || k + 1 >= ts.length || t <= ts[0]) { for (let j = 0; j < n; j++) out[o + j] = c.values[k * n + j]; return; }
  const f = (t - ts[k]) / (ts[k + 1] - ts[k]), a = k * n, b = a + n;
  if (n === 3) { for (let j = 0; j < 3; j++) out[o + j] = c.values[a + j] + (c.values[b + j] - c.values[a + j]) * f; return; }
  slerp(c.values, a, c.values, b, f, out, o);
}
function slerp(p: number[], a: number, q: number[], b: number, f: number, out: number[], o: number) {
  let d = p[a] * q[b] + p[a + 1] * q[b + 1] + p[a + 2] * q[b + 2] + p[a + 3] * q[b + 3];
  const sgn = d < 0 ? -1 : 1; d *= sgn;
  let wa = 1 - f, wb = f * sgn;
  if (d < 0.9995) { const th = Math.acos(d), s = Math.sin(th); wa = Math.sin((1 - f) * th) / s; wb = Math.sin(f * th) / s * sgn; }
  let l = 0;
  for (let j = 0; j < 4; j++) { out[o + j] = p[a + j] * wa + q[b + j] * wb; l += out[o + j] ** 2; }
  l = Math.sqrt(l) || 1;
  for (let j = 0; j < 4; j++) out[o + j] /= l;
}

// local TRS of every joint (10 numbers each) for clip id (1-based; 0 = bind pose) at time t
// (raw: t as given, not wrapped, so t = duration is the clip's last pose)
export function locals(rig: Rig, clip: number, t: number, raw = false): number[] {
  const out = rig.rest.flat(), c = rig.clips[clip - 1];
  if (!c) return out;
  const tt = raw ? t : wrap(t, c.duration);
  for (const ch of c.channels) channel(ch, tt, out, ch.joint * 10 + (ch.path === "translation" ? 0 : ch.path === "rotation" ? 3 : 7));
  return out;
}
// blend two poses: w = 0 is a, w = 1 is b (translation and scale lerped, rotation slerped)
export function blend(a: number[], b: number[], w: number): number[] {
  if (w <= 0) return a;
  if (w >= 1) return b;
  const out = a.slice();
  for (let o = 0; o < a.length; o += 10) {
    for (const j of [0, 1, 2, 7, 8, 9]) out[o + j] = a[o + j] + (b[o + j] - a[o + j]) * w;
    slerp(a, o + 3, b, o + 3, w, out, o + 3);
  }
  return out;
}
// global joint matrices (scene space) of a local pose
export function globals(rig: Rig, pose: number[]): M4[] {
  const g: M4[] = [];
  for (const j of rig.order) {
    const p = pose.slice(j * 10, j * 10 + 10), m = compose(p.slice(0, 3), p.slice(3, 7), p.slice(7, 10));
    g[j] = mul(rig.parents[j] >= 0 ? g[rig.parents[j]] : rig.base[j]!, m);
  }
  return g;
}
// skinning matrices (global x inverse bind), written as floats at out[o..o + 16 * joints)
export function skinMatrices(rig: Rig, pose: number[], out: Float32Array, o: number) {
  globals(rig, pose).forEach((g, j) => out.set(mul(g, rig.ibm.slice(j * 16, j * 16 + 16)), o + j * 16));
}
// a joint's position in scene space for one clip and time (the compile-time bone track baker, src/anim.ts)
export const jointPos = (rig: Rig, clip: number, t: number, joint: number, raw = false) => globals(rig, locals(rig, clip, t, raw))[joint].slice(12, 15);
