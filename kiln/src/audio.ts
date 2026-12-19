// Audio, compiler side: asset handles, the built-in audio-list handler and test `emits` clauses.
// The host side (reading the list, merging, scheduling, Web Audio) is runtime/audio.ts.
//
// asset name "path"
//   A u32 handle, numbered 1, 2, ... in declaration order (src/assets.ts owns the declaration) across every asset in the file. The name
//   pushes an `Asset` (an i32 slot assignable to u32). The kind comes from the file extension
//   (audio: wav ogg mp3 flac m4a; image: png jpg jpeg webp; mesh: glb gltf obj) and is listed in the
//   compile output (`assets`); the compiler doesn't read the file. This is the audio-only form: when it
//   merges with the image/mesh `asset` work in src/assets.ts, keep "u32 constant, kind from extension".
//
// Device Audio audio-list
//   Ports are recognised by name and shape (Pos may be v2 or v3; a v2 position is stored with z = 0):
//     play  ( Asset Pos f32 f32 -- )          one-shot: asset, position, volume, pitch
//     voice ( Entity Asset Pos f32 f32 -- )   continuous, keyed by entity + asset, re-declared every tick
//     music ( Asset f32 -- )                  the one music track and its volume (the host keeps the last)
//
// Memory (layout in compile output memory.audio = { at, cap, record }), little-endian:
//   at+0   u32 count of records this tick       at+4  u32 tick: +1 at the start of every audio export
//   at+16  records, 32 bytes each:
//          +0 u32 kind (1 play, 2 voice, 3 music)  +4 u32 tick (play) | entity (voice) | 0 (music)
//          +8 u32 asset  +12 f32 x  +16 f32 y  +20 f32 z  +24 f32 volume  +28 f32 pitch (music: 0 0 0 v 1)
// An export whose word needs an audio-list device sets count to 0 and bumps tick before it runs, so the
// list holds exactly one tick: call the export, then read it. Tests start with count 0.
// Records past `cap` are dropped. The region is not in the snapshot or the state hash; neither is the
// tick word (it counts export calls since instantiation, so a replay from a fresh instance matches).
import type { Program, Test, Tok } from "./parse";
import { op, type Module, type Slot } from "./wasm";
import { litValue } from "./lang";

export const AUDIO_CAP = 4096; // ponytail: fixed record capacity (128 KiB); make it a const like MAX-ENTITIES if a game needs more
export const KINDS = { play: 1, voice: 2, music: 3 } as const;
export type AudioLayout = { at: number; cap: number; record: number };
// one expected record: null fields are `_`
export type Expected = { kind: keyof typeof KINDS; fields: (number | null)[] };

const EXT: Record<string, string> = { wav: "audio", ogg: "audio", mp3: "audio", flac: "audio", m4a: "audio", png: "image", jpg: "image", jpeg: "image", webp: "image", glb: "mesh", gltf: "mesh", obj: "mesh" };
export const assetKind = (path: string) => EXT[path.split(".").pop()!.toLowerCase()] ?? "data";

// fields an emits record lists after its kind word, and which are integers
const SHAPE: Record<keyof typeof KINDS, { names: string[]; ints: number }> = {
  play: { names: ["asset", "x", "y", "z", "volume", "pitch"], ints: 1 },
  voice: { names: ["entity", "asset", "x", "y", "z", "volume", "pitch"], ints: 2 },
  music: { names: ["asset", "volume"], ints: 1 },
};

type Fail = (code: string, tok: Tok, fix: string) => Error;

export function makeAudio(prog: Program, m: Module, fail: Fail) {
  const F: Slot = "f32", I: Slot = "i32";
  const assets = new Map<string, number>();
  for (const a of prog.assets) {
    if (assets.has(a.name)) throw fail("K100", a.tok, `asset ${a.name} is declared twice; rename one`);
    assets.set(a.name, assets.size + 1);   // same numbering as src/assets.ts: 1, 2, ...; 0 is no asset
  }
  const listDevices = new Set(prog.layers.flatMap(l => l.entries).filter(e => e.handler.text === "audio-list").map(e => e.device.text));
  const base = listDevices.size ? m.globals.push(I) - 1 : -1; // the region's address, known once it is placed
  let layout: AudioLayout | undefined;

  // code for one port: a function that appends a record
  const port = (dev: string, name: string, ins: Slot[], tok: Tok): number[] => {
    const kind = KINDS[name as keyof typeof KINDS];
    const shapes = { play: "( Asset Pos f32 f32 -- )", voice: "( Entity Asset Pos f32 f32 -- )", music: "( Asset f32 -- )" };
    if (!kind) throw fail("K100", tok, `the audio-list handler knows the ports play ${shapes.play}, voice ${shapes.voice} and music ${shapes.music}; rename ${dev}.${name}`);
    const ints = name === "voice" ? 2 : 1, pos = ins.length - ints - 2;
    const ok = name === "music" ? ins.length === 2 : pos === 2 || pos === 3;
    if (!ok || ins.slice(0, ints).some(s => s !== I) || ins.slice(ints).some(s => s !== F))
      throw fail("K100", tok, `${dev}.${name} must be shaped ${shapes[name as keyof typeof shapes]} (Pos is v2 or v3)`);
    const n = ins.length; // extra local: the record address
    const at = (off: number, s: Slot, value: number[]) => [...op.get(n), ...value, ...op.store(s, off)];
    const code = [
      ...op.gget(base), ...op.load(I, 0), ...op.set(n),
      ...op.get(n), ...op.i32(AUDIO_CAP), 0x4f, 0x04, 0x40, 0x0f, 0x0b,          // full: drop the record
      ...op.gget(base), ...op.get(n), ...op.i32(1), 0x6a, ...op.store(I, 0),    // count + 1
      ...op.gget(base), ...op.get(n), ...op.i32(5), 0x74, 0x6a, ...op.set(n),   // base + count * 32 (+16 below)
      ...at(16, I, op.i32(kind)),
      ...at(20, I, name === "voice" ? op.get(0) : name === "play" ? [...op.gget(base), ...op.load(I, 4)] : op.i32(0)),
      ...at(24, I, op.get(ints - 1)),
    ];
    if (name === "music") code.push(...at(28, F, op.f32(0)), ...at(32, F, op.f32(0)), ...at(36, F, op.f32(0)), ...at(40, F, op.get(1)), ...at(44, F, op.f32(1)));
    else {
      for (let k = 0; k < 3; k++) code.push(...at(28 + 4 * k, F, k < pos ? op.get(ints + k) : op.f32(0)));
      code.push(...at(40, F, op.get(ints + pos)), ...at(44, F, op.get(ints + pos + 1)));
    }
    return op.call(m.funcs.push({ type: m.type(ins, []), nparams: n, locals: [...ins, I], code }) - 1);
  };

  return {
    assets,
    isAudio: (h: string) => h === "audio-list",
    port,
    // start of an export that needs an audio-list device: empty the list, count the tick
    reset: (needs: Set<string>) => [...needs].some(d => listDevices.has(d))
      ? [...op.gget(base), ...op.i32(0), ...op.store(I, 0), ...op.gget(base), ...op.gget(base), ...op.load(I, 4), ...op.i32(1), 0x6a, ...op.store(I, 4)] : [],
    testReset: () => base < 0 ? [] : [...op.gget(base), ...op.i32(0), ...op.store(I, 0)],
    // place the region at `at`; returns the end
    place(at: number) {
      if (base < 0) return at;
      at = Math.ceil(at / 16) * 16;
      m.ginit[base] = at;
      layout = { at, cap: AUDIO_CAP, record: 32 };
      return at + 16 + AUDIO_CAP * 32;
    },
    layout: () => layout,
    list: () => prog.assets.map(a => ({ name: a.name, path: a.path, kind: assetKind(a.path), handle: assets.get(a.name)! })),
    // a test's emits clause, resolved to numbers at compile time
    emits(t: Test, consts: Program["consts"]): Expected[] {
      const e = t.emits!;
      if (!listDevices.has(e.device.text))
        throw fail("K102", e.device, `emits ${e.device.text} needs "${e.device.text} audio-list" in a layer`);
      const out: Expected[] = [];
      let cur: Expected | undefined, curTok = e.device;
      const close = () => {
        if (cur && cur.fields.length !== SHAPE[cur.kind].names.length)
          throw fail("K101", curTok, `an emitted ${cur.kind} has ${SHAPE[cur.kind].names.length} fields (${SHAPE[cur.kind].names.join(" ")}); found ${cur.fields.length}. Use _ for any value`);
      };
      for (const tok of e.toks) {
        const x = tok.text;
        if (x in KINDS) { close(); cur = { kind: x as Expected["kind"], fields: [] }; curTok = tok; out.push(cur); continue; }
        if (!cur) throw fail("K100", tok, `start each emitted record with play, voice or music, e.g. emits ${e.device.text} { play bounce _ _ _ 0.4 1.0 }`);
        if (x === "_") { cur.fields.push(null); continue; }
        const v = assets.has(x) ? assets.get(x)! : litValue(consts.get(x)?.value.text ?? x)?.value;
        if (v === undefined) throw fail("K110", tok, `unknown value ${x} in emits; use a number, a const, an asset name or _`);
        cur.fields.push(v);
      }
      close();
      return out;
    },
  };
}

// compare a run's records (runtime/audio.ts readAudio) to a test's expectation; null = match
export function matchEmits(want: Expected[], got: { kind: string; fields: number[] }[]): string | null {
  const show = (r: { kind: string; fields: (number | null)[] }) => `${r.kind} ${r.fields.map(f => f === null ? "_" : +f.toPrecision(7)).join(" ")}`;
  const bad = () => `expected { ${want.map(show).join("  ")} } but the test emitted { ${got.map(show).join("  ")} }`;
  if (want.length !== got.length) return bad();
  for (let i = 0; i < want.length; i++) {
    const w = want[i], g = got[i], ints = SHAPE[w.kind].ints;
    if (w.kind !== g.kind) return bad();
    if (w.fields.some((f, k) => f !== null && (k < ints ? f >>> 0 !== g.fields[k] >>> 0 : Math.fround(f) !== g.fields[k]))) return bad();
  }
  return null;
}

// the fields matchEmits compares, from one record read by runtime/audio.ts
export const emitted = (r: { kind: string; entity?: number; asset: number; x: number; y: number; z: number; volume: number; pitch: number }) => ({
  kind: r.kind,
  fields: r.kind === "play" ? [r.asset, r.x, r.y, r.z, r.volume, r.pitch]
    : r.kind === "voice" ? [r.entity!, r.asset, r.x, r.y, r.z, r.volume, r.pitch]
    : [r.asset, r.volume],
});
