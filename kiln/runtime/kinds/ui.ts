// Record kind "ui": the rect and glyph records a Kiln `ui` word lays out in wasm (src/ui.ts), drawn on top.
// Orthographic in CSS px (the viewport the UI was laid out in), no depth test, premultiplied alpha. Each
// record is one instance of a 4-vertex strip; corners come from the vertex index.
// Rect (32 B): x y w h, fill 0xRRGGBBAA, radius, border width, border color. Glyph (36 B): x y w h, u0 v0 u1 v1, color.
//   kinds.ui({ layout, atlas })   layout.ui read every frame (absent: nothing drawn); atlas: the baked SDF font
//   frame.ui === false skips it for a frame.
import { b64 } from "../load";
import { kinds, gpuBuffer, type Frame, type GPUCtx, type GLCtx } from "../render";
import type { UiLayout } from "../../src/ui";

type Opts = { layout: { ui?: UiLayout }; atlas: { w: number; h: number; data: string } | null };

const runs = (f: Frame, ui: UiLayout | undefined) => {
  if (!ui || f.ui === false) return null;
  const h = ui.draw / 4, v = ui.viewport / 4, { u32, f32 } = f.sim;
  const r = { rects: u32[h], glyphs: u32[h + 1], w: f32[v], h: f32[v + 1] };
  return r.w ? r : null;
};

const WGSL = /* wgsl */ `
struct U { size: vec2f, dpr: f32, _pad: f32 }
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var atlas: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;
fn corner(i: u32) -> vec2f { return vec2f(f32(i & 1u), f32(i >> 1u)); }
fn clip(p: vec2f) -> vec4f { return vec4f(p.x / u.size.x * 2.0 - 1.0, 1.0 - p.y / u.size.y * 2.0, 0.0, 1.0); }
fn rgba(c: u32) -> vec4f {                       // 0xRRGGBBAA to premultiplied
  let v = vec4f(f32(c >> 24u), f32((c >> 16u) & 255u), f32((c >> 8u) & 255u), f32(c & 255u)) / 255.0;
  return vec4f(v.rgb * v.a, v.a);
}
struct ROut { @builtin(position) pos: vec4f, @location(0) p: vec2f, @location(1) half: vec2f,
              @location(2) rb: vec2f, @location(3) fill: vec4f, @location(4) bcol: vec4f }
@vertex fn rvs(@builtin(vertex_index) vi: u32, @location(0) rect: vec4f, @location(1) fill: u32,
               @location(2) radius: f32, @location(3) border: f32, @location(4) bcol: u32) -> ROut {
  let c = corner(vi);
  var o: ROut;
  o.pos = clip(rect.xy + c * rect.zw);
  o.p = (c - 0.5) * rect.zw;                     // px from the center
  o.half = rect.zw * 0.5;
  o.rb = vec2f(min(radius, min(o.half.x, o.half.y)), border);
  o.fill = rgba(fill); o.bcol = rgba(bcol);
  return o;
}
@fragment fn rfs(i: ROut) -> @location(0) vec4f {
  let q = abs(i.p) - i.half + vec2f(i.rb.x);     // rounded box: signed distance in CSS px
  let d = length(max(q, vec2f(0.0))) + min(max(q.x, q.y), 0.0) - i.rb.x;
  let shape = clamp(0.5 - d * u.dpr, 0.0, 1.0);  // one device pixel of antialiasing
  let inner = clamp(0.5 - (d + i.rb.y) * u.dpr, 0.0, 1.0);
  return select(mix(i.bcol, i.fill, inner), i.fill, i.rb.y <= 0.0) * shape;
}
struct GOut { @builtin(position) pos: vec4f, @location(0) uv: vec2f, @location(1) color: vec4f }
@vertex fn gvs(@builtin(vertex_index) vi: u32, @location(0) rect: vec4f, @location(1) uv: vec4f, @location(2) color: u32) -> GOut {
  let c = corner(vi);
  var o: GOut;
  o.pos = clip(rect.xy + c * rect.zw); o.uv = mix(uv.xy, uv.zw, c); o.color = rgba(color);
  return o;
}
@fragment fn gfs(i: GOut) -> @location(0) vec4f {
  let sd = textureSample(atlas, samp, i.uv).r - 0.5;  // 0.5 is the outline
  return i.color * clamp(sd / max(fwidth(sd), 1e-4) + 0.5, 0.0, 1.0);
}`;

const GL_HEAD = `#version 300 es
uniform vec2 u_size;
vec2 corner() { return vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1)); }
vec4 clip(vec2 p) { return vec4(p.x / u_size.x * 2.0 - 1.0, 1.0 - p.y / u_size.y * 2.0, 0.0, 1.0); }
vec4 rgba(uint c) { vec4 v = vec4(float(c >> 24u), float((c >> 16u) & 255u), float((c >> 8u) & 255u), float(c & 255u)) / 255.0; return vec4(v.rgb * v.a, v.a); }
`;
const RECT_VS = GL_HEAD + `
layout(location=0) in vec4 a_rect; layout(location=1) in uint a_fill; layout(location=2) in float a_radius;
layout(location=3) in float a_border; layout(location=4) in uint a_bcol;
out vec2 v_p; out vec2 v_half; out vec2 v_rb; out vec4 v_fill; out vec4 v_bcol;
void main() {
  vec2 c = corner();
  gl_Position = clip(a_rect.xy + c * a_rect.zw);
  v_p = (c - 0.5) * a_rect.zw; v_half = a_rect.zw * 0.5;
  v_rb = vec2(min(a_radius, min(v_half.x, v_half.y)), a_border);
  v_fill = rgba(a_fill); v_bcol = rgba(a_bcol);
}`;
const RECT_FS = `#version 300 es
precision highp float;
uniform float u_dpr;
in vec2 v_p; in vec2 v_half; in vec2 v_rb; in vec4 v_fill; in vec4 v_bcol; out vec4 o;
void main() {
  vec2 q = abs(v_p) - v_half + vec2(v_rb.x);
  float d = length(max(q, vec2(0.0))) + min(max(q.x, q.y), 0.0) - v_rb.x;
  float shape = clamp(0.5 - d * u_dpr, 0.0, 1.0), inner = clamp(0.5 - (d + v_rb.y) * u_dpr, 0.0, 1.0);
  o = (v_rb.y <= 0.0 ? v_fill : mix(v_bcol, v_fill, inner)) * shape;
}`;
const GLYPH_VS = GL_HEAD + `
layout(location=0) in vec4 a_rect; layout(location=1) in vec4 a_uv; layout(location=2) in uint a_color;
out vec2 v_uv; out vec4 v_color;
void main() { vec2 c = corner(); gl_Position = clip(a_rect.xy + c * a_rect.zw); v_uv = mix(a_uv.xy, a_uv.zw, c); v_color = rgba(a_color); }`;
const GLYPH_FS = `#version 300 es
precision highp float;
uniform sampler2D u_atlas;
in vec2 v_uv; in vec4 v_color; out vec4 o;
void main() { float sd = texture(u_atlas, v_uv).r - 0.5; o = v_color * clamp(sd / max(fwidth(sd), 1e-4) + 0.5, 0.0, 1.0); }`;

kinds.ui = (o: Opts) => ({
  gpu({ device, format, samples, depth }: GPUCtx) {
    const ui = o.layout.ui;
    if (!ui || !o.atlas) return null;
    const A = o.atlas, module = device.createShaderModule({ code: WGSL });
    const blend = { color: { srcFactor: "one", dstFactor: "one-minus-src-alpha" }, alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha" } } as const;
    const pipe = (vs: string, fs: string, stride: number, attributes: GPUVertexAttribute[]) => device.createRenderPipeline({
      layout: "auto",
      vertex: { module, entryPoint: vs, buffers: [{ arrayStride: stride, stepMode: "instance", attributes }] },
      fragment: { module, entryPoint: fs, targets: [{ format, blend }] },
      primitive: { topology: "triangle-strip" },
      depthStencil: { format: depth, depthWriteEnabled: false, depthCompare: "always" },   // no depth test
      multisample: { count: samples },
    });
    const rectPipe = pipe("rvs", "rfs", 32, [
      { shaderLocation: 0, offset: 0, format: "float32x4" }, { shaderLocation: 1, offset: 16, format: "uint32" },
      { shaderLocation: 2, offset: 20, format: "float32" }, { shaderLocation: 3, offset: 24, format: "float32" },
      { shaderLocation: 4, offset: 28, format: "uint32" }]);
    const glyphPipe = pipe("gvs", "gfs", 36, [
      { shaderLocation: 0, offset: 0, format: "float32x4" }, { shaderLocation: 1, offset: 16, format: "float32x4" },
      { shaderLocation: 2, offset: 32, format: "uint32" }]);
    const rectBuf = gpuBuffer(device, ui.maxRects * 32, GPUBufferUsage.VERTEX), glyphBuf = gpuBuffer(device, ui.maxGlyphs * 36, GPUBufferUsage.VERTEX);
    const uniBuf = gpuBuffer(device, 16, GPUBufferUsage.UNIFORM);
    const tex = device.createTexture({ size: [A.w, A.h], format: "r8unorm", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    device.queue.writeTexture({ texture: tex }, b64(A.data), { bytesPerRow: A.w }, [A.w, A.h]);
    const sampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
    const rectGroup = device.createBindGroup({ layout: rectPipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: uniBuf } }] });
    const glyphGroup = device.createBindGroup({ layout: glyphPipe.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: uniBuf } }, { binding: 1, resource: tex.createView() }, { binding: 2, resource: sampler }] });
    let r: ReturnType<typeof runs> = null;
    return {
      upload(f: Frame) {                                // before the pass: two uploads straight from wasm memory
        const L = o.layout.ui!;
        r = runs(f, L);
        if (!r) return;
        device.queue.writeBuffer(uniBuf, 0, new Float32Array([r.w, r.h, f.dpr!, 0]));
        if (r.rects) device.queue.writeBuffer(rectBuf, 0, f.sim.memory.buffer, L.rects, r.rects * 32);
        if (r.glyphs) device.queue.writeBuffer(glyphBuf, 0, f.sim.memory.buffer, L.glyphs, r.glyphs * 36);
      },
      draw(pass: GPURenderPassEncoder) {                // one instanced draw per run
        if (!r) return;
        if (r.rects) { pass.setPipeline(rectPipe); pass.setBindGroup(0, rectGroup); pass.setVertexBuffer(0, rectBuf); pass.draw(4, r.rects); }
        if (r.glyphs) { pass.setPipeline(glyphPipe); pass.setBindGroup(0, glyphGroup); pass.setVertexBuffer(0, glyphBuf); pass.draw(4, r.glyphs); }
      },
    };
  },
  gl({ gl, program }: GLCtx) {
    const ui = o.layout.ui;
    if (!ui || !o.atlas) return null;
    const A = o.atlas;
    // attrs: [location, size, type, offset]; uint attributes go through vertexAttribIPointer
    const run = (prog: WebGLProgram, stride: number, bytes: number, attrs: number[][]) => {
      const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
      const buf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buf); gl.bufferData(gl.ARRAY_BUFFER, bytes, gl.DYNAMIC_DRAW);
      for (const [loc, size, type, off] of attrs) {
        gl.enableVertexAttribArray(loc);
        if (type === gl.UNSIGNED_INT) gl.vertexAttribIPointer(loc, size, type, stride, off); else gl.vertexAttribPointer(loc, size, type, false, stride, off);
        gl.vertexAttribDivisor(loc, 1);
      }
      gl.bindVertexArray(null);
      return { prog, vao, buf, size: gl.getUniformLocation(prog, "u_size"), dpr: gl.getUniformLocation(prog, "u_dpr") };
    };
    const rects = run(program(RECT_VS, RECT_FS), 32, ui.maxRects * 32,
      [[0, 4, gl.FLOAT, 0], [1, 1, gl.UNSIGNED_INT, 16], [2, 1, gl.FLOAT, 20], [3, 1, gl.FLOAT, 24], [4, 1, gl.UNSIGNED_INT, 28]]);
    const glyphs = run(program(GLYPH_VS, GLYPH_FS), 36, ui.maxGlyphs * 36, [[0, 4, gl.FLOAT, 0], [1, 4, gl.FLOAT, 16], [2, 1, gl.UNSIGNED_INT, 32]]);
    const tex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, A.w, A.h, 0, gl.RED, gl.UNSIGNED_BYTE, b64(A.data));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return {
      draw(f: Frame) {                                   // orthographic, no depth, premultiplied alpha
        const L = o.layout.ui!, r = runs(f, L);
        if (!r) return;
        gl.disable(gl.DEPTH_TEST); gl.disable(gl.CULL_FACE);
        gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        for (const [p, count, off, floats] of [[rects, r.rects, L.rects, 8], [glyphs, r.glyphs, L.glyphs, 9]] as const) {
          if (!count) continue;
          gl.useProgram(p.prog); gl.bindVertexArray(p.vao); gl.bindBuffer(gl.ARRAY_BUFFER, p.buf);
          gl.bufferSubData(gl.ARRAY_BUFFER, 0, f.sim.f32, off / 4, count * floats);   // straight from wasm memory
          gl.uniform2f(p.size, r.w, r.h); if (p.dpr) gl.uniform1f(p.dpr, f.dpr!);
          if (p === glyphs) { gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tex); }
          gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
        }
        gl.disable(gl.BLEND); gl.bindVertexArray(null);
      },
    };
  },
});
