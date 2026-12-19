// Record kind "skinned": animated meshes (a .kmesh version 2 baked from a rigged .glb), skinned on the GPU.
// Port shape: skinned ( Pos Rot v3 Asset u32 Anim -- )  as mesh (runtime/kinds/mesh.ts), plus an animation
// component of 2 or 5 slots: { clip:u32 time:f32 }  or  { clip:u32 time:f32 clip2:u32 time2:f32 blend:f32 }.
// Clip ids are the compiler's (src/anim.ts: fox.walk, 1-based; 0 or unknown = bind pose); clips loop. blend 0
// shows clip, 1 shows clip2, between: translations/scales lerped and rotations slerped per joint. When the
// component is interpolated, times and blend are blended with the frame's alpha like positions.
// The sim only writes these numbers; this file samples the clips (src/rig.ts) and computes the bone matrices
// on the CPU (runtime/skin.ts: no allocation, binary-searched keyframes, rows skipped when their pose inputs
// are unchanged; one 64-matrix row per instance: a storage buffer on WebGPU, an RGBA32F texture
// on WebGL2), and the vertex shader blends 4 joints per vertex.
//   kinds.skinned({ port: "Screen.skinned", records: layout.records, assets })
// frame: as mesh, plus animate (false: draw the bind pose) and animOffset (seconds added to every clip time:
// a render-only scrub for tools and tests; it never reaches the sim).
import type { MeshAsset } from "../assets";
import { textureWebGPU, textureWebGL2, KMESH_STRIDE } from "../assets";
import { kinds, gpuBuffer, type Frame, type GPUCtx, type GLCtx } from "../render";
import { cullerOf } from "../cull";
import { gpuShadowMap, glBindShadow, lightVP, casterUniform, SHADOW_GPU_DEPTH, SHADOW_UNIT, DEPTH_FS } from "../shadow";
import { both, expectShape, frameBlock, frameUniform, lerp, FRAME_FLOATS, FRAME_GLSL, FRAME_WGSL, glInstanceAttribs, type RecordLayout } from "../records";
import { blend, locals, MAX_JOINTS, type Rig } from "../../src/rig";
import { prepare, sample, blendInto, matrices, type Skin } from "../skin";

type Opts = { port: string; records: RecordLayout[]; assets: Map<number, any> };
const INST = 16, ROW = MAX_JOINTS * 16; // instance floats as mesh; floats per instance of bone matrices

const SKIN_WGSL = `
@group(0) @binding(3) var<storage, read> J: array<mat4x4f>;
fn skin(row: u32, j: vec4u, w0: vec4f) -> mat4x4f {
  let s = w0.x + w0.y + w0.z + w0.w;
  if (s <= 0.0) { return mat4x4f(1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0); }
  let w = w0 / s; let b = row * ${MAX_JOINTS}u;
  return J[b + j.x] * w.x + J[b + j.y] * w.y + J[b + j.z] * w.z + J[b + j.w] * w.w;
}`;
const WGSL = FRAME_WGSL + SKIN_WGSL + `
@group(0) @binding(1) var tex: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;
fn rot3(r: vec3f) -> mat3x3f {
  let cx = cos(r.x); let sx = sin(r.x); let cy = cos(r.y); let sy = sin(r.y); let cz = cos(r.z); let sz = sin(r.z);
  return mat3x3f(cy, 0.0, -sy, 0.0, 1.0, 0.0, sy, 0.0, cy) * mat3x3f(1.0, 0.0, 0.0, 0.0, cx, sx, 0.0, -sx, cx) * mat3x3f(cz, sz, 0.0, -sz, cz, 0.0, 0.0, 0.0, 1.0);
}
struct VOut { @builtin(position) pos: vec4f, @location(0) n: vec3f, @location(1) uv: vec2f, @location(2) col: vec4f, @location(3) w: vec3f }
@vertex fn vs(@builtin(instance_index) row: u32, @location(0) p: vec3f, @location(1) n: vec3f, @location(2) uv: vec2f, @location(3) col: vec4f,
              @location(4) p0: vec3f, @location(5) p1: vec3f, @location(6) r0: vec3f, @location(7) r1: vec3f,
              @location(8) s: vec3f, @location(9) tint: u32, @location(10) ji: vec4u, @location(11) jw: vec4f) -> VOut {
  let a = F.light.w;
  let M = skin(row, ji, jw);
  let R = rot3(mix(r0, r1, a));
  let w = mix(p0, p1, a) + R * ((M * vec4f(p, 1.0)).xyz * s);
  var o: VOut;
  o.pos = F.vp * vec4f(w, 1.0); o.n = R * ((M * vec4f(n, 0.0)).xyz / s); o.uv = uv; o.col = col * rgba(tint); o.w = w;
  return o;
}
@fragment fn fs(i: VOut) -> @location(0) vec4f {
  let t = textureSample(tex, samp, i.uv).rgb;
  let base = i.col.rgb * select(t, vec3f(1.0), i.uv.x < -0.5);
  return fogged(shade(base, i.n, i.w), i.w);
}`;
const GL_VS = FRAME_GLSL + `
layout(location=0) in vec3 p; layout(location=1) in vec3 n; layout(location=2) in vec2 uv; layout(location=3) in vec4 col;
layout(location=4) in vec3 p0; layout(location=5) in vec3 p1; layout(location=6) in vec3 r0; layout(location=7) in vec3 r1;
layout(location=8) in vec3 s; layout(location=9) in uint tint; layout(location=10) in uvec4 ji; layout(location=11) in vec4 jw;
uniform highp sampler2D J; uniform int base;
out vec3 v_n; out vec2 v_uv; out vec4 v_col; out vec3 v_w;
mat3 rot3(vec3 r) {
  float cx = cos(r.x), sx = sin(r.x), cy = cos(r.y), sy = sin(r.y), cz = cos(r.z), sz = sin(r.z);
  return mat3(cy, 0.0, -sy, 0.0, 1.0, 0.0, sy, 0.0, cy) * mat3(1.0, 0.0, 0.0, 0.0, cx, sx, 0.0, -sx, cx) * mat3(cz, sz, 0.0, -sz, cz, 0.0, 0.0, 0.0, 1.0);
}
mat4 joint(int row, uint j) { int x = int(j) * 4; return mat4(texelFetch(J, ivec2(x, row), 0), texelFetch(J, ivec2(x + 1, row), 0), texelFetch(J, ivec2(x + 2, row), 0), texelFetch(J, ivec2(x + 3, row), 0)); }
void main() {
  float a = F.light.w, sw = jw.x + jw.y + jw.z + jw.w;
  int row = base + gl_InstanceID;
  vec4 w4 = jw / max(sw, 1e-6);
  mat4 M = sw <= 0.0 ? mat4(1.0) : joint(row, ji.x) * w4.x + joint(row, ji.y) * w4.y + joint(row, ji.z) * w4.z + joint(row, ji.w) * w4.w;
  mat3 R = rot3(mix(r0, r1, a));
  vec3 w = mix(p0, p1, a) + R * ((M * vec4(p, 1.0)).xyz * s);
  gl_Position = F.vp * vec4(w, 1.0); v_n = R * ((M * vec4(n, 0.0)).xyz / s); v_uv = uv; v_col = col * rgba(tint); v_w = w;
}`;
const GL_FS = FRAME_GLSL + `
uniform sampler2D tex;
in vec3 v_n; in vec2 v_uv; in vec4 v_col; in vec3 v_w; out vec4 o;
void main() {
  vec3 t = texture(tex, v_uv).rgb;
  vec3 base = v_col.rgb * (v_uv.x < -0.5 ? vec3(1.0) : t);
  o = fogged(shade(base, v_n, v_w), v_w);
}`;

// the pose of one record: clip ids from the current tick, times and blend at the frame's alpha
export function pose(rig: Rig, f32: Float32Array, u32: Uint32Array, at: number, fa: { at: number; prev?: number; slots: number }, alpha: number, offset = 0) {
  const v: number[] = [];
  both(f32, at, fa, v, 0);
  const n = fa.slots, cur = (fa.at + at) >> 2, t = (k: number) => lerp(v[k], v[n + k], alpha) + offset;
  const a = locals(rig, u32[cur], t(1));
  return n === 5 ? blend(a, locals(rig, u32[cur + 2], t(3)), lerp(v[4], v[9], alpha)) : a;
}

// every record of this kind, bucketed by mesh handle: instance data and one row of bone matrices each.
// One gatherer per pass keeps its arrays between frames (they only grow) and the pose inputs each row was last
// computed from (mesh, clip, time, clip2, time2, blend): a row whose inputs are unchanged (paused, bind pose)
// is not resampled. changed: some row (or the count) differs from the last frame's; the joint upload can be skipped.
type Run = { h: number; first: number; n: number };
// Culling (runtime/cull.ts) as mesh: a sphere of the bind pose's radius times 1.25 (limbs swing past it) times the
// largest scale; a culled fox is neither posed nor uploaded, and is counted in frame.culled.
function gatherer(layout: RecordLayout, skins: Map<number, Skin>, radius: Map<number, number>) {
  const [fp, fr, fs, fh, ft, fa] = layout.fields, groups = new Map<number, number[]>(), two = fa.slots === 5;
  const g = { data: new Float32Array(0), joints: new Float32Array(ROW), runs: [] as Run[], n: 0, changed: true };
  let u = new Uint32Array(0), key = new Float64Array(0);
  return (f: Frame, ats: number[]) => {
    const { f32, u32 } = f.sim, keep = cullerOf(f);
    for (const list of groups.values()) list.length = 0;
    let n = 0, culled = 0;
    for (const at of ats) {
      const h = u32[(at + fh.at) >> 2];
      if (!skins.has(h)) continue;
      const p = (at + fp.at) >> 2, sc = (at + fs.at) >> 2;
      if (keep && !keep(f32[p], f32[p + 1], f32[p + 2], radius.get(h)! * Math.max(Math.abs(f32[sc]), Math.abs(f32[sc + 1]), Math.abs(f32[sc + 2])) + 0.5)) { culled++; continue; }
      (groups.get(h) ?? groups.set(h, []).get(h)!).push(at); n++;
    }
    f.culled = (f.culled ?? 0) + culled;
    if (n * INST > g.data.length) { g.data = new Float32Array(Math.max(n, 16) * 2 * INST); u = new Uint32Array(g.data.buffer); }
    if (n * ROW > g.joints.length) {
      const j = new Float32Array(n * 2 * ROW), k = new Float64Array(n * 2 * 6).fill(NaN);
      j.set(g.joints); k.set(key); g.joints = j; key = k;
    }
    const alpha = f.alpha ?? 1, animate = f.animate !== false, off = f.animOffset ?? 0, data = g.data, joints = g.joints;
    let k = 0, changed = n !== g.n;
    g.runs.length = 0;
    for (const [h, list] of groups) {
      if (!list.length) continue;
      g.runs.push({ h, first: k, n: list.length });
      const s = skins.get(h)!;
      for (const at of list) {
        const o = k * INST;
        both(f32, at, fp, data, o); both(f32, at, fr, data, o + 6);
        for (let j = 0; j < 3; j++) data[o + 12 + j] = f32[((at + fs.at) >> 2) + j];
        u[o + 15] = u32[(at + ft.at) >> 2];
        // the pose (as pose() below): clip ids from the current tick, times and blend at the frame's alpha
        let c1 = 0, t1 = 0, c2 = 0, t2 = 0, w = 0;
        if (animate) {
          const cur = (at + fa.at) >> 2, prev = fa.prev === undefined ? cur : (at + fa.prev) >> 2;
          c1 = u32[cur]; t1 = lerp(f32[prev + 1], f32[cur + 1], alpha) + off;
          if (two) { c2 = u32[cur + 2]; t2 = lerp(f32[prev + 3], f32[cur + 3], alpha) + off; w = lerp(f32[prev + 4], f32[cur + 4], alpha); }
        }
        const K = k * 6;
        if (key[K] !== h || key[K + 1] !== c1 || key[K + 2] !== t1 || key[K + 3] !== c2 || key[K + 4] !== t2 || key[K + 5] !== w) {
          key[K] = h; key[K + 1] = c1; key[K + 2] = t1; key[K + 3] = c2; key[K + 4] = t2; key[K + 5] = w; changed = true;
          if (!animate) joints.set(s.bind, k * ROW);
          else {
            // blend 0 is clip alone, 1 clip2 alone: the other is not sampled
            const p = two && w >= 1 ? sample(s, c2, t2, s.a) : sample(s, c1, t1, s.a);
            if (two && w > 0 && w < 1) blendInto(p, sample(s, c2, t2, s.b), w);
            matrices(s, p, joints, k * ROW);
          }
        }
        k++;
      }
    }
    g.n = n; g.changed = changed;
    return g;
  };
}
const layoutOf = (o: Opts) => {
  const l = o.records.find(r => `${r.device}.${r.port}` === o.port);
  if (!l) throw new Error(`kinds.skinned: no draw-list port ${o.port}; ports: ${o.records.map(r => `${r.device}.${r.port}`).join(" ")}`);
  if (l.fields[5]?.slots === 5) expectShape(l, [3, 3, 3, 1, 1, 5], "skinned ( Pos Rot v3 Asset u32 Anim{clip time clip2 time2 blend} )");
  else expectShape(l, [3, 3, 3, 1, 1, 2], "skinned ( Pos Rot v3 Asset u32 Anim{clip:u32 time:f32} )");
  return l;
};
const skinnedOf = (assets: Map<number, any>) => [...assets].filter(([, a]) => a.kind === "mesh" && a.mesh.rig) as [number, MeshAsset][];

kinds.skinned = (o: Opts) => {
  const l = layoutOf(o), skins = new Map(skinnedOf(o.assets).map(([h, a]) => [h, prepare(a.mesh.rig!)]));
  const radius = new Map(skinnedOf(o.assets).map(([h, a]) => [h, 1.25 * Math.max(Math.hypot(...a.mesh.min), Math.hypot(...a.mesh.max))]));
  const gather = gatherer(l, skins, radius), ofFrame = (f: Frame) => f.scene ? gather(f, f.scene.records.get(l.tag) ?? []) : null;
  return {
    gpu({ device, format, samples, depth }: GPUCtx) {
      const module = device.createShaderModule({ code: WGSL });
      const a = (shaderLocation: number, format: GPUVertexFormat, offset: number) => ({ shaderLocation, format, offset });
      const vertex: GPUVertexState = { module, entryPoint: "vs", buffers: [
        { arrayStride: KMESH_STRIDE, attributes: [a(0, "float32x3", 0), a(1, "float32x3", 12), a(2, "float32x2", 24), a(3, "unorm8x4", 32)] },
        { arrayStride: INST * 4, stepMode: "instance", attributes: [a(4, "float32x3", 0), a(5, "float32x3", 12), a(6, "float32x3", 24), a(7, "float32x3", 36), a(8, "float32x3", 48), a(9, "uint32", 60)] },
        { arrayStride: 8, attributes: [a(10, "uint8x4", 0), a(11, "unorm8x4", 4)] },
      ] };
      // the caster: the same vertex shader into the shadow map, with a uniform whose vp is the light's
      const shadowPipe = device.createRenderPipeline({ layout: "auto", vertex, primitive: { topology: "triangle-list", cullMode: "none" }, depthStencil: SHADOW_GPU_DEPTH });
      const sbo = gpuBuffer(device, FRAME_FLOATS * 4, GPUBufferUsage.UNIFORM), suni = new Float32Array(FRAME_FLOATS), sm = gpuShadowMap(device);
      let shadowGroup: GPUBindGroup | null = null;
      const pipe = device.createRenderPipeline({
        layout: "auto", vertex,
        fragment: { module, entryPoint: "fs", targets: [{ format }] },
        primitive: { topology: "triangle-list", cullMode: "none" },
        depthStencil: { format: depth, depthWriteEnabled: true, depthCompare: "less" },
        multisample: { count: samples },
      });
      const ubo = gpuBuffer(device, FRAME_FLOATS * 4, GPUBufferUsage.UNIFORM), uniform = new Float32Array(FRAME_FLOATS);
      const sampler = device.createSampler({ magFilter: "linear", minFilter: "linear", mipmapFilter: "linear", addressModeU: "repeat", addressModeV: "repeat" });
      const buf = (bytes: ArrayBufferView, usage: number) => {
        const b = device.createBuffer({ size: Math.ceil(bytes.byteLength / 4) * 4, usage: usage | GPUBufferUsage.COPY_DST });
        device.queue.writeBuffer(b, 0, bytes.buffer, bytes.byteOffset, bytes.byteLength); return b;
      };
      const meshes = new Map<number, any>();
      for (const [h, { mesh, bitmap }] of skinnedOf(o.assets))
        meshes.set(h, { vbuf: buf(mesh.data, GPUBufferUsage.VERTEX), sbuf: buf(mesh.skin!, GPUBufferUsage.VERTEX), ibuf: buf(mesh.indices, GPUBufferUsage.INDEX), count: mesh.indexCount, view: textureWebGPU(device, bitmap).createView() });
      let inst: GPUBuffer | null = null, cap = 0, jbuf: GPUBuffer | null = null, jcap = 0, runs: { h: number; first: number; n: number }[] = [];
      return {
        upload(f: Frame) {
          const g = ofFrame(f);
          runs = g?.runs ?? [];
          if (!g || !g.n) return;
          const ib = g.n * INST * 4, jb = g.n * ROW * 4;
          if (ib > cap) { inst?.destroy(); cap = Math.max(ib, cap * 2, 4096); inst = gpuBuffer(device, cap, GPUBufferUsage.VERTEX); }
          if (jb > jcap) {   // a bigger joint buffer: new bind groups, and every row uploaded
            jbuf?.destroy(); jcap = Math.max(jb, jcap * 2); jbuf = gpuBuffer(device, jcap, GPUBufferUsage.STORAGE); g.changed = true;
            for (const m of meshes.values()) m.group = device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [
              { binding: 0, resource: { buffer: ubo } }, { binding: 1, resource: m.view }, { binding: 2, resource: sampler }, { binding: 3, resource: { buffer: jbuf } },
              { binding: 5, resource: sm.view }, { binding: 6, resource: sm.sampler }] });
            shadowGroup = device.createBindGroup({ layout: shadowPipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: sbo } }, { binding: 3, resource: { buffer: jbuf } }] });
          }
          device.queue.writeBuffer(inst!, 0, g.data.buffer, 0, ib);
          if (g.changed) device.queue.writeBuffer(jbuf!, 0, g.joints.buffer, 0, jb);
          device.queue.writeBuffer(ubo, 0, frameUniform(f, uniform, true));
          if (f.shadows) device.queue.writeBuffer(sbo, 0, casterUniform(uniform, suni, lightVP(f as any, true)));
        },
        draw(pass: GPURenderPassEncoder) { drawRuns(pass, false); },
        shadow(pass: GPURenderPassEncoder) { drawRuns(pass, true); },
      };
      function drawRuns(pass: GPURenderPassEncoder, caster: boolean) {
          if (!runs.length) return;
          pass.setPipeline(caster ? shadowPipe : pipe);
          for (const r of runs) {
            const m = meshes.get(r.h);
            pass.setBindGroup(0, caster ? shadowGroup! : m.group); pass.setVertexBuffer(0, m.vbuf); pass.setVertexBuffer(1, inst!); pass.setVertexBuffer(2, m.sbuf);
            pass.setIndexBuffer(m.ibuf, "uint32"); pass.drawIndexed(m.count, r.n, 0, 0, r.first);   // instance_index = row
          }
      }
    },
    gl({ gl, program }: GLCtx) {
      const prog = frameBlock(gl, program(GL_VS, GL_FS)), meshes = new Map<number, any>();
      const depth = frameBlock(gl, program(GL_VS, DEPTH_FS));   // the caster: same vertex shader, depth only
      gl.useProgram(depth); gl.uniform1i(gl.getUniformLocation(depth, "J"), 1);
      const ubo = gl.createBuffer(), uniform = new Float32Array(FRAME_FLOATS), suni = new Float32Array(FRAME_FLOATS), uBase = gl.getUniformLocation(prog, "base"), dBase = gl.getUniformLocation(depth, "base");
      gl.useProgram(prog); gl.uniform1i(gl.getUniformLocation(prog, "tex"), 0); gl.uniform1i(gl.getUniformLocation(prog, "J"), 1); gl.uniform1i(gl.getUniformLocation(prog, "shadowMap"), SHADOW_UNIT);
      gl.bindBuffer(gl.UNIFORM_BUFFER, ubo); gl.bufferData(gl.UNIFORM_BUFFER, uniform.byteLength, gl.DYNAMIC_DRAW);
      const jtex = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, jtex);
      for (const p of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, p, gl.NEAREST);
      let rows = 0;
      for (const [h, { mesh, bitmap }] of skinnedOf(o.assets)) {
        const vao = gl.createVertexArray()!;
        gl.bindVertexArray(vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ARRAY_BUFFER, mesh.data, gl.STATIC_DRAW);
        for (const [loc, n, off] of [[0, 3, 0], [1, 3, 12], [2, 2, 24]]) { gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, n, gl.FLOAT, false, KMESH_STRIDE, off); }
        gl.enableVertexAttribArray(3); gl.vertexAttribPointer(3, 4, gl.UNSIGNED_BYTE, true, KMESH_STRIDE, 32);
        gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ARRAY_BUFFER, mesh.skin!, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(10); gl.vertexAttribIPointer(10, 4, gl.UNSIGNED_BYTE, 8, 0);
        gl.enableVertexAttribArray(11); gl.vertexAttribPointer(11, 4, gl.UNSIGNED_BYTE, true, 8, 4);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW);
        const inst = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, inst);
        glInstanceAttribs(gl, INST * 4, [[4, 3, "f", 0], [5, 3, "f", 12], [6, 3, "f", 24], [7, 3, "f", 36], [8, 3, "f", 48], [9, 1, "u", 60]]);
        gl.bindVertexArray(null);
        meshes.set(h, { vao, inst, count: mesh.indexCount, tex: textureWebGL2(gl, bitmap) });
      }
      // caster: the depth-only program into the shadow map, with the light's vp (render.ts binds the map's framebuffer)
      let lastF: Frame | null = null, lastG: ReturnType<typeof ofFrame> = null;   // the shadow pass and the draw share one gather
      const render = (f: Frame, caster: boolean) => {
          const g = f === lastF ? lastG : (lastF = f, lastG = ofFrame(f));
          if (!g?.runs.length) return;
          gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS); gl.depthMask(true); gl.disable(gl.CULL_FACE); gl.disable(gl.BLEND);
          frameUniform(f, uniform, false);
          gl.bindBuffer(gl.UNIFORM_BUFFER, ubo); gl.bufferSubData(gl.UNIFORM_BUFFER, 0, caster ? casterUniform(uniform, suni, lightVP(f as any, false)) : uniform); gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, ubo);
          if (caster) gl.useProgram(depth); else { gl.useProgram(prog); glBindShadow(gl); }
          // bone matrices: one row of 4 x 64 RGBA32F texels per instance
          // (uploaded once a frame, when a row changed: the shadow pass and the draw share it)
          const n = g.n;
          gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, jtex);
          if (n > rows) { rows = Math.max(n, rows * 2); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, MAX_JOINTS * 4, rows, 0, gl.RGBA, gl.FLOAT, null); g.changed = true; }
          if (g.changed) { gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, MAX_JOINTS * 4, n, gl.RGBA, gl.FLOAT, g.joints, 0); g.changed = false; }
          gl.activeTexture(gl.TEXTURE0);
          for (const r of g.runs) {
            const m = meshes.get(r.h);
            gl.bindVertexArray(m.vao); gl.bindBuffer(gl.ARRAY_BUFFER, m.inst);
            gl.bufferData(gl.ARRAY_BUFFER, g.data, gl.STREAM_DRAW, r.first * INST, r.n * INST);
            gl.bindTexture(gl.TEXTURE_2D, m.tex); gl.uniform1i(caster ? dBase : uBase, r.first);
            gl.drawElementsInstanced(gl.TRIANGLES, m.count, gl.UNSIGNED_INT, 0, r.n);
          }
          gl.bindVertexArray(null);
      };
      return { draw: (f: Frame) => render(f, false), shadow: (f: Frame) => render(f, true) };
    },
  };
};
