// Particles, compiler side: the built-in fx-list handler. The host side (reading the list, keeping the live
// bursts, simulating every particle on the GPU from its seed and age) is runtime/kinds/particles.ts.
//
// Particles are presentation, not state: the sim says "a burst of N sparks here, this tick" and forgets it.
// The renderer derives each particle from (seed, index, age) alone, so particles cost nothing in the sim or
// the snapshot, never touch the state hash, and a replay shows the same sparks at the same ticks.
//
// Device Fx fx-list
//   burst ( Pos Vel Burst -- )   Pos and Vel are v2 (a plane: z = 0, particles stay in it) or v3 (both alike).
//   Vel is the velocity every particle starts with (a rock's drift, a ship's exhaust); each particle adds a
//   random direction times up to `speed`. Burst is any record of 7 slots, by position:
//     count:i32 seed:u32 color:u32 speed:f32 life:f32 gravity:f32 size:f32
//   count particles (at most 1024), seed (mixed with the tick and the record's index by the host, so 0 is
//   fine), colour 0xRRGGBBAA, speed (units/s), life (seconds), gravity (units/s² along -y), size (units).
//
// Memory (compile output memory.fx = { at, cap, record }), little-endian, outside the state:
//   at+0 u32 count of records this tick       at+4 u32 calls: +1 at the start of every export that needs Fx
//   at+16 records, 64 bytes each: f32 x y z vx vy vz, i32 count, u32 seed, u32 color, f32 speed life gravity
//   size, u32 flags (1: planar, from a v2 Pos), u32 0, u32 0
// Like the audio list: an export that needs the device empties the list first, so after the tick it holds
// exactly that tick's bursts. Emit from one per-tick export (tick). Records past `cap` are dropped.
import type { Program, Tok } from "./parse";
import { op, type Module, type Slot } from "./wasm";

export const FX_CAP = 4096; // ponytail: fixed burst capacity per tick (256 KiB); raise if a game bursts more
export type FxLayout = { at: number; cap: number; record: number };
const TAIL: Slot[] = ["i32", "i32", "i32", "f32", "f32", "f32", "f32"];
const SHAPE = "( Pos Vel Burst -- ) with Pos and Vel both v2 or both v3, and Burst { count:i32 seed:u32 color:u32 speed:f32 life:f32 gravity:f32 size:f32 }";

export function makeFx(prog: Program, m: Module, fail: (code: string, tok: Tok, fix: string) => Error) {
  const I: Slot = "i32", F: Slot = "f32";
  const devices = new Set(prog.layers.flatMap(l => l.entries).filter(e => e.handler.text === "fx-list").map(e => e.device.text));
  const base = devices.size ? m.globals.push(I) - 1 : -1;
  let layout: FxLayout | undefined;
  return {
    is: (h: string) => h === "fx-list",
    port(dev: string, name: string, ins: Slot[], tok: Tok): number[] {
      if (name !== "burst") throw fail("K100", tok, `the fx-list handler knows one port, burst ${SHAPE}; rename ${dev}.${name}`);
      const d = (ins.length - TAIL.length) / 2;
      if ((d !== 2 && d !== 3) || ins.slice(0, 2 * d).some(s => s !== F) || ins.slice(2 * d).some((s, k) => s !== TAIL[k]))
        throw fail("K100", tok, `${dev}.${name} must be shaped ${SHAPE}`);
      const n = ins.length, at = (off: number, s: Slot, v: number[]) => [...op.get(n), ...v, ...op.store(s, off)];
      const code = [
        ...op.gget(base), ...op.load(I, 0), ...op.set(n),
        ...op.get(n), ...op.i32(FX_CAP), 0x4f, 0x04, 0x40, 0x0f, 0x0b,           // full: drop the record
        ...op.gget(base), ...op.get(n), ...op.i32(1), 0x6a, ...op.store(I, 0),     // count + 1
        ...op.gget(base), ...op.get(n), ...op.i32(6), 0x74, 0x6a, ...op.set(n),    // base + count * 64 (+16 below)
        ...[0, 1, 2].flatMap(k => at(16 + 4 * k, F, k < d ? op.get(k) : op.f32(0))),
        ...[0, 1, 2].flatMap(k => at(28 + 4 * k, F, k < d ? op.get(d + k) : op.f32(0))),
        ...TAIL.flatMap((s, k) => at(40 + 4 * k, s, op.get(2 * d + k))),
        ...at(68, I, op.i32(d === 2 ? 1 : 0)), ...at(72, I, op.i32(0)), ...at(76, I, op.i32(0)),
      ];
      return op.call(m.funcs.push({ type: m.type(ins, []), nparams: n, locals: [...ins, I], code }) - 1);
    },
    // start of an export that needs an fx-list device: empty the list, count the call
    reset: (needs: Set<string>) => [...needs].some(x => devices.has(x))
      ? [...op.gget(base), ...op.i32(0), ...op.store(I, 0), ...op.gget(base), ...op.gget(base), ...op.load(I, 4), ...op.i32(1), 0x6a, ...op.store(I, 4)] : [],
    testReset: () => base < 0 ? [] : [...op.gget(base), ...op.i32(0), ...op.store(I, 0)],
    place(at: number) {
      if (base < 0) return at;
      at = Math.ceil(at / 16) * 16;
      m.ginit[base] = at;
      layout = { at, cap: FX_CAP, record: 64 };
      return at + 16 + FX_CAP * 64;
    },
    layout: () => layout ? { fx: layout } : {},
  };
}
