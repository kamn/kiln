// One directional shadow map, shared by every kind that casts (mesh, skinned, cubes). Presentation only.
//
//   renderer.submit({ ..., shadows: true, shadowBox: 24 })   // a square of 2 x 24 world units around camera.at
//
// render.ts runs a depth-only pass into the map before the main pass when frame.shadows is set, calling each
// pass's shadow hook; a caster draws itself with its own vertex shader and a copy of its uniform whose vp is
// the light's (lightVP below), so no caster shader is duplicated. Receivers sample the map once with a
// comparison sampler and linear filtering: the hardware's 2 x 2 PCF. The sun term of the lighting is
// multiplied by it (ambient and point lights are not shadowed).
import { mat } from "./render";

export const SHADOW_SIZE = 2048;
const maps = new WeakMap<object, any>();

// orthographic light view-projection: looking along -frame.light at the camera target
export function lightVP(f: { light?: number[]; camera: { at: number[] }; shadowBox?: number }, zeroToOne: boolean): number[] {
  const l = f.light ?? [0.4, 0.9, 0.3], n = Math.hypot(l[0], l[1], l[2]), d = l.map(x => x / n), e = f.shadowBox ?? 24, c = f.camera.at;
  const eye = [c[0] + d[0] * e * 2, c[1] + d[1] * e * 2, c[2] + d[2] * e * 2];
  const view = mat.lookAt(eye, c, Math.abs(d[1]) > 0.99 ? [0, 0, 1] : [0, 1, 0]), far = e * 4, s = 1 / e;
  const proj = zeroToOne ? [s, 0, 0, 0, 0, s, 0, 0, 0, 0, -1 / far, 0, 0, 0, 0, 1] : [s, 0, 0, 0, 0, s, 0, 0, 0, 0, -2 / far, 0, 0, 0, -1, 1];
  return mat.mul(proj, view);
}

// the map's texture, view and comparison sampler for a WebGPU device (created once per device)
export function gpuShadowMap(device: GPUDevice) {
  let m = maps.get(device);
  if (!m) {
    const texture = device.createTexture({ size: [SHADOW_SIZE, SHADOW_SIZE], format: "depth32float", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    m = { texture, view: texture.createView(), sampler: device.createSampler({ compare: "less", magFilter: "linear", minFilter: "linear" }) };
    maps.set(device, m);
  }
  return m as { texture: GPUTexture; view: GPUTextureView; sampler: GPUSampler };
}
export const SHADOW_GPU_DEPTH: GPUDepthStencilState = { format: "depth32float", depthWriteEnabled: true, depthCompare: "less", depthBias: 2, depthBiasSlopeScale: 2 };

// WebGL2: the map (a DEPTH_COMPONENT32F texture compared on lookup) and its framebuffer, plus a 1 x 1 stand-in
// bound while the map itself is being drawn (a receiver's shader may not sample its own render target)
export function glShadowMap(gl: WebGL2RenderingContext) {
  let m = maps.get(gl);
  if (!m) {
    const depthTex = (size: number) => {
      const t = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH_COMPONENT32F, size, size);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_FUNC, gl.LEQUAL);
      for (const p of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, p, gl.LINEAR);
      for (const p of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, p, gl.CLAMP_TO_EDGE);
      return t;
    };
    const tex = depthTex(SHADOW_SIZE), fbo = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, tex, 0);
    gl.drawBuffers([gl.NONE]); gl.readBuffer(gl.NONE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    m = { tex, fbo, blank: depthTex(1), drawing: false };
    maps.set(gl, m);
  }
  return m as { tex: WebGLTexture; fbo: WebGLFramebuffer; blank: WebGLTexture; drawing: boolean };
}
export const SHADOW_UNIT = 5;   // the texture unit receivers sample the map on (WebGL2)
// bind the map (or, while it is the render target, the stand-in) for a receiver's draw
export function glBindShadow(gl: WebGL2RenderingContext) {
  const m = glShadowMap(gl);
  gl.activeTexture(gl.TEXTURE0 + SHADOW_UNIT); gl.bindTexture(gl.TEXTURE_2D, m.drawing ? m.blank : m.tex); gl.activeTexture(gl.TEXTURE0);
}

// WebGL2 casters: their own vertex shader with this fragment shader, so the map pass writes depth and shades nothing
// (with the full fragment shader, software GL spent most of the pass lighting texels no one sees)
export const DEPTH_FS = `#version 300 es
precision highp float;
void main() {}`;

// a uniform copy whose view-projection (floats 0..15) is the light's: what a caster draws the map with
export function casterUniform(main: Float32Array, out: Float32Array, lvp: number[]) { out.set(main); out.set(lvp, 0); return out; }

// the receiver's lookup: 1 lit, 0 shadowed, the 2 x 2 PCF in between (F.lvp, F.sh = on, -, bias, -)
export const SHADOW_WGSL = `
@group(0) @binding(5) var shadowMap: texture_depth_2d;
@group(0) @binding(6) var shadowSamp: sampler_comparison;
fn sunShadow(w: vec3f) -> f32 {
  let p = F.lvp * vec4f(w, 1.0);
  let uv = vec2f(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5);
  let s = textureSampleCompareLevel(shadowMap, shadowSamp, clamp(uv, vec2f(0.0), vec2f(1.0)), p.z - F.sh.z);
  return select(1.0, s, F.sh.x > 0.5 && abs(p.x) < 1.0 && abs(p.y) < 1.0 && p.z < 1.0);
}`;
export const SHADOW_GLSL = `
uniform highp sampler2DShadow shadowMap;
float sunShadow(vec3 w) {
  vec4 p = F.lvp * vec4(w, 1.0);
  vec3 q = p.xyz * 0.5 + 0.5;
  if (F.sh.x < 0.5 || abs(p.x) >= 1.0 || abs(p.y) >= 1.0 || q.z >= 1.0) return 1.0;
  return texture(shadowMap, vec3(q.xy, q.z - F.sh.z));
}`;
