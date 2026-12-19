import { test, expect } from "bun:test";
import { compile } from "../src/compile";
import { runTests } from "../src/cli";
import { MAX } from "../src/compile";
import { readEvents } from "../src/events";

const root = new URL("../", import.meta.url).pathname;
const src = await Bun.file(root + "examples/asteroids/asteroids.kiln").text();
const N = 128, STEP = 1 / 60; // capacity: the ship, up to ~30 rocks and ~50 bullets

const built = compile(src);
const col = (name: string) => built.memory!.columns.indexOf(name) * MAX;
const life = built.memory!.life!, res = built.memory!.resources!;
const R = (sim: { i32: Int32Array }, name: string) => sim.i32[res[name].at / 4]; // an i32 resource field

function makeRng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}

async function boot(seed: number) {
  const { instance } = await WebAssembly.instantiate(built.bytes!);
  const ex = instance.exports as any, buf = ex.memory.buffer;
  const sim = { ex, u32: new Uint32Array(buf), i32: new Int32Array(buf), f32: new Float32Array(buf), at: built.memory!.input / 4 };
  ex.reset(N, seed);
  return sim;
}
type Sim = Awaited<ReturnType<typeof boot>>;

// Pad record: u32 held bits (thrust), u32 edge bits (fire), f32 turn
function tick(sim: Sim, thrust: boolean, fire: boolean, turn: number) {
  sim.u32[sim.at] = thrust ? 1 : 0; sim.u32[sim.at + 1] = fire ? 1 : 0; sim.f32[sim.at + 2] = turn;
  sim.ex.tick(N, STEP);
  sim.ex.draw(N);
}

// FNV-1a over the world: resources, header, presence masks, free list and every column, over the used slots
function stateHash(sim: Sim) {
  let h = 0x811c9dc5;
  const mix = (v: number) => { h ^= v; h = Math.imul(h, 0x01000193); };
  for (const k of Object.keys(res)) mix(sim.u32[res[k].at / 4]);
  const count = sim.u32[life.count / 4], free = sim.u32[life.free / 4];
  for (let k = 0; k < 4; k++) mix(sim.u32[life.at / 4 + k]);
  for (let i = 0; i < count; i++) mix(sim.u32[life.mask / 4 + i]);
  for (let i = 0; i < free; i++) mix(sim.u32[life.freeList / 4 + i]);
  for (let k = 0; k < built.memory!.columns.length; k++) for (let i = 0; i < count; i++) mix(sim.u32[k * MAX + i]);
  return h >>> 0;
}
const has = (sim: Sim, i: number, comp: string) => (sim.u32[life.mask / 4 + i] & life.bits[comp]) !== 0;

test("asteroids.kiln builds, validates, uses no escape hatch, and its Kiln tests pass", async () => {
  expect(built.errors).toEqual([]);
  expect(built.warnings).toEqual([]); // no T@ / T!
  expect(src).not.toMatch(/\w[@!]\s/);
  expect(WebAssembly.validate(built.bytes!)).toBe(true);
  const mod = new WebAssembly.Module(built.bytes!);
  expect(WebAssembly.Module.exports(mod).map(e => e.name)).toEqual(["memory", "reset", "tick", "draw"]);
  const rs = await runTests(compile(src, { tests: true }));
  expect(rs.length).toBeGreaterThanOrEqual(10);
  expect(rs.filter(r => r.status !== "pass")).toEqual([]);
});

test("reset: only the ship, whose spawn id is in Field.ship; the resources start from their declared values", async () => {
  const sim = await boot(42), SHIP = R(sim, "Field.ship");
  expect(SHIP).toBe(0);
  expect(sim.u32[life.live / 4]).toBe(1);
  expect(has(sim, SHIP, "Ship") && has(sim, SHIP, "Pos")).toBe(true);
  expect([sim.f32[col("Pos.x") + SHIP], sim.f32[col("Pos.y") + SHIP]]).toEqual([160, 90]);
  expect(["Score.points", "Score.deaths", "Field.rocks", "Field.clock"].map(k => R(sim, k))).toEqual([0, 0, 0, 0]);
  // reset again after play: an empty world again, so the same slots
  for (let t = 0; t < 600; t++) tick(sim, true, t % 7 === 0, 0.4);
  const before = stateHash(sim);
  sim.ex.reset(N, 42);
  const fresh = await boot(42);
  expect(stateHash(sim)).toBe(stateHash(fresh));
  expect(stateHash(sim)).not.toBe(before);
});

test("3,600 ticks of seeded random input, twice: identical state hashes", async () => {
  const run = async () => {
    const sim = await boot(42), r = makeRng(7);
    for (let t = 0; t < 3600; t++) tick(sim, r() < 0.5, r() < 0.1, r() * 2 - 1);
    return { hash: stateHash(sim), score: R(sim, "Score.points"), deaths: R(sim, "Score.deaths"), live: sim.u32[life.live / 4] };
  };
  const a = await run(), b = await run();
  expect(a.hash).toBe(b.hash);
  expect(a).toEqual(b);
  expect(a.score).toBeGreaterThan(0);
  // a different seed gives a different game
  const c = await boot(43), d = await boot(42);
  for (let t = 0; t < 600; t++) { tick(c, false, false, 0); tick(d, false, false, 0); }
  expect(stateHash(c)).not.toBe(stateHash(d));
});

test("scripted input: the ship dies, waits RESPAWN ticks, and respawns at the centre", async () => {
  const sim = await boot(42), SHIP = R(sim, "Field.ship");
  const dead = () => sim.u32[col("Ship.tag") + SHIP] === 1;
  let diedAt = -1, respawnedAt = -1;
  for (let t = 0; t < 3600 && respawnedAt < 0; t++) {
    tick(sim, t % 120 < 40, false, 0.3); // thrust in bursts while circling
    if (diedAt < 0 && dead()) diedAt = t;
    if (diedAt >= 0 && !dead()) respawnedAt = t;
  }
  expect(diedAt).toBeGreaterThanOrEqual(0);
  // crash sets Dead 120 and respawn counts it down in the same tick, so 119 more ticks
  expect(respawnedAt - diedAt).toBe(119);
  expect(R(sim, "Score.deaths")).toBe(1);
  expect([sim.f32[col("Pos.x") + SHIP], sim.f32[col("Pos.y") + SHIP]]).toEqual([160, 90]);
});

test("rocks spawn over time, shooting scores and splits, bullets expire", async () => {
  const sim = await boot(42), SHIP = R(sim, "Field.ship");
  const count = (comp: string) => { let k = 0; for (let i = 0; i < sim.u32[life.count / 4]; i++) k += +has(sim, i, comp); return k; };
  for (let t = 0; t < 60; t++) tick(sim, false, false, 0);
  expect(count("Rock")).toBe(0);
  let fired = 0, maxBullets = 0, maxRocks = 0, quiet = 0;
  for (let t = 0; t < 1800; t++) {
    // Field.rocks is the [ live-rock ] count taken during the tick; with no Hit to read and no arrival due,
    // nothing spawns that tick, so it equals the rocks left afterwards
    const still = readEvents(sim.ex.memory, built.memory!.events!, "Hit").count === 0 && (R(sim, "Field.clock") + 1) % 90 !== 0;
    const f = t % 10 === 0; fired += +f; tick(sim, false, f, 0.6);
    maxBullets = Math.max(maxBullets, count("Bullet")); maxRocks = Math.max(maxRocks, count("Rock"));
    if (still) { expect(count("Rock")).toBe(R(sim, "Field.rocks")); quiet++; }
  }
  expect(quiet).toBeGreaterThan(1000);
  expect(maxRocks).toBeGreaterThan(5);
  expect(R(sim, "Score.points")).toBeGreaterThan(0);
  expect(maxBullets).toBe(5); // one every 10 ticks, each lives 50 ticks
  expect(fired).toBe(180);
  expect(sim.u32[life.count / 4]).toBeLessThan(N); // freed slots are reused
  // the draw list: one 24-byte record per entity, glyph code in the last i32, then the END sentinel
  const draw = built.memory!.draw / 4;
  expect([0, 1, 2, 3]).toContain(sim.i32[draw + 5]);
  const drawn = count("Rock") + count("Bullet") + (sim.u32[col("Ship.tag") + SHIP] === 0 ? 1 : 0);
  expect(sim.i32[draw + drawn * 6 + 5]).toBe(-1);
});

test("collisions work across the screen edge: a rock at x=318 kills a ship at x=1", async () => {
  // run until the first rock arrives (tick 90), then park the ship and that rock on either side of the edge
  for (const [ship, rock, dies] of [[[1, 90], [318, 90], true], [[160, 178], [160, 3], true], [[1, 90], [300, 90], false]] as const) {
    const sim = await boot(42), SHIP = R(sim, "Field.ship");
    for (let t = 0; t < 90; t++) tick(sim, false, false, 0);
    const rocks = [...Array(sim.u32[life.count / 4]).keys()].filter(i => has(sim, i, "Rock"));
    expect(rocks.length).toBe(1);
    const k = rocks[0], put = (i: number, [x, y]: readonly number[]) => {
      sim.f32[col("Pos.x") + i] = x; sim.f32[col("Pos.y") + i] = y; sim.f32[col("Vel.x") + i] = 0; sim.f32[col("Vel.y") + i] = 0;
    };
    put(SHIP, ship); put(k, rock); sim.f32[col("Rock.radius") + k] = 8;
    tick(sim, false, false, 0);
    expect(sim.u32[col("Ship.tag") + SHIP] === 1).toBe(dies);
    tick(sim, false, false, 0);   // on-crash counts the death from the Crash event, one tick later
    expect(R(sim, "Score.deaths")).toBe(dies ? 1 : 0);
  }
});
