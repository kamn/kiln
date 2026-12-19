// Host helpers for a compiled Kiln module: load it, snapshot and restore its simulation state, hash it,
// and turn a snapshot into a portable save. The state ranges come from the module's kiln.snapshot
// custom section (src/snap.ts), so any instance made by load() can be saved without knowing its source.
//
// The snapshot format and snapshot()/restore()/hash() live in src/snapshot.ts, which is browser-safe
// (the dev page bundles it); they are re-exported here, with restore() also taking a save string.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { compile } from "./compile";
import { fail, restore as restoreBytes, snapshot, type State } from "./snapshot";
import { load as loadModule, needsPhysics, type Sim } from "../runtime/load";
export { snapshot, hash, type State } from "./snapshot";
export type { Sim };

export const BOX3D = new URL("../../physics/box3d/box3d-kiln.wasm", import.meta.url).pathname;

const SAVE = "kiln-save:";

// bytes of a .wasm, or a path to a .wasm or .kiln file (compiled on the fly; maxEntities applies only then).
// Loading and linking is runtime/load.ts, shared with the pages; this adds the compiler and the disk.
// A module with extern Physics ports is linked to Box3D: opts.physics, else physics/box3d/box3d-kiln.wasm.
export async function load(src: Uint8Array | ArrayBuffer | string, opts: { maxEntities?: number; physics?: Uint8Array | ArrayBuffer } = {}): Promise<Sim> {
  let bytes: Uint8Array | ArrayBuffer;
  if (typeof src !== "string") bytes = src;
  else if (src.endsWith(".kiln")) {
    const c = compile(readFileSync(src, "utf8"), { dir: dirname(resolve(src)), maxEntities: opts.maxEntities });
    if (c.errors.length) throw new Error(JSON.stringify({ file: src, ...c.errors[0] }));
    bytes = c.bytes!;
  } else bytes = readFileSync(src);
  const module = await WebAssembly.compile(bytes as BufferSource);
  return loadModule(module, needsPhysics(module) ? { box3d: opts.physics ?? readFileSync(BOX3D) } : {});
}

export const restore = (sim: State, data: Uint8Array | string) => restoreBytes(sim, typeof data === "string" ? fromSave(data) : data);

// a portable save: one line of text, "kiln-save:" + base64 of the snapshot (header included)
export const save = (sim: State) => SAVE + Buffer.from(snapshot(sim)).toString("base64");
const fromSave = (s: string) => {
  if (!s.startsWith(SAVE)) fail("K203 snapshot-mismatch", `a save string starts with ${SAVE}`, { found: s.slice(0, 16) });
  return new Uint8Array(Buffer.from(s.slice(SAVE.length), "base64"));
};
