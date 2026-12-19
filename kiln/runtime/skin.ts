// The renderer's clip sampler (runtime/kinds/skinned.ts): the same maths as src/rig.ts (locals, blend,
// skinMatrices; same operation order, so the same float64 results), without allocating. A rig is prepared
// once into typed arrays; keyframe lookups are a binary search with a per-channel hint (the last segment
// found, tried first); poses and joint matrices go into scratch buffers owned by the prepared rig.
import { wrap, type Rig } from "../src/rig";

type Ch = { o: number; n: number; step: boolean; times: Float64Array; values: Float64Array; hint: number };
export type Skin = {
  J: number; parents: Int32Array; order: Int32Array; base: Float64Array; ibm: Float64Array; rest: Float64Array;
  clips: { duration: number; channels: Ch[] }[];
  a: Float64Array; b: Float64Array; m: Float64Array; g: Float64Array; bind: Float32Array;   // scratch, and the bind pose's matrices
};
const SLOT = { translation: 0, rotation: 3, scale: 7 }, LERPED = [0, 1, 2, 7, 8, 9];

export function prepare(rig: Rig): Skin {
  const J = rig.joints.length, base = new Float64Array(J * 16);
  rig.base.forEach((m, j) => m && base.set(m, j * 16));
  const s: Skin = {
    J, parents: Int32Array.from(rig.parents), order: Int32Array.from(rig.order), base, ibm: Float64Array.from(rig.ibm), rest: Float64Array.from(rig.rest.flat()),
    clips: rig.clips.map(c => ({ duration: c.duration, channels: c.channels.map(ch => ({
      o: ch.joint * 10 + SLOT[ch.path], n: ch.path === "rotation" ? 4 : 3, step: ch.step, times: Float64Array.from(ch.times), values: Float64Array.from(ch.values), hint: 0 })) })),
    a: new Float64Array(J * 10), b: new Float64Array(J * 10), m: new Float64Array(16), g: new Float64Array(J * 16), bind: new Float32Array(J * 16),
  };
  s.a.set(s.rest); matrices(s, s.a, s.bind, 0);
  return s;
}

// k: the last keyframe at or before t (0 when t is before the first), as src/rig.ts channel()'s scan finds it
function seg(c: Ch, t: number) {
  const ts = c.times, n = ts.length, h = c.hint;
  if (ts[h] <= t && (h + 1 >= n || ts[h + 1] > t)) return h;
  if (h + 2 < n && ts[h + 1] <= t && ts[h + 2] > t) return c.hint = h + 1;
  let lo = 0, hi = n - 1;   // largest k with ts[k] <= t, or 0
  if (!(ts[0] <= t)) return c.hint = 0;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (ts[mid] <= t) lo = mid; else hi = mid - 1; }
  return c.hint = lo;
}
function slerp(p: Float64Array, a: number, q: Float64Array, b: number, f: number, out: Float64Array, o: number) {
  let d = p[a] * q[b] + p[a + 1] * q[b + 1] + p[a + 2] * q[b + 2] + p[a + 3] * q[b + 3];
  const sgn = d < 0 ? -1 : 1; d *= sgn;
  let wa = 1 - f, wb = f * sgn;
  if (d < 0.9995) { const th = Math.acos(d), s = Math.sin(th); wa = Math.sin((1 - f) * th) / s; wb = Math.sin(f * th) / s * sgn; }
  let l = 0;
  for (let j = 0; j < 4; j++) { out[o + j] = p[a + j] * wa + q[b + j] * wb; l += out[o + j] ** 2; }
  l = Math.sqrt(l) || 1;
  for (let j = 0; j < 4; j++) out[o + j] /= l;
}
// local TRS of every joint for clip id (1-based; 0 or unknown: bind pose) at time t, into out
export function sample(s: Skin, clip: number, t: number, out: Float64Array) {
  out.set(s.rest);
  const c = s.clips[clip - 1];
  if (!c) return out;
  const tt = wrap(t, c.duration);
  for (const ch of c.channels) {
    const k = seg(ch, tt), n = ch.n, ts = ch.times, v = ch.values, o = ch.o;
    if (ch.step || k + 1 >= ts.length || tt <= ts[0]) { for (let j = 0; j < n; j++) out[o + j] = v[k * n + j]; continue; }
    const f = (tt - ts[k]) / (ts[k + 1] - ts[k]), a = k * n, b = a + n;
    if (n === 3) for (let j = 0; j < 3; j++) out[o + j] = v[a + j] + (v[b + j] - v[a + j]) * f;
    else slerp(v, a, v, b, f, out, o);
  }
  return out;
}
// a = blend(a, b, w) in place (src/rig.ts blend: translation and scale lerped, rotation slerped)
export function blendInto(a: Float64Array, b: Float64Array, w: number) {
  if (w <= 0) return a;
  if (w >= 1) { a.set(b); return a; }
  for (let o = 0; o < a.length; o += 10) {
    for (const j of LERPED) a[o + j] = a[o + j] + (b[o + j] - a[o + j]) * w;
    slerp(a, o + 3, b, o + 3, w, a, o + 3);
  }
  return a;
}
// out = x * y, column-major 4x4 at offsets, unrolled in src/rig.ts mul's summation order. x is affine (bottom row
// 0 0 0 1: joint globals, glTF node transforms), so its zero terms are left out (the same values, up to the sign of a 0);
// mulA: y affine too (a joint's local TRS)
function mul(x: Float64Array, xo: number, y: Float64Array, yo: number, out: Float64Array | Float32Array, oo: number) {
  out[oo + 0] = x[xo + 0] * y[yo + 0] + x[xo + 4] * y[yo + 1] + x[xo + 8] * y[yo + 2] + x[xo + 12] * y[yo + 3];
  out[oo + 1] = x[xo + 1] * y[yo + 0] + x[xo + 5] * y[yo + 1] + x[xo + 9] * y[yo + 2] + x[xo + 13] * y[yo + 3];
  out[oo + 2] = x[xo + 2] * y[yo + 0] + x[xo + 6] * y[yo + 1] + x[xo + 10] * y[yo + 2] + x[xo + 14] * y[yo + 3];
  out[oo + 3] = y[yo + 3];
  out[oo + 4] = x[xo + 0] * y[yo + 4] + x[xo + 4] * y[yo + 5] + x[xo + 8] * y[yo + 6] + x[xo + 12] * y[yo + 7];
  out[oo + 5] = x[xo + 1] * y[yo + 4] + x[xo + 5] * y[yo + 5] + x[xo + 9] * y[yo + 6] + x[xo + 13] * y[yo + 7];
  out[oo + 6] = x[xo + 2] * y[yo + 4] + x[xo + 6] * y[yo + 5] + x[xo + 10] * y[yo + 6] + x[xo + 14] * y[yo + 7];
  out[oo + 7] = y[yo + 7];
  out[oo + 8] = x[xo + 0] * y[yo + 8] + x[xo + 4] * y[yo + 9] + x[xo + 8] * y[yo + 10] + x[xo + 12] * y[yo + 11];
  out[oo + 9] = x[xo + 1] * y[yo + 8] + x[xo + 5] * y[yo + 9] + x[xo + 9] * y[yo + 10] + x[xo + 13] * y[yo + 11];
  out[oo + 10] = x[xo + 2] * y[yo + 8] + x[xo + 6] * y[yo + 9] + x[xo + 10] * y[yo + 10] + x[xo + 14] * y[yo + 11];
  out[oo + 11] = y[yo + 11];
  out[oo + 12] = x[xo + 0] * y[yo + 12] + x[xo + 4] * y[yo + 13] + x[xo + 8] * y[yo + 14] + x[xo + 12] * y[yo + 15];
  out[oo + 13] = x[xo + 1] * y[yo + 12] + x[xo + 5] * y[yo + 13] + x[xo + 9] * y[yo + 14] + x[xo + 13] * y[yo + 15];
  out[oo + 14] = x[xo + 2] * y[yo + 12] + x[xo + 6] * y[yo + 13] + x[xo + 10] * y[yo + 14] + x[xo + 14] * y[yo + 15];
  out[oo + 15] = y[yo + 15];
}
function mulA(x: Float64Array, xo: number, y: Float64Array, yo: number, out: Float64Array | Float32Array, oo: number) {
  out[oo + 0] = x[xo + 0] * y[yo + 0] + x[xo + 4] * y[yo + 1] + x[xo + 8] * y[yo + 2];
  out[oo + 1] = x[xo + 1] * y[yo + 0] + x[xo + 5] * y[yo + 1] + x[xo + 9] * y[yo + 2];
  out[oo + 2] = x[xo + 2] * y[yo + 0] + x[xo + 6] * y[yo + 1] + x[xo + 10] * y[yo + 2];
  out[oo + 3] = 0;
  out[oo + 4] = x[xo + 0] * y[yo + 4] + x[xo + 4] * y[yo + 5] + x[xo + 8] * y[yo + 6];
  out[oo + 5] = x[xo + 1] * y[yo + 4] + x[xo + 5] * y[yo + 5] + x[xo + 9] * y[yo + 6];
  out[oo + 6] = x[xo + 2] * y[yo + 4] + x[xo + 6] * y[yo + 5] + x[xo + 10] * y[yo + 6];
  out[oo + 7] = 0;
  out[oo + 8] = x[xo + 0] * y[yo + 8] + x[xo + 4] * y[yo + 9] + x[xo + 8] * y[yo + 10];
  out[oo + 9] = x[xo + 1] * y[yo + 8] + x[xo + 5] * y[yo + 9] + x[xo + 9] * y[yo + 10];
  out[oo + 10] = x[xo + 2] * y[yo + 8] + x[xo + 6] * y[yo + 9] + x[xo + 10] * y[yo + 10];
  out[oo + 11] = 0;
  out[oo + 12] = x[xo + 0] * y[yo + 12] + x[xo + 4] * y[yo + 13] + x[xo + 8] * y[yo + 14] + x[xo + 12];
  out[oo + 13] = x[xo + 1] * y[yo + 12] + x[xo + 5] * y[yo + 13] + x[xo + 9] * y[yo + 14] + x[xo + 13];
  out[oo + 14] = x[xo + 2] * y[yo + 12] + x[xo + 6] * y[yo + 13] + x[xo + 10] * y[yo + 14] + x[xo + 14];
  out[oo + 15] = 1;
}
// skinning matrices (global x inverse bind) of a local pose, as floats at out[o..o + 16 * joints)
export function matrices(s: Skin, pose: Float64Array, out: Float32Array, o: number) {
  const { m, g, parents, base, ibm } = s;
  for (let i = 0; i < s.order.length; i++) {
    const j = s.order[i], p = j * 10, x = pose[p + 3], y = pose[p + 4], z = pose[p + 5], w = pose[p + 6], sx = pose[p + 7], sy = pose[p + 8], sz = pose[p + 9];
    m[0] = (1 - 2 * (y * y + z * z)) * sx; m[1] = 2 * (x * y + z * w) * sx; m[2] = 2 * (x * z - y * w) * sx; m[3] = 0;
    m[4] = 2 * (x * y - z * w) * sy; m[5] = (1 - 2 * (x * x + z * z)) * sy; m[6] = 2 * (y * z + x * w) * sy; m[7] = 0;
    m[8] = 2 * (x * z + y * w) * sz; m[9] = 2 * (y * z - x * w) * sz; m[10] = (1 - 2 * (x * x + y * y)) * sz; m[11] = 0;
    m[12] = pose[p]; m[13] = pose[p + 1]; m[14] = pose[p + 2]; m[15] = 1;
    const pj = parents[j];
    if (pj >= 0) mulA(g, pj * 16, m, 0, g, j * 16); else mulA(base, j * 16, m, 0, g, j * 16);
  }
  for (let j = 0; j < s.J; j++) mul(g, j * 16, ibm, j * 16, out, o + j * 16);
}
