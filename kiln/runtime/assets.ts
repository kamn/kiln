// Assets on the host side: Kiln only sees u32 handles (asset declarations, src/assets.ts); this loads the
// files those handles name and uploads them to the GPU. compile().assets lists { handle, name, path, kind }.
//   shader: UTF-8 .vert, .frag or .glsl with quoted includes of other declared shaders
//   image: PNG/JPEG/WebP, decoded with createImageBitmap
//   mesh:  a .kmesh (scripts/bake-mesh.ts; a .glb is baked to one before it reaches the page). Version 2
//          also carries a skin and its clips (runtime/kinds/skinned.ts).
// parseKmesh has no DOM dependency, so tests and Bun scripts use it too.

import { gpuMipmaps, mipLevels } from "./mips";
export type AssetInfo = { handle: number; name: string; path: string; kind: string; tileset?: object }; // tileset: src/tiles.ts
import type { Rig } from "../src/rig";

// skin (version 2): per vertex u8 joints x4 then unorm8 weights x4; rig: src/rig.ts
export type Kmesh = { vertices: number; indexCount: number; data: Uint8Array; indices: Uint32Array; image?: Uint8Array; min: number[]; max: number[]; skin?: Uint8Array; rig?: Rig };
export type ImageAsset = { kind: "image"; w: number; h: number; bitmap: any; tileset?: any }; // tileset: runtime/kinds/tiles.ts
export type MeshAsset = { kind: "mesh"; mesh: Kmesh; bitmap: any }; // bitmap: the base-colour texture, or null
export type ShaderAsset = { kind: "shader"; source: string };
export type Asset = ImageAsset | MeshAsset | ShaderAsset;

// Resolve quoted includes only against the declared shader set. A shader
// cannot cause new fetches or turn a file path into an unrestricted read.
function linkShaders(list: AssetInfo[], out: Map<number, Asset>) {
  const files = new Map(list.filter(a => a.kind === "shader").map(a => [a.path, a.handle]));
  const linked = new Map<string, string>(), active = new Set<string>();
  function expand(path: string): string {
    const cached = linked.get(path);
    if (cached !== undefined) return cached;
    if (active.has(path)) throw Error("cyclic shader include: " + [...active, path].join(" -> "));
    const entry = out.get(files.get(path)!);
    if (entry?.kind !== "shader") throw Error("undeclared shader include " + path);
    active.add(path);
    const dir = path.slice(0, path.lastIndexOf("/") + 1);
    const source = entry.source.replace(/^[ \t]*#include[ \t]+"([^"\r\n]+)"[ \t]*\r?$/gm, (_, name) => expand(dir + name));
    linked.set(path, source);
    active.delete(path);
    return source;
  }
  for (const a of list) if (a.kind === "shader") out.set(a.handle, { kind: "shader", source: expand(a.path) });
}

export const KMESH_STRIDE = 36; // f32 position xyz, f32 normal xyz, f32 uv, u8 rgba colour

export function parseKmesh(bytes: Uint8Array): Kmesh {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = dv.getUint32(4, true);
  if (dv.getUint32(0, true) !== 0x48534d4b || (version !== 1 && version !== 2)) throw new Error("not a .kmesh (version 1 or 2); bake it with scripts/bake-mesh.ts");
  const vertices = dv.getUint32(8, true), indexCount = dv.getUint32(12, true), img = dv.getUint32(16, true);
  const vAt = 44, iAt = vAt + vertices * KMESH_STRIDE, imgAt = iAt + indexCount * 4, end = imgAt + img;
  if (version === 1 ? end !== bytes.length : end + vertices * 8 >= bytes.length) throw new Error(`.kmesh size mismatch: header says ${end} bytes, file has ${bytes.length}`);
  const copy = bytes.slice(); // aligned, owned
  return {
    ...(version === 2 && { skin: copy.subarray(end, end + vertices * 8), rig: JSON.parse(new TextDecoder().decode(copy.subarray(end + vertices * 8))) }),
    vertices, indexCount, data: copy.subarray(vAt, iAt), indices: new Uint32Array(copy.buffer, iAt, indexCount),
    image: img ? copy.subarray(imgAt, imgAt + img) : undefined,
    min: [0, 1, 2].map(k => dv.getFloat32(20 + k * 4, true)), max: [0, 1, 2].map(k => dv.getFloat32(32 + k * 4, true)),
  };
}

const decode = (bytes: Uint8Array) => createImageBitmap(new Blob([bytes as BlobPart]), { premultiplyAlpha: "none", colorSpaceConversion: "none" });

// bytes(path): the file's bytes (a fetch, or an embedded base64 table for pages that open as local files)
export async function loadAssets(list: AssetInfo[], bytes: (path: string) => Uint8Array | Promise<Uint8Array>): Promise<Map<number, Asset>> {
  const out = new Map<number, Asset>();
  await Promise.all(list.map(async a => {
    const b = await bytes(a.path);
    if (a.kind === "image") { const bitmap = await decode(b); out.set(a.handle, { kind: "image", w: bitmap.width, h: bitmap.height, bitmap, ...(a.tileset && { tileset: a.tileset }) }); }
    else if (a.kind === "mesh") { const mesh = parseKmesh(b); out.set(a.handle, { kind: "mesh", mesh, bitmap: mesh.image ? await decode(mesh.image) : null }); }
    else if (a.kind === "shader") out.set(a.handle, { kind: "shader", source: new TextDecoder().decode(b) });
    // gltf must be baked to mesh first; audio belongs to the audio runtime
  }));
  if (list.some(a => a.kind === "shader")) linkShaders(list, out);
  return out;
}

// ---- GPU upload. bitmap null: a 1x1 white texture, so untextured meshes share the textured shader ----
export function textureWebGPU(device: any, bitmap: any) {
  const w = bitmap?.width ?? 1, h = bitmap?.height ?? 1;
  const tex = device.createTexture({ size: [w, h], format: "rgba8unorm", usage: 0x04 | 0x02 | 0x10, mipLevelCount: mipLevels(w, h) }); // TEXTURE_BINDING | COPY_DST | RENDER_ATTACHMENT
  if (bitmap) { device.queue.copyExternalImageToTexture({ source: bitmap }, { texture: tex }, [w, h]); gpuMipmaps(device, tex); }
  else device.queue.writeTexture({ texture: tex }, new Uint8Array([255, 255, 255, 255]), { bytesPerRow: 4 }, [1, 1]);
  return tex;
}
export function textureWebGL2(gl: WebGL2RenderingContext, bitmap: any) {
  const tex = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  if (bitmap) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
  else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
  gl.generateMipmap(gl.TEXTURE_2D);   // runtime/mips.ts
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
  return tex;
}
