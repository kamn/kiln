// Runtime text (src/text.ts): literals anywhere, concat / text-push / fmt-int / fmt-fixed in the per-frame scratch,
// Text compared by content in tests, the scratch reset per frame, and fmt-fixed against JS toFixed.
import { test, expect } from "bun:test";
import { compile } from "../src/compile";
import { runTests } from "../src/cli";
import { testInstance } from "../src/extern";
import { load } from "../src/host";

const fnv = (s: string) => { let h = 0x811c9dc5; for (const b of new TextEncoder().encode(s)) h = Math.imul(h ^ b, 0x01000193); return h | 0; };
// the documented rule: the f32's exact value, toFixed's rounding (ties away from zero), no "-" on a printed zero
const ref = (x: number, d: number) => !Number.isFinite(x) ? (Number.isNaN(x) ? "nan" : x > 0 ? "inf" : "-inf")
  : Math.abs(x) < 1e21 ? x.toFixed(d).replace(/^-(?=[0.]*$)/, "") : BigInt(x).toString() + (d ? "." + "0".repeat(d) : "");

test("fmt-fixed matches toFixed over many random f32 values (deterministic)", async () => {
  const c = compile(`prop fx given x:f32 d:i32 { x d } [ fmt-fixed ] ;  prop fi given n:i32 { n } [ fmt-int ] ;`, { tests: true });
  expect(c.errors).toEqual([]);
  const { ex } = await testInstance(c.bytes!, c.memory!);
  const f = new Float32Array(1), u = new Uint32Array(f.buffer);
  let seed = 12345, checked = 0;
  const rnd = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return seed >>> 0; };
  const cases: [number, number][] = [[0.5, 0], [1.5, 0], [2.5, 0], [-2.5, 0], [0.125, 2], [0.375, 2], [-0.125, 2], [0, 3], [-0, 3], [1e-45, 9],
    [-0.0001, 2], [3.4028234663852886e38, 2], [16777217, 1], [0.1, 9], [123456.789, 3], [-1e20, 0], [Infinity, 2], [-Infinity, 0], [NaN, 4]];
  for (let i = 0; i < 20000; i++) {
    const kind = i % 4; // raw bits (every exponent), game-sized values, values on a 1/2^k grid (exact ties), small ints
    u[0] = rnd();
    const x = kind === 0 ? f[0] : kind === 1 ? Math.fround((rnd() / 2 ** 32 - 0.5) * 2e5) : kind === 2 ? Math.fround((rnd() % 100000) / 2 ** (rnd() % 12)) * (rnd() & 1 ? 1 : -1) : (rnd() % 2000) - 1000;
    cases.push([x, rnd() % 10]);
  }
  for (const [x0, d] of cases) {
    const x = Math.fround(x0), want = ref(x, d), got = ex["prop:fx"](x, d);
    if (got[0] !== fnv(want) || got[1] !== want.length) throw new Error(`fmt-fixed ${x} ${d}: expected ${want}`);
    checked++;
  }
  for (const n of [0, 1, -1, 9, 10, -10, 2147483647, -2147483648, 1000000]) expect(ex["prop:fi"](n)).toEqual([fnv(String(n)), String(n).length]);
  expect(checked).toBe(20019);
});

test("literals work in any word; tests compare Text by content", async () => {
  const c = compile(`
: line ( s:i32 -- Text )  "Score: " s fmt-int concat ;
test ok { 42 } [ line ] => { "Score: 42" } ;
test bad { 42 } [ line ] => { "Score: 43" } ;
test push-copy { "ab" :> a  a 99 text-push  a 100 text-push } [ ] => { "abc" "abd" } ;`, { tests: true });
  expect(c.errors).toEqual([]);
  const r = await runTests(c);
  expect(r.map(x => x.status)).toEqual(["pass", "fail", "pass"]);
  expect(r[1]).toMatchObject({ expected: [fnv("Score: 43"), 9], actual: [fnv("Score: 42"), 9] });
});

test("the scratch resets each frame and truncates when full", async () => {
  // a program without UI resets at every export; 8192 bytes per frame
  const c = compile(`resource Out { n:i32 total:i32 }
: build ( World -- World ) +Out
  "" 9000 [ drop 120 text-push ] times text-len Out.set-n
  "x" 5000 [ drop "yz" concat ] times text-len Out.set-total ;
export build`);
  expect(c.errors).toEqual([]);
  const sim = await load(c.bytes!), dv = () => new DataView(sim.memory.buffer), at = c.memory!.resources!;
  for (let k = 0; k < 3; k++) {
    sim.exports.build(1);
    expect(dv().getInt32(at["Out.n"].at, true)).toBe(8192); // the first 8192 pushes fit, the rest truncate
    expect(dv().getInt32(at["Out.total"].at, true)).toBe(1); // no room for a copy of "x" + "yz": concat gives "x" itself
  }
});

test("programs that use no text words keep their bytes; a word named concat shadows the built-in", () => {
  const a = compile(`: f ( x:i32 -- i32 ) x 1 i+ ;  test t { 1 } [ f ] => { 2 } ;`, { tests: true });
  const b = compile(`: concat ( a:i32 b:i32 -- i32 ) a b i+ ;  test t { 1 2 } [ concat ] => { 3 } ;`, { tests: true });
  expect(a.errors).toEqual([]); expect(b.errors).toEqual([]);
  expect(a.memory!.pages).toBe(b.memory!.pages);
});

test("a built label measures and draws like the literal with the same bytes, across a separate draw export", async () => {
  const c = compile(`font body "fonts/InstrumentSans.ttf" 16
device Screen { dot ( f32 -- ) }
layer Host  Screen draw-list ;
resource Run { n:i32 }
ui hud ( n:i32 -- ) +Ui
  [ "Score: 42" label  "Score: " n fmt-int concat label  n i>f 0.25 f* 2 fmt-fixed "%" concat label ] panel  top-left 8.0 place ;
: tick ( World -- World ) +Ui +Run  Run.n 42 i+ Run.set-n  Run.n hud ;
: draw ( World -- World ) +Screen  0.0 Screen.dot ;
export tick draw`);
  expect(c.errors).toEqual([]);
  const sim = await load(c.bytes!), L = c.memory!.ui!, dv = new DataView(sim.memory.buffer);
  dv.setFloat32(L.viewport, 640, true); dv.setFloat32(L.viewport + 4, 480, true);
  const { readUi } = await import("../runtime/ui-a11y");
  for (const [k, want] of [[1, "10.50%"], [2, "21.00%"]] as const) {
    sim.exports.tick(1); sim.exports.draw(1);
    const boxes = readUi(sim.memory.buffer, L).filter(b => b.text !== undefined);
    expect(boxes.map(b => b.text)).toEqual(["Score: 42", `Score: ${42 * k}`, want]);
    const tw = (i: number) => dv.getFloat32(L.boxes + boxes[i].i * L.boxBytes + L.box.textWidth, true);
    if (k === 1) expect(tw(1)).toBe(tw(0));
  }
});
