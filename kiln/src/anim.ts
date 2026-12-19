// Skeletal animation on the compiler side: clip names, clip lengths and baked bone tracks of a glTF asset.
//
// asset fox "models/Fox/Fox.glb" (kind gltf) makes these words, read from the file when the program first
// uses one (a program that names none never opens the file, and compiles to the same bytes as before):
//   fox.walk           ( -- Clip )   clip id, 1-based in the file's animation order; 0 is the bind pose
//   fox.walk.duration  ( -- f32 )    the clip's length in seconds
//   fox.b-head-05      ( -- Bone )   a joint, for bone-pos
//   bone-pos           ( clip:u32 time:f32 bone:Bone -- v3 )   the joint's position, model space
// Clip and Bone are u32 aliases (Asset's rules: they pass where a u32 is wanted, not the other way).
//
// The sim never runs the skeleton. The renderer samples clips itself (runtime/kinds/skinned.ts); bone-pos
// reads bone tracks baked here at compile time, only for the joints the program names: every clip of the
// joint's asset sampled at RATE Hz, the joint's model-space position as 3 f32 per sample, placed in a data
// segment after the rest of memory (outside the state, so snapshots and hashes never see it). bone-pos
// wraps time into [0, duration) and interpolates linearly between samples, all in f32: the same bits
// headless and in a browser. Cost: 12 bytes x (ceil(duration x RATE) + 1) per clip per named joint, plus
// 8 bytes per joint and 16 per clip in the directory; about 30 f32 ops and 9 loads per call.
//
// Table (memory.bones.at):  joint b: [u32 clip entries address, u32 clip count + 1] at at + 8b
//   clip entry c (0 = bind pose): [u32 samples address, i32 segments, f32 duration, f32 segments/duration]
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { assetKind, type AssetDecl } from "./assets";
import type { Program } from "./parse";
import { jointPos, readRig, RigError, type Rig } from "./rig";
import { op, type Module, type Slot } from "./wasm";

export const RATE = 60; // bone track samples per second
type TypeDef = { slots: Slot[]; under?: string };
type Hooks = { take(w: string[]): string[]; push(t: string): void; emit(c: number[]): void; fail(code: string, fix: string, extra?: object): unknown; shadowed(name: string): boolean };

export function makeAnim(prog: Program, m: Module, types: Map<string, TypeDef>, dir: string | undefined) {
  const gltf = new Map(prog.assets.filter(a => assetKind(a.path) === "gltf").map(a => [a.name, a]));
  for (const t of ["Clip", "Bone"]) if (gltf.size && !types.has(t)) types.set(t, { slots: ["i32"], under: "u32" });
  const rigs = new Map<string, Rig>(), bones: { asset: string; joint: number; key: string }[] = [];
  let fn = -1, layout: { at: number; rate: number; bones: { id: number; asset: string; joint: string }[] } | undefined;

  const rig = (a: AssetDecl, h: Hooks): Rig => {
    const got = rigs.get(a.name);
    if (got) return got;
    const file = resolve(dir ?? process.cwd(), a.path);
    if (!existsSync(file)) throw h.fail("K124", `the file is missing; put the model at ${a.path} (relative to the .kiln file) or fix the path in asset ${a.name}`, { file: a.path });
    try { const r = readRig(new Uint8Array(readFileSync(file))); rigs.set(a.name, r); return r; }
    catch (e) {
      if (e instanceof RigError) throw h.fail("K124", e.fix, { file: a.path, message: `${a.path}: ${e.message}` });
      throw h.fail("K124", "export the model again as a glTF 2.0 binary", { file: a.path, message: `${a.path}: ${(e as Error).message}` });
    }
  };

  return {
    // fox.walk, fox.walk.duration, fox.b-head-05, bone-pos
    word(x: string, h: Hooks): boolean {
      if (x === "bone-pos" && !h.shadowed(x)) {
        h.take(["u32", "f32", "Bone"]);
        if (fn < 0) fn = m.funcs.push({ type: m.type(["i32", "f32", "i32"], ["f32", "f32", "f32"]), nparams: 3, locals: ["i32", "f32", "i32", "i32", "f32", "i32", "f32", "i32", "i32", "f32"], code: [] }) - 1;
        h.emit(op.call(fn)); h.push("v3");
        return true;
      }
      const dot = x.indexOf("."), a = gltf.get(x.slice(0, dot));
      if (dot < 0 || !a || h.shadowed(a.name)) return false;
      const r = rig(a, h), name = x.slice(dot + 1);
      const ci = r.clips.findIndex(c => c.key === name || `${c.key}.duration` === name);
      if (ci >= 0) {
        if (name.endsWith(".duration")) { h.emit(op.f32(r.clips[ci].duration)); h.push("f32"); }
        else { h.emit(op.i32(ci + 1)); h.push("Clip"); }
        return true;
      }
      const j = r.keys.indexOf(name);
      if (j < 0) throw h.fail("K110", `${a.name} has no clip or joint ${name}; clips: ${r.clips.map(c => c.key).join(" ") || "(none)"}; joints: ${r.keys.join(" ")}`);
      let id = bones.findIndex(b => b.asset === a.name && b.joint === j);
      if (id < 0) id = bones.push({ asset: a.name, joint: j, key: name }) - 1;
      h.emit(op.i32(id)); h.push("Bone");
      return true;
    },

    // the bone table after everything else; returns the new end of memory
    place(end: number): number {
      if (fn < 0) return end;
      const at = Math.ceil(end / 16) * 16;
      type Entry = { dur: number; segs: number; rate: number; pts: number[][] };
      const tracks: Entry[][] = (bones.length ? bones : [null]).map(b => {
        if (!b) return [{ dur: 1, segs: 1, rate: 0, pts: [[0, 0, 0], [0, 0, 0]] }]; // bone-pos without a named joint
        const r = rigs.get(b.asset)!, bind = jointPos(r, 0, 0, b.joint);
        return [{ dur: 1, segs: 1, rate: 0, pts: [bind, bind] }, ...r.clips.map((c, k) => {
          if (!(c.duration > 0)) { const p = jointPos(r, k + 1, 0, b.joint); return { dur: 1, segs: 1, rate: 0, pts: [p, p] }; }
          const dur = Math.fround(c.duration), segs = Math.max(1, Math.ceil(dur * RATE));
          return { dur, segs, rate: Math.fround(segs / dur), pts: Array.from({ length: segs + 1 }, (_, s) => jointPos(r, k + 1, s === segs ? c.duration : s * c.duration / segs, b.joint, true)) };
        })];
      });
      const nb = tracks.length, entries = tracks.flat().length, samples = tracks.flat().reduce((n, e) => n + e.pts.length, 0);
      const buf = new ArrayBuffer(nb * 8 + entries * 16 + samples * 12), dv = new DataView(buf);
      let ent = at + nb * 8, data = ent + entries * 16;
      tracks.forEach((list, b) => {
        dv.setUint32(b * 8, ent, true); dv.setUint32(b * 8 + 4, list.length, true);
        for (const e of list) {
          const o = ent - at;
          dv.setUint32(o, data, true); dv.setInt32(o + 4, e.segs, true); dv.setFloat32(o + 8, e.dur, true); dv.setFloat32(o + 12, e.rate, true);
          e.pts.forEach((p, s) => p.forEach((v, k) => dv.setFloat32(data - at + s * 12 + k * 4, v, true)));
          ent += 16; data += e.pts.length * 12;
        }
      });
      m.data.push([at, new Uint8Array(buf)]);
      m.funcs[fn].code = sampler(at, nb);
      layout = { at, rate: RATE, bones: bones.map((b, id) => ({ id, asset: b.asset, joint: b.key })) };
      return at + buf.byteLength;
    },
    layout: () => layout ? { bones: layout } : {},
  };
}

// ( clip:i32 t:f32 bone:i32 -- x y z ); locals e x i f a segs dur = 3..9
function sampler(T: number, nb: number): number[] {
  const g = op.get, s = op.set, L = op.load;
  return [
    ...g(2), ...op.i32(0), ...g(2), ...op.i32(nb), 0x49, 0x1b, ...s(2),                      // bone <u nb ? bone : 0
    ...g(2), ...op.i32(8), 0x6c, ...op.i32(T), 0x6a, ...s(7),                                // a = T + 8 bone
    ...g(0), ...op.i32(0), ...g(0), ...g(7), ...L("i32", 4), 0x49, 0x1b, ...s(0),            // clip <u count ? clip : 0
    ...g(7), ...L("i32", 0), ...g(0), ...op.i32(16), 0x6c, 0x6a, ...s(3),                    // e = entries + 16 clip
    ...g(3), ...L("f32", 8), ...s(9),                                                        // dur
    ...g(1), ...g(1), ...g(9), 0x95, 0x8e, ...g(9), 0x94, 0x93, ...g(3), ...L("f32", 12), 0x94, ...s(4), // x = (t - floor(t/dur) dur) rate
    ...g(4), 0xfc, 0x00, ...s(5),                                                            // i = trunc_sat x
    ...g(3), ...L("i32", 4), ...s(8),                                                        // segs
    ...g(5), ...op.i32(0), ...g(5), ...op.i32(0), 0x4a, 0x1b, ...s(5),                       // i > 0 ? i : 0
    ...g(5), ...g(8), ...op.i32(1), 0x6b, ...g(5), ...g(8), 0x48, 0x1b, ...s(5),             // i < segs ? i : segs - 1
    ...g(4), ...g(5), 0xb2, 0x93, ...s(6),                                                   // f = x - i
    ...g(3), ...L("i32", 0), ...g(5), ...op.i32(12), 0x6c, 0x6a, ...s(7),                    // a = samples + 12 i
    ...[0, 4, 8].flatMap(k => [...g(7), ...L("f32", k), ...g(7), ...L("f32", 12 + k), ...g(7), ...L("f32", k), 0x93, ...g(6), 0x94, 0x92]), // p0 + (p1 - p0) f
  ];
}
