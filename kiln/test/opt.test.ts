// src/opt.ts: inlining, dropped stores and fused loops change no state. Each program is built with and without
// the optimizer, run from the same random memory, and the whole memory must match after every call.
import { test, expect } from "bun:test";
import { compile } from "../src/compile";
import { Module } from "../src/wasm";
import { decode } from "../src/opt";

// the module compile() is about to encode, for counting instructions
function build(src: string, opt: boolean) {
  let mod!: Module;
  const orig = Module.prototype.bytes;
  Module.prototype.bytes = function () { mod = this; return orig.call(this); };
  try { const c = compile(src, { opt, maxEntities: 64 }); expect(c.errors).toEqual([]); return { c, mod }; }
  finally { Module.prototype.bytes = orig; }
}
const count = (mod: Module, name: string, opcode: number) => decode(mod.funcs[mod.exports.find(e => e[0] === name)![2]].code).filter(i => i.o === opcode).length;

async function same(src: string, calls: string[], ticks = 50) {
  const run = async (opt: boolean) => {
    const { c } = build(src, opt), { instance } = await WebAssembly.instantiate(c.bytes!), ex = instance.exports as any;
    const u8 = new Uint8Array(ex.memory.buffer), f32 = new Float32Array(ex.memory.buffer);
    let s = 9; const r = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
    for (let k = 0; k < c.memory!.columns.length * 64; k++) f32[k] = r() * 100 - 50; // columns only (MAX-ENTITIES 64)
    const snaps: Uint8Array[] = [];
    for (let t = 0; t < ticks; t++) for (const f of calls) { ex[f](64, 1 / 60); snaps.push(u8.slice(0, c.memory!.draw + 4096)); }
    return snaps;
  };
  const [a, b] = [await run(false), await run(true)];
  a.forEach((x, k) => expect(Buffer.compare(x, b[k])).toBe(0));
}

const CUBES = `
component Pos v3
component Vel v3
component Spin { angle:f32 rate:f32 axis:v3 }
device Time { dt ( -- f32 ) }
device Screen { dot ( Pos -- ) }
layer Host  Time arg  Screen draw-list ;
: bounce ( y:f32 vy:f32 -- f32 f32 )  y 0.0 f<  [ 0.0  vy fabs ]  [ y vy ]  if ;
system steer ( v:Vel -- Vel )  v  v.x -30.0 30.0 fclamp >>x ;
system fall ( p:Pos v:Vel -- Pos Vel ) +Time
  v.y 30.0 Time.dt f* f- :> vy   p.y vy Time.dt f* f+ vy bounce :> vy2 :> y   p y >>y  v vy2 >>y ;
system spin ( s:Spin -- Spin ) +Time  s  s.angle s.rate Time.dt f* f+  >>angle ;
system show ( p:Pos -- ) +Screen  p Screen.dot ;
: tick ( World -- World ) +Time +Screen  [ steer ] each  [ fall ] each  [ show ] each  [ spin ] each ;
export tick`;

test("cubes-like systems: fused where pure, the draw system stays its own pass; same memory every tick", async () => {
  const on = build(CUBES, true).mod;
  expect(count(on, "tick", 0x03)).toBe(3);  // steer+fall fused; show draws (impure), so spin can't join across it
  expect(count(on, "tick", 0x10)).toBe(0);  // every system body and the draw port inlined
  expect(count(on, "tick", 0x38)).toBe(4 + 3); // of 3 + 6 + 5 output slots only Vel.x, Pos.y, Vel.y, Spin.angle change; + the dot record
  await same(CUBES, ["tick"]);
});

const LIFE = `
component Pos v2
component Vel v2
component Tag { }
component Hp i32
device Time { dt ( -- f32 ) }
device Cmd { spawn ( Pos Vel Hp -- )  spawn-t ( Pos Vel Tag -- )  kill ( Entity -- ) }
layer Host  Time arg  Cmd world ;
system move ( p:Pos v:Vel -- Pos ) +Time  p  p.x v.x Time.dt f* f+ >>x ;
system lift ( p:Pos -- Pos )  where with Tag  p  p.y 1.0 f+ >>y ;
system ids ( e:Entity p:Pos -- Pos )  p  e i>f >>x ;
system nudge ( p:Pos -- Pos )  p  p.y 0.5 f* >>y ;
system heal ( h:Hp -- Hp )  h 1 i+ ;
system die ( e:Entity h:Hp -- ) +Cmd  h 40 i> [ e Cmd.kill ] when ;
: tick ( World -- World ) +Time +Cmd  [ move ] each  [ lift ] each  [ ids ] each  [ nudge ] each  [ heal ] each  [ die ] each ;
: reset ( World -- World ) +Cmd  drop empty-world
  1.0 2.0 Pos  3.0 0.5 Vel  0 Hp Cmd.spawn   4.0 2.0 Pos  1.0 0.0 Vel  Tag Cmd.spawn-t
  0.0 0.0 Pos  0.0 1.0 Vel  30 Hp Cmd.spawn ;
export reset tick`;

test("where filters: only loops with the same filter fuse; spawn/despawn systems stay apart; same memory", async () => {
  const on = build(LIFE, true).mod;
  expect(count(on, "tick", 0x03)).toBe(5); // move | lift (with Tag) | ids+nudge (both just Pos) | heal (Hp) | die (Cmd)
  await same(LIFE, ["reset", "tick", "tick", "tick"], 20);
});

const STEER = `
component Vel v3
device Time { dt ( -- f32 ) }
input Pad { brake:held  wind:axis  burst:pressed }
layer Host  Time arg ;
system steer ( v:Vel -- Vel ) +Pad +Time
  v  v.x Pad.wind 40.0 Time.dt f* f* f+ -30.0 30.0 fclamp >>x
  Pad.brake? [ 1.0 2.5 Time.dt f* f- v3.scale ] when
  Pad.burst-pressed? [ dup .y 22.0 fmax >>y ] when ;
: tick ( World -- World ) +Time +Pad  [ steer ] each ;
export tick`;

test("loop-invariant input reads and the maths on them run once before the loop; same memory for any input", async () => {
  const { c, mod } = build(STEER, true), f = decode(mod.funcs[mod.exports.find(e => e[0] === "tick")![2]].code);
  const loop = f.findIndex(i => i.o === 0x03);
  let end = loop; for (let d = 0; ; end++) { if (f[end].o >= 0x02 && f[end].o <= 0x04) d++; else if (f[end].o === 0x0b && !--d) break; }
  const inLoop = f.slice(loop, end);
  expect(inLoop.filter(i => i.o === 0x23).length).toBe(0); // Time.dt
  expect(inLoop.filter((i, k) => i.o === 0x41 && inLoop[k + 1] && inLoop[k + 1].o >= 0x28 && inLoop[k + 1].o <= 0x35).length).toBe(0); // Pad.*
  expect(inLoop.filter(i => i.o === 0x5b).length).toBe(0); // the axis' NaN test
  for (const seed of [1, 2, 3]) {
    const run = async (opt: boolean) => {
      const { c } = build(STEER, opt), { instance } = await WebAssembly.instantiate(c.bytes!), ex = instance.exports as any;
      const u8 = new Uint8Array(ex.memory.buffer), f32 = new Float32Array(ex.memory.buffer), u32 = new Uint32Array(ex.memory.buffer);
      let s = seed; const r = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
      for (let k = 0; k < c.memory!.columns.length * 64; k++) f32[k] = r() * 100 - 50;
      const snaps: Uint8Array[] = [];
      for (let t = 0; t < 30; t++) {
        const at = c.memory!.input / 4; u32[at] = (r() * 4) | 0; u32[at + 1] = (r() * 4) | 0; f32[at + 2] = t === 7 ? NaN : r() * 2 - 1;
        ex.tick(64, 1 / 60); snaps.push(u8.slice(0, c.memory!.draw + 4096));
      }
      return snaps;
    };
    const [a, b] = [await run(false), await run(true)];
    a.forEach((x, k) => expect(Buffer.compare(x, b[k])).toBe(0));
  }
  expect(c.errors).toEqual([]);
});
