// Compile-time adapter for std/raster3d. The software renderer reads the
// original draw list. This small table gives it the tag, stride and exact
// field offsets for each portable operation, including previous values.
import { parseKmesh } from "../runtime/assets";
import type { Meta } from "../runtime/meta";
import { compile } from "./compile";
import { STD } from "./modules";
import { join } from "node:path";

const signatures: Record<string, [number, string]> = {
  "Camera.look": [1, "v3 v3 f32"],
  "Scene3D.sky": [2, "u32 u32"],
  "Scene3D.light": [3, "v3 f32"],
  "Scene3D.shadows": [4, "v3 f32"],
  "Scene3D.solid": [5, "i32 v3 v3 f32 v3 u32"],
  "Scene3D.triangle": [6, "v3 v3 v3 u32"],
  "Scene3D.model": [7, "Asset v3 v3 f32 v3 u32"],
  "Screen.body": [8, "v3 f32 v3 f32 f32 v3"],
  "Screen.cube": [9, "v3 f32 v3 f32"],
  "Screen.prop": [10, "v3 v3 f32 f32"],
  "Screen.mesh": [11, "v3 v3 v3 Asset u32"],
};
export const isSpatial = (key: string) => Object.hasOwn(signatures, key);
export const wants3D = (m: Meta) => m.records?.some((r) => isSpatial(r.device + "." + r.port)) === true;
const fail = (fix: string): never => {
  throw Object.assign(new Error(fix), { report: { error: "renderer-3d", fix } });
};
export const STRIDE = 14;
export function spatialLayout(m: Meta) {
  const records = m.records ?? [];
  const table = new Uint32Array(STRIDE * (records.length + 1));
  for (const [index, r] of records.entries()) {
    const key = r.device + "." + r.port;
    const base = r.tag * STRIDE;
    if (r.tag !== index + 1 || !r.bytes || r.bytes % 4) fail("Invalid record " + key);
    table[base] = r.bytes / 4;
    if (!isSpatial(key)) {
      if (!["Canvas", "Shell", "Keymap"].includes(r.device)) fail("Unknown 3D command " + key);
      continue;
    }
    const [op, sig] = signatures[key],
      args = sig.split(" ");
    const message = key + " expects (" + sig + " --)";
    table[base + 1] = op;
    if (args.length !== r.fields.length) fail(message);
    let out = base + 2,
      offset = m.tagged ? 4 : 0;
    for (const [j, f] of r.fields.entries()) {
      let t = f.type;
      for (let i = 0; i < 16 && m.types?.[t]?.alias; ++i) t = m.types[t].alias!;
      if (t !== args[j] || f.slots !== (t === "v3" ? 3 : 1)) fail(message);
      if (f.prev !== undefined) {
        if (f.prev !== offset) fail(message);
        offset += f.slots * 4;
      }
      if (f.at !== offset) fail(message);
      for (let k = 0; k < f.slots; ++k) {
        if (out >= base + STRIDE) fail(message);
        const previous = f.prev === undefined ? 0 : (1 + f.prev / 4 + k) * 256;
        table[out++] = previous + f.at / 4 + k;
      }
      offset += f.slots * 4;
    }
    if (offset !== r.bytes) fail(message);
  }
  return table;
}

export const meshAsset = (kind: string) => kind === "mesh" || kind === "gltf";

async function loadMesh(dir: string, asset: { path: string; kind: string }) {
  const file = Bun.file(join(dir, asset.path));
  if (!(await file.exists())) fail("Missing mesh " + asset.path);
  try {
    let data = await file.bytes();
    if (asset.kind === "gltf") data = (await import("../scripts/bake-mesh")).bakeGlb(data);
    return { data, mesh: parseKmesh(data) };
  } catch (error) {
    return fail(`Cannot load ${asset.path}. ${(error as Error).message}`);
  }
}

export async function scenePackage(m: Meta, dir: string, width: number, height: number) {
  const table = spatialLayout(m);
  if (![width, height].every((n) => Number.isInteger(n) && n > 0 && n <= 4096))
    fail("Use integer 3D dimensions between 1 and 4096");
  if (!wants3D(m)) fail("Use std.scene3d or a 3D Screen port in a 3D project");
  // Arena header maps one-based asset handles to KMSH offsets, in words.
  const sources = m.assets ?? [],
    offsets = new Uint32Array(sources.length + 1);
  offsets[0] = sources.length;
  const models: Uint8Array[] = [new Uint8Array(offsets.buffer)];
  let bytes = offsets.byteLength;
  for (const a of sources.filter((a) => meshAsset(a.kind))) {
    const { data, mesh } = await loadMesh(dir, a);
    if (mesh.rig || mesh.image)
      fail(a.path + " needs the web GPU renderer. Use a static, vertex-coloured mesh for portable 3D.");
    if (mesh.indexCount % 3 || mesh.indices.some((i) => i >= mesh.vertices))
      fail("Invalid triangle indices in " + a.path);
    offsets[a.handle] = bytes / 4;
    models.push(data);
    bytes += data.length;
  }
  const c = compile(await Bun.file(join(STD, "raster3d.kiln")).text(), { dir: STD });
  if (c.errors.length) throw Object.assign(new Error("Invalid 3D raster"), { errors: c.errors });
  const required = [width * height * 4, width * height * 4, m.input - m.draw, table.byteLength, 512 * 512 * 4, bytes];
  if (required.reduce((n, size) => n + Math.ceil(size / 16) * 16, 0) > 32 * 1024 * 1024)
    fail("The 3D buffers exceed 32 MiB. Reduce the render size or the mesh vertex count.");
  return { width, height, table, meshes: Buffer.concat(models), wasm: c.bytes! };
}
