// Record kind "lines": coloured triangles already in clip space, 5 floats a vertex (x y r g b). Asteroids
// turns its sprite records (vectors) into thin quads on the CPU (docs/kiln-asteroids.html buildLines) and
// hands them over as frame.lines = { verts, count }; this uploads and draws them.
//   kinds.lines({ max })   max: vertices the buffer holds
import { kinds, gpuBuffer, type Frame, type GPUCtx, type GLCtx } from "../render";

const WGSL = /* wgsl */ `
struct VOut { @builtin(position) pos: vec4f, @location(0) color: vec3f }
@vertex fn vs(@location(0) p: vec2f, @location(1) c: vec3f) -> VOut { return VOut(vec4f(p, 0.0, 1.0), c); }
@fragment fn fs(i: VOut) -> @location(0) vec4f { return vec4f(i.color, 1.0); }`;
const VS = `#version 300 es
layout(location=0) in vec2 p; layout(location=1) in vec3 c; out vec3 v;
void main() { v = c; gl_Position = vec4(p, 0.0, 1.0); }`;
const FS = `#version 300 es
precision mediump float; in vec3 v; out vec4 o; void main() { o = vec4(v, 1.0); }`;

kinds.lines = (o: { max: number }) => ({
  gpu({ device, format, samples, depth }: GPUCtx) {
    const vbuf = gpuBuffer(device, o.max * 20, GPUBufferUsage.VERTEX), shader = device.createShaderModule({ code: WGSL });
    const pipeline = device.createRenderPipeline({
      layout: "auto",
      vertex: { module: shader, entryPoint: "vs", buffers: [{ arrayStride: 20, attributes: [
        { shaderLocation: 0, offset: 0, format: "float32x2" }, { shaderLocation: 1, offset: 8, format: "float32x3" }] }] },
      fragment: { module: shader, entryPoint: "fs", targets: [{ format }] },
      primitive: { topology: "triangle-list" },
      depthStencil: { format: depth, depthWriteEnabled: false, depthCompare: "always" },
      multisample: { count: samples },
    });
    return {
      upload(f: Frame) { if (f.lines?.count) device.queue.writeBuffer(vbuf, 0, f.lines.verts, 0, f.lines.count * 5); },
      draw(pass: GPURenderPassEncoder, f: Frame) { if (f.lines?.count) { pass.setPipeline(pipeline); pass.setVertexBuffer(0, vbuf); pass.draw(f.lines.count); } },
    };
  },
  gl({ gl, program }: GLCtx) {
    const prog = program(VS, FS);
    const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
    const buf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buf); gl.bufferData(gl.ARRAY_BUFFER, o.max * 20, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 20, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 20, 8);
    gl.bindVertexArray(null);
    return {
      draw(f: Frame) {
        if (!f.lines?.count) return;
        gl.disable(gl.DEPTH_TEST); gl.disable(gl.CULL_FACE);
        gl.useProgram(prog); gl.bindVertexArray(vao); gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, f.lines.verts, 0, f.lines.count * 5);
        gl.drawArrays(gl.TRIANGLES, 0, f.lines.count);
        gl.bindVertexArray(null);
      },
    };
  },
});
