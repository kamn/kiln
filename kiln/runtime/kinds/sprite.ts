// Record kind "sprite": camera-facing textured quads (upright: they turn about the world's up axis), one
// instanced draw per texture. Port shape: sprite ( Pos f32 f32 Asset u32 -- )  centre, rotation in the
// view plane (radians), height in world units (the width follows the image's aspect), an image asset,
// tint 0xRRGGBBAA. Pixels under half alpha are discarded, so sprites need no sorting.
//   kinds.sprite({ port: "Screen.sprite", records: layout.records, assets })   frame: as kinds.mesh
import type { ImageAsset } from "../assets";
import { textureWebGPU, textureWebGL2 } from "../assets";
import { kinds, gpuBuffer, type Frame, type GPUCtx, type GLCtx } from "../render";
import { cullerOf } from "../cull";
import { both, expectShape, frameBlock, frameUniform, FRAME_FLOATS, FRAME_GLSL, FRAME_WGSL, glInstanceAttribs, type RecordLayout } from "../records";

type Opts = { port: string; records: RecordLayout[]; assets: Map<number, any> };
const INST = 11; // floats per instance: p0 p1 (vec3), rotation prev cur, width height, tint u32
const SHAPE = [3, 1, 1, 1, 1];

const WGSL = FRAME_WGSL + `
@group(0) @binding(1) var tex: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;
struct VOut { @builtin(position) pos: vec4f, @location(0) uv: vec2f, @location(1) tint: vec4f, @location(2) w: vec3f }
@vertex fn vs(@builtin(vertex_index) vi: u32, @location(0) p0: vec3f, @location(1) p1: vec3f, @location(2) rot: vec2f,
              @location(3) size: vec2f, @location(4) tint: u32) -> VOut {
  let a = F.light.w;
  let c = vec2f(f32(vi & 1u), f32(vi >> 1u));
  let q = (c - vec2f(0.5)) * size;
  let r = mix(rot.x, rot.y, a);
  let w = mix(p0, p1, a) + F.right.xyz * (q.x * cos(r) - q.y * sin(r)) + F.up.xyz * (q.x * sin(r) + q.y * cos(r));
  var o: VOut;
  o.pos = F.vp * vec4f(w, 1.0); o.uv = vec2f(c.x, 1.0 - c.y); o.tint = rgba(tint); o.w = w;
  return o;
}
@fragment fn fs(i: VOut) -> @location(0) vec4f {
  let t = textureSample(tex, samp, i.uv) * i.tint;
  if (t.a < 0.5) { discard; }
  return fogged(lit(t.rgb, i.w), i.w);
}`;
const GL_VS = FRAME_GLSL + `
layout(location=0) in vec3 p0; layout(location=1) in vec3 p1; layout(location=2) in vec2 rot; layout(location=3) in vec2 size; layout(location=4) in uint tint;
out vec2 v_uv; out vec4 v_tint; out vec3 v_w;
void main() {
  float a = F.light.w;
  vec2 c = vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1));
  vec2 q = (c - 0.5) * size;
  float r = mix(rot.x, rot.y, a);
  vec3 w = mix(p0, p1, a) + F.right.xyz * (q.x * cos(r) - q.y * sin(r)) + F.up.xyz * (q.x * sin(r) + q.y * cos(r));
  gl_Position = F.vp * vec4(w, 1.0); v_uv = vec2(c.x, 1.0 - c.y); v_tint = rgba(tint); v_w = w;
}`;
const GL_FS = FRAME_GLSL + `
uniform sampler2D tex;
in vec2 v_uv; in vec4 v_tint; in vec3 v_w; out vec4 o;
void main() { vec4 t = texture(tex, v_uv) * v_tint; if (t.a < 0.5) discard; o = fogged(lit(t.rgb, v_w), v_w); }`;

// keep: runtime/cull.ts, the quad's bounding sphere in view
function gather(f32: Float32Array, u32: Uint32Array, ats: number[], layout: RecordLayout, aspect: Map<number, number>, keep: ((x: number, y: number, z: number, r: number) => boolean) | null) {
  const [fp, fr, fs, fa, ft] = layout.fields, groups = new Map<number, number[]>();
  let culled = 0;
  for (const at of ats) {
    const h = u32[(at + fa.at) >> 2], p = (at + fp.at) >> 2;
    if (keep && !keep(f32[p], f32[p + 1], f32[p + 2], Math.abs(f32[(at + fs.at) >> 2]) * Math.max(aspect.get(h) ?? 1, 1) * 0.71 + 0.5)) { culled++; continue; }
    (groups.get(h) ?? groups.set(h, []).get(h)!).push(at);
  }
  ats = [...groups.values()].flat();
  const data = new Float32Array(ats.length * INST), u = new Uint32Array(data.buffer), runs: { h: number; first: number; n: number }[] = [];
  let k = 0;
  for (const [h, list] of groups) {
    runs.push({ h, first: k, n: list.length });
    for (const at of list) {
      const o = k++ * INST, size = f32[(at + fs.at) >> 2];
      both(f32, at, fp, data, o); both(f32, at, fr, data, o + 6);
      data[o + 8] = size * (aspect.get(h) ?? 1); data[o + 9] = size;
      u[o + 10] = u32[(at + ft.at) >> 2];
    }
  }
  return { data, runs, culled };
}
const images = (assets: Map<number, any>) => [...assets].filter(([, a]) => a.kind === "image") as [number, ImageAsset][];

kinds.sprite = (o: Opts) => {
  const l = o.records.find(r => `${r.device}.${r.port}` === o.port);
  if (!l) throw new Error(`kinds.sprite: no draw-list port ${o.port}; ports: ${o.records.map(r => `${r.device}.${r.port}`).join(" ")}`);
  expectShape(l, SHAPE, "a sprite ( Pos f32 f32 Asset u32 )");
  const aspect = new Map(images(o.assets).map(([h, a]) => [h, a.w / a.h]));
  const ofFrame = (f: Frame) => {
    if (!f.scene) return null;
    const g = gather(f.sim.f32, f.sim.u32, f.scene.records.get(l.tag) ?? [], l, aspect, cullerOf(f));
    f.culled = (f.culled ?? 0) + g.culled;   // for the page's stats
    return g;
  };
  return {
    gpu({ device, format, samples, depth }: GPUCtx) {
      const module = device.createShaderModule({ code: WGSL });
      const a = (shaderLocation: number, format: GPUVertexFormat, offset: number) => ({ shaderLocation, format, offset });
      const pipe = device.createRenderPipeline({
        layout: "auto",
        vertex: { module, entryPoint: "vs", buffers: [{ arrayStride: INST * 4, stepMode: "instance",
          attributes: [a(0, "float32x3", 0), a(1, "float32x3", 12), a(2, "float32x2", 24), a(3, "float32x2", 32), a(4, "uint32", 40)] }] },
        fragment: { module, entryPoint: "fs", targets: [{ format }] },
        primitive: { topology: "triangle-strip" },
        depthStencil: { format: depth, depthWriteEnabled: true, depthCompare: "less" },
        multisample: { count: samples },
      });
      const ubo = gpuBuffer(device, FRAME_FLOATS * 4, GPUBufferUsage.UNIFORM), uniform = new Float32Array(FRAME_FLOATS);
      const sampler = device.createSampler({ magFilter: "linear", minFilter: "linear", mipmapFilter: "linear" }), tex = new Map<number, GPUBindGroup>();
      for (const [h, img] of images(o.assets)) {
        const t = textureWebGPU(device, img.bitmap);
        tex.set(h, device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [
          { binding: 0, resource: { buffer: ubo } }, { binding: 1, resource: t.createView() }, { binding: 2, resource: sampler }] }));
      }
      let inst: GPUBuffer | null = null, cap = 0, runs: { h: number; first: number; n: number }[] = [];
      return {
        upload(f: Frame) {
          const g = ofFrame(f);
          runs = g?.runs ?? [];
          if (!g || !g.data.length) return;
          if (g.data.byteLength > cap) { inst?.destroy(); cap = Math.max(g.data.byteLength, cap * 2, 4096); inst = gpuBuffer(device, cap, GPUBufferUsage.VERTEX); }
          device.queue.writeBuffer(inst!, 0, g.data);
          device.queue.writeBuffer(ubo, 0, frameUniform(f, uniform, true));
        },
        draw(pass: GPURenderPassEncoder) {
          if (!runs.length) return;
          pass.setPipeline(pipe);
          for (const r of runs) {
            const bg = tex.get(r.h); if (!bg) continue; // not an image asset
            pass.setBindGroup(0, bg); pass.setVertexBuffer(0, inst!, r.first * INST * 4); pass.draw(4, r.n);
          }
        },
      };
    },
    gl({ gl, program }: GLCtx) {
      const prog = frameBlock(gl, program(GL_VS, GL_FS)), vao = gl.createVertexArray()!, inst = gl.createBuffer()!;
      const ubo = gl.createBuffer(), uniform = new Float32Array(FRAME_FLOATS);
      gl.bindBuffer(gl.UNIFORM_BUFFER, ubo); gl.bufferData(gl.UNIFORM_BUFFER, uniform.byteLength, gl.DYNAMIC_DRAW);
      gl.bindVertexArray(vao); gl.bindBuffer(gl.ARRAY_BUFFER, inst);
      glInstanceAttribs(gl, INST * 4, [[0, 3, "f", 0], [1, 3, "f", 12], [2, 2, "f", 24], [3, 2, "f", 32], [4, 1, "u", 40]]);
      gl.bindVertexArray(null);
      const tex = new Map(images(o.assets).map(([h, img]) => [h, textureWebGL2(gl, img.bitmap)]));
      return {
        draw(f: Frame) {
          const g = ofFrame(f);
          if (!g?.runs.length) return;
          gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS); gl.depthMask(true); gl.disable(gl.CULL_FACE); gl.disable(gl.BLEND);
          gl.bindBuffer(gl.UNIFORM_BUFFER, ubo); gl.bufferSubData(gl.UNIFORM_BUFFER, 0, frameUniform(f, uniform, false)); gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, ubo);
          gl.useProgram(prog); gl.bindVertexArray(vao); gl.bindBuffer(gl.ARRAY_BUFFER, inst); gl.activeTexture(gl.TEXTURE0);
          gl.bufferData(gl.ARRAY_BUFFER, g.data, gl.STREAM_DRAW);
          for (const r of g.runs) {
            const t = tex.get(r.h); if (!t) continue;
            gl.bindTexture(gl.TEXTURE_2D, t);
            const b = r.first * INST * 4; // point the instance attributes at this run
            glInstanceAttribs(gl, INST * 4, [[0, 3, "f", b], [1, 3, "f", b + 12], [2, 2, "f", b + 24], [3, 2, "f", b + 32], [4, 1, "u", b + 40]]);
            gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, r.n);
          }
          gl.bindVertexArray(null);
        },
      };
    },
  };
};
