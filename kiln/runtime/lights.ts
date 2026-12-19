// Lighting for the lit record kinds (mesh, skinned): the directional light (frame.light, unchanged), a
// hemisphere ambient, up to 8 point lights from a draw-list port shaped light ( Pos u32 f32 -- )
// (position, colour 0xRRGGBBAA with alpha as intensity 0..2, radius), up to 4 spot lights from a port shaped
// spot ( Pos v3 u32 f32 f32 -- ) (position, direction, colour, range, cone half-angle in degrees; the edge
// softens over the outer fifth of the angle), and an optional Blinn-Phong specular term. Lights are
// presentation: draw records like any other, so they never touch the sim.
//
//   const lit = lightsOf(sim, scene, records, "Screen.light", camera.eye)   // nearest 8 to the eye, blended by alpha
//   const spots = lightsOf(sim, scene, records, "Screen.spot", camera.eye)  // recognised by shape: nearest 4
//   renderer.submit({ ..., lights: lit, spots, ambient: { sky: [0.5, 0.55, 0.65], ground: [0.25, 0.22, 0.18] }, sun: 0.62,
//                     specular: { strength: 0.5, shininess: 32 } })        // white highlights from the sun and every light
//
// Specular (frame.specular; off when unset, so pages without it draw as before): + strength * colour *
// max(n.h, 0)^shininess for the sun (shadowed) and each light, with its falloff, where h = normalize(l + v).
// Sprites (no normal) get base * (sky + sun) plus each light's falloff (spots: times the cone), no specular. Per pixel, lit kinds: base * (mix(ground, sky, n.y / 2 + 1/2) + sun * max(n.l, 0)) + sum of base * colour * max(n.l_i, 0)
// * (1 - d/radius)². Without f.ambient, f.sun and f.lights it is the old flat 0.38 + 0.62 Lambert.
// Shared through records.ts (the Frame uniform and shader header); self-contained so records.ts can import it.
import { lightVP, SHADOW_WGSL, SHADOW_GLSL } from "./shadow";
export const MAX_LIGHTS = 8, MAX_SPOTS = 4;
// amb (sky rgb, count), ground (rgb, sun), 8 x (pos radius, colour), light VP, shadow (on, -, bias, -),
// spec (strength, shininess, spot count, -), 4 x (pos range, colour cos-outer, direction cos-inner)
export const LIGHT_FLOATS = 8 + MAX_LIGHTS * 8 + 20 + 4 + MAX_SPOTS * 12;
type Layout = { tag: number; device: string; port: string; fields: { slots: number; at: number; prev?: number }[] };
export type Lights = { data: Float32Array; count: number; spot?: boolean };
export type Specular = { strength?: number; shininess?: number };

export function lightUniform(f: { ambient?: { sky: number[]; ground: number[] }; sun?: number; lights?: Lights; spots?: Lights; specular?: Specular | boolean; shadows?: boolean; light?: number[]; camera?: any; shadowBox?: number }, out: Float32Array, at: number, zeroToOne = true) {
  const a = f.ambient, n = Math.min(f.lights?.count ?? 0, MAX_LIGHTS), ns = Math.min(f.spots?.count ?? 0, MAX_SPOTS);
  const sp = f.specular === true ? {} : f.specular || null;
  out.set([...(a?.sky ?? [0.38, 0.38, 0.38]), n, ...(a?.ground ?? [0.38, 0.38, 0.38]), f.sun ?? 0.62], at);
  out.fill(0, at + 8, at + LIGHT_FLOATS);
  if (n) out.set(f.lights!.data.subarray(0, n * 8), at + 8);
  if (f.shadows && f.camera) { out.set(lightVP(f as any, zeroToOne), at + 72); out.set([1, 0, 0.0015, 0], at + 88); }
  out.set([sp ? sp.strength ?? 0.5 : 0, sp?.shininess ?? 32, ns, 0], at + 92);
  if (ns) out.set(f.spots!.data.subarray(0, ns * 12), at + 96);
}

// the light records of a frame, recognised by the port's shape: ( Pos u32 f32 ) point lights, the MAX_LIGHTS
// nearest the eye; ( Pos v3 u32 f32 f32 ) spot lights, the MAX_SPOTS nearest (spot: true)
export function lightsOf(sim: { f32: Float32Array; u32: Uint32Array }, scene: { records: Map<number, number[]>; alpha: number },
                         layouts: Layout[], port: string, eye: number[]): Lights {
  const l = layouts.find(r => `${r.device}.${r.port}` === port);
  if (!l) throw new Error(`lights: no draw-list port ${port}; ports: ${layouts.map(r => `${r.device}.${r.port}`).join(" ")}`);
  const shape = l.fields.map(x => x.slots).join(), spot = shape === "3,3,1,1,1";
  if (shape !== "3,1,1" && !spot) throw new Error(`${port} can't be drawn as a light: expected ( Pos u32 f32 -- ) (a point light) or ( Pos v3 u32 f32 f32 -- ) (a spot light)`);
  const [fp, fd, fc, fr, fa] = spot ? l.fields : [l.fields[0], null, l.fields[1], l.fields[2], null], t = scene.alpha, max = spot ? MAX_SPOTS : MAX_LIGHTS;
  const blend = (rec: number, f: { at: number; prev?: number }) => {
    const c = (rec + f.at) >> 2, p = f.prev === undefined ? c : (rec + f.prev) >> 2;
    return [0, 1, 2].map(j => sim.f32[p + j] + (sim.f32[c + j] - sim.f32[p + j]) * t);
  };
  const all = (scene.records.get(l.tag) ?? []).map(rec => {
    const pos = blend(rec, fp);
    return { rec, pos, d: Math.hypot(pos[0] - eye[0], pos[1] - eye[1], pos[2] - eye[2]), col: sim.u32[(rec + fc.at) >> 2], r: sim.f32[(rec + fr.at) >> 2] };
  }).sort((a, b) => a.d - b.d).slice(0, max);
  const per = spot ? 12 : 8, data = new Float32Array(max * per);
  all.forEach((x, k) => {
    const i = (x.col & 255) / 255 * 2, rgb = [(x.col >>> 24) / 255 * i, (x.col >>> 16 & 255) / 255 * i, (x.col >>> 8 & 255) / 255 * i];
    if (!spot) return data.set([...x.pos, x.r, ...rgb, 0], k * 8);
    const d = blend(x.rec, fd!), n = Math.hypot(d[0], d[1], d[2]) || 1, cone = sim.f32[(x.rec + fa!.at) >> 2] * Math.PI / 180;
    data.set([...x.pos, x.r, ...rgb, Math.cos(cone), d[0] / n, d[1] / n, d[2] / n, Math.cos(cone * 0.8)], k * 12);
  });
  return { data, count: all.length, spot };
}

export const LIGHT_WGSL = {
  fields: `amb: vec4f, ground: vec4f, pl: array<vec4f, ${MAX_LIGHTS * 2}>, lvp: mat4x4f, sh: vec4f, spec: vec4f, sp: array<vec4f, ${MAX_SPOTS * 3}>`,
  shade: `${SHADOW_WGSL}
fn spec(m: vec3f, l: vec3f, v: vec3f) -> f32 {   // Blinn-Phong, 0 when frame.specular is off
  return select(0.0, F.spec.x * pow(max(dot(m, normalize(l + v)), 0.0), F.spec.y), F.spec.x > 0.0 && dot(m, l) > 0.0);
}
fn cone(i: i32, l: vec3f) -> f32 { return smoothstep(F.sp[3 * i + 1].w, F.sp[3 * i + 2].w, dot(-l, F.sp[3 * i + 2].xyz)); }
fn shade(base: vec3f, n: vec3f, w: vec3f) -> vec3f {
  let m = normalize(n); let v = normalize(F.eye.xyz - w); let sl = normalize(F.light.xyz); let ss = F.ground.w * sunShadow(w);
  var c = base * (mix(F.ground.rgb, F.amb.rgb, m.y * 0.5 + 0.5) + ss * max(dot(m, sl), 0.0)) + vec3f(ss * spec(m, sl, v));
  for (var i = 0; i < i32(F.amb.w); i++) {
    let L = F.pl[2 * i]; let d = L.xyz - w; let r = max(length(d), 0.0001);
    let k = clamp(1.0 - r / L.w, 0.0, 1.0);
    c += F.pl[2 * i + 1].rgb * ((base * max(dot(m, d / r), 0.0) + spec(m, d / r, v)) * k * k);
  }
  for (var i = 0; i < i32(F.spec.z); i++) {
    let L = F.sp[3 * i]; let d = L.xyz - w; let r = max(length(d), 0.0001); let l = d / r;
    let k = clamp(1.0 - r / L.w, 0.0, 1.0);
    c += F.sp[3 * i + 1].rgb * ((base * max(dot(m, l), 0.0) + spec(m, l, v)) * k * k * cone(i, l));
  }
  return c;
}
fn lit(base: vec3f, w: vec3f) -> vec3f {   // a sprite: no normal; the sky ambient, the sun and the lights' falloff
  var c = base * (F.amb.rgb + F.ground.w);
  for (var i = 0; i < i32(F.amb.w); i++) {
    let L = F.pl[2 * i]; let k = clamp(1.0 - length(L.xyz - w) / L.w, 0.0, 1.0);
    c += base * F.pl[2 * i + 1].rgb * (k * k);
  }
  for (var i = 0; i < i32(F.spec.z); i++) {
    let L = F.sp[3 * i]; let d = L.xyz - w; let r = max(length(d), 0.0001); let k = clamp(1.0 - r / L.w, 0.0, 1.0);
    c += base * F.sp[3 * i + 1].rgb * (k * k * cone(i, d / r));
  }
  return c;
}`,
};
export const LIGHT_GLSL = {
  fields: `vec4 amb; vec4 ground; vec4 pl[${MAX_LIGHTS * 2}]; mat4 lvp; vec4 sh; vec4 spec; vec4 sp[${MAX_SPOTS * 3}];`,
  shade: `${SHADOW_GLSL}
float spec(vec3 m, vec3 l, vec3 v) { return F.spec.x > 0.0 && dot(m, l) > 0.0 ? F.spec.x * pow(max(dot(m, normalize(l + v)), 0.0), F.spec.y) : 0.0; }
float cone(int i, vec3 l) { return smoothstep(F.sp[3 * i + 1].w, F.sp[3 * i + 2].w, dot(-l, F.sp[3 * i + 2].xyz)); }
vec3 shade(vec3 base, vec3 n, vec3 w) {
  vec3 m = normalize(n), v = normalize(F.eye.xyz - w), sl = normalize(F.light.xyz);
  float ss = F.ground.w * sunShadow(w);
  vec3 c = base * (mix(F.ground.rgb, F.amb.rgb, m.y * 0.5 + 0.5) + ss * max(dot(m, sl), 0.0)) + vec3(ss * spec(m, sl, v));
  for (int i = 0; i < int(F.amb.w); i++) {
    vec4 L = F.pl[2 * i]; vec3 d = L.xyz - w; float r = max(length(d), 0.0001);
    float k = clamp(1.0 - r / L.w, 0.0, 1.0);
    c += F.pl[2 * i + 1].rgb * ((base * max(dot(m, d / r), 0.0) + spec(m, d / r, v)) * k * k);
  }
  for (int i = 0; i < int(F.spec.z); i++) {
    vec4 L = F.sp[3 * i]; vec3 d = L.xyz - w; float r = max(length(d), 0.0001); vec3 l = d / r;
    float k = clamp(1.0 - r / L.w, 0.0, 1.0);
    c += F.sp[3 * i + 1].rgb * ((base * max(dot(m, l), 0.0) + spec(m, l, v)) * k * k * cone(i, l));
  }
  return c;
}
vec3 lit(vec3 base, vec3 w) {
  vec3 c = base * (F.amb.rgb + F.ground.w);
  for (int i = 0; i < int(F.amb.w); i++) {
    vec4 L = F.pl[2 * i]; float k = clamp(1.0 - length(L.xyz - w) / L.w, 0.0, 1.0);
    c += base * F.pl[2 * i + 1].rgb * (k * k);
  }
  for (int i = 0; i < int(F.spec.z); i++) {
    vec4 L = F.sp[3 * i]; vec3 d = L.xyz - w; float r = max(length(d), 0.0001); float k = clamp(1.0 - r / L.w, 0.0, 1.0);
    c += base * F.sp[3 * i + 1].rgb * (k * k * cone(i, d / r));
  }
  return c;
}`,
};
