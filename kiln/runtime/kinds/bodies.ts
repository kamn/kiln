// Record kind "bodies": the 48-byte physics body record that examples/physics/playground.kiln draws:
//   x y z angle | axis x y z hue | shape sx sy sz
// shape 0 box (half extents sx sy sz), 1 sphere (radius sx), 2 capsule along its local y (segment half
// height sx, radius sy); a record with a negative shape ends the list. Rotation is the cube record's angle +
// unit axis. Hue in [0, 1) is a colour, 2 is grey (static geometry), 3 is white (markers).
// Two instanced draws over the same records: the box mesh, then one sphere mesh that is a capsule when the
// vertex shader pushes its top half up and its bottom half down; a record of the other mesh's shape is
// collapsed to a point.
//   kinds.bodies({ layout: { draw, max } })     frame: { sim, camera }
// Culling (runtime/cull.ts): bodies outside the view are skipped (frame.culled); the rest are copied and uploaded.
import { kinds, boxMesh, gpuBuffer, viewProj, type Frame, type GPUCtx, type GLCtx } from "../render";
import { cullerOf, compact } from "../cull";

type Opts = { layout: { draw: number; max: number } };
const STRIDE = 48;

// a unit sphere split at the equator: rows at y = ±1e-4 so the shader can tell the halves apart
function roundMesh(rings = 8, sides = 16) {
  const prof: number[][] = [];
  for (let k = 0; k <= rings; k++) { const t = -Math.PI / 2 + k / rings * Math.PI; prof.push([Math.cos(t), Math.sin(t)]); }
  const mid = rings / 2; prof.splice(mid, 1, [1, -1e-4], [1, 1e-4]);
  const out: number[] = [], P = (r: number, y: number, a: number) => [r * Math.cos(a), y, r * Math.sin(a)];
  for (let k = 0; k + 1 < prof.length; k++) {
    const [r0, y0] = prof[k], [r1, y1] = prof[k + 1];
    for (let j = 0; j < sides; j++) {
      const a0 = j / sides * 2 * Math.PI, a1 = (j + 1) / sides * 2 * Math.PI;
      const v = [P(r0, y0, a0), P(r1, y1, a0), P(r1, y1, a1), P(r0, y0, a0), P(r1, y1, a1), P(r0, y0, a1)];
      for (const p of v) { const l = Math.hypot(p[0], p[1], p[2]) || 1; out.push(...p, p[0] / l, p[1] / l, p[2] / l); }
    }
  }
  return new Float32Array(out);
}

// records before the terminator (shape < 0), at most max
function count(f: Frame, o: Opts) {
  const base = o.layout.draw / 4, f32 = f.sim.f32;
  let n = 0;
  while (n < o.layout.max && f32[base + n * 12 + 8] >= 0) n++;
  return n;
}

// a body's bounding radius: a box's half diagonal, a sphere's radius, a capsule's half height plus radius
const radius = (f: Float32Array, o: number) => { const sh = f[o + 8]; return sh < 0.5 ? Math.hypot(f[o + 9], f[o + 10], f[o + 11]) : sh < 1.5 ? f[o + 9] : f[o + 9] + f[o + 10]; };
// the records to draw: [source, float offset, count]; culled ones copied into out.buf
function visible(f: Frame, o: Opts, out: { buf: Float32Array }): [Float32Array, number, number] {
  const n = count(f, o), keep = cullerOf(f);
  if (!keep || !n) return [f.sim.f32, o.layout.draw / 4, n];
  const k = compact(f.sim.f32, o.layout.draw / 4, n, 12, keep, radius, out);
  if (k < 0) return [f.sim.f32, o.layout.draw / 4, n];
  f.culled = (f.culled ?? 0) + n - k;
  return [out.buf, 0, k];
}

const WGSL = /* wgsl */ `
struct U { vp: mat4x4f, mesh: vec4f }               // mesh.x: 0 box mesh, 1 round mesh
@group(0) @binding(0) var<uniform> u: U;
struct VIn { @location(0) vert: vec3f, @location(1) norm: vec3f, @location(2) a: vec4f, @location(3) b: vec4f, @location(4) c: vec4f }
struct VOut { @builtin(position) pos: vec4f, @location(0) norm: vec3f, @location(1) hue: f32 }
fn rot(v: vec3f, k: vec3f, c: f32, s: f32) -> vec3f { return v * c + cross(k, v) * s + k * dot(k, v) * (1.0 - c); }
@vertex fn vs(i: VIn) -> VOut {
  var o: VOut;
  let round = i.c.x > 0.5;
  if (round != (u.mesh.x > 0.5)) { o.pos = vec4f(2.0, 2.0, 2.0, 1.0); return o; }
  var p = i.vert * i.c.yzw;
  if (round) {
    let r = select(i.c.y, i.c.z, i.c.x > 1.5);
    let h = select(0.0, i.c.y, i.c.x > 1.5);
    p = i.vert * r + vec3f(0.0, sign(i.vert.y) * h, 0.0);
  }
  let c = cos(i.a.w); let s = sin(i.a.w);
  o.pos = u.vp * vec4f(rot(p, i.b.xyz, c, s) + i.a.xyz, 1.0);
  o.norm = rot(i.norm, i.b.xyz, c, s);
  o.hue = i.b.w;
  return o;
}
fn hsv(h: f32, s: f32, v: f32) -> vec3f {
  let k = clamp(abs(((h * 6.0 + vec3f(0.0, 4.0, 2.0)) % 6.0) - 3.0) - 1.0, vec3f(0.0), vec3f(1.0));
  return v * mix(vec3f(1.0), k, s);
}
@fragment fn fs(i: VOut) -> @location(0) vec4f {
  let d = max(dot(normalize(i.norm), normalize(vec3f(0.4, 0.9, 0.3))), 0.0);
  var col = hsv(i.hue, 0.62, 0.95);
  if (i.hue > 1.5) { col = vec3f(0.42); }
  if (i.hue > 2.5) { col = vec3f(1.0, 0.95, 0.8); }
  return vec4f(col * (0.3 + 0.7 * d), 1.0);
}`;
const GLSL_VS = `#version 300 es
layout(location=0) in vec3 a_vert; layout(location=1) in vec3 a_norm;
layout(location=2) in vec4 a_a; layout(location=3) in vec4 a_b; layout(location=4) in vec4 a_c;
uniform mat4 u_vp; uniform float u_mesh;
out vec3 v_norm; out float v_hue;
vec3 rot(vec3 v, vec3 k, float c, float s) { return v * c + cross(k, v) * s + k * dot(k, v) * (1.0 - c); }
void main() {
  bool round = a_c.x > 0.5;
  v_norm = vec3(0.0); v_hue = 0.0;
  if (round != (u_mesh > 0.5)) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  vec3 p = a_vert * a_c.yzw;
  if (round) {
    float r = a_c.x > 1.5 ? a_c.z : a_c.y, h = a_c.x > 1.5 ? a_c.y : 0.0;
    p = a_vert * r + vec3(0.0, sign(a_vert.y) * h, 0.0);
  }
  float c = cos(a_a.w), s = sin(a_a.w);
  v_norm = rot(a_norm, a_b.xyz, c, s); v_hue = a_b.w;
  gl_Position = u_vp * vec4(rot(p, a_b.xyz, c, s) + a_a.xyz, 1.0);
}`;
const GLSL_FS = `#version 300 es
precision highp float;
in vec3 v_norm; in float v_hue; out vec4 o;
vec3 hsv(float h, float s, float v) { vec3 k = clamp(abs(mod(h * 6.0 + vec3(0.0, 4.0, 2.0), 6.0) - 3.0) - 1.0, 0.0, 1.0); return v * mix(vec3(1.0), k, s); }
void main() {
  float d = max(dot(normalize(v_norm), normalize(vec3(0.4, 0.9, 0.3))), 0.0);
  vec3 col = v_hue > 2.5 ? vec3(1.0, 0.95, 0.8) : v_hue > 1.5 ? vec3(0.42) : hsv(v_hue, 0.62, 0.95);
  o = vec4(col * (0.3 + 0.7 * d), 1.0);
}`;

kinds.bodies = (o: Opts) => ({
  gpu({ device, format, samples, depth }: GPUCtx) {
    const V = GPUBufferUsage.VERTEX, U = GPUBufferUsage.UNIFORM;
    const meshes = [boxMesh(), roundMesh()].map(m => ({ buf: gpuBuffer(device, m.byteLength, V, m), verts: m.length / 6 }));
    const inst = gpuBuffer(device, o.layout.max * STRIDE, V), unis = [gpuBuffer(device, 80, U), gpuBuffer(device, 80, U)];
    const shader = device.createShaderModule({ code: WGSL });
    const pipeline = device.createRenderPipeline({
      layout: "auto",
      vertex: { module: shader, entryPoint: "vs", buffers: [
        { arrayStride: 24, attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }, { shaderLocation: 1, offset: 12, format: "float32x3" }] },
        { arrayStride: STRIDE, stepMode: "instance", attributes: [0, 1, 2].map(k => ({ shaderLocation: 2 + k, offset: 16 * k, format: "float32x4" as GPUVertexFormat })) },
      ] },
      fragment: { module: shader, entryPoint: "fs", targets: [{ format }] },
      primitive: { topology: "triangle-list", cullMode: "back" },
      depthStencil: { format: depth, depthWriteEnabled: true, depthCompare: "less" },
      multisample: { count: samples },
    });
    const groups = unis.map(b => device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: b } }] }));
    const uni = new Float32Array(20), kept = { buf: new Float32Array(0) };
    let n = 0;
    return {
      upload(f: Frame) {
        const [src, at, k] = visible(f, o, kept);
        n = k;
        if (n) device.queue.writeBuffer(inst, 0, src.buffer, at * 4, n * STRIDE);
        uni.set(viewProj(f.camera, f.width! / f.height!, true));
        unis.forEach((b, k) => { uni[16] = k; device.queue.writeBuffer(b, 0, uni); });
      },
      draw(pass: GPURenderPassEncoder) {
        if (!n) return;
        pass.setPipeline(pipeline); pass.setVertexBuffer(1, inst);
        meshes.forEach((m, k) => { pass.setBindGroup(0, groups[k]); pass.setVertexBuffer(0, m.buf); pass.draw(m.verts, n); });
      },
    };
  },
  gl({ gl, program }: GLCtx) {
    const prog = program(GLSL_VS, GLSL_FS), uVp = gl.getUniformLocation(prog, "u_vp"), uMesh = gl.getUniformLocation(prog, "u_mesh");
    const inst = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, inst); gl.bufferData(gl.ARRAY_BUFFER, o.layout.max * STRIDE, gl.DYNAMIC_DRAW);
    const vaos = [boxMesh(), roundMesh()].map(m => {
      const vao = gl.createVertexArray()!; gl.bindVertexArray(vao);
      const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, m, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
      gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
      gl.bindBuffer(gl.ARRAY_BUFFER, inst);
      for (let k = 0; k < 3; k++) { gl.enableVertexAttribArray(2 + k); gl.vertexAttribPointer(2 + k, 4, gl.FLOAT, false, STRIDE, 16 * k); gl.vertexAttribDivisor(2 + k, 1); }
      gl.bindVertexArray(null);
      return { vao, verts: m.length / 6 };
    });
    const kept = { buf: new Float32Array(0) };
    return {
      draw(f: Frame) {
        const [src, at, n] = visible(f, o, kept);
        if (!n) return;
        gl.enable(gl.DEPTH_TEST); gl.enable(gl.CULL_FACE); gl.useProgram(prog);
        gl.uniformMatrix4fv(uVp, false, viewProj(f.camera, f.width! / f.height!, false));
        gl.bindBuffer(gl.ARRAY_BUFFER, inst); gl.bufferSubData(gl.ARRAY_BUFFER, 0, src, at, n * 12);
        vaos.forEach((m, k) => { gl.uniform1f(uMesh, k); gl.bindVertexArray(m.vao); gl.drawArraysInstanced(gl.TRIANGLES, 0, m.verts, n); });
        gl.bindVertexArray(null);
      },
    };
  },
});
