// walk.kiln: the Kiln tests pass, a seeded walk is deterministic, and every saved bug in
// examples/walk/bugs/ reproduces exactly: its input replayed from reset reaches the saved state hash at the
// bug tick, its save string restores to that same hash, and the bug condition holds there and not a tick earlier.
import { test, expect } from "bun:test";
import { readdirSync } from "node:fs";
import { compile } from "../src/compile";
import { runTests } from "../src/cli";
import { restore, hash, load } from "../src/host";
import { Walk, BUGS, BYTES, N, HALF, R, expand, overlap, buildBytes, type Rec } from "../examples/walk/hunt";

const root = new URL("../", import.meta.url).pathname;
const hex = (h: number) => h.toString(16).padStart(8, "0");

test("walk.kiln builds, exports reset tick draw, and its Kiln tests pass", async () => {
  const src = await Bun.file(root + "examples/walk/walk.kiln").text();
  const c = compile(src, { dir: root + "examples/walk", tests: true });
  expect(c.errors).toEqual([]);
  expect(WebAssembly.Module.exports(new WebAssembly.Module(BYTES)).map(e => e.name)).toEqual(["memory", "reset", "tick", "draw"]);
  const rs = await runTests(c);
  expect(rs.length).toBeGreaterThanOrEqual(25);
  expect(rs.filter(r => r.status !== "pass")).toEqual([]);
});

test("reset places a few hundred obstacles, none near the spawn, the same for the same seed", async () => {
  const a = await Walk.create(5), b = await Walk.create(5), c = await Walk.create(6);
  expect(a.obs.length).toBeGreaterThan(300);
  expect(a.obs.every(o => Math.hypot(o.x, o.z) > 4)).toBe(true);
  expect(a.hash()).toBe(b.hash());
  expect(a.hash()).not.toBe(c.hash());
});

test("1,200 ticks of the same seeded input, twice: identical hashes, the walker stays in bounds", async () => {
  const run = async () => {
    const w = await Walk.create(11);
    let s = 7;
    const r = () => ((s = (Math.imul(s, 1103515245) + 12345) >>> 0) / 2 ** 32);
    let rec: Rec = [0, 0, 0, 0, 0];
    for (let t = 0; t < 1200; t++) {
      if (t % 40 === 0) rec = [r() * 2 - 1, r() * 2 - 1, r() * 0.4 - 0.2, 0, r() < 0.5 ? 1 : 0];
      w.step(rec);
      expect(Math.abs(w.x) <= HALF - R + 1e-4 && Math.abs(w.z) <= HALF - R + 1e-4).toBe(true);
    }
    return w.hash();
  };
  expect(await run()).toBe(await run());
});

const bugs = readdirSync(BUGS).filter(f => f.endsWith(".json"));
test("there are saved bugs", () => expect(bugs.length).toBeGreaterThan(0));

for (const file of bugs) {
  test(`bug ${file}: replay from reset reaches the saved hash, the save restores it, and the bug holds`, async () => {
    const b = await Bun.file(BUGS + file).json();
    const recs = expand(b.inputs);
    expect(recs.length).toBe(b.tick);
    expect(b.build).toBeTruthy();                      // every bug is pinned to the build it was found on
    const frozen = buildBytes(b.build);
    const w = await Walk.create(b.seed, frozen);
    const o = b.condition.obstacle, depth = () => overlap(o, w.x, w.z).depth;
    for (const r of recs.slice(0, -1)) w.step(r);
    const before = depth();
    w.step(recs.at(-1)!);
    expect(w.t).toBe(b.tick);
    expect(hex(w.hash())).toBe(b.hash);

    // the obstacle in the file is the one in the world (same seed, same slot)
    expect(w.obs.find(x => x.id === o.id)).toEqual(o);
    // the condition: inside the obstacle by more than the bucket's threshold, first at this tick
    expect(depth()).toBeGreaterThan(b.condition.threshold);
    expect(before).toBeLessThanOrEqual(b.condition.threshold);
    expect(Math.abs(depth() - b.condition.depth)).toBeLessThan(1e-4);
    if (b.name === "edge-clip") expect(Math.max(Math.abs(w.x), Math.abs(w.z))).toBeCloseTo(HALF - R, 4);
    if (b.name === "squeeze") expect(w.obs.filter(x => x.id !== o.id && overlap(x, w.x, w.z).depth > -0.01).length).toBeGreaterThan(0);
    console.log(`${b.name}: seed ${b.seed}, ${b.tick} ticks (${b.inputs.length} input runs), hash ${b.hash}, inside ${o.kind} ${o.id} by ${depth().toFixed(3)} m (${before.toFixed(3)} m a tick earlier)`);

    // the save string restores the exact state into a fresh instance
    const fresh = await load(frozen);
    restore(fresh, b.save);
    expect(hex(hash(fresh))).toBe(b.hash);
    expect(new Float32Array(fresh.memory.buffer)[0]).toBe(w.x);   // Pos.x of slot 0, the walker
  });
}

// Once walk.kiln is fixed (a different module than the frozen one), the same input must no longer reach the bug.
// While the current game is still the frozen build, this is the same run as above, so it only checks they agree.
for (const file of bugs) {
  test(`bug ${file}: on the current build`, async () => {
    const b = await Bun.file(BUGS + file).json();
    const same = Buffer.compare(Buffer.from(buildBytes(b.build)), Buffer.from(BYTES)) === 0;
    const w = await Walk.create(b.seed);
    for (const r of expand(b.inputs)) w.step(r);
    const depth = overlap(b.condition.obstacle, w.x, w.z).depth;
    if (same) expect(hex(w.hash())).toBe(b.hash);                  // still the broken game: the bug is still there
    else expect(depth).toBeLessThanOrEqual(b.condition.threshold);   // fixed: the walker is no longer inside
    console.log(`${b.name}: current build ${same ? "is the frozen " + b.build : "differs from " + b.build}; depth ${depth.toFixed(3)} m`);
  });
}
