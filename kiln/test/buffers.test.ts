// The buffers handler (src/buffers.ts): scratch buffers in the module's own memory, outside the state.
import { test, expect } from "bun:test";
import { compile } from "../src/compile";
import { parse } from "../src/parse";
import { meta } from "../runtime/meta";
import { Session } from "../runtime/session";
import { runTests } from "../src/tests";
import { bind } from "../runtime/bind";

const SRC = `
const MAX-ENTITIES 1
device Buf { read ( i32 i32 -- i32 ) write ( i32 i32 i32 -- ) alloc ( i32 i32 i32 -- ) clear ( i32 -- ) length ( i32 -- i32 ) }
device Out { total ( i32 -- ) }
component Hp i32
layer Host  Buf 1 buffers  Out draw-list ;
: sum ( slot:i32 -- i32 ) +Buf  0 slot Buf.length [ :> i  slot i Buf.read i+ ] times ;
: tick ( World -- World ) +Buf  3 0 7 Buf.write ;
: draw ( World -- World ) +Buf +Out  3 sum Out.total ;
export tick draw
test bytes-wrap { } [ 0 4 1 Buf.alloc  0 1 300 Buf.write  0 1 Buf.read  0 Buf.length ] => { 44 4 } ;
test words { } [ 2 3 4 Buf.alloc  2 2 -5 Buf.write  2 2 Buf.read ] => { -5 } ;
test zeroed-on-reuse { } [ 1 8 4 Buf.alloc  1 7 9 Buf.write  1 4 4 Buf.alloc  1 3 Buf.read  1 Buf.length ] => { 0 4 } ;
test clear { } [ 1 2 4 Buf.alloc  1 0 5 Buf.write  1 Buf.clear  1 0 Buf.read ] => { 0 } ;
test fresh-per-test { } [ 0 Buf.length ] => { 0 } ;
`;

test("buffers: tests use them for real; the host fills one through buffers_alloc; the hash never sees them", async () => {
  const c = compile(SRC, { tests: true });
  expect(c.errors).toEqual([]);
  expect((await runTests(c)).filter(r => r.status !== "pass")).toEqual([]);
  const r = compile(SRC), m = meta(parse(SRC), r);
  expect(r.memory!.pages).toBe(17);   // the layout, then the slot table and 1 MiB of space
  const s = await Session.open(r.bytes!, m, { per_tick: ["tick"], entities: 1 }), ex = s.sim.exports;
  ex.buffers_alloc(3, 4, 4);
  const at = (k: number) => s.sim.i32[ex.buffers.value / 4 + k];   // { addr len size cap }
  expect([at(13), at(14), at(15)]).toEqual([4, 4, 16]);
  s.sim.i32.set([1, 2, 3, 4], at(12) / 4);
  const before = s.hash();
  s.step();                                                          // writes 7 at index 0
  expect(s.hash()).toBe(before);
  let total = 0;
  s.call("draw");
  bind(s.sim, m).draw.each({ "Out.total"(t: number) { total = t; } }, { count: 1 });
  expect(total).toBe(7 + 2 + 3 + 4);
  expect(() => ex.buffers_alloc(3, 1 << 20, 4)).toThrow();          // more than the space
  expect(() => ex.buffers_alloc(64, 1, 1)).toThrow();                // no slot 64
  expect(() => ex.buffers_alloc(3, 1, 2)).toThrow();                 // 1 or 4 bytes only
});

test("buffers: an index outside the buffer traps; a port it lacks or no space is K100", async () => {
  const src = SRC.replace("export tick draw", "export tick draw\n: peek ( World -- World ) +Buf  5 0 Buf.read drop ;\nexport peek"), c = compile(src);
  const s = await Session.open(c.bytes!, meta(parse(src), c), { entities: 1, per_tick: [] });
  expect(() => s.sim.exports.peek(1)).toThrow();
  expect(compile(SRC.replace("length ( i32 -- i32 )", "size ( i32 -- i32 )").replace("Buf.length", "Buf.size")).errors[0]).toMatchObject({ error: "K100 syntax" });
  expect(compile(SRC.replace("read ( i32 i32 -- i32 )", "read ( i32 -- i32 )")).errors[0]).toMatchObject({ error: "K100 syntax" });
  expect(compile(SRC.replace("Buf 1 buffers", "Buf buffers")).errors[0]).toMatchObject({ error: "K100 syntax" });
});

test("typed float buffers preserve mixed-record bits and check element width and range", async () => {
  const src = SRC.replace("device Buf {", "device Buf { read-f32 ( i32 i32 -- f32 ) write-f32 ( i32 i32 f32 -- )")
    .replace("export tick draw", `
: float-store ( World -- World ) +Buf  5 0 -3.5 Buf.write-f32 ;
: float-read ( World -- World ) +Buf  5 0 5 0 Buf.read-f32 4.0 f* f>i Buf.write ;
export float-store float-read`);
  const c = compile(src);
  expect(c.errors).toEqual([]);
  const s = await Session.open(c.bytes!, meta(parse(src), c), { entities: 1, per_tick: [] });
  const ex = s.sim.exports;
  expect(() => s.call("float-read")).toThrow();
  ex.buffers_alloc(5, 32, 1);
  expect(() => s.call("float-store")).toThrow();
  expect(() => s.call("float-read")).toThrow();
  ex.buffers_alloc(5, 1, 4);
  s.call("float-store");
  const address = s.sim.i32[ex.buffers.value / 4 + 20] / 4;
  expect(s.sim.f32[address]).toBe(-3.5);
  s.call("float-read");
  expect(s.sim.i32[address]).toBe(-14);
  expect(compile(src.replace("read-f32 ( i32 i32 -- f32 )", "read-f32 ( i32 i32 -- i32 )")).errors[0].error).toContain("K100");
});

test("bind exposes bulk buffers without exposing slot headers or state", async () => {
  const c = compile(SRC), m = meta(parse(SRC), c);
  const s = await Session.open(c.bytes!, m), b = bind(s.sim, m).buffers;
  const before = s.snapshot();
  b.bytes(0, 4).set([1, 2, 3, 255]);
  expect([...b.bytes(0)]).toEqual([1, 2, 3, 255]);
  b.ints(3, 2).set([-1, 7]);
  s.call("tick");
  expect([...b.ints(3)]).toEqual([7, 7]);
  b.floats(3, 2)[0] = 0.5;
  expect([...b.floats(3)]).toEqual([0.5, 0]);
  expect(() => b.bytes(3)).toThrow();
  expect(() => b.ints(3, -1)).toThrow();
  expect(() => b.bytes(0, 2 ** 32)).toThrow();
  expect(() => b.ints(64)).toThrow();
  expect(() => b.ints(-1)).toThrow();
  expect(() => b.ints(2.5)).toThrow();
  expect(s.snapshot()).toEqual(before);
});
