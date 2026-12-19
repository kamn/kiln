// Record kind "mesh": static meshes, one instanced draw per mesh asset.
// Port shape: mesh ( Pos Rot v3 Asset u32 -- )  position, rotation (pitch yaw roll, radians, applied
// roll then pitch then yaw), scale, a mesh asset (.kmesh), tint 0xRRGGBBAA. Position and rotation blend
// between their prev and cur values with the frame's alpha when the components are interpolated.
//   kinds.mesh({ port: "Screen.mesh", records: layout.records, assets })     assets: runtime/assets.ts loadAssets()
// frame: { sim, scene (records.ts scene()), camera, alpha, sky?, fog?, light? }
import type { MeshAsset } from "../assets";
import { textureWebGPU, textureWebGL2, KMESH_STRIDE } from "../assets";
import { kinds, gpuBuffer, type Frame, type GPUCtx, type GLCtx } from "../render";
import { cullerOf } from "../cull";
import { gpuShadowMap, glBindShadow, lightVP, casterUniform, SHADOW_GPU_DEPTH, SHADOW_UNIT, DEPTH_FS } from "../shadow";
import { both, expectShape, frameBlock, frameUniform, FRAME_FLOATS, FRAME_GLSL, FRAME_WGSL, glInstanceAttribs, type RecordLayout } from "../records";

type Opts = { port: string; records: RecordLayout[]; assets: Map<number, any> };
const INST = 16; // floats per instance: p0 p1 r0 r1 (vec3 each), scale vec3, tint u32
const SHAPE = [3, 3, 3, 1, 1];

const WGSL = FRAME_WGSL + `
@group(0) @binding(1) var tex: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;
fn rot3(r: vec3f) -> mat3x3f {
  let cx = cos(r.x); let sx = sin(r.x); let cy = cos(r.y); let sy = sin(r.y); let cz = cos(r.z); let sz = sin(r.z);
  return mat3x3f(cy, 0.0, -sy, 0.0, 1.0, 0.0, sy, 0.0, cy) * mat3x3f(1.0, 0.0, 0.0, 0.0, cx, sx, 0.0, -sx, cx) * mat3x3f(cz, sz, 0.0, -sz, cz, 0.0, 0.0, 0.0, 1.0);
}
struct VOut { @builtin(position) pos: vec4f, @location(0) n: vec3f, @location(1) uv: vec2f, @location(2) col: vec4f, @location(3) w: vec3f }
@vertex fn vs(@location(0) p: vec3f, @location(1) n: vec3f, @location(2) uv: vec2f, @location(3) col: vec4f,
              @location(4) p0: vec3f, @location(5) p1: vec3f, @location(6) r0: vec3f, @location(7) r1: vec3f,
              @location(8) s: vec3f, @location(9) tint: u32) -> VOut {
  let a = F.light.w;
  let R = rot3(mix(r0, r1, a));
  let w = mix(p0, p1, a) + R * (p * s);
  var o: VOut;
  o.pos = F.vp * vec4f(w, 1.0); o.n = R * (n / s); o.uv = uv; o.col = col * rgba(tint); o.w = w;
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
layout(location=8) in vec3 s; layout(location=9) in uint tint;
out vec3 v_n; out vec2 v_uv; out vec4 v_col; out vec3 v_w;
mat3 rot3(vec3 r) {
  float cx = cos(r.x), sx = sin(r.x), cy = cos(r.y), sy = sin(r.y), cz = cos(r.z), sz = sin(r.z);
  return mat3(cy, 0.0, -sy, 0.0, 1.0, 0.0, sy, 0.0, cy) * mat3(1.0, 0.0, 0.0, 0.0, cx, sx, 0.0, -sx, cx) * mat3(cz, sz, 0.0, -sz, cz, 0.0, 0.0, 0.0, 1.0);
}
void main() {
  float a = F.light.w;
  mat3 R = rot3(mix(r0, r1, a));
  vec3 w = mix(p0, p1, a) + R * (p * s);
  gl_Position = F.vp * vec4(w, 1.0); v_n = R * (n / s); v_uv = uv; v_col = col * rgba(tint); v_w = w;
}`;
const GL_FS = FRAME_GLSL + `
uniform sampler2D tex;
in vec3 v_n; in vec2 v_uv; in vec4 v_col; in vec3 v_w; out vec4 o;
void main() {
  vec3 t = texture(tex, v_uv).rgb;
  vec3 base = v_col.rgb * (v_uv.x < -0.5 ? vec3(1.0) : t);
  o = fogged(shade(base, v_n, v_w), v_w);
}`;

// every record of this kind, bucketed by mesh handle, as instance data
// keep(x, y, z, r): runtime/cull.ts, a bounding sphere (the mesh's radius times its largest scale) in view
function gather(f32: Float32Array, u32: Uint32Array, ats: number[], layout: RecordLayout, keep: ((x: number, y: number, z: number, r: number) => boolean) | null, radius: Map<number, number>) {
  const [fp, fr, fs, fa, ft] = layout.fields, groups = new Map<number, number[]>();
  let culled = 0;
  for (const at of ats) {
    const h = u32[(at + fa.at) >> 2], p = (at + fp.at) >> 2, s = (at + fs.at) >> 2;
    if (keep && !keep(f32[p], f32[p + 1], f32[p + 2], (radius.get(h) ?? 1) * Math.max(Math.abs(f32[s]), Math.abs(f32[s + 1]), Math.abs(f32[s + 2])) + 0.5)) { culled++; continue; }
    (groups.get(h) ?? groups.set(h, []).get(h)!).push(at);
  }
  ats = [...groups.values()].flat();
  const data = new Float32Array(ats.length * INST), u = new Uint32Array(data.buffer), runs: { h: number; first: number; n: number }[] = [];
  let k = 0;
  for (const [h, list] of groups) {
    runs.push({ h, first: k, n: list.length });
    for (const at of list) {
      const o = k++ * INST;
      both(f32, at, fp, data, o); both(f32, at, fr, data, o + 6);
      for (let j = 0; j < 3; j++) data[o + 12 + j] = f32[((at + fs.at) >> 2) + j];
      u[o + 15] = u32[(at + ft.at) >> 2];
    }
  }
  return { data, runs, culled };
}
const layoutOf = (o: Opts) => {
  const l = o.records.find(r => `${r.device}.${r.port}` === o.port);
  if (!l) throw new Error(`kinds.mesh: no draw-list port ${o.port}; ports: ${o.records.map(r => `${r.device}.${r.port}`).join(" ")}`);
  expectShape(l, SHAPE, "a mesh ( Pos Rot v3 Asset u32 )");
  return l;
};
const ofFrame = (f: Frame, l: RecordLayout, radius: Map<number, number>) => {
  if (!f.scene) return null;
  const g = gather(f.sim.f32, f.sim.u32, f.scene.records.get(l.tag) ?? [], l, cullerOf(f), radius);
  f.culled = (f.culled ?? 0) + g.culled;   // for the page's stats
  return g;
};

kinds.mesh = (o: Opts) => {
  const l = layoutOf(o);
  const radius = new Map([...o.assets].filter(([, a]) => a.kind === "mesh").map(([h, a]) => [h, Math.max(Math.hypot(...a.mesh.min), Math.hypot(...a.mesh.max))]));
  return {
    gpu({ device, format, samples, depth }: GPUCtx) {
      const module = device.createShaderModule({ code: WGSL });
      const a = (shaderLocation: number, format: GPUVertexFormat, offset: number) => ({ shaderLocation, format, offset });
      const vertex: GPUVertexState = { module, entryPoint: "vs", buffers: [
        { arrayStride: KMESH_STRIDE, attributes: [a(0, "float32x3", 0), a(1, "float32x3", 12), a(2, "float32x2", 24), a(3, "unorm8x4", 32)] },
        { arrayStride: INST * 4, stepMode: "instance", attributes: [a(4, "float32x3", 0), a(5, "float32x3", 12), a(6, "float32x3", 24), a(7, "float32x3", 36), a(8, "float32x3", 48), a(9, "uint32", 60)] },
      ] };
      const pipe = device.createRenderPipeline({
        layout: "auto", vertex,
        fragment: { module, entryPoint: "fs", targets: [{ format }] },
        primitive: { topology: "triangle-list", cullMode: "none" },
        depthStencil: { format: depth, depthWriteEnabled: true, depthCompare: "less" },
        multisample: { count: samples },
      });
      // the caster: the same vertex shader into the shadow map, with a uniform whose vp is the light's
      const shadowPipe = device.createRenderPipeline({ layout: "auto", vertex, primitive: { topology: "triangle-list", cullMode: "none" }, depthStencil: SHADOW_GPU_DEPTH });
      const ubo = gpuBuffer(device, FRAME_FLOATS * 4, GPUBufferUsage.UNIFORM), uniform = new Float32Array(FRAME_FLOATS);
      const sbo = gpuBuffer(device, FRAME_FLOATS * 4, GPUBufferUsage.UNIFORM), suni = new Float32Array(FRAME_FLOATS), sm = gpuShadowMap(device);
      const shadowGroup = device.createBindGroup({ layout: shadowPipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: sbo } }] });
      const sampler = device.createSampler({ magFilter: "linear", minFilter: "linear", mipmapFilter: "linear", addressModeU: "repeat", addressModeV: "repeat" });
      const meshes = new Map<number, any>();
      for (const [h, asset] of o.assets) if (asset.kind === "mesh") {
        const { mesh, bitmap } = asset as MeshAsset, buf = (bytes: ArrayBufferView, usage: number) => {
          const b = device.createBuffer({ size: Math.ceil(bytes.byteLength / 4) * 4, usage: usage | GPUBufferUsage.COPY_DST });
          device.queue.writeBuffer(b, 0, bytes.buffer, bytes.byteOffset, bytes.byteLength); return b;
        };
        const tex = textureWebGPU(device, bitmap);
        meshes.set(h, { vbuf: buf(mesh.data, GPUBufferUsage.VERTEX), ibuf: buf(mesh.indices, GPUBufferUsage.INDEX), count: mesh.indexCount,
          group: device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [
            { binding: 0, resource: { buffer: ubo } }, { binding: 1, resource: tex.createView() }, { binding: 2, resource: sampler },
            { binding: 5, resource: sm.view }, { binding: 6, resource: sm.sampler }] }) });
      }
      let inst: GPUBuffer | null = null, cap = 0, runs: { h: number; first: number; n: number }[] = [];
      return {
        upload(f: Frame) {
          const g = ofFrame(f, l, radius);
          runs = g?.runs ?? [];
          if (!g || !g.data.length) return;
          if (g.data.byteLength > cap) { inst?.destroy(); cap = Math.max(g.data.byteLength, cap * 2, 4096); inst = gpuBuffer(device, cap, GPUBufferUsage.VERTEX); }
          device.queue.writeBuffer(inst!, 0, g.data);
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
          const m = meshes.get(r.h); if (!m) continue; // not a mesh asset: nothing to draw
          pass.setBindGroup(0, caster ? shadowGroup : m.group); pass.setVertexBuffer(0, m.vbuf); pass.setVertexBuffer(1, inst!, r.first * INST * 4);
          pass.setIndexBuffer(m.ibuf, "uint32"); pass.drawIndexed(m.count, r.n);
        }
      }
    },
    gl({ gl, program }: GLCtx) {
      const prog = frameBlock(gl, program(GL_VS, GL_FS)), depth = frameBlock(gl, program(GL_VS, DEPTH_FS)), meshes = new Map<number, any>();
      const ubo = gl.createBuffer(), uniform = new Float32Array(FRAME_FLOATS), suni = new Float32Array(FRAME_FLOATS);
      gl.useProgram(prog); gl.uniform1i(gl.getUniformLocation(prog, "tex"), 0); gl.uniform1i(gl.getUniformLocation(prog, "shadowMap"), SHADOW_UNIT);
      gl.bindBuffer(gl.UNIFORM_BUFFER, ubo); gl.bufferData(gl.UNIFORM_BUFFER, uniform.byteLength, gl.DYNAMIC_DRAW);
      for (const [h, asset] of o.assets) if (asset.kind === "mesh") {
        const { mesh, bitmap } = asset as MeshAsset, vao = gl.createVertexArray()!;
        gl.bindVertexArray(vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ARRAY_BUFFER, mesh.data, gl.STATIC_DRAW);
        for (const [loc, n, off] of [[0, 3, 0], [1, 3, 12], [2, 2, 24]]) { gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, n, gl.FLOAT, false, KMESH_STRIDE, off); }
        gl.enableVertexAttribArray(3); gl.vertexAttribPointer(3, 4, gl.UNSIGNED_BYTE, true, KMESH_STRIDE, 32);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW);
        const inst = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, inst);
        glInstanceAttribs(gl, INST * 4, [[4, 3, "f", 0], [5, 3, "f", 12], [6, 3, "f", 24], [7, 3, "f", 36], [8, 3, "f", 48], [9, 1, "u", 60]]);
        gl.bindVertexArray(null);
        meshes.set(h, { vao, inst, count: mesh.indexCount, tex: textureWebGL2(gl, bitmap) });
      }
      // caster: the same vertex shader, depth only, into the shadow map with the light's vp (render.ts binds the map's framebuffer)
      let lastF: Frame | null = null, lastG: ReturnType<typeof ofFrame> = null;   // the shadow pass and the draw share one gather
      const render = (f: Frame, caster: boolean) => {
          const g = f === lastF ? lastG : (lastF = f, lastG = ofFrame(f, l, radius));
          if (!g?.runs.length) return;
          gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS); gl.depthMask(true); gl.disable(gl.CULL_FACE); gl.disable(gl.BLEND);
          frameUniform(f, uniform, false);
          gl.bindBuffer(gl.UNIFORM_BUFFER, ubo); gl.bufferSubData(gl.UNIFORM_BUFFER, 0, caster ? casterUniform(uniform, suni, lightVP(f as any, false)) : uniform); gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, ubo);
          if (caster) gl.useProgram(depth); else { gl.useProgram(prog); glBindShadow(gl); }
          gl.activeTexture(gl.TEXTURE0);
          for (const r of g.runs) {
            const m = meshes.get(r.h); if (!m) continue;
            gl.bindVertexArray(m.vao); gl.bindBuffer(gl.ARRAY_BUFFER, m.inst);
            gl.bufferData(gl.ARRAY_BUFFER, g.data.subarray(r.first * INST, (r.first + r.n) * INST), gl.STREAM_DRAW);
            gl.bindTexture(gl.TEXTURE_2D, m.tex);
            gl.drawElementsInstanced(gl.TRIANGLES, m.count, gl.UNSIGNED_INT, 0, r.n);
          }
          gl.bindVertexArray(null);
      };
      return { draw: (f: Frame) => render(f, false), shadow: (f: Frame) => render(f, true) };
    },
  };
};
