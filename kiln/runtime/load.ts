// Load and link a compiled Kiln module: read its kiln.snapshot layout, link Box3D over a shared memory
// when the module has extern Physics ports (src/physics.ts), and hand back one Sim with typed views.
// Browser-safe: no Node imports, no compiler. Node callers go through src/host.ts load(), which compiles
// .kiln files and finds box3d-kiln.wasm on disk, then calls this.
import { linkPhysics, type Physics } from "../src/physics";
import type { SnapLayout } from "../src/snap";
import { fail } from "../src/snapshot";

// Kiln memory is fixed-size (no memory.grow), so these views never detach
export type Sim = {
  instance: WebAssembly.Instance; exports: Record<string, any>; memory: WebAssembly.Memory; layout: SnapLayout; physics?: Physics;
  f32: Float32Array; u32: Uint32Array; i32: Int32Array; u8: Uint8Array;
};
type Bytes = Uint8Array | ArrayBuffer;

// base64 to bytes: the native decoder where there is one (Chrome 140, Firefox 133, Safari 18.2), else atob and a
// plain loop (Uint8Array.from(atob(s), f) walks the string through an iterator: ~30 ms for Box3D's 860 KB)
export const b64 = (s: string): Uint8Array => {
  const native = (Uint8Array as any).fromBase64;
  if (native) return native(s);
  const bin = atob(s), out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};
export function toB64(b: Uint8Array) { let s = ""; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); }

export const SAVE = "kiln-save:";
export function fromSave(s: string): Uint8Array {
  if (!s.startsWith(SAVE)) fail("K203 snapshot-mismatch", `a save string starts with ${SAVE}`, { found: s.slice(0, 16) });
  try { return b64(s.slice(SAVE.length)); }
  catch { return fail("K203 snapshot-mismatch", "the save contains invalid base64"); }
}

const compiled = (m: Bytes | WebAssembly.Module) => m instanceof WebAssembly.Module ? Promise.resolve(m) : WebAssembly.compile(m as BufferSource);

export function layoutOf(module: WebAssembly.Module): SnapLayout {
  const sec = WebAssembly.Module.customSections(module, "kiln.snapshot")[0];
  if (!sec) fail("K203 snapshot-mismatch", "rebuild the module with this compiler; it has no kiln.snapshot section");
  return JSON.parse(new TextDecoder().decode(sec));
}
export const needsPhysics = (module: WebAssembly.Module) => WebAssembly.Module.imports(module).length > 0;

export const views = (instance: WebAssembly.Instance, memory: WebAssembly.Memory, layout: SnapLayout, physics?: Physics): Sim => {
  const buf = memory.buffer;
  return { instance, exports: instance.exports as Record<string, any>, memory, layout, ...(physics && { physics }),
    f32: new Float32Array(buf), u32: new Uint32Array(buf), i32: new Int32Array(buf), u8: new Uint8Array(buf) };
};

// bytes or a compiled module. A module with imports is linked to Box3D (opts.box3d: box3d-kiln.wasm);
// any import other than Physics ports fails to link (K211), so no extern state can escape a snapshot.
export async function load(src: Bytes | WebAssembly.Module, opts: { box3d?: Bytes | WebAssembly.Module } = {}): Promise<Sim> {
  const module = await compiled(src), layout = layoutOf(module);
  if (needsPhysics(module)) {
    if (!opts.box3d) throw new Error(JSON.stringify({ error: "K211 extern-link", fix: "this module has extern Physics ports: pass box3d-kiln.wasm as opts.box3d" }));
    const { instance, memory, physics } = await linkPhysics(module, await compiled(opts.box3d), layout);
    return views(instance, memory, layout, physics);
  }
  const instance = await WebAssembly.instantiate(module);
  return views(instance, (instance.exports as any).memory, layout);
}
