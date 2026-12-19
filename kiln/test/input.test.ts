import { test, expect } from "bun:test";
import { compile } from "../src/compile";

// The input record comes from outside the simulation (host, replay file, agent),
// so input ports must never pass NaN or out-of-range axes into the game.
test("axis ports turn NaN into 0 and clamp to -1..1; valid values pass unchanged", async () => {
  const c = compile(await Bun.file(new URL("../examples/cubes.kiln", import.meta.url)).text());
  expect(c.errors).toEqual([]);
  const { instance } = await WebAssembly.instantiate(c.bytes);
  const ex = instance.exports as any, f32 = new Float32Array(ex.memory.buffer), u32 = new Uint32Array(ex.memory.buffer);
  const MAX = 262144, VX = 3 * MAX, VZ = 5 * MAX, i = c.memory.input / 4, dt = 1 / 60;
  const steerWith = (wind: number) => { f32[VX] = 0; f32[VZ] = 0; u32[i] = 0; u32[i + 1] = 0; f32[i + 2] = wind; f32[i + 3] = 0; ex.steer(1, dt); return f32[VX]; };
  const step = Math.fround(Math.fround(40 * Math.fround(dt)));     // one full push: 1 * (PUSH * dt)

  expect(steerWith(NaN)).toBe(0);
  expect(steerWith(Infinity)).toBe(step);
  expect(steerWith(-Infinity)).toBe(-step);
  expect(steerWith(-1e30)).toBe(-step);
  expect(steerWith(0.5)).toBe(Math.fround(Math.fround(0.5) * step));  // in range: unchanged
});

// i32/u32/f32 input actions: numbers page code sets (a peer count, a clock, a bit set). Not clamped,
// held until set again, NaN still reads 0, and the browser input refuses names it can't deliver.
import { meta } from "../runtime/meta";
import { program } from "../src/modules";
import { Session } from "../runtime/session";
import { bind } from "../runtime/bind";
import { makeInput } from "../runtime/input";
import { compactScript } from "../src/play";

const VALUES = `
input Net { peers:i32 mask:u32 clock:f32 dir:axis }
resource Seen { peers:i32 mask:u32 clock:f32 dir:f32 }
: tick ( World -- World ) +Net +Seen
  Net.peers Seen.set-peers  Net.mask Seen.set-mask  Net.clock Seen.set-clock  Net.dir Seen.set-dir ;
export tick
`;
async function valueGame() {
  const c = compile(VALUES);
  expect(c.errors).toEqual([]);
  const m = meta(program(VALUES, "."), c), s = await Session.open(c.bytes!, m, { entities: 1, per_tick: ["tick"] });
  const k = bind(s.sim, m), seen = () => ["peers", "mask", "clock", "dir"].map(f => k.resources[`Seen.${f}`]);
  return { m, s, seen };
}

test("value ports pass i32, u32 and f32 through unclamped; the axis beside them still clamps", async () => {
  const { s, seen } = await valueGame();
  s.step({ peers: -7, mask: 0xfffffffe, clock: 7123.5, dir: 3 });
  expect(seen()).toEqual([-7, 0xfffffffe, 7123.5, 1]);
  s.step({ peers: 40, mask: 5, clock: NaN, dir: -0.25 });
  expect(seen()).toEqual([40, 5, 0, -0.25]);
});

test("value actions have their own layout slots and bindings type", async () => {
  const { m } = await valueGame();
  const acts = m.inputs[0].actions;
  expect(acts.map(a => a.kind)).toEqual(["i32", "u32", "f32", "axis"]);
  expect(new Set(acts.map(a => a.at)).size).toBe(4);
});

test("a bad input kind names the value kinds in its fix", () => {
  const c = compile("input Net { peers:int }");
  expect(c.errors[0].fix).toContain("name:i32");
});

test("makeInput: set() values ride every take; axis() and set() refuse names they can't deliver", () => {
  const input = makeInput({ dir: { neg: ["KeyA"], pos: ["KeyD"] }, jump: ["Space"] }, { values: ["peers"] });
  expect(input.take(null).peers).toBe(0);
  input.set("peers", 3);
  expect(input.take(null).peers).toBe(3);
  expect(input.take(null).peers).toBe(3);               // held until set again
  input.axis("dir", 0.5);
  expect(input.take(null).dir).toBe(0.5);
  expect(() => input.axis("phase", 0.5)).toThrow(/no axis named phase/);
  expect(() => input.axis("jump", 1)).toThrow(/no axis named jump/);
  expect(() => input.axis("peers", 1)).toThrow(/value action: use input.set/);
  expect(() => input.set("dir", 1)).toThrow(/no value action named dir/);
});

test("kiln play --set scripts a value; --axis on a value points at --set", async () => {
  const { m } = await valueGame();
  const acts = m.inputs[0].actions;
  const segs = compactScript([{ kind: "set", spec: "peers=3@2-3" }], acts, 4);
  expect(segs).toEqual([{ ticks: 1 }, { ticks: 2, input: { peers: 3 } }, { ticks: 1 }]);
  expect(() => compactScript([{ kind: "axis", spec: "peers=3@2" }], acts)).toThrow(/use --set/);
  expect(() => compactScript([{ kind: "set", spec: "peers=lots@2" }], acts)).toThrow(/--set peers=<number>/);
});
