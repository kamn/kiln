// Record kind "shapes": the walk game's 32-byte shape record (centre xyz, half size xyz, tint, mesh), one
// instanced draw per mesh: 0 box, 1 sphere, 2 cylinder, 3 cone. Lambert light plus distance fog toward
// the sky colour; tint picks a palette entry (ground, rock, block, trunk, leaves, walker, out of bounds,
// marked). The page splits the draw list per mesh (it filters and recolours records) and hands
// frame.shapes = [boxes, spheres, cylinders, cones] (Float32Arrays of records) and frame.camera.
//   kinds.shapes({ max })   max: records per mesh. Records outside the view are culled (frame.cull = false: not).
import { kinds, boxMesh, gpuBuffer, viewProj, type Frame, type GPUCtx, type GLCtx } from "../render";
import { cullerOf, compact } from "../cull";

// the records to draw per mesh: frame.shapes, or with culling (runtime/cull.ts) the ones whose sphere (the half
// size's diagonal) is in view, copied into bufs; frame.culled counts the rest
const half = (f: Float32Array, o: number) => Math.hypot(f[o + 3], f[o + 4], f[o + 5]);
function visible(f: Frame, bufs: { buf: Float32Array }[]): Float32Array[] {
  const keep = cullerOf(f), all = f.shapes as Float32Array[];
  if (!keep) return all;
  return all.map((a, m) => {
    const n = a.length / 8, k = compact(a, 0, n, 8, keep, half, bufs[m]);
    if (k < 0) return a;
    f.culled = (f.culled ?? 0) + n - k;
    return bufs[m].buf.subarray(0, k * 8);
  });
}

// a surface of revolution around y: profile [[radius, y], ...] bottom to top, s sides; flat shading per band
function lathe(profile: number[][], s: number) {
  const out: number[] = [], P = (r: number, y: number, a: number) => [r * Math.cos(a), y, r * Math.sin(a)];
  for (let k = 0; k + 1 < profile.length; k++) {
    const [r0, y0] = profile[k], [r1, y1] = profile[k + 1];
    for (let j = 0; j < s; j++) {
      const a0 = j / s * 2 * Math.PI, a1 = (j + 1) / s * 2 * Math.PI, am = (a0 + a1) / 2;
      const dy = y1 - y0, dr = r1 - r0, l = Math.hypot(dy, dr) || 1;
      const nm = [Math.cos(am) * dy / l, -dr / l, Math.sin(am) * dy / l];
      const p00 = P(r0, y0, a0), p01 = P(r0, y0, a1), p10 = P(r1, y1, a0), p11 = P(r1, y1, a1);
      for (const p of [p00, p10, p11, p00, p11, p01]) out.push(...p, ...nm);   // counter-clockwise seen from outside
    }
  }
  return new Float32Array(out);
}
const sphere = Array.from({ length: 9 }, (_, k) => { const t = -Math.PI / 2 + k / 8 * Math.PI; return [Math.cos(t), Math.sin(t)]; });
const meshes = () => [boxMesh(), lathe(sphere, 14), lathe([[0, -1], [1, -1], [1, 1], [0, 1]], 14), lathe([[0, -1], [1, -1], [0, 1]], 14)];

const WGSL = /* wgsl */ `
struct U { vp: mat4x4f, eye: vec4f }
@group(0) @binding(0) var<uniform> u: U;
struct VIn { @location(0) vert: vec3f, @location(1) norm: vec3f, @location(2) a: vec4f, @location(3) b: vec4f }
struct VOut { @builtin(position) pos: vec4f, @location(0) norm: vec3f, @location(1) tint: f32, @location(2) world: vec3f }
@vertex fn vs(i: VIn) -> VOut {
  let half = vec3f(i.a.w, i.b.x, i.b.y);
  var o: VOut;
  o.world = i.a.xyz + i.vert * half;
  o.pos = u.vp * vec4f(o.world, 1.0);
  o.norm = i.norm / max(half, vec3f(1e-4));
  o.tint = i.b.z;
  return o;
}
fn palette(t: f32) -> vec3f {
  if (t < 0.5) { return vec3f(0.42, 0.55, 0.30); }      // ground
  if (t < 1.5) { return vec3f(0.55, 0.53, 0.50); }      // rock
  if (t < 2.5) { return vec3f(0.62, 0.50, 0.40); }      // block
  if (t < 3.5) { return vec3f(0.36, 0.25, 0.16); }      // trunk
  if (t < 4.5) { return vec3f(0.20, 0.42, 0.22); }      // leaves
  if (t < 5.5) { return vec3f(0.17, 0.28, 0.79); }      // walker
  if (t < 6.5) { return vec3f(0.30, 0.33, 0.30); }      // outside the bounds
  return vec3f(0.95, 0.35, 0.10);                       // marked (the bug's obstacle)
}
@fragment fn fs(i: VOut) -> @location(0) vec4f {
  let d = max(dot(normalize(i.norm), normalize(vec3f(0.4, 0.9, 0.3))), 0.0);
  let c = palette(i.tint) * (0.38 + 0.62 * d);
  let fog = clamp(distance(i.world, u.eye.xyz) / 260.0, 0.0, 1.0);
  return vec4f(mix(c, vec3f(0.62, 0.72, 0.82), fog * fog), 1.0);
}`;
const VS = `#version 300 es
layout(location=0) in vec3 a_vert; layout(location=1) in vec3 a_norm;
layout(location=2) in vec4 a_a; layout(location=3) in vec4 a_b;
uniform mat4 u_vp;
out vec3 v_norm; out float v_tint; out vec3 v_world;
void main() {
  vec3 half_ = vec3(a_a.w, a_b.x, a_b.y);
  v_world = a_a.xyz + a_vert * half_;
  v_norm = a_norm / max(half_, vec3(1e-4)); v_tint = a_b.z;
  gl_Position = u_vp * vec4(v_world, 1.0);
}`;
const FS = `#version 300 es
precision highp float;
uniform vec3 u_eye;
in vec3 v_norm; in float v_tint; in vec3 v_world; out vec4 o;
vec3 palette(float t) {
  if (t < 0.5) return vec3(0.42, 0.55, 0.30); if (t < 1.5) return vec3(0.55, 0.53, 0.50);
  if (t < 2.5) return vec3(0.62, 0.50, 0.40); if (t < 3.5) return vec3(0.36, 0.25, 0.16);
  if (t < 4.5) return vec3(0.20, 0.42, 0.22); if (t < 5.5) return vec3(0.17, 0.28, 0.79);
  if (t < 6.5) return vec3(0.30, 0.33, 0.30); return vec3(0.95, 0.35, 0.10);
}
void main() {
  float d = max(dot(normalize(v_norm), normalize(vec3(0.4, 0.9, 0.3))), 0.0);
  vec3 c = palette(v_tint) * (0.38 + 0.62 * d);
  float fog = clamp(distance(v_world, u_eye) / 260.0, 0.0, 1.0);
  o = vec4(mix(c, vec3(0.62, 0.72, 0.82), fog * fog), 1.0);
}`;

kinds.shapes = (o: { max: number }) => ({
  gpu({ device, format, samples, depth }: GPUCtx) {
    const M = meshes(), meshBufs = M.map(m => gpuBuffer(device, m.byteLength, GPUBufferUsage.VERTEX, m));
    const instBufs = M.map(() => gpuBuffer(device, o.max * 32, GPUBufferUsage.VERTEX)), uniBuf = gpuBuffer(device, 80, GPUBufferUsage.UNIFORM);
    const shader = device.createShaderModule({ code: WGSL });
    const pipeline = device.createRenderPipeline({
      layout: "auto",
      vertex: { module: shader, entryPoint: "vs", buffers: [
        { arrayStride: 24, attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }, { shaderLocation: 1, offset: 12, format: "float32x3" }] },
        { arrayStride: 32, stepMode: "instance", attributes: [{ shaderLocation: 2, offset: 0, format: "float32x4" }, { shaderLocation: 3, offset: 16, format: "float32x4" }] },
      ] },
      fragment: { module: shader, entryPoint: "fs", targets: [{ format }] },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil: { format: depth, depthWriteEnabled: true, depthCompare: "less" },
      multisample: { count: samples },
    });
    const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: uniBuf } }] });
    const bufs = M.map(() => ({ buf: new Float32Array(0) }));
    let shown: Float32Array[] = [];
    return {
      upload(f: Frame) {
        (shown = visible(f, bufs)).forEach((a, m) => a.length && device.queue.writeBuffer(instBufs[m], 0, a));
        device.queue.writeBuffer(uniBuf, 0, new Float32Array([...viewProj(f.camera, f.width! / f.height!, true), ...f.camera.eye, 0]));
      },
      draw(pass: GPURenderPassEncoder, f: Frame) {
        pass.setPipeline(pipeline); pass.setBindGroup(0, group);
        shown.forEach((a, m) => { if (!a.length) return; pass.setVertexBuffer(0, meshBufs[m]); pass.setVertexBuffer(1, instBufs[m]); pass.draw(M[m].length / 6, a.length / 8); });
      },
    };
  },
  gl({ gl, program }: GLCtx) {
    const prog = program(VS, FS), uVp = gl.getUniformLocation(prog, "u_vp"), uEye = gl.getUniformLocation(prog, "u_eye");
    const vaos = meshes().map(m => {                     // one VAO per mesh: the mesh buffer plus its own instance buffer
      const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
      const mb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, mb); gl.bufferData(gl.ARRAY_BUFFER, m, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
      gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
      const ib = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, ib); gl.bufferData(gl.ARRAY_BUFFER, o.max * 32, gl.DYNAMIC_DRAW);
      for (const [loc, off] of [[2, 0], [3, 16]]) { gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 4, gl.FLOAT, false, 32, off); gl.vertexAttribDivisor(loc, 1); }
      gl.bindVertexArray(null);
      return { vao, ib, count: m.length / 6 };
    });
    const bufs = vaos.map(() => ({ buf: new Float32Array(0) }));
    return {
      draw(f: Frame) {
        gl.enable(gl.DEPTH_TEST); gl.disable(gl.CULL_FACE);
        gl.useProgram(prog);
        gl.uniformMatrix4fv(uVp, false, viewProj(f.camera, f.width! / f.height!, false)); gl.uniform3fv(uEye, f.camera.eye);
        visible(f, bufs).forEach((a, m) => {
          if (!a.length) return;
          const v = vaos[m]; gl.bindVertexArray(v.vao);
          gl.bindBuffer(gl.ARRAY_BUFFER, v.ib); gl.bufferSubData(gl.ARRAY_BUFFER, 0, a);
          gl.drawArraysInstanced(gl.TRIANGLES, 0, v.count, a.length / 8);
        });
        gl.bindVertexArray(null);
      },
    };
  },
});
