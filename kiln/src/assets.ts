// Assets, interpolated components and tagged draw records.
//
// asset name "path"
//   A constant of type Asset (a u32 alias): handles 1, 2, ... in declaration order, 0 is "no asset". The
//   compile output lists { handle, name, path, kind }, kind from the extension: image, gltf, mesh (a baked
//   .kmesh, scripts/bake-mesh.ts) or audio. The simulation only ever sees the number; the host loads the file.
//
// component C T interpolated
//   C gets previous-tick columns, placed right after the component columns and outside the state: they are
//   not in memory.columns, so snapshots, the state hash and hot reload never see them. Every export that
//   draws nothing (tick, reset) first copies cur -> prev for entries 0..n; a spawn writes both (src/life.ts).
//   The component needs at least one f32 slot. Its i32/u32 slots (an animation clip id) get prev columns
//   too, but a record's prev value for them is just the current one: ids are never blended.
//
// Draw records
//   A draw-list port that takes an interpolated component writes its previous value, then its current value.
//   The previous value comes from the entity the enclosing [ sys ] each is visiting: prev[e] when the value
//   is the entity's own (v == cur[e]), else v + (prev[e] - cur[e]), so an offset from the entity (a camera
//   behind it) moves with it. Outside an each, or when the entity lacks C, prev = v.
//   When the draw-list handler serves more than one port in a program, records are tagged: each starts with
//   a u32 tag (1-based index into memory.records), and the module exports the write cursor as the global
//   draw_end, so the host reads [memory.draw, draw_end). A single draw-list port keeps the untagged layout.
import { dirname, relative, resolve, sep } from "node:path";
import type { Program, Tok } from "./parse";
import { op, type Module, type Slot } from "./wasm";
import { tilesetAsset, type TilesetInfo } from "./tiles";

export type AssetDecl = { name: string; tok: Tok; path: string; tileset?: { tw: number; th: number } | true }; // tileset: src/tiles.ts
export type AssetInfo = { handle: number; name: string; path: string; kind: string; tileset?: TilesetInfo };
export type RecordField = { type: string; slots: number; at: number; prev?: number }; // byte offsets in the record
export type RecordLayout = { tag: number; device: string; port: string; bytes: number; fields: RecordField[] };

const KINDS: Record<string, string> = { png: "image", jpg: "image", jpeg: "image", webp: "image", gif: "image", glb: "gltf", gltf: "gltf", kmesh: "mesh", ogg: "audio", mp3: "audio", wav: "audio", vert: "shader", frag: "shader", glsl: "shader" };
const gpuSource = (path: string) => /\.(vert|frag)\.kiln$/.test(path);
export const assetKind = (path: string) => gpuSource(path) ? "shader" : KINDS[path.split(".").pop()!.toLowerCase()];
export const shaderPath = (a: AssetDecl, dir = process.cwd()) =>
  gpuSource(a.path) ? resolve(a.tok.file ? dirname(a.tok.file) : dir, a.path) : undefined;

export function parseAsset(next: () => Tok, err: (t: Tok, msg: string, fix: string) => Error): AssetDecl {
  const n = next();
  let p = next();
  if (p.text === "tileset") { // asset name tileset "tiles.png" W H, or "map.tmj" / "set.tsj" (src/tiles.ts)
    p = next();
    if (!/^".+"$/.test(p.text)) throw err(p, `asset ${n.text} tileset needs a path string, found "${p.text}"`, `write asset ${n.text} tileset "art/tiles.png" 16 16, or asset ${n.text} tileset "levels/one.tmj"`);
    const path = p.text.slice(1, -1);
    if (/\.(tmj|tsj)$/i.test(path)) return { name: n.text, tok: n, path, tileset: true };
    const w = next(), h = next(), size = (t: Tok) => /^[1-9]\d*$/.test(t.text) ? +t.text : (() => { throw err(t, `asset ${n.text} tileset "${path}" needs the tile width and height in pixels, found "${t.text}"`, `write asset ${n.text} tileset "${path}" 16 16`); })();
    if (assetKind(path) !== "image") throw err(p, `a tileset is an image or a Tiled .tmj/.tsj, found "${path}"`, `write asset ${n.text} tileset "art/tiles.png" 16 16`);
    return { name: n.text, tok: n, path, tileset: { tw: size(w), th: size(h) } };
  }
  if (!/^".+"$/.test(p.text)) throw err(p, `asset ${n.text} needs a path string, found "${p.text}"`, `write asset ${n.text} "art/${n.text}.png"`);
  const path = p.text.slice(1, -1);
  if (!assetKind(path)) throw err(p, `unknown asset kind for "${path}"`, `use one of: .vert.kiln .frag.kiln ${Object.keys(KINDS).map(k => "." + k).join(" ")}`);
  return { name: n.text, tok: n, path };
}

type TypeDef = { slots: Slot[]; under?: string; column?: number; prev?: number };
type Fail = (code: string, tok: Tok, fix: string, extra?: object) => unknown;

export function makeAssets(prog: Program, m: Module, types: Map<string, TypeDef>, max: number, fail: Fail, dir?: string) {
  const list: AssetInfo[] = prog.assets.map((a, k) => {
    if (!a.tileset) {
      // Shader source paths follow use paths, relative to the declaring module.
      // The host sees one normalized asset path relative to the entry.
      const file = shaderPath(a, dir);
      const path = file ? relative(dir ?? process.cwd(), file).split(sep).join("/") : a.path;
      return { handle: k + 1, name: a.name, path, kind: assetKind(path) };
    }
    const t = tilesetAsset(dir, { path: a.path, ...(a.tileset !== true && { tileset: a.tileset }) }, (msg, fix) => { throw fail("K124", a.tok, fix, { file: a.path, message: `asset ${a.name}: ${msg}` }); });
    return { handle: k + 1, name: a.name, path: t.path, kind: "image", tileset: t.info };
  });
  const handles = new Map(list.map(a => [a.name, a.handle]));
  if (list.length) types.set("Asset", { slots: ["i32"], under: "u32" });
  const taken = new Set([...prog.words.map(w => w.name), ...prog.consts.keys()]);
  for (const a of prog.assets) if (taken.has(a.name) || prog.assets.filter(b => b.name === a.name).length > 1)
    throw fail("K100", a.tok, `${a.name} is defined twice; rename the asset or the other definition`);

  const interp = prog.components.filter(c => c.interpolated);
  const E = interp.length ? m.globals.push("i32") - 1 : -1; // byte offset of the entity [ sys ] each visits, -1 outside
  if (E >= 0) m.ginit[E] = -1;
  const drawDevices = new Set(prog.layers.flatMap(l => l.entries.filter(e => e.handler.text === "draw-list").map(e => e.device.text)));
  const drawPorts = prog.devices.filter(d => drawDevices.has(d.name)).flatMap(d => d.ports.map(p => `${d.name}.${p.name}`));
  // host commands (src/platform.ts) share the record layouts and tags, in their own queue
  const hostDevices = new Set(prog.layers.flatMap(l => l.entries.filter(e => e.handler.text === "host").map(e => e.device.text)));
  const hostCommands = prog.devices.filter(d => hostDevices.has(d.name)).flatMap(d => d.ports.filter(p => !p.sig.outs.length));
  const tagged = drawPorts.length + hostCommands.length > 1;
  const records: RecordLayout[] = [];
  const prevCols: string[] = [];

  return {
    list, tagged,
    // after the columns: the previous-tick columns; returns where the next region starts
    placePrev(at: number): number {
      for (const c of interp) {
        const d = types.get(c.name)!;
        if (!d.slots.includes("f32")) throw fail("K100", c.tok, `only f32 components can be interpolated (records may mix in u32 fields); ${c.name} has no f32 slot`);
        d.prev = at + prevCols.length * max * 4;
        prevCols.push(...d.slots.map((_, j) => `${c.name}#${j}`));
      }
      return at + prevCols.length * max * 4;
    },
    // asset names push their handle
    word(x: string, emit: (c: number[]) => void, push: (t: string) => void): boolean {
      const h = handles.get(x);
      if (h === undefined) return false;
      emit(op.i32(h)); push("Asset");
      return true;
    },
    // a draw-list port: append one record at the cursor (global dl). valid(l, comp): code for "entity index in
    // local l holds comp" (src/life.ts). Returns the function body, its locals and the record size.
    drawPort(device: string, port: string, ins: string[], dl: number, valid: (l: number, comp: string) => number[]) {
      const slots = ins.flatMap(t => types.get(t)!.slots);
      const e = slots.length, ei = e + 1, ok = e + 2, pc = e + 3, cc = e + 4;
      const code: number[] = [], fields: RecordField[] = [];
      let at = 0, li = 0;
      const store = (s: Slot, value: number[]) => { code.push(...op.gget(dl), ...value, ...op.store(s, at)); at += 4; };
      if (tagged) store("i32", op.i32(records.length + 1));
      if (E >= 0) code.push(...op.gget(E), ...op.set(e), ...op.get(e), ...op.i32(2), 0x75, ...op.set(ei));
      for (const t of ins) {
        const d = types.get(t)!, first = li, f: RecordField = { type: t, slots: d.slots.length, at: 0 };
        if (d.prev !== undefined) {
          f.prev = at;
          code.push(...valid(ei, t), ...op.set(ok));
          d.slots.forEach((sl, j) => sl === "i32" ? store("i32", op.get(first + j)) : store("f32", [
            ...op.get(ok), 0x04, 0x7d,
            ...op.get(e), ...op.load("f32", d.prev! + j * max * 4), ...op.set(pc),
            ...op.get(e), ...op.load("f32", (d.column! + j) * max * 4), ...op.set(cc),
            ...op.get(pc), ...op.get(first + j), ...op.get(pc), ...op.get(cc), 0x93, 0x92, // pc, v + (pc - cc)
            ...op.get(first + j), ...op.get(cc), 0x5b, 0x1b,                                // select on v == cc
            0x05, ...op.get(first + j), 0x0b,
          ]));
        }
        f.at = at;
        d.slots.forEach(s => store(s, op.get(li++)));
        fields.push(f);
      }
      code.push(...op.gget(dl), ...op.i32(at), 0x6a, ...op.gset(dl));
      records.push({ tag: records.length + 1, device, port, bytes: at, fields });
      const extra: Slot[] = fields.some(f => f.prev !== undefined) || E >= 0 ? ["i32", "i32", "i32", "f32", "f32"] : []; // e ei ok pc cc
      return { code, locals: [...slots, ...extra], bytes: at };
    },
    // [ sys ] each sets and clears the visited entity (src/life.ts api.entity / noEntity)
    entity: (o: number[]) => E >= 0 ? [...o, ...op.gset(E)] : [],
    noEntity: () => E >= 0 ? [...op.i32(-1), ...op.gset(E)] : [],
    isDrawing: (needs: Set<string>) => [...needs].some(n => drawDevices.has(n)),
    // start of an export that draws nothing: prev := cur for entries 0..n (global 0 is n)
    exportStart(drawing: boolean): number[] {
      if (drawing) return [];
      return interp.flatMap(c => {
        const d = types.get(c.name)!;
        return d.slots.flatMap((_, j) => [...op.i32(d.prev! + j * max * 4), ...op.i32((d.column! + j) * max * 4), ...op.gget(0), ...op.i32(4), 0x6c, 0xfc, 10, 0, 0]);
      });
    },
    exports: (dl: number) => { if (tagged) m.exports.push(["draw_end", 3, dl]); },
    // memory.records (every draw-list port's record layout), memory.tagged, memory.prev (component -> address)
    layout: () => ({
      ...(records.length ? { records, tagged } : {}),
      ...(prevCols.length ? { prev: Object.fromEntries(interp.map(c => [c.name, types.get(c.name)!.prev!])) } : {}),
    }),
  };
}
