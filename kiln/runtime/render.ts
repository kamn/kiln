// The renderer: WebGPU with 4x MSAA, falling back to WebGL2, drawing a list of passes in order into one
// target. A pass draws one kind of draw-list record; the kinds live in runtime/kinds/ and register here:
//
//   kinds.cubes = (opts) => ({ gpu(ctx) {...}, gl(ctx) {...} })      // runtime/kinds/cubes.ts
//   const r = await pick("auto", canvasSlot, [kinds.cubes({ layout }), kinds.ui({ layout, atlas })], { onMsg });
//   r?.submit({ sim, n, camera });                                     // every frame
//
// A new record kind (sprites, meshes, ...) is a module that adds itself to `kinds` and is imported by
// runtime/index.ts; nothing here changes. Each submit hands every pass the same frame object (the page's
// fields plus dpr, width and height), and every pipeline shares the depth24plus attachment.
export type Frame = { sim: { memory: WebAssembly.Memory; f32: Float32Array; u32: Uint32Array }; dpr?: number; width?: number; height?: number; [k: string]: any };
export type GPUCtx = { device: GPUDevice; format: GPUTextureFormat; samples: number; depth: GPUTextureFormat };
export type GLCtx = { gl: WebGL2RenderingContext; program(vs: string, fs: string): WebGLProgram };
// shadow: a caster's draw into the shared shadow map (runtime/shadow.ts), run before the main pass when frame.shadows
export type GPUPass = { upload?(f: Frame): void; draw(pass: GPURenderPassEncoder, f: Frame): void; shadow?(pass: GPURenderPassEncoder, f: Frame): void };
export type GLPass = { draw(f: Frame): void; shadow?(f: Frame): void };
export type Pass = { gpu(ctx: GPUCtx): GPUPass | null; gl(ctx: GLCtx): GLPass | null };
export type Renderer = { name: string; submit(f: Frame | null): void; clear(): void; destroy(): void };
export type RenderOpts = { clear?: [number, number, number]; dpr?: () => number; onLost?: (msg: string) => void };

export const kinds: Record<string, (opts: any) => Pass> = {};
import { gpuShadowMap, glShadowMap, SHADOW_SIZE } from "./shadow";
import { gpuPost, glPost } from "./post";

const BG: [number, number, number] = [0.043, 0.047, 0.055];
const defaultDpr = () => Math.min(globalThis.devicePixelRatio || 1, 2);
const size = (canvas: HTMLCanvasElement, dpr: number) => [Math.max(1, Math.round(canvas.clientWidth * dpr)), Math.max(1, Math.round(canvas.clientHeight * dpr))];

export async function webgpu(canvas: HTMLCanvasElement, passes: Pass[], o: RenderOpts = {}): Promise<Renderer> {
  if (!navigator.gpu) throw new Error("no-webgpu");
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
  if (!adapter) throw new Error("no-webgpu");
  const device = await adapter.requestDevice();
  device.lost.then(info => { if (info.reason !== "destroyed") o.onLost?.(info.message); });
  const context = canvas.getContext("webgpu")!, format = navigator.gpu.getPreferredCanvasFormat();
  context.configure({ device, format, alphaMode: "opaque" });
  const ctx: GPUCtx = { device, format, samples: 4, depth: "depth24plus" };
  const ps = passes.map(p => p.gpu(ctx)).filter(Boolean) as GPUPass[];
  const [r, g, b] = o.clear ?? BG, dprOf = o.dpr ?? defaultDpr;
  let msaa: GPUTexture | null = null, depth: GPUTexture | null = null, post: ReturnType<typeof gpuPost> | null = null;
  return {
    name: "WebGPU",
    submit(f) {
      const dpr = dprOf(), [w, h] = size(canvas, dpr);
      if (!msaa || canvas.width !== w || canvas.height !== h) {
        canvas.width = w; canvas.height = h;
        msaa?.destroy(); depth?.destroy();
        msaa = device.createTexture({ size: [w, h], format, sampleCount: ctx.samples, usage: GPUTextureUsage.RENDER_ATTACHMENT });
        depth = device.createTexture({ size: [w, h], format: ctx.depth, sampleCount: ctx.samples, usage: GPUTextureUsage.RENDER_ATTACHMENT });
      }
      if (f) { Object.assign(f, { dpr, width: w, height: h }); for (const p of ps) p.upload?.(f); }   // uploads before the pass
      const enc = device.createCommandEncoder();
      if (f?.shadows && ps.some(p => p.shadow)) {
        const sp = enc.beginRenderPass({ colorAttachments: [], depthStencilAttachment: { view: gpuShadowMap(device).view, depthClearValue: 1, depthLoadOp: "clear", depthStoreOp: "store" } });
        for (const p of ps) p.shadow?.(sp, f);
        sp.end();
      }
      const out = context.getCurrentTexture().createView(), pp = f?.post ? (post ??= gpuPost(device, format)) : null;   // frame.post: runtime/post.ts
      const pass = enc.beginRenderPass({
        colorAttachments: [{ view: msaa.createView(), resolveTarget: pp ? pp.scene(w, h) : out, clearValue: { r, g, b, a: 1 }, loadOp: "clear", storeOp: "discard" }],
        depthStencilAttachment: { view: depth!.createView(), depthClearValue: 1, depthLoadOp: "clear", depthStoreOp: "discard" },
      });
      if (f) for (const p of ps) p.draw(pass, f);
      pass.end();
      if (pp) pp.run(enc, out, f!.post);
      device.queue.submit([enc.finish()]);
    },
    clear() { this.submit(null); },
    destroy() { msaa?.destroy(); depth?.destroy(); post?.destroy(); device.destroy(); },
  };
}

// A custom multi-pass renderer can use the same context and compiler as the
// standard record passes without creating a second canvas or animation loop.
export function glContext(gl: WebGL2RenderingContext): GLCtx {
  const shader = (type: number, src: string) => {
    const s = gl.createShader(type);
    if (!s) throw new Error("could not create a WebGL shader");
    gl.shaderSource(s, src);
    gl.compileShader(s);
    return s;
  };
  function program(vs: string, fs: string) {
    const p = gl.createProgram();
    if (!p) throw new Error("could not create a WebGL program");
    const stages: WebGLShader[] = [];
    try {
      stages.push(shader(gl.VERTEX_SHADER, vs));
      stages.push(shader(gl.FRAGMENT_SHADER, fs));
      for (const s of stages) gl.attachShader(p, s);
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
        throw new Error([...stages.map(s => gl.getShaderInfoLog(s)), gl.getProgramInfoLog(p)].filter(Boolean).join("\n") || "WebGL link failed");
      }
      return p;
    } catch (e) {
      gl.deleteProgram(p);
      throw e;
    } finally {
      for (const s of stages) gl.deleteShader(s);
    }
  }
  return { gl, program };
}

export function webgl2(canvas: HTMLCanvasElement, passes: Pass[], o: RenderOpts = {}): Renderer | null {
  const gl = canvas.getContext("webgl2", { antialias: true, powerPreference: "high-performance" });
  if (!gl) return null;
  const { program } = glContext(gl);
  const ps = passes.map(p => p.gl({ gl, program })).filter(Boolean) as GLPass[];
  gl.bindVertexArray(null);
  const [r, g, b] = o.clear ?? BG, dprOf = o.dpr ?? defaultDpr;
  let post: ReturnType<typeof glPost> | null = null;
  return {
    name: "WebGL2 (fallback)",
    submit(f) {
      const dpr = dprOf(), [w, h] = size(canvas, dpr);
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
      const pp = f?.post ? (post ??= glPost(gl, program)) : null;   // frame.post: draw into its framebuffer (runtime/post.ts)
      if (pp) pp.begin(w, h);
      gl.viewport(0, 0, w, h);
      gl.clearColor(r, g, b, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      if (!f) return;
      Object.assign(f, { dpr, width: w, height: h });
      if (f.shadows && ps.some(p => p.shadow)) {
        const m = glShadowMap(gl);
        gl.bindFramebuffer(gl.FRAMEBUFFER, m.fbo); gl.viewport(0, 0, SHADOW_SIZE, SHADOW_SIZE);
        gl.depthMask(true); gl.clear(gl.DEPTH_BUFFER_BIT); gl.enable(gl.POLYGON_OFFSET_FILL); gl.polygonOffset(2, 2);
        m.drawing = true;
        for (const p of ps) p.shadow?.(f);
        m.drawing = false;
        gl.disable(gl.POLYGON_OFFSET_FILL); gl.bindFramebuffer(gl.FRAMEBUFFER, pp ? pp.fbo() : null); gl.viewport(0, 0, w, h);
      }
      for (const p of ps) p.draw(f);
      if (pp) pp.end(f.post);
    },
    clear() { this.submit(null); },
    destroy() {},
  };
}

// kind: auto | webgpu | webgl2. A canvas keeps its first context type, so each pick swaps in a fresh clone
// of `slot` (the page's canvas element, by id). onMsg gets the message to show, or "" to hide it.
// The page holds a proxy over the live renderer, so it can be swapped underneath: when the frame-loop watchdog
// (shell.ts) reports a stall ("kiln-stall": the browser stopped giving frames while JS still runs, i.e. stuck GPU
// work), the stuck renderer is destroyed and rebuilt on WebGL2 without the page doing anything.
export async function pick(kind: string, slot: string, passes: Pass[], o: RenderOpts & { onMsg?: (text: string) => void } = {}): Promise<Renderer | null> {
  let cur = await build(kind, slot, passes, o), busy = false;
  if (!cur) return null;
  const onStall = async () => {
    if (busy || !cur) return; busy = true;
    const was = cur.name;
    try { cur.destroy(); } catch { /* a stuck device may throw */ }
    const next = await build("webgl2", slot, passes, o);
    if (next) { cur = next; o.onMsg?.(`The ${was} renderer stopped getting frames, so it was rebuilt on WebGL2.`); }
    busy = false;
  };
  addEventListener("kiln-stall", onStall);
  return new Proxy({} as Renderer, {
    get: (_t, k) => {
      if (k === "destroy") return () => { removeEventListener("kiln-stall", onStall); cur?.destroy(); };
      const v = (cur as any)[k]; return typeof v === "function" ? v.bind(cur) : v; },
    set: (_t, k, v) => { (cur as any)[k] = v; return true; },
  });
}

async function build(kind: string, slot: string, passes: Pass[], o: RenderOpts & { onMsg?: (text: string) => void }): Promise<Renderer | null> {
  const say = o.onMsg ?? (() => {});
  let shown = "";
  const msg = (t: string) => { shown = t; say(t); };
  msg("");
  const old = document.getElementById(slot)!, canvas = old.cloneNode(false) as HTMLCanvasElement;
  old.replaceWith(canvas);
  let r: Renderer | null = null;
  if (kind !== "webgl2") {
    try { r = await webgpu(canvas, passes, o); }
    catch (e: any) { if (kind === "webgpu") msg(e.message === "no-webgpu" ? "WebGPU isn't available in this browser. Choose Auto or WebGL2." : "WebGPU setup failed: " + e.message); }
  }
  if (!r && kind !== "webgpu") {
    try { r = webgl2(canvas, passes, o); } catch (e: any) { msg("WebGL2 setup failed: " + e.message); }
    if (!r && !shown) msg("Neither WebGPU nor WebGL2 is available here. The simulation still runs, and the numbers on the right are live.");
  }
  return r;
}

// ---------------------------------------------------------------- shared helpers for kinds

// column-major 4x4; WebGPU clip space has z from 0 to 1, WebGL from -1 to 1
export const mat = {
  persp(fovy: number, aspect: number, near: number, far: number, zeroToOne: boolean) {
    const f = 1 / Math.tan(fovy / 2), nf = 1 / (near - far);
    return zeroToOne ? [f/aspect,0,0,0, 0,f,0,0, 0,0,far*nf,-1, 0,0,far*near*nf,0]
                     : [f/aspect,0,0,0, 0,f,0,0, 0,0,(far+near)*nf,-1, 0,0,2*far*near*nf,0];
  },
  ortho(halfHeight: number, aspect: number, near: number, far: number, zeroToOne: boolean) {
    const nf = 1 / (near - far);
    return [1/(halfHeight*aspect),0,0,0, 0,1/halfHeight,0,0, 0,0,(zeroToOne ? 1 : 2)*nf,0, 0,0,(zeroToOne ? near : far+near)*nf,1];
  },
  lookAt(e: number[], c: number[], up: number[]) {
    const norm = (v: number[]) => { const l = Math.hypot(...v); return v.map(x => x / l); };
    const cross = (a: number[], b: number[]) => [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]];
    const dot = (a: number[], b: number[]) => a[0]*b[0] + a[1]*b[1] + a[2]*b[2];
    const z = norm([e[0]-c[0], e[1]-c[1], e[2]-c[2]]), x = norm(cross(up, z)), y = cross(z, x);
    return [x[0],y[0],z[0],0, x[1],y[1],z[1],0, x[2],y[2],z[2],0, -dot(x,e),-dot(y,e),-dot(z,e),1];
  },
  mul(a: number[], b: number[]) {
    const o = new Array(16).fill(0);
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c*4+r] += a[k*4+r] * b[c*4+k];
    return o;
  },
};
// a camera: { eye, at, fovy, near, far }
export type Camera = { eye: number[]; at: number[]; fovy: number; near: number; far: number; halfHeight?: number };
export const projection = (c: Camera, aspect: number, zeroToOne: boolean) => c.halfHeight
  ? mat.ortho(c.halfHeight, aspect, c.near, c.far, zeroToOne)
  : mat.persp(c.fovy, aspect, c.near, c.far, zeroToOne);
export const viewProj = (c: Camera, aspect: number, zeroToOne: boolean) => mat.mul(projection(c, aspect, zeroToOne), mat.lookAt(c.eye, c.at, [0, 1, 0]));

// a unit box mesh: 36 vertices of position + normal
export function boxMesh() {
  const out: number[] = [];
  for (const n of [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]]) {
    const u = n[0] !== 0 ? [0,1,0] : [1,0,0], v = [n[1]*u[2]-n[2]*u[1], n[2]*u[0]-n[0]*u[2], n[0]*u[1]-n[1]*u[0]];
    const c = (a: number, b: number) => [0,1,2].map(i => n[i] + a*u[i] + b*v[i]);
    for (const [a, b] of [[-1,-1],[1,-1],[1,1],[-1,-1],[1,1],[-1,1]]) out.push(...c(a, b), ...n);
  }
  return new Float32Array(out);
}

export const gpuBuffer = (device: GPUDevice, size: number, usage: number, data?: Float32Array) => {
  const b = device.createBuffer({ size, usage: usage | GPUBufferUsage.COPY_DST });
  if (data) device.queue.writeBuffer(b, 0, data);
  return b;
};
