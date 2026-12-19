// Reading a Kiln draw list: the record layouts come from compile().memory.records (src/assets.ts, in the
// page's Meta as layout.records), the records from wasm memory in [memory.draw, draw_end). scene() reads
// a frame's list once: offsets per tag for the record kinds (runtime/kinds/mesh.ts, sprite.ts, registered in
// render.kinds like every other kind), and the game's camera record, blended with the frame's alpha.
// Plus what those kinds share: the Frame uniform (camera, light, interpolation alpha, fog) and GL helpers.
import { mat, type Camera, type Frame } from "./render";
import { lightUniform, LIGHT_FLOATS, LIGHT_WGSL, LIGHT_GLSL } from "./lights";

export type RecordField = { type: string; slots: number; at: number; prev?: number; name?: string }; // byte offsets in the record; name: the port parameter's, when given
export type RecordLayout = { tag: number; device: string; port: string; bytes: number; fields: RecordField[] };

// tagged draw list -> record offsets per tag. Untagged (one draw-list port) lists have a single layout.
export function readRecords(buf: ArrayBuffer, start: number, end: number, layouts: RecordLayout[]): Map<number, number[]> {
  const u32 = new Uint32Array(buf), out = new Map<number, number[]>(layouts.map(l => [l.tag, []]));
  const tagged = layouts.length > 1;
  for (let at = start; at < end; ) {
    const l = tagged ? layouts[u32[at >> 2] - 1] : layouts[0];
    if (!l) throw new Error(`bad draw record tag ${u32[at >> 2]} at byte ${at}`);
    if (!l.bytes || at + l.bytes > end) throw new Error("incomplete draw record");
    out.get(l.tag)!.push(at);
    at += l.bytes;
  }
  return out;
}

// field k of the record at byte rec: [prev..., cur...] floats (prev = cur when the field is not interpolated)
export function both(f32: Float32Array, rec: number, f: RecordField, out: number[] | Float32Array, o: number) {
  const c = (rec + f.at) >> 2, p = f.prev === undefined ? c : (rec + f.prev) >> 2;
  for (let j = 0; j < f.slots; j++) { out[o + j] = f32[p + j]; out[o + f.slots + j] = f32[c + j]; }
}
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

// fail loudly when a port doesn't have the shape a kind draws
export function expectShape(l: RecordLayout, slots: number[], what: string) {
  if (l.fields.length !== slots.length || l.fields.some((f, k) => f.slots !== slots[k]))
    throw new Error(`${l.device}.${l.port} can't be drawn as ${what}: expected fields of ${slots.join(", ")} slots, found ${l.fields.map(f => f.slots).join(", ")}`);
}

// the last camera record ( Eye Pos f32 -- : eye, target, vertical fov in degrees ), blended by alpha
export function gameCamera(f32: Float32Array, ats: number[], l: RecordLayout, alpha: number): { eye: number[]; at: number[]; fov: number } | null {
  const at = ats.at(-1);
  if (at === undefined) return null;
  const v: number[] = [];
  both(f32, at, l.fields[0], v, 0); both(f32, at, l.fields[1], v, 6);
  const mix = (o: number) => [0, 1, 2].map(j => v[o + j] + (v[o + 3 + j] - v[o + j]) * alpha);
  return { eye: mix(0), at: mix(6), fov: f32[(at + l.fields[2].at) >> 2] };
}

// One frame's draw list: records per tag, and the game camera (from the `camera` port, e.g. "Camera.look")
// as a render.ts Camera when the list has one. end: draw_end (tagged lists) or the end of the records.
export type Scene = { records: Map<number, number[]>; camera: Camera | null; count: number; alpha: number };
export function scene(sim: { memory: WebAssembly.Memory; f32: Float32Array; exports: Record<string, any> }, m: { draw: number; input?: number; records?: RecordLayout[] },
                      o: { alpha?: number; camera?: string; end?: number } = {}): Scene {
  if (!m.records) throw new Error("this program has no draw-list records (layout.records)");
  const end = o.end ?? sim.exports.draw_end?.value;
  if (end === undefined) throw new Error("an untagged draw list has no draw_end export: pass end");
  if (m.input !== undefined && end > m.input) throw new Error("Kiln.scene: draw list overflow");
  const alpha = o.alpha ?? 1, records = readRecords(sim.memory.buffer, m.draw, end, m.records);
  const cl = o.camera ? m.records.find(l => `${l.device}.${l.port}` === o.camera) : undefined;
  const g = cl ? gameCamera(sim.f32, records.get(cl.tag)!, cl, alpha) : null;
  return { records, alpha, count: [...records.values()].reduce((n, a) => n + a.length, 0),
    camera: g && { eye: g.eye, at: g.at, fovy: g.fov * Math.PI / 180, near: 0.05, far: 400 } };
}

// the Frame uniform from a submitted frame: f.camera (render.ts Camera), f.alpha (0..1, 1 = no blending),
// f.light (direction), f.sky (the fog colour; pass the same as the renderer's clear), f.fog (density),
// and the extra lights of runtime/lights.ts: f.ambient ({ sky, ground } hemisphere colours; default 0.38 grey,
// the old flat ambient), f.sun (directional strength; default 0.62) and f.lights (up to 8 point lights)
export function frameUniform(f: Frame, out: Float32Array, zeroToOne: boolean) {
  const c: Camera = f.camera, sky = f.sky ?? [0.62, 0.74, 0.82], light = f.light ?? [0.4, 0.9, 0.3];
  const v = mat.lookAt(c.eye, c.at, [0, 1, 0]), rl = Math.hypot(v[0], v[8]) || 1;
  out.set(mat.mul(mat.persp(c.fovy, f.width! / f.height!, c.near, c.far, zeroToOne), v), 0);
  out.set([...c.eye, 1, v[0] / rl, 0, v[8] / rl, 0, 0, 1, 0, 0, ...light, f.alpha ?? 1, ...sky, f.fog ?? 0.012], 16);
  lightUniform(f, out, 36, zeroToOne);
  return out;
}
export const FRAME_FLOATS = 36 + LIGHT_FLOATS;

// shader headers both record kinds share: the Frame uniform, 0xRRGGBBAA unpacking and distance fog
export const FRAME_WGSL = `
struct Frame { vp: mat4x4f, eye: vec4f, right: vec4f, up: vec4f, light: vec4f, fog: vec4f, ${LIGHT_WGSL.fields} }
@group(0) @binding(0) var<uniform> F: Frame;
fn rgba(c: u32) -> vec4f { return vec4f(f32(c >> 24u), f32((c >> 16u) & 255u), f32((c >> 8u) & 255u), f32(c & 255u)) / 255.0; }
fn fogged(c: vec3f, w: vec3f) -> vec4f { return vec4f(mix(c, F.fog.rgb, 1.0 - exp(-distance(w, F.eye.xyz) * F.fog.w)), 1.0); }
${LIGHT_WGSL.shade}`;
export const FRAME_GLSL = `#version 300 es
precision highp float;
layout(std140) uniform Frame { mat4 vp; vec4 eye; vec4 right; vec4 up; vec4 light; vec4 fog; ${LIGHT_GLSL.fields} } F;
vec4 rgba(uint c) { return vec4(float(c >> 24u), float((c >> 16u) & 255u), float((c >> 8u) & 255u), float(c & 255u)) / 255.0; }
vec4 fogged(vec3 c, vec3 w) { return vec4(mix(c, F.fog.rgb, 1.0 - exp(-distance(w, F.eye.xyz) * F.fog.w)), 1.0); }
${LIGHT_GLSL.shade}`;

// bind a program's Frame uniform block to binding 0 (each record kind binds its own Frame buffer there)
export function frameBlock(gl: WebGL2RenderingContext, p: WebGLProgram) { gl.uniformBlockBinding(p, gl.getUniformBlockIndex(p, "Frame"), 0); return p; }
// instanced float/uint attributes: [location, components, "f" | "u", byte offset]
export function glInstanceAttribs(gl: WebGL2RenderingContext, stride: number, attrs: [number, number, "f" | "u", number][]) {
  for (const [loc, n, t, off] of attrs) {
    gl.enableVertexAttribArray(loc);
    if (t === "u") gl.vertexAttribIPointer(loc, n, gl.UNSIGNED_INT, stride, off); else gl.vertexAttribPointer(loc, n, gl.FLOAT, false, stride, off);
    gl.vertexAttribDivisor(loc, 1);
  }
}
