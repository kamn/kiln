import { test, expect } from "bun:test";
import { open, reload } from "../src/reload";
import { hash } from "../src/host";

// Hot reload of a game with an entity lifecycle (asteroids): alive masks and the free list must survive,
// and component bits must follow components by name when the component list changes.
const path = new URL("../examples/asteroids/asteroids.kiln", import.meta.url).pathname;
const N = 128, dt = 1 / 60;
const play = (s: any, ticks: number) => { for (let t = 0; t < ticks; t++) s.sim.exports.tick(N, dt); };
const alive = (s: any) => {
  const L = s.build.compiled.memory.life, v = new DataView(s.sim.memory.buffer);
  let k = 0; for (let i = 0; i < N; i++) k += v.getUint32(L.mask + i * 4, true) & 1;
  return k;
};

test("reloading identical source keeps every entity and the hash stream", async () => {
  const src = await Bun.file(path).text();
  const a = await open(src), b = await open(src);
  for (const s of [a, b]) { s.sim.exports.reset(N, 42); play(s, 300); }
  const before = alive(a);
  expect(before).toBeGreaterThan(1);
  const r = await reload(a, src);
  expect(r.ok).toBe(true);
  expect(alive(a)).toBe(before);
  expect(hash(a.sim)).toBe(hash(b.sim));
  play(a, 300); play(b, 300);
  expect(hash(a.sim)).toBe(hash(b.sim));
});

test("adding a component before the others keeps entities alive with their components remapped", async () => {
  const src = await Bun.file(path).text();
  const s = await open(src);
  s.sim.exports.reset(N, 42); play(s, 300);
  const before = alive(s);
  const masks = (x: any) => { const L = x.build.compiled.memory.life, v = new DataView(x.sim.memory.buffer);
    return Array.from({ length: N }, (_, i) => v.getUint32(L.mask + i * 4, true)); };
  const old = masks(s);
  // a new first component shifts every component bit by one; entities must keep what they had
  const r: any = await reload(s, src.replace(/^component /m, "component Unused f32\ncomponent "));
  expect(r.ok).toBe(true);
  expect(r.report.added).toContain("Unused");
  expect(alive(s)).toBe(before);
  expect(masks(s)).toEqual(old.map(m => ((m & 1) | ((m >>> 1) << 2)) >>> 0));   // alive bit stays, component k -> k+1
  play(s, 600);                                  // systems still find the ship and rocks: the game keeps scoring
  expect(alive(s)).toBeGreaterThan(1);
});
