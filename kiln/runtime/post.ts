// The optional post pass: bloom (bright pass at half resolution, a separable 9-tap blur), then exposure,
// ACES tone mapping and a vignette, onto the canvas. Off unless the frame asks:
//
//   renderer.submit({ ..., post: { bloom: 0.8, threshold: 0.7, exposure: 1.15, vignette: 0.35 } })   // or post: true
//
// With post set, render.ts resolves the main pass into an offscreen texture of the canvas format (WebGPU) or
// draws into a multisampled framebuffer and blits it to a texture (WebGL2); this file does the rest. The
// canvas pipeline is unchanged when post is off. Presentation only: no sim state, no effect on any hash.
export type PostOpts = { bloom?: number; threshold?: number; exposure?: number; vignette?: number };
const DEFAULTS = { bloom: 0.8, threshold: 0.7, exposure: 1.15, vignette: 0.35 };
const params = (p: PostOpts | true) => { const o = { ...DEFAULTS, ...(p === true ? {} : p) }; return new Float32Array([o.threshold, o.bloom, o.exposure, o.vignette]); };

// the shared pieces of every pass: a full-screen triangle, the tone curve and the blur weights
const TONE = `c = c * P.z; c = (c * (2.51 * c + 0.03)) / (c * (2.43 * c + 0.59) + 0.14);`;
const W = [0.227027, 0.1945946, 0.1216216, 0.054054, 0.016216];

const WGSL = /* wgsl */ `
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var<uniform> P: vec4f;          // threshold, bloom, exposure, vignette
@group(0) @binding(3) var glow: texture_2d<f32>;
struct V { @builtin(position) pos: vec4f, @location(0) uv: vec2f }
@vertex fn vs(@builtin(vertex_index) i: u32) -> V {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u)) * 2.0 - 1.0;
  return V(vec4f(p, 0.0, 1.0), vec2f(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5));
}
@fragment fn bright(v: V) -> @location(0) vec4f {
  let c = textureSample(src, samp, v.uv).rgb;
  return vec4f(max(c - vec3f(P.x), vec3f(0.0)) / max(1.0 - P.x, 0.001), 1.0);
}
fn blur(uv: vec2f, d: vec2f) -> vec4f {
  let t = d / vec2f(textureDimensions(src));
  var c = textureSample(src, samp, uv).rgb * ${W[0]};
  ${W.slice(1).map((w, k) => `c += (textureSample(src, samp, uv + t * ${k + 1}.0).rgb + textureSample(src, samp, uv - t * ${k + 1}.0).rgb) * ${w};`).join("\n  ")}
  return vec4f(c, 1.0);
}
@fragment fn blurH(v: V) -> @location(0) vec4f { return blur(v.uv, vec2f(1.0, 0.0)); }
@fragment fn blurV(v: V) -> @location(0) vec4f { return blur(v.uv, vec2f(0.0, 1.0)); }
@fragment fn composite(v: V) -> @location(0) vec4f {
  var c = textureSample(src, samp, v.uv).rgb + textureSample(glow, samp, v.uv).rgb * P.y;
  ${TONE}
  c = c * (1.0 - P.w * smoothstep(0.35, 0.95, length(v.uv - vec2f(0.5)) * 1.41));
  return vec4f(clamp(c, vec3f(0.0), vec3f(1.0)), 1.0);
}`;

export function gpuPost(device: GPUDevice, format: GPUTextureFormat) {
  const module = device.createShaderModule({ code: WGSL }), samp = device.createSampler({ magFilter: "linear", minFilter: "linear" });
  const pipe = (fs: string) => device.createRenderPipeline({ layout: "auto", vertex: { module, entryPoint: "vs" }, fragment: { module, entryPoint: fs, targets: [{ format }] }, primitive: { topology: "triangle-list" } });
  const P = { bright: pipe("bright"), blurH: pipe("blurH"), blurV: pipe("blurV"), composite: pipe("composite") };
  const ubo = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  let w = 0, h = 0, tex: GPUTexture[] = [], groups: Record<string, GPUBindGroup> = {};
  const target = (W: number, H: number) => {
    if (W === w && H === h) return;
    w = W; h = H; tex.forEach(t => t.destroy());
    const make = (a: number, b: number) => device.createTexture({ size: [a, b], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    const hw = Math.max(1, w >> 1), hh = Math.max(1, h >> 1);
    tex = [make(w, h), make(hw, hh), make(hw, hh)];   // scene, half A, half B
    // the blurs read no parameters, so their auto layouts have no binding 2
    const g = (p: GPURenderPipeline, src: GPUTexture, params: boolean, glow?: GPUTexture) => device.createBindGroup({ layout: p.getBindGroupLayout(0), entries: [
      { binding: 0, resource: src.createView() }, { binding: 1, resource: samp }, ...(params ? [{ binding: 2, resource: { buffer: ubo } }] : []), ...(glow ? [{ binding: 3, resource: glow.createView() }] : [])] });
    groups = { bright: g(P.bright, tex[0], true), blurH: g(P.blurH, tex[1], false), blurV: g(P.blurV, tex[2], false), composite: g(P.composite, tex[0], true, tex[1]) };
  };
  const pass = (enc: GPUCommandEncoder, view: GPUTextureView, p: keyof typeof P) => {
    const r = enc.beginRenderPass({ colorAttachments: [{ view, loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 1 } }] });
    r.setPipeline(P[p]); r.setBindGroup(0, groups[p]); r.draw(3); r.end();
  };
  return {
    // the main pass resolves here instead of the canvas
    scene(W: number, H: number) { target(W, H); return tex[0].createView(); },
    run(enc: GPUCommandEncoder, out: GPUTextureView, o: PostOpts | true) {
      device.queue.writeBuffer(ubo, 0, params(o));
      pass(enc, tex[1].createView(), "bright"); pass(enc, tex[2].createView(), "blurH"); pass(enc, tex[1].createView(), "blurV");
      pass(enc, out, "composite");
    },
    destroy() { tex.forEach(t => t.destroy()); },
  };
}

const GL_VS = `#version 300 es
out vec2 uv;
void main() { vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)) * 2.0 - 1.0; uv = p * 0.5 + 0.5; gl_Position = vec4(p, 0.0, 1.0); }`;
const GL_HEAD = `#version 300 es
precision highp float;
in vec2 uv; out vec4 o; uniform sampler2D src; uniform sampler2D glow; uniform vec4 P; uniform vec2 dir;
`;
const GL_FS = {
  bright: GL_HEAD + `void main() { vec3 c = texture(src, uv).rgb; o = vec4(max(c - P.x, 0.0) / max(1.0 - P.x, 0.001), 1.0); }`,
  blur: GL_HEAD + `void main() {
  vec2 t = dir / vec2(textureSize(src, 0));
  vec3 c = texture(src, uv).rgb * ${W[0]};
  ${W.slice(1).map((w, k) => `c += (texture(src, uv + t * ${k + 1}.0).rgb + texture(src, uv - t * ${k + 1}.0).rgb) * ${w};`).join("\n  ")}
  o = vec4(c, 1.0);
}`,
  composite: GL_HEAD + `void main() {
  vec3 c = texture(src, uv).rgb + texture(glow, uv).rgb * P.y;
  ${TONE}
  c *= 1.0 - P.w * smoothstep(0.35, 0.95, length(uv - 0.5) * 1.41);
  o = vec4(clamp(c, 0.0, 1.0), 1.0);
}`,
};

export function glPost(gl: WebGL2RenderingContext, program: (vs: string, fs: string) => WebGLProgram) {
  const progs = Object.fromEntries(Object.entries(GL_FS).map(([k, fs]) => {
    const p = program(GL_VS, fs);
    gl.useProgram(p); gl.uniform1i(gl.getUniformLocation(p, "src"), 0); gl.uniform1i(gl.getUniformLocation(p, "glow"), 1);
    return [k, { p, P: gl.getUniformLocation(p, "P"), dir: gl.getUniformLocation(p, "dir") }];
  }));
  const msaa = gl.createFramebuffer()!, color = gl.createRenderbuffer()!, depth = gl.createRenderbuffer()!, vao = gl.createVertexArray()!;
  const samples = Math.min(4, gl.getParameter(gl.MAX_SAMPLES));
  const tex: WebGLTexture[] = [], fbo: WebGLFramebuffer[] = [];
  for (let k = 0; k < 3; k++) {   // scene, half A, half B
    tex.push(gl.createTexture()!); fbo.push(gl.createFramebuffer()!);
  }
  let w = 0, h = 0;
  const size = (W: number, H: number) => {
    if (W === w && H === h) return;
    w = W; h = H;
    gl.bindRenderbuffer(gl.RENDERBUFFER, color); gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, gl.RGBA8, w, h);
    gl.bindRenderbuffer(gl.RENDERBUFFER, depth); gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, gl.DEPTH_COMPONENT24, w, h);
    gl.bindFramebuffer(gl.FRAMEBUFFER, msaa);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, color);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth);
    tex.forEach((t, k) => {
      const a = k ? Math.max(1, w >> 1) : w, b = k ? Math.max(1, h >> 1) : h;
      gl.bindTexture(gl.TEXTURE_2D, t); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, a, b, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      for (const p of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, p, gl.LINEAR);
      for (const p of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, p, gl.CLAMP_TO_EDGE);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo[k]); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
    });
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  };
  const pass = (to: WebGLFramebuffer | null, a: number, b: number, k: string, src: WebGLTexture, glow: WebGLTexture | null, P: Float32Array, dir = [0, 0]) => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, to); gl.viewport(0, 0, a, b);
    const g = progs[k]; gl.useProgram(g.p); gl.uniform4fv(g.P, P); gl.uniform2fv(g.dir, dir);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, glow); gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, src);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };
  return {
    // draw the scene into the multisampled framebuffer
    begin(W: number, H: number) { size(W, H); gl.bindFramebuffer(gl.FRAMEBUFFER, msaa); },
    fbo: () => msaa,
    end(o: PostOpts | true) {
      const P = params(o), hw = Math.max(1, w >> 1), hh = Math.max(1, h >> 1);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, msaa); gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fbo[0]);
      gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND); gl.disable(gl.CULL_FACE); gl.bindVertexArray(vao);
      pass(fbo[1], hw, hh, "bright", tex[0], null, P);
      pass(fbo[2], hw, hh, "blur", tex[1], null, P, [1, 0]);
      pass(fbo[1], hw, hh, "blur", tex[2], null, P, [0, 1]);
      pass(null, w, h, "composite", tex[0], tex[1], P);
      gl.bindVertexArray(null); gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, null); gl.activeTexture(gl.TEXTURE0);
    },
  };
}
