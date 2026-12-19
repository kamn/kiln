// Record kind "tiles": 2D tile maps and single tiles cut from tileset images (asset name tileset ..., src/tiles.ts),
// orthographic, y down (Tiled's convention), one instanced draw per run of records that share a tileset.
//   kinds.tiles({ ports: ["Screen.layer", "Screen.tile"], camera: "Camera.view", records: layout.records, assets })
//   frame: { sim, scene (records.ts scene(), with the frame's alpha) }; after a draw, frame.tiles = { instances, draws }
//
// Port shapes (told apart by their slots, names are yours):
//   layer ( map w:i32 tileset:Asset origin:v2 parallax:v2 -- )   a whole layer. map: a data table i32[] (its address:
//       the map is read from wasm memory, nothing is copied) or an array i32[N] (inline in the record: a chunk of a
//       mutable map, N <= 256). Cell k is drawn at origin + (k mod w, k div w) * tile size. parallax (x, y), like
//       Tiled's parallaxx/parallaxy: how far the layer moves with the camera's centre (1 the world, 0.5 half as far:
//       a background, 0 fixed to the screen).
//   tile ( pos:v2 gid tileset:Asset -- )   one tile, top-left at pos (interpolated when pos is an interpolated component)
//   camera ( centre:v2 height:f32 -- )      the world point at the canvas centre and how many world units the canvas
//       shows vertically; the last camera record wins. No camera record: world units are canvas pixels from the top-left.
// gids are Tiled's: 0 is empty, the tile is gid - firstgid, and the flip bits (0x80000000 horizontal, 0x40000000
// vertical, 0x20000000 diagonal, applied diagonal first) are drawn.
//
// Pixel-exact: the fragment shader reads the tile's texel with textureLoad/texelFetch (no filtering, so no bleeding
// from a neighbouring tile, no half-texel inset needed), and the camera is snapped to whole canvas pixels. Only the
// cells inside the view are uploaded. Rendering reads the draw list only: it never writes the simulation.
import type { ImageAsset } from "../assets";
import { textureWebGPU, textureWebGL2 } from "../assets";
import { kinds, gpuBuffer, type Frame, type GPUCtx, type GLCtx } from "../render";
import { both, glInstanceAttribs, type RecordLayout } from "../records";

type Tileset = { tw: number; th: number; firstgid: number; margin: number; spacing: number; columns: number };
type Opts = { ports: string[]; camera?: string; records: RecordLayout[]; assets: Map<number, any> };
const INST = 7; // floats per instance: x y (world top-left), w h, u v (texel origin), flags u32
const FLIPS = 0xe0000000;

const WGSL = /* wgsl */ `
struct U { cam: vec4f }
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var tex: texture_2d<f32>;
struct VOut { @builtin(position) pos: vec4f, @location(0) st: vec2f, @location(1) @interpolate(flat) uv: vec2f,
              @location(2) @interpolate(flat) size: vec2f, @location(3) @interpolate(flat) flags: u32 }
@vertex fn vs(@builtin(vertex_index) vi: u32, @location(0) xy: vec2f, @location(1) wh: vec2f, @location(2) uv: vec2f, @location(3) flags: u32) -> VOut {
  let c = vec2f(f32(vi & 1u), f32(vi >> 1u));
  var o: VOut;
  o.pos = vec4f((xy + c * wh - u.cam.xy) * u.cam.zw, 0.0, 1.0);
  o.st = c; o.uv = uv; o.size = wh; o.flags = flags;
  return o;
}
@fragment fn fs(i: VOut) -> @location(0) vec4f {
  var st = i.st;
  if ((i.flags & 0x20000000u) != 0u) { st = st.yx; }
  if ((i.flags & 0x80000000u) != 0u) { st.x = 1.0 - st.x; }
  if ((i.flags & 0x40000000u) != 0u) { st.y = 1.0 - st.y; }
  let c = textureLoad(tex, vec2i(i.uv + clamp(floor(st * i.size), vec2f(0.0), i.size - 1.0)), 0);
  if (c.a < 0.5) { discard; }
  return vec4f(c.rgb, 1.0);
}`;
const GL_VS = `#version 300 es
layout(location=0) in vec2 xy; layout(location=1) in vec2 wh; layout(location=2) in vec2 uv; layout(location=3) in uint flags;
uniform vec4 cam;
out vec2 v_st; flat out vec2 v_uv; flat out vec2 v_size; flat out uint v_flags;
void main() {
  vec2 c = vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1));
  gl_Position = vec4((xy + c * wh - cam.xy) * cam.zw, 0.0, 1.0);
  v_st = c; v_uv = uv; v_size = wh; v_flags = flags;
}`;
const GL_FS = `#version 300 es
precision highp float;
uniform sampler2D tex;
in vec2 v_st; flat in vec2 v_uv; flat in vec2 v_size; flat in uint v_flags; out vec4 o;
void main() {
  vec2 st = v_st;
  if ((v_flags & 0x20000000u) != 0u) st = st.yx;
  if ((v_flags & 0x80000000u) != 0u) st.x = 1.0 - st.x;
  if ((v_flags & 0x40000000u) != 0u) st.y = 1.0 - st.y;
  vec4 c = texelFetch(tex, ivec2(v_uv + clamp(floor(st * v_size), vec2(0.0), v_size - 1.0)), 0);
  if (c.a < 0.5) discard;
  o = vec4(c.rgb, 1.0);
}`;

const role = (l: RecordLayout) => {
  const s = l.fields.map(f => f.slots);
  if (s.length === 5 && s[1] === 1 && s[2] === 1 && s[3] === 2 && s[4] === 2) return "layer";
  if (s.length === 3 && s[0] === 2 && s[1] === 1 && s[2] === 1) return "tile";
  throw new Error(`${l.device}.${l.port} can't be drawn as tiles: expected a layer ( map w:i32 tileset:Asset origin:v2 parallax:v2 ) or a tile ( pos:v2 gid tileset:Asset ), found fields of ${s.join(", ")} slots`);
};

kinds.tiles = (o: Opts) => {
  const find = (p: string) => o.records.find(r => `${r.device}.${r.port}` === p) ?? (() => { throw new Error(`kinds.tiles: no draw-list port ${p}; ports: ${o.records.map(r => `${r.device}.${r.port}`).join(" ")}`); })();
  const ports = o.ports.map(find).map(l => ({ l, role: role(l) }));
  const cam = o.camera ? find(o.camera) : null;
  if (cam && (cam.fields.length !== 2 || cam.fields[0].slots !== 2 || cam.fields[1].slots !== 1)) throw new Error(`${o.camera} can't be a 2D camera: expected ( centre:v2 height:f32 )`);
  // each tileset asset: its grid in texels, columns and tile count from the image when the tileset doesn't say
  const sets = new Map<number, Tileset & { count: number; img: ImageAsset }>();
  for (const [h, a] of o.assets) {
    const t: Tileset | undefined = a.kind === "image" ? a.tileset : undefined;
    if (!t) continue;
    const fit = (px: number, s: number) => Math.max(0, Math.floor((px - 2 * t.margin + t.spacing) / (s + t.spacing)));
    const columns = t.columns || fit(a.w, t.tw);
    sets.set(h, { ...t, columns, count: columns * fit(a.h, t.th), img: a });
  }

  let data = new Float32Array(1024), u = new Uint32Array(data.buffer);
  // the frame's instances (visible cells only) and runs of one tileset, in draw-list order
  function gather(f: Frame) {
    const sc = f.scene, F = f.sim.f32, U32 = f.sim.u32, alpha = sc?.alpha ?? 1;
    const W = f.width!, H = f.height!, runs: { h: number; first: number; n: number }[] = [];
    let cx = W / 2, cy = H / 2, viewH = H;
    if (cam && sc) {
      const at = (sc.records.get(cam.tag) ?? []).at(-1);
      if (at !== undefined) { const v: number[] = []; both(F, at, cam.fields[0], v, 0); cx = v[0] + (v[2] - v[0]) * alpha; cy = v[1] + (v[3] - v[1]) * alpha; viewH = F[(at + cam.fields[1].at) >> 2]; }
    }
    const scale = viewH > 0 ? H / viewH : 1; // canvas pixels per world unit
    cx = Math.round(cx * scale) / scale; cy = Math.round(cy * scale) / scale;
    const halfW = W / scale / 2, halfH = H / scale / 2;
    let k = 0;
    const push = (h: number, x: number, y: number, ts: Tileset & { count: number }, gid: number) => {
      const idx = (gid & ~FLIPS) - ts.firstgid;
      if (idx < 0 || idx >= ts.count) return;
      if ((k + 1) * INST > data.length) { const d = new Float32Array(data.length * 2); d.set(data); data = d; u = new Uint32Array(data.buffer); }
      const o = k * INST, c = idx % ts.columns, r = Math.floor(idx / ts.columns);
      data[o] = x; data[o + 1] = y; data[o + 2] = ts.tw; data[o + 3] = ts.th;
      data[o + 4] = ts.margin + c * (ts.tw + ts.spacing); data[o + 5] = ts.margin + r * (ts.th + ts.spacing); u[o + 6] = gid & FLIPS;
      const last = runs.at(-1);
      if (last && last.h === h) last.n++; else runs.push({ h, first: k, n: 1 });
      k++;
    };
    if (sc) {
      const recs: { at: number; p: (typeof ports)[number] }[] = [];
      for (const p of ports) for (const at of sc.records.get(p.l.tag) ?? []) recs.push({ at, p });
      recs.sort((a, b) => a.at - b.at);
      for (const { at, p } of recs) {
        const fs = p.l.fields, word = (i: number) => (at + fs[i].at) >> 2;
        if (p.role === "tile") {
          const h = U32[word(2)], ts = sets.get(h); if (!ts) continue;
          const v: number[] = []; both(F, at, fs[0], v, 0);
          push(h, v[0] + (v[2] - v[0]) * alpha, v[1] + (v[3] - v[1]) * alpha, ts, U32[word(1)]);
          continue;
        }
        const h = U32[word(2)], ts = sets.get(h), w = f.sim.u32[word(1)] | 0; if (!ts || w <= 0) continue;
        const base = fs[0].slots === 1 ? U32[word(0)] >> 2 : word(0), len = U32[base] | 0, rows = Math.ceil(len / w); // table: [len, cells...]; array: the same, inline
        const v: number[] = []; both(F, at, fs[3], v, 0);
        const px = F[word(4)], py = F[word(4) + 1], ox = v[2] + (v[0] - v[2]) * (1 - alpha) + cx * (1 - px), oy = v[3] + (v[1] - v[3]) * (1 - alpha) + cy * (1 - py);
        const c0 = Math.max(0, Math.floor((cx - halfW - ox) / ts.tw)), c1 = Math.min(w - 1, Math.floor((cx + halfW - ox) / ts.tw));
        const r0 = Math.max(0, Math.floor((cy - halfH - oy) / ts.th)), r1 = Math.min(rows - 1, Math.floor((cy + halfH - oy) / ts.th));
        for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) {
          const i = r * w + c;
          if (i < len) { const g = U32[base + 1 + i]; if (g) push(h, ox + c * ts.tw, oy + r * ts.th, ts, g); }
        }
      }
    }
    f.tiles = { instances: k, draws: runs.length };
    return { runs, n: k, cam: [cx, cy, 2 * scale / W, -2 * scale / H] };
  }

  return {
    gpu({ device, format, samples, depth }: GPUCtx) {
      const module = device.createShaderModule({ code: WGSL });
      const a = (shaderLocation: number, format: GPUVertexFormat, offset: number) => ({ shaderLocation, format, offset });
      const pipe = device.createRenderPipeline({
        layout: "auto",
        vertex: { module, entryPoint: "vs", buffers: [{ arrayStride: INST * 4, stepMode: "instance",
          attributes: [a(0, "float32x2", 0), a(1, "float32x2", 8), a(2, "float32x2", 16), a(3, "uint32", 24)] }] },
        fragment: { module, entryPoint: "fs", targets: [{ format }] },
        primitive: { topology: "triangle-strip" },
        depthStencil: { format: depth, depthWriteEnabled: false, depthCompare: "always" },
        multisample: { count: samples },
      });
      const ubo = gpuBuffer(device, 16, GPUBufferUsage.UNIFORM), tex = new Map<number, GPUBindGroup>();
      for (const [h, s] of sets) tex.set(h, device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [
        { binding: 0, resource: { buffer: ubo } }, { binding: 1, resource: textureWebGPU(device, s.img.bitmap).createView() }] }));
      let inst: GPUBuffer | null = null, cap = 0, runs: { h: number; first: number; n: number }[] = [];
      return {
        upload(f: Frame) {
          const g = gather(f);
          runs = g.runs;
          if (!g.n) return;
          if (g.n * INST * 4 > cap) { inst?.destroy(); cap = Math.max(g.n * INST * 4, cap * 2, 4096); inst = gpuBuffer(device, cap, GPUBufferUsage.VERTEX); }
          device.queue.writeBuffer(inst!, 0, data, 0, g.n * INST);
          device.queue.writeBuffer(ubo, 0, new Float32Array(g.cam));
        },
        draw(pass: GPURenderPassEncoder) {
          if (!runs.length) return;
          pass.setPipeline(pipe);
          for (const r of runs) { pass.setBindGroup(0, tex.get(r.h)!); pass.setVertexBuffer(0, inst!, r.first * INST * 4); pass.draw(4, r.n); }
        },
      };
    },
    gl({ gl, program }: GLCtx) {
      const prog = program(GL_VS, GL_FS), uCam = gl.getUniformLocation(prog, "cam"), vao = gl.createVertexArray()!, inst = gl.createBuffer()!;
      const tex = new Map([...sets].map(([h, s]) => [h, textureWebGL2(gl, s.img.bitmap)]));
      const attribs = (b: number): [number, number, "f" | "u", number][] => [[0, 2, "f", b], [1, 2, "f", b + 8], [2, 2, "f", b + 16], [3, 1, "u", b + 24]];
      return {
        draw(f: Frame) {
          const g = gather(f);
          if (!g.n) return;
          gl.disable(gl.DEPTH_TEST); gl.disable(gl.CULL_FACE); gl.disable(gl.BLEND);
          gl.useProgram(prog); gl.uniform4fv(uCam, g.cam); gl.bindVertexArray(vao); gl.bindBuffer(gl.ARRAY_BUFFER, inst); gl.activeTexture(gl.TEXTURE0);
          gl.bufferData(gl.ARRAY_BUFFER, data.subarray(0, g.n * INST), gl.STREAM_DRAW);
          for (const r of g.runs) {
            gl.bindTexture(gl.TEXTURE_2D, tex.get(r.h)!);
            glInstanceAttribs(gl, INST * 4, attribs(r.first * INST * 4));
            gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, r.n);
          }
          gl.bindVertexArray(null);
        },
      };
    },
  };
};
