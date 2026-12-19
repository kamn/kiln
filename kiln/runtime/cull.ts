// Frustum culling for the mesh, sprite, skinned, cubes, bodies and shapes kinds: a bounding sphere against the camera's six planes, on the
// CPU while gathering instances, so records off screen are never uploaded or drawn. Presentation only.
// planes: from a column-major view-projection (Gribb-Hartmann), normalised; zeroToOne: WebGPU's 0..1 depth.
export function frustum(vp: number[], zeroToOne: boolean): Float32Array {
  const row = (r: number) => [vp[r], vp[4 + r], vp[8 + r], vp[12 + r]], [x, y, z, w] = [row(0), row(1), row(2), row(3)];
  const out = new Float32Array(24);
  [w.map((v, k) => v + x[k]), w.map((v, k) => v - x[k]), w.map((v, k) => v + y[k]), w.map((v, k) => v - y[k]),
   zeroToOne ? z : w.map((v, k) => v + z[k]), w.map((v, k) => v - z[k])].forEach((p, i) => {
    const l = Math.hypot(p[0], p[1], p[2]) || 1;
    out.set(p.map(v => v / l), i * 4);
  });
  return out;
}
// false when the sphere is wholly outside a plane
export function inside(P: Float32Array, x: number, y: number, z: number, r: number) {
  for (let i = 0; i < 24; i += 4) if (P[i] * x + P[i + 1] * y + P[i + 2] * z + P[i + 3] < -r) return false;
  return true;
}

// what a kind culls against: the camera, plus the shadow map's box when shadows are on (an off-screen caster
// still throws a shadow on screen). null: draw everything (frame.cull === false, or no camera)
import { viewProj } from "./render";
import { lightVP } from "./shadow";
export function cullerOf(f: { camera?: any; width?: number; height?: number; cull?: boolean; shadows?: boolean }) {
  if (f.cull === false || !f.camera) return null;
  const cam = frustum(viewProj(f.camera, f.width! / f.height!, false), false), sun = f.shadows ? frustum(lightVP(f as any, false), false) : null;
  return (x: number, y: number, z: number, r: number) => inside(cam, x, y, z, r) || (!!sun && inside(sun, x, y, z, r));
}

export type Keep = (x: number, y: number, z: number, r: number) => boolean;
// the records of a packed f32 list (n records of stride floats from float index at; position in the first 3
// floats) whose bounding sphere keep() passes, copied into a buffer kept between frames: what cubes, bodies and
// shapes upload instead of the whole list. radius(f32, o): a record's bounding radius. Returns the count kept, or
// -1 for "draw the list as it is": a long list (cubes: 100k records cost ~1.7 ms to test and copy) is probed first
// at every 64th record, and when none of those is outside, nothing is copied.
// ponytail: the probe can miss a few off-screen records (drawn anyway: harmless); a GPU cull pass if that matters
export function compact(f32: Float32Array, at: number, n: number, stride: number, keep: Keep, radius: (f32: Float32Array, o: number) => number, out: { buf: Float32Array }) {
  if (n > 4096) {
    let all = true;
    for (let o = at, end = at + n * stride, step = 64 * stride; o < end && all; o += step) all = keep(f32[o], f32[o + 1], f32[o + 2], radius(f32, o));
    if (all) return -1;
  }
  if (out.buf.length < n * stride) out.buf = new Float32Array(n * stride);
  const b = out.buf;
  let k = 0;
  for (let i = 0, o = at; i < n; i++, o += stride)
    if (keep(f32[o], f32[o + 1], f32[o + 2], radius(f32, o))) { for (let j = 0, d = k * stride; j < stride; j++) b[d + j] = f32[o + j]; k++; }
  return k;
}
