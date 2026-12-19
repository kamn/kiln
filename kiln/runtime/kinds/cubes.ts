// Record kind "cubes": the 32-byte cube record (x y z angle, axis x y z, hue) that cubes.kiln and
// cubes-physics.kiln draw, one instanced call for every cube, uploaded straight from wasm memory.
// Rotation, lighting and colour happen in the shader. Hue above 1.5 is grey (the physics page's ground).
//   kinds.cubes({ layout, half: [0.5, 0.5, 0.5], ground?: { record, half } })
// layout: { draw, max }, read every frame (a hot reload moves the draw list). frame: { sim, n, camera }.
// ground: one extra record drawn first with its own half extents (a static slab).
// Culling (runtime/cull.ts): cubes whose bounding sphere is outside the view (and the shadow box) are skipped; the
// rest are copied out of wasm memory and uploaded instead of the whole list. frame.cull = false uploads straight.
import { kinds, boxMesh, gpuBuffer, viewProj, type Frame, type GPUCtx, type GLCtx } from "../render";
import { gpuShadowMap, glBindShadow, lightVP, SHADOW_GPU_DEPTH, SHADOW_UNIT, DEPTH_FS } from "../shadow";
import { cullerOf, compact } from "../cull";
// shadows (frame.shadows, runtime/shadow.ts): cubes cast into the shared map and darken their sun term by it

type Opts = { layout: { draw: number; max: number }; half: number[]; ground?: { record: Float32Array; half: number[] } };

const WGSL = /* wgsl */ `
struct U { vp: mat4x4f, size: vec4f, lvp: mat4x4f, sh: vec4f }   // size.xyz: half extents; lvp, sh: the shadow map's
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(5) var shadowMap: texture_depth_2d;
@group(0) @binding(6) var shadowSamp: sampler_comparison;
struct VIn {
  @location(0) vert: vec3f, @location(1) norm: vec3f,         // cube mesh
  @location(2) posAng: vec4f, @location(3) axisHue: vec4f,    // one draw-list record per instance
}
struct VOut { @builtin(position) pos: vec4f, @location(0) norm: vec3f, @location(1) hue: f32, @location(2) w: vec3f }
fn rot(v: vec3f, k: vec3f, c: f32, s: f32) -> vec3f { return v * c + cross(k, v) * s + k * dot(k, v) * (1.0 - c); }
@vertex fn vs(i: VIn) -> VOut {
  let c = cos(i.posAng.w); let s = sin(i.posAng.w); let k = i.axisHue.xyz;
  var o: VOut;
  o.w = rot(i.vert * u.size.xyz, k, c, s) + i.posAng.xyz;
  o.pos = u.vp * vec4f(o.w, 1.0);
  o.norm = rot(i.norm, k, c, s);
  o.hue = i.axisHue.w;
  return o;
}
fn hsv(h: f32, s: f32, v: f32) -> vec3f {
  let k = clamp(abs(((h * 6.0 + vec3f(0.0, 4.0, 2.0)) % 6.0) - 3.0) - 1.0, vec3f(0.0), vec3f(1.0));
  return v * mix(vec3f(1.0), k, s);
}
@fragment fn fs(i: VOut) -> @location(0) vec4f {
  let p = u.lvp * vec4f(i.w, 1.0);
  let sv = textureSampleCompareLevel(shadowMap, shadowSamp, clamp(vec2f(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5), vec2f(0.0), vec2f(1.0)), p.z - u.sh.z);
  let lit = select(1.0, sv, u.sh.x > 0.5 && abs(p.x) < 1.0 && abs(p.y) < 1.0 && p.z < 1.0);
  let d = lit * max(dot(normalize(i.norm), normalize(vec3f(0.4, 0.9, 0.3))), 0.0);
  let grey = i.hue > 1.5;
  return vec4f(hsv(i.hue, select(0.62, 0.0, grey), select(0.95, 0.42, grey)) * (0.3 + 0.7 * d), 1.0);
}`;
const GLSL_VS = `#version 300 es
layout(location=0) in vec3 a_vert; layout(location=1) in vec3 a_norm;
layout(location=2) in vec4 a_posAng; layout(location=3) in vec4 a_axisHue;
uniform mat4 u_vp; uniform vec3 u_size;
out vec3 v_norm; out float v_hue; out vec3 v_w;
vec3 rot(vec3 v, vec3 k, float c, float s) { return v * c + cross(k, v) * s + k * dot(k, v) * (1.0 - c); }
void main() {
  float c = cos(a_posAng.w), s = sin(a_posAng.w);
  vec3 k = a_axisHue.xyz;
  v_norm = rot(a_norm, k, c, s); v_hue = a_axisHue.w;
  v_w = rot(a_vert * u_size, k, c, s) + a_posAng.xyz;
  gl_Position = u_vp * vec4(v_w, 1.0);
}`;
const GLSL_FS = `#version 300 es
precision highp float;
in vec3 v_norm; in float v_hue; in vec3 v_w; out vec4 o;
uniform mat4 u_lvp; uniform vec4 u_sh; uniform highp sampler2DShadow shadowMap;
vec3 hsv(float h, float s, float v) { vec3 k = clamp(abs(mod(h * 6.0 + vec3(0.0, 4.0, 2.0), 6.0) - 3.0) - 1.0, 0.0, 1.0); return v * mix(vec3(1.0), k, s); }
void main() {
  vec4 p = u_lvp * vec4(v_w, 1.0); vec3 q = p.xyz * 0.5 + 0.5;
  float lit = (u_sh.x < 0.5 || abs(p.x) >= 1.0 || abs(p.y) >= 1.0 || q.z >= 1.0) ? 1.0 : texture(shadowMap, vec3(q.xy, q.z - u_sh.z));
  float d = lit * max(dot(normalize(v_norm), normalize(vec3(0.4, 0.9, 0.3))), 0.0);
  bool grey = v_hue > 1.5;
  o = vec4(hsv(v_hue, grey ? 0.0 : 0.62, grey ? 0.42 : 0.95) * (0.3 + 0.7 * d), 1.0);
}`;

// the cubes to draw: null (all f.n, straight from wasm memory) or how many cull() copied into out.buf
function culled(f: Frame, o: Opts, out: { buf: Float32Array }) {
  const keep = cullerOf(f);
  if (!keep || !f.n) return null;
  const r = Math.hypot(o.half[0], o.half[1], o.half[2]), k = compact(f.sim.f32, o.layout.draw / 4, f.n, 8, keep, () => r, out);
  if (k < 0) return null;
  f.culled = (f.culled ?? 0) + f.n - k;
  return k;
}

kinds.cubes = (o: Opts) => ({
  gpu({ device, format, samples, depth }: GPUCtx) {
    const V = GPUBufferUsage.VERTEX, U = GPUBufferUsage.UNIFORM;
    const mesh = boxMesh(), meshBuf = gpuBuffer(device, mesh.byteLength, V, mesh), instBuf = gpuBuffer(device, o.layout.max * 32, V);
    const uniBuf = gpuBuffer(device, 160, U), groundUni = gpuBuffer(device, 160, U), shadowUni = gpuBuffer(device, 160, U), shadowGroundUni = gpuBuffer(device, 160, U);
    const groundBuf = o.ground && gpuBuffer(device, 32, V, o.ground.record);
    const shader = device.createShaderModule({ code: WGSL });
    const vertex: GPUVertexState = { module: shader, entryPoint: "vs", buffers: [
      { arrayStride: 24, attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }, { shaderLocation: 1, offset: 12, format: "float32x3" }] },
      { arrayStride: 32, stepMode: "instance", attributes: [{ shaderLocation: 2, offset: 0, format: "float32x4" }, { shaderLocation: 3, offset: 16, format: "float32x4" }] },
    ] };
    const shadowPipe = device.createRenderPipeline({ layout: "auto", vertex, primitive: { topology: "triangle-list", cullMode: "back" }, depthStencil: SHADOW_GPU_DEPTH });
    const pipeline = device.createRenderPipeline({
      layout: "auto", vertex,
      fragment: { module: shader, entryPoint: "fs", targets: [{ format }] },
      primitive: { topology: "triangle-list", cullMode: "back" },
      depthStencil: { format: depth, depthWriteEnabled: true, depthCompare: "less" },
      multisample: { count: samples },
    });
    const sm = gpuShadowMap(device);
    const group = (b: GPUBuffer) => device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: b } },
      { binding: 5, resource: sm.view }, { binding: 6, resource: sm.sampler }] });
    const sgroup = (b: GPUBuffer) => device.createBindGroup({ layout: shadowPipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: b } }] });
    const cubeGroup = group(uniBuf), groundGroup = group(groundUni), uni = new Float32Array(40);
    const shadowGroups = [sgroup(shadowUni), sgroup(shadowGroundUni)], kept = { buf: new Float32Array(0) };
    let count = 0;
    return {
      upload(f: Frame) {
        const k = culled(f, o, kept);
        count = k ?? f.n;
        if (k === null) { if (f.n) device.queue.writeBuffer(instBuf, 0, f.sim.memory.buffer, o.layout.draw, f.n * 32); }   // offset and size in bytes
        else if (k) device.queue.writeBuffer(instBuf, 0, kept.buf.buffer, 0, k * 32);
        const lvp = f.shadows ? lightVP(f as any, true) : null;
        uni.set(viewProj(f.camera, f.width! / f.height!, true));
        uni.set(lvp ?? uni.subarray(0, 16), 20); uni.set([lvp ? 1 : 0, 0, 0.0015, 0], 36);
        const write = (half: number[], main: GPUBuffer, caster: GPUBuffer) => {
          uni.set(half, 16); device.queue.writeBuffer(main, 0, uni);
          if (lvp) { const c = uni.slice(); c.set(lvp, 0); device.queue.writeBuffer(caster, 0, c); }
        };
        write(o.half, uniBuf, shadowUni);
        if (o.ground) write(o.ground.half, groundUni, shadowGroundUni);
      },
      draw(pass: GPURenderPassEncoder, f: Frame) {
        pass.setPipeline(pipeline); pass.setVertexBuffer(0, meshBuf);
        if (groundBuf) { pass.setBindGroup(0, groundGroup); pass.setVertexBuffer(1, groundBuf); pass.draw(36, 1); }
        if (count) { pass.setBindGroup(0, cubeGroup); pass.setVertexBuffer(1, instBuf); pass.draw(36, count); }   // every cube in one call
      },
      shadow(pass: GPURenderPassEncoder, f: Frame) {   // the same draws into the shadow map, through the light's vp
        pass.setPipeline(shadowPipe); pass.setVertexBuffer(0, meshBuf);
        if (groundBuf) { pass.setBindGroup(0, shadowGroups[1]); pass.setVertexBuffer(1, groundBuf); pass.draw(36, 1); }
        if (count) { pass.setBindGroup(0, shadowGroups[0]); pass.setVertexBuffer(1, instBuf); pass.draw(36, count); }
      },
    };
  },
  gl({ gl, program }: GLCtx) {
    const prog = program(GLSL_VS, GLSL_FS), uVp = gl.getUniformLocation(prog, "u_vp"), uSize = gl.getUniformLocation(prog, "u_size");
    const depth = program(GLSL_VS, DEPTH_FS), dVp = gl.getUniformLocation(depth, "u_vp"), dSize = gl.getUniformLocation(depth, "u_size");   // the caster: depth only
    const uLvp = gl.getUniformLocation(prog, "u_lvp"), uSh = gl.getUniformLocation(prog, "u_sh");
    gl.useProgram(prog); gl.uniform1i(gl.getUniformLocation(prog, "shadowMap"), SHADOW_UNIT);
    const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
    const mesh = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, mesh); gl.bufferData(gl.ARRAY_BUFFER, boxMesh(), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
    const groundBuf = o.ground && gl.createBuffer();
    if (groundBuf) { gl.bindBuffer(gl.ARRAY_BUFFER, groundBuf); gl.bufferData(gl.ARRAY_BUFFER, o.ground!.record, gl.STATIC_DRAW); }
    const inst = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, inst); gl.bufferData(gl.ARRAY_BUFFER, o.layout.max * 32, gl.DYNAMIC_DRAW);
    const instanceFrom = (buf: WebGLBuffer) => {       // point the two per-instance attributes at a buffer of draw records
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 32, 0); gl.vertexAttribPointer(3, 4, gl.FLOAT, false, 32, 16);
    };
    gl.enableVertexAttribArray(2); gl.vertexAttribDivisor(2, 1);
    gl.enableVertexAttribArray(3); gl.vertexAttribDivisor(3, 1);
    instanceFrom(inst);
    gl.bindVertexArray(null);
    // caster: the same vertex shader, depth only (shadow.ts DEPTH_FS), into the shadow map (render.ts binds its framebuffer) with the light's vp.
    // The cubes are culled and uploaded once a frame; the shadow pass and the draw share them.
    const kept = { buf: new Float32Array(0) };
    let lastF: Frame | null = null, count = 0;
    const render = (f: Frame, caster: boolean) => {
        if (f !== lastF) {
          lastF = f;
          const k = culled(f, o, kept);
          count = k ?? f.n;
          gl.bindBuffer(gl.ARRAY_BUFFER, inst);
          if (k === null) { if (f.n) gl.bufferSubData(gl.ARRAY_BUFFER, 0, f.sim.f32, o.layout.draw / 4, f.n * 8); }   // srcOffset and length in floats
          else if (k) gl.bufferSubData(gl.ARRAY_BUFFER, 0, kept.buf, 0, k * 8);
        }
        gl.enable(gl.DEPTH_TEST); gl.enable(gl.CULL_FACE); gl.depthMask(true);
        gl.bindVertexArray(vao);
        const lvp = f.shadows ? lightVP(f as any, false) : null, size = caster ? dSize : uSize;
        if (caster) { gl.useProgram(depth); gl.uniformMatrix4fv(dVp, false, lvp!); }
        else {
          gl.useProgram(prog); glBindShadow(gl);
          gl.uniformMatrix4fv(uVp, false, viewProj(f.camera, f.width! / f.height!, false));
          gl.uniformMatrix4fv(uLvp, false, lvp ?? new Array(16).fill(0)); gl.uniform4f(uSh, lvp ? 1 : 0, 0, 0.0015, 0);
        }
        if (groundBuf) { instanceFrom(groundBuf); gl.uniform3fv(size, o.ground!.half); gl.drawArraysInstanced(gl.TRIANGLES, 0, 36, 1); }
        if (count) {
          instanceFrom(inst);
          gl.uniform3fv(size, o.half);
          gl.drawArraysInstanced(gl.TRIANGLES, 0, 36, count);   // every cube in one call
        }
        gl.bindVertexArray(null);
    };
    return { draw: (f: Frame) => render(f, false), shadow: (f: Frame) => render(f, true) };
  },
});
