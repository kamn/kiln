// Shared by test/physics2.test.ts: open a Kiln program linked to Box3D in a Session, and check a scenario's
// determinism and rollback.
import { expect } from "bun:test";
import { compile } from "../src/compile";
import { snapshot, restore, hash, BOX3D } from "../src/host";
import { program } from "../src/modules";
import { meta } from "../runtime/meta";
import { Session, type Rec } from "../runtime/session";

export type { Rec };
export const root = new URL("../", import.meta.url).pathname, dir = root + "examples/physics/";
export const src = await Bun.file(dir + "playground.kiln").text();

const box3d = new Uint8Array(await Bun.file(BOX3D).arrayBuffer());

// a linked playground (or another source) in a Session: reset has run; f/i read a column entry; ticks(k, input)
// runs k ticks, input(t) giving each tick's record (actions by name, unlisted ones off)
export async function open(text = src) {
  const c = compile(text, { dir });
  if (c.errors.length) throw new Error(JSON.stringify(c.errors[0]));
  const L = c.memory!.snapshot, s = await Session.open(c.bytes!, meta(program(text, dir), c), { entities: L.max, per_tick: ["tick"] }, { box3d });
  const sim = s.sim, cols = Object.fromEntries(L.columns.map((x, k) => [x, k]));
  const at = (name: string, i: number) => cols[name] * L.max + i;
  return {
    s, sim, c, L, P: sim.physics!.exports,
    f: (name: string, i: number) => sim.f32[at(name, i)],
    i: (name: string, i: number) => sim.i32[at(name, i)],
    alive: (i: number) => (sim.i32[(L.life![0] + 16) / 4 + i] & 1) === 1,
    call: (name: string) => s.call(name),
    ticks(k: number, input?: (t: number) => Rec) { for (let t = 0; t < k; t++) s.step(input?.(s.tick) ?? {}); },
  };
}
export type World = Awaited<ReturnType<typeof open>>;

// determinism and rollback for a scenario: run(w, from, to) drives ticks [from, to)
export async function replays(run: (w: World, from: number, to: number) => void, text = src, ticks = 240) {
  const go = async (k: number) => { const w = await open(text); run(w, 0, k); return w; };
  const a = await go(ticks), b = await go(ticks);
  expect(hash(b.sim)).toBe(hash(a.sim));                    // two fresh module pairs agree
  expect(hash((await go(ticks - 1)).sim)).not.toBe(hash(a.sim)); // and the hash sees one tick
  const w = await go(ticks / 2), snap = snapshot(w.sim);
  run(w, ticks / 2, ticks);
  expect(hash(w.sim)).toBe(hash(a.sim));
  restore(w.sim, snap); w.s.tick = ticks / 2;              // roll back and re-simulate
  run(w, ticks / 2, ticks);
  expect(hash(w.sim)).toBe(hash(a.sim));
  const fresh = await open(text);                           // and into a fresh module pair
  restore(fresh.sim, snap); fresh.s.tick = ticks / 2;
  run(fresh, ticks / 2, ticks);
  expect(hash(fresh.sim)).toBe(hash(a.sim));
  return a;
}

