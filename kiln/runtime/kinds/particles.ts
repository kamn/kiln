// Record kind "particles": the fx-list bursts (src/fx.ts) as GPU particles, simulated statelessly.
//
//   const fx = Kiln.particles.pool();                 // the live bursts: presentation state, never in the sim
//   session.step(rec); fx.feed(session);              // after every tick: that tick's bursts, born at session.tick
//   kinds.particles({ pool: fx })                     // a pass; put it after the opaque kinds, before the UI
//   renderer.submit({ ..., camera, fxNow: session.tick + alpha })   // or fxView: { vp, right, up } for a 2D page
//
// Each burst is cut into slots of 32 particles, one instance each (64 bytes: position, age, start velocity, life, speed,
// gravity, size, seed, colour, count, first index). The vertex shader derives particle k of a burst from a
// hash of (seed, k) and the burst's age alone: direction, speed, lifetime, then p = p0 + v t - g t²/2. So a
// particle costs nothing until drawn, the CPU writes 64 bytes per 32 particles a frame, and the same tick +
// alpha always draws the same picture. Additive blending, depth-tested against the scene, no depth writes. An
// instance draws 6 x 32 vertices (vertex v is corner v % 6 of particle v / 6): no attribute divisors, which
// ANGLE emulates slowly (10k particles took 183 ms a frame with a divisor of 32, headless WebGL2).
import { kinds, mat, gpuBuffer, type Frame, type GPUCtx, type GLCtx } from "../render";

export const PER_SLOT = 32;
export type FxBurst = { x: number; y: number; z: number; vx: number; vy: number; vz: number; count: number; seed: number; color: number; speed: number; life: number; gravity: number; size: number; planar: boolean };

// the bursts the last tick wrote (memory.fx: src/fx.ts)
export function readFx(memory: WebAssembly.Memory, L: { at: number; cap: number; record: number }): FxBurst[] {
  const d = new DataView(memory.buffer), n = Math.min(d.getUint32(L.at, true), L.cap), out: FxBurst[] = [];
  for (let i = 0; i < n; i++) {
    const r = L.at + 16 + i * L.record, f = (o: number) => d.getFloat32(r + o, true), u = (o: number) => d.getUint32(r + o, true);
    out.push({ x: f(0), y: f(4), z: f(8), vx: f(12), vy: f(16), vz: f(20), count: Math.max(0, Math.min(d.getInt32(r + 24, true), 1024)),
      seed: u(28), color: u(32), speed: f(36), life: f(40), gravity: f(44), size: f(48), planar: (u(52) & 1) === 1 });
  }
  return out;
}

// 32-bit mix of the record's seed, its tick and its index: distinct sparks for every burst, the same on a replay
const mix = (a: number, b: number, c: number) => { let h = (a ^ Math.imul(b, 0x9e3779b1) ^ Math.imul(c + 1, 0x85ebca77)) >>> 0; h = Math.imul(h ^ (h >>> 16), 0x7feb352d); return (h ^ (h >>> 15)) >>> 0; };

// The live bursts. max: particles alive at once; past it the oldest bursts go first.
export function pool(o: { max?: number; step?: number } = {}) {
  const max = o.max ?? 65536, step = o.step ?? 1 / 60;
  let live: (FxBurst & { born: number })[] = [], data = new Float32Array(0), u = new Uint32Array(0);
  const p = {
    enabled: true, particles: 0, slots: 0, data,
    // after a tick: its bursts (an fx-list program's session), born now
    feed(s: { sim: { memory: WebAssembly.Memory }; m: { fx?: { at: number; cap: number; record: number } }; tick: number }) {
      if (!s.m.fx) return;
      readFx(s.sim.memory, s.m.fx).forEach((b, k) => { if (b.count > 0 && b.life > 0) live.push({ ...b, seed: mix(b.seed, s.tick, k), born: s.tick }); });
    },
    add(b: FxBurst, born: number) { live.push({ ...b, born }); },
    clear() { live = []; p.particles = p.slots = 0; },
    // the slot data for a frame at sim time `now` (ticks, with the interpolation alpha added)
    frame(now: number) {
      live = live.filter(b => (now - b.born) * step < b.life && now >= b.born);   // a restart rewinds the tick: drop those
      let total = 0, first = live.length;
      while (first > 0 && total + live[first - 1].count <= max) total += live[--first].count;
      if (first) live = live.slice(first);
      const slots = live.reduce((n, b) => n + Math.ceil(b.count / PER_SLOT), 0);
      if (data.length < slots * 16) { data = new Float32Array(Math.max(slots * 16, data.length * 2, 1024)); u = new Uint32Array(data.buffer); }
      let s = 0;
      for (const b of live) for (let k0 = 0; k0 < b.count; k0 += PER_SLOT, s++) {
        const o = s * 16;
        data[o] = b.x; data[o + 1] = b.y; data[o + 2] = b.z; data[o + 3] = Math.max(0, (now - b.born) * step);
        data[o + 4] = b.vx; data[o + 5] = b.vy; data[o + 6] = b.vz; data[o + 7] = b.life;
        data[o + 8] = b.speed; data[o + 9] = b.gravity; data[o + 10] = b.size; data[o + 11] = b.planar ? 1 : 0;
        u[o + 12] = b.seed; u[o + 13] = b.color; u[o + 14] = b.count; u[o + 15] = k0;
      }
      p.particles = total; p.slots = slots; p.data = data;
      return p;
    },
  };
  return p;
}
export type Pool = ReturnType<typeof pool>;

// the view: f.fxView ({ vp, right, up }: a 2D page's own projection) or the 3D camera (f.camera)
const UNI = 24;
function uniform(f: Frame, out: Float32Array, zeroToOne: boolean) {
  if (f.fxView) { out.set(f.fxView.vp, 0); out.set([...f.fxView.right, 0, ...f.fxView.up, 0], 16); return out; }
  const c = f.camera, v = mat.lookAt(c.eye, c.at, [0, 1, 0]);
  out.set(mat.mul(mat.persp(c.fovy, f.width! / f.height!, c.near, c.far, zeroToOne), v), 0);
  out.set([v[0], v[4], v[8], 0, v[1], v[5], v[9], 0], 16);
  return out;
}

// one particle, shared by both shaders (WGSL and GLSL differ only in syntax around it)
// a PCG hash of the seed to [0, 1): the same bits in WGSL and GLSL
const HASH = (head: string, decl: string, f: string) => `${head} { ${decl} x = s * 747796405u + 2891336453u; x = ((x >> ((x >> 28u) + 4u)) ^ x) * 277803737u; return ${f}((x >> 22u) ^ x) / 4294967296.0; }`;
const WGSL = /* wgsl */ `
struct U { vp: mat4x4f, right: vec4f, up: vec4f }
@group(0) @binding(0) var<uniform> F: U;
${HASH("fn rnd(s: u32) -> f32", "var", "f32")}
struct VOut { @builtin(position) pos: vec4f, @location(0) uv: vec2f, @location(1) col: vec4f }
struct Slot { @location(0) a: vec4f, @location(1) b: vec4f, @location(2) c: vec4f, @location(3) d: vec4u }
@vertex fn vs(@builtin(vertex_index) vi: u32, s: Slot) -> VOut {
  let k = s.d.w + vi / 6u; let j = (0x1d2u >> (2u * (vi % 6u))) & 3u;   // corners 0 1 2, 2 1 3
  var o: VOut; o.pos = vec4f(0.0, 0.0, -2.0, 1.0); o.uv = vec2f(0.0); o.col = vec4f(0.0);
  let h = s.d.x ^ (k * 2654435761u);
  let life = s.b.w * (0.55 + 0.45 * rnd(h));
  let t = s.a.w;
  if (k >= s.d.z || t >= life) { return o; }
  let r2 = rnd(h + 1u); let r3 = rnd(h + 2u);
  var dir = vec3f(cos(r2 * 6.2831853), sin(r2 * 6.2831853), 0.0);
  if (s.c.w < 0.5) { let z = r2 * 2.0 - 1.0; let q = sqrt(max(0.0, 1.0 - z * z)); dir = vec3f(q * cos(r3 * 6.2831853), q * sin(r3 * 6.2831853), z); }
  let v = s.b.xyz + dir * s.c.x * (0.25 + 0.75 * rnd(h + 3u));
  let p = s.a.xyz + v * t - vec3f(0.0, 0.5 * s.c.y * t * t, 0.0);
  let fade = 1.0 - t / life;
  let c = vec2f(f32(j & 1u), f32(j >> 1u));
  let q = (c - vec2f(0.5)) * s.c.z * (0.35 + 0.65 * fade);
  o.pos = F.vp * vec4f(p + F.right.xyz * q.x + F.up.xyz * q.y, 1.0);
  let col = vec4f(f32(s.d.y >> 24u), f32((s.d.y >> 16u) & 255u), f32((s.d.y >> 8u) & 255u), f32(s.d.y & 255u)) / 255.0;
  o.uv = c; o.col = vec4f(col.rgb, col.a * fade);
  return o;
}
@fragment fn fs(i: VOut) -> @location(0) vec4f {
  let d = 1.0 - length(i.uv - vec2f(0.5)) * 2.0;
  let a = clamp(d, 0.0, 1.0) * clamp(d, 0.0, 1.0) * i.col.a;
  return vec4f(i.col.rgb * a, a);
}`;
const GL_VS = `#version 300 es
precision highp float;
layout(std140) uniform U { mat4 vp; vec4 right; vec4 up; } F;
layout(location=0) in vec4 a; layout(location=1) in vec4 b; layout(location=2) in vec4 c4; layout(location=3) in uvec4 d;
out vec2 v_uv; out vec4 v_col;
${HASH("float rnd(uint s)", "uint", "float")}
void main() {
  uint vi = uint(gl_VertexID), k = d.w + vi / 6u, j = (0x1d2u >> (2u * (vi % 6u))) & 3u;   // corners 0 1 2, 2 1 3
  gl_Position = vec4(0.0, 0.0, -2.0, 1.0); v_uv = vec2(0.0); v_col = vec4(0.0);
  uint h = d.x ^ (k * 2654435761u);
  float life = b.w * (0.55 + 0.45 * rnd(h)), t = a.w;
  if (k >= d.z || t >= life) return;
  float r2 = rnd(h + 1u), r3 = rnd(h + 2u);
  vec3 dir = vec3(cos(r2 * 6.2831853), sin(r2 * 6.2831853), 0.0);
  if (c4.w < 0.5) { float z = r2 * 2.0 - 1.0, q = sqrt(max(0.0, 1.0 - z * z)); dir = vec3(q * cos(r3 * 6.2831853), q * sin(r3 * 6.2831853), z); }
  vec3 v = b.xyz + dir * c4.x * (0.25 + 0.75 * rnd(h + 3u));
  vec3 p = a.xyz + v * t - vec3(0.0, 0.5 * c4.y * t * t, 0.0);
  float fade = 1.0 - t / life;
  vec2 c = vec2(float(j & 1u), float(j >> 1u));
  vec2 q = (c - 0.5) * c4.z * (0.35 + 0.65 * fade);
  gl_Position = F.vp * vec4(p + F.right.xyz * q.x + F.up.xyz * q.y, 1.0);
  vec4 col = vec4(float(d.y >> 24u), float((d.y >> 16u) & 255u), float((d.y >> 8u) & 255u), float(d.y & 255u)) / 255.0;
  v_uv = c; v_col = vec4(col.rgb, col.a * fade);
}`;
const GL_FS = `#version 300 es
precision highp float;
in vec2 v_uv; in vec4 v_col; out vec4 o;
void main() { float d = clamp(1.0 - length(v_uv - 0.5) * 2.0, 0.0, 1.0), a = d * d * v_col.a; o = vec4(v_col.rgb * a, a); }`;

kinds.particles = (o: { pool: Pool }) => ({
  gpu({ device, format, samples, depth }: GPUCtx) {
    const module = device.createShaderModule({ code: WGSL });
    const add: GPUBlendComponent = { srcFactor: "one", dstFactor: "one", operation: "add" };
    const pipe = device.createRenderPipeline({
      layout: "auto",
      vertex: { module, entryPoint: "vs", buffers: [{ arrayStride: 64, stepMode: "instance", attributes: [
        { shaderLocation: 0, offset: 0, format: "float32x4" }, { shaderLocation: 1, offset: 16, format: "float32x4" },
        { shaderLocation: 2, offset: 32, format: "float32x4" }, { shaderLocation: 3, offset: 48, format: "uint32x4" }] }] },
      fragment: { module, entryPoint: "fs", targets: [{ format, blend: { color: add, alpha: add } }] },
      primitive: { topology: "triangle-list" },
      depthStencil: { format: depth, depthWriteEnabled: false, depthCompare: "less" },
      multisample: { count: samples },
    });
    const ubo = gpuBuffer(device, UNI * 4, GPUBufferUsage.UNIFORM), uni = new Float32Array(UNI);
    const group = device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: ubo } }] });
    let vbuf: GPUBuffer | null = null, cap = 0, n = 0;
    return {
      upload(f: Frame) {
        const p = o.pool;
        n = p.enabled && (f.camera || f.fxView) ? p.slots : 0;
        if (!n) return;
        if (n * 64 > cap) { vbuf?.destroy(); cap = Math.max(n * 64, cap * 2, 16384); vbuf = gpuBuffer(device, cap, GPUBufferUsage.VERTEX); }
        device.queue.writeBuffer(vbuf!, 0, p.data, 0, n * 16);
        device.queue.writeBuffer(ubo, 0, uniform(f, uni, true));
      },
      draw(pass: GPURenderPassEncoder) {
        if (!n) return;
        pass.setPipeline(pipe); pass.setBindGroup(0, group); pass.setVertexBuffer(0, vbuf!); pass.draw(6 * PER_SLOT, n);
      },
    };
  },
  gl({ gl, program }: GLCtx) {
    const prog = program(GL_VS, GL_FS), vao = gl.createVertexArray()!, buf = gl.createBuffer()!, ubo = gl.createBuffer()!, uni = new Float32Array(UNI);
    gl.uniformBlockBinding(prog, gl.getUniformBlockIndex(prog, "U"), 1);
    gl.bindBuffer(gl.UNIFORM_BUFFER, ubo); gl.bufferData(gl.UNIFORM_BUFFER, UNI * 4, gl.DYNAMIC_DRAW);
    gl.bindVertexArray(vao); gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    for (let loc = 0; loc < 4; loc++) {   // one instance per slot: its 6 x 32 vertices are the slot's particles
      gl.enableVertexAttribArray(loc);
      if (loc === 3) gl.vertexAttribIPointer(loc, 4, gl.UNSIGNED_INT, 64, 48); else gl.vertexAttribPointer(loc, 4, gl.FLOAT, false, 64, loc * 16);
      gl.vertexAttribDivisor(loc, 1);
    }
    gl.bindVertexArray(null);
    return {
      draw(f: Frame) {
        const p = o.pool, n = p.enabled && (f.camera || f.fxView) ? p.slots : 0;
        if (!n) return;
        gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS); gl.depthMask(false); gl.disable(gl.CULL_FACE);
        gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE);
        gl.bindBuffer(gl.UNIFORM_BUFFER, ubo); gl.bufferSubData(gl.UNIFORM_BUFFER, 0, uniform(f, uni, false)); gl.bindBufferBase(gl.UNIFORM_BUFFER, 1, ubo);
        gl.useProgram(prog); gl.bindVertexArray(vao); gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        gl.bufferData(gl.ARRAY_BUFFER, p.data.subarray(0, n * 16), gl.STREAM_DRAW);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6 * PER_SLOT, n);
        gl.bindVertexArray(null); gl.depthMask(true); gl.disable(gl.BLEND);
      },
    };
  },
});

// Canvas 2D uses the same burst slots, seeds and ballistic motion as the GPU shaders.
function rnd(s: number) {
  let x = (Math.imul(s, 747796405) + 2891336453) >>> 0;
  x = Math.imul((x >>> ((x >>> 28) + 4)) ^ x, 277803737);
  return (((x >>> 22) ^ x) >>> 0) / 4294967296;
}

export function sparks(ctx: CanvasRenderingContext2D, fx: Pool) {
  const color = (ink: number) => "#" + (ink >>> 0).toString(16).padStart(8, "0");
  const f = fx.data, u = new Uint32Array(f.buffer);
  ctx.globalCompositeOperation = "lighter";
  for (let i = 0; i < fx.slots * 16; i += 16) {
    if (!f[i + 11]) continue;
    ctx.fillStyle = color(u[i + 13]);
    const t = f[i + 3], start = u[i + 15], end = Math.min(start + PER_SLOT, u[i + 14]);
    for (let k = start; k < end; k++) {
      const h = u[i + 12] ^ Math.imul(k, 2654435761);
      const fade = 1 - t / (f[i + 7] * (0.55 + 0.45 * rnd(h)));
      if (fade <= 0) continue;
      const a = rnd(h + 1) * Math.PI * 2, speed = f[i + 8] * (0.25 + 0.75 * rnd(h + 3));
      const x = f[i] + t * (f[i + 4] + speed * Math.cos(a));
      const y = f[i + 1] + t * (f[i + 5] + speed * Math.sin(a) - 0.5 * f[i + 9] * t);
      const size = Math.max(1, Math.round(f[i + 10] * (0.35 + 0.65 * fade)));
      ctx.globalAlpha = fade;
      ctx.fillRect(Math.round(x - size / 2), Math.round(y - size / 2), size, size);
    }
  }
}
