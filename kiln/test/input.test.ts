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
