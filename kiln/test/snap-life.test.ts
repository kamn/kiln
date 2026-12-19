import { test, expect } from "bun:test";
import { compile } from "../src/compile";
import { load, snapshot, restore, hash } from "../src/host";

// Rollback on a game that spawns and despawns (asteroids: bullets, splitting rocks, respawns).
// The lifecycle region (alive masks, free list) must be part of the snapshot, or a restored
// world reuses the wrong slots and the re-simulated hashes drift.
test("rollback with entity lifecycle: save, step k, restore, re-step gives the same hashes", async () => {
  const path = new URL("../examples/asteroids/asteroids.kiln", import.meta.url).pathname;
  const c = compile(await Bun.file(path).text());
  expect(c.errors).toEqual([]);
  expect(c.memory!.snapshot.life).toBeDefined();
  const sim = await load(c.bytes!);
  const ex = sim.exports, N = 128, dt = 1 / 60, input = c.memory!.input;
  ex.reset(N, 42);

  let s = 7;
  const rnd = () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
  const records = Array.from({ length: 400 }, () => {     // held bits (thrust/turn/fire...), edges, axis
    const r = new Uint8Array(16), v = new DataView(r.buffer);
    v.setUint32(0, Math.floor(rnd() * 16), true); v.setUint32(4, rnd() < 0.2 ? 0xff : 0, true); v.setFloat32(8, rnd() * 2 - 1, true);
    return r;
  });
  const step = (t: number) => { new Uint8Array(sim.memory.buffer).set(records[t], input); ex.tick(N, dt); };

  for (let t = 0; t + 8 < records.length; t++) {
    const k = 1 + (t % 8), saved = snapshot(sim), seen: number[] = [];
    for (let j = 0; j < k; j++) { step(t + j); seen.push(hash(sim)); }
    restore(sim, saved);
    for (let j = 0; j < k; j++) { step(t + j); expect(hash(sim)).toBe(seen[j]); }
    restore(sim, saved);
    step(t);                                               // advance one real tick
  }
});
