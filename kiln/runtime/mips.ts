// Mipmaps for the image and mesh textures (runtime/assets.ts): WebGL2 has generateMipmap; WebGPU has none,
// so each level is a linear-filtered full-screen draw from the one above. Distant tiles and sprites then
// sample a pre-shrunk level instead of aliasing (the samplers use mipmapFilter "linear").
export const mipLevels = (w: number, h: number) => Math.floor(Math.log2(Math.max(w, h))) + 1;
const cache = new WeakMap<object, { pipe: GPURenderPipeline; samp: GPUSampler }>();
const WGSL = `
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var samp: sampler;
struct V { @builtin(position) pos: vec4f, @location(0) uv: vec2f }
@vertex fn vs(@builtin(vertex_index) i: u32) -> V {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u)) * 2.0 - 1.0;
  return V(vec4f(p, 0.0, 1.0), vec2f(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5));
}
@fragment fn fs(v: V) -> @location(0) vec4f { return textureSample(src, samp, v.uv); }`;
export function gpuMipmaps(device: GPUDevice, tex: GPUTexture) {
  let c = cache.get(device);
  if (!c) {
    const module = device.createShaderModule({ code: WGSL });
    c = { pipe: device.createRenderPipeline({ layout: "auto", vertex: { module, entryPoint: "vs" }, fragment: { module, entryPoint: "fs", targets: [{ format: "rgba8unorm" }] }, primitive: { topology: "triangle-list" } }),
          samp: device.createSampler({ magFilter: "linear", minFilter: "linear" }) };
    cache.set(device, c);
  }
  const enc = device.createCommandEncoder();
  for (let l = 1; l < tex.mipLevelCount; l++) {
    const pass = enc.beginRenderPass({ colorAttachments: [{ view: tex.createView({ baseMipLevel: l, mipLevelCount: 1 }), loadOp: "clear", storeOp: "store" }] });
    pass.setPipeline(c.pipe);
    pass.setBindGroup(0, device.createBindGroup({ layout: c.pipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: tex.createView({ baseMipLevel: l - 1, mipLevelCount: 1 }) }, { binding: 1, resource: c.samp }] }));
    pass.draw(3); pass.end();
  }
  device.queue.submit([enc.finish()]);
}
