// Particles (src/fx.ts, runtime/kinds/particles.ts): the fx-list records decode as written, the list holds one
// export call, and bursts never reach the state: asteroids and cubes hash the same with and without them.
import { test, expect } from "bun:test";
import { compile } from "../src/compile";
import { program } from "../src/modules";
import { meta } from "../runtime/meta";
import { Session } from "../runtime/session";
import { readFx, pool, PER_SLOT } from "../runtime/kinds/particles";
import { lightsOf, lightUniform, LIGHT_FLOATS } from "../runtime/lights";
import { scene } from "../runtime/records";

const root = new URL("../", import.meta.url).pathname;
const build = (src: string, dir = root) => {
  const c = compile(src, { dir });
  if (c.errors.length) throw new Error(JSON.stringify(c.errors[0]));
  return { c, m: meta(program(src, dir), c) };
};
const BURST = "record Burst { count:i32 seed:u32 color:u32 speed:f32 life:f32 gravity:f32 size:f32 }";

test("burst records decode field by field, v3 and v2 (planar), one export call at a time", async () => {
  const { c, m } = build(`
component Pos v3
component Spot v2
${BURST}
device Fx { burst ( Pos v3 Burst -- ) }
device Fx2 { burst ( Spot v2 Burst -- ) }
layer Host Fx fx-list Fx2 fx-list ;
system pop ( p:Pos -- ) +Fx  p  0.5 1.5 -2.5 v3  24 7u 0xffaa00ffu 5.0 0.8 9.8 0.25 Burst  Fx.burst ;
system flat ( s:Spot -- ) +Fx2  s  3.0 4.0 v2  1024 0xdeadbeefu 0x11223344u 1.0 2.0 0.0 3.0 Burst  Fx2.burst ;
: tick ( World -- World ) +Fx +Fx2  [ pop ] each  [ flat ] each ;
system far ( p:Pos -- ) +Fx  p.x 100.0 f> [ p  0.0 0.0 0.0 v3  1 0u 0u 1.0 1.0 0.0 1.0 Burst  Fx.burst ] when ;
: quiet ( World -- World ) +Fx  [ far ] each ;
export tick quiet
`);
  expect(c.memory!.fx).toEqual({ at: c.memory!.fx!.at, cap: 4096, record: 64 });
  const s = await Session.open(c.bytes!, m, { entities: 1, init: "none", per_tick: ["tick"] });
  [1, 2, 3, 4, 5].forEach((v, k) => { s.sim.f32[k * s.cap] = v; });   // Pos 1 2 3, Spot 4 5 for entity 0
  s.run();
  const got = readFx(s.sim.memory, m.fx!);
  expect(got).toHaveLength(2);
  expect(got[0]).toEqual({ x: 1, y: 2, z: 3, vx: 0.5, vy: 1.5, vz: -2.5, count: 24, seed: 7, color: 0xffaa00ff, speed: 5, life: Math.fround(0.8), gravity: Math.fround(9.8), size: 0.25, planar: false });
  expect(got[1]).toEqual({ x: 4, y: 5, z: 0, vx: 3, vy: 4, vz: 0, count: 1024, seed: 0xdeadbeef, color: 0x11223344, speed: 1, life: 2, gravity: 0, size: 3, planar: true });
  s.run(); expect(readFx(s.sim.memory, m.fx!)).toHaveLength(2);   // emptied at the start of the call, not appended
  // the pool: bursts born at a tick, cut into 32-particle slots, gone after their life
  const p = pool();
  p.feed(s);
  s.call("quiet"); expect(readFx(s.sim.memory, m.fx!)).toHaveLength(0);
  p.frame(s.tick + 0.5);
  expect([p.particles, p.slots]).toEqual([24 + 1024, 1 + 1024 / PER_SLOT]);
  expect(p.data[3]).toBeCloseTo(0.5 / 60);                          // age of the first slot: alpha of a tick
  p.frame(s.tick + 60); expect(p.particles).toBe(1024);             // 1 s on: the 0.8 s burst is gone
  p.frame(s.tick + 200); expect(p.particles).toBe(0);
});

test("fx-list port shapes: K100 with the shape to use", () => {
  const bad = compile(`component Pos v3\n${BURST}\ndevice Fx { burst ( Pos Burst -- ) }\nlayer Host Fx fx-list ;\n`);
  expect((bad.errors[0] as any).error).toMatch(/^K100/);
  expect((bad.errors[0] as any).fix).toContain("( Pos Vel Burst -- )");
  const name = compile(`component Pos v3\n${BURST}\ndevice Fx { spark ( Pos v3 Burst -- ) }\nlayer Host Fx fx-list ;\n`);
  expect((name.errors[0] as any).fix).toContain("knows one port, burst");
});

// the same game with every burst dropped on the floor: Fx.burst becomes drop drop drop
const strip = (src: string) => src.replace(/Fx\.burst/g, "drop drop drop").replace(/ \+Fx\b/g, "").replace(/\s+Fx\s+fx-list/g, "");
const rng = (seed: number) => { let s = seed >>> 0 || 1; return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; }; };

test("asteroids: same state hash with and without its bursts (Hit, Crash, thrust), and bursts were written", async () => {
  const src = await Bun.file(root + "examples/asteroids/asteroids.kiln").text(), dir = root + "examples/asteroids/";
  const run = async (s: string, feed: boolean) => {
    const { c, m } = build(s, dir), p = pool(), r = rng(7);
    const ses = await Session.open(c.bytes!, m, { entities: 128, seed: 42, init: "reset", per_tick: ["tick"] });
    const counts = new Map<number, number>();
    for (let t = 0; t < 3600; t++) {
      ses.step({ thrust: r() < 0.5, fire: r() < 0.1, turn: r() * 2 - 1 });
      if (feed && m.fx) for (const b of readFx(ses.sim.memory, m.fx)) counts.set(b.count, (counts.get(b.count) ?? 0) + 1);
      if (feed) { p.feed(ses); p.frame(ses.tick); }
    }
    return { hash: ses.hash(), counts, fx: !!m.fx };
  };
  const a = await run(src, true), b = await run(strip(src), false);
  expect(a.fx).toBe(true); expect(b.fx).toBe(false);
  expect(a.hash).toBe(b.hash);
  // 40-particle rock hits, 90-particle crashes, 4-particle thrust puffs
  expect(a.counts.get(40)).toBeGreaterThan(20); expect(a.counts.get(90)).toBeGreaterThan(2); expect(a.counts.get(4)).toBeGreaterThan(500);
  console.log(JSON.stringify({ asteroids: { hash: a.hash.toString(16), bursts: Object.fromEntries(a.counts) } }));
});

test("cubes: same column hash with and without the Burst sparks", async () => {
  const src = await Bun.file(root + "examples/cubes.kiln").text(), dir = root + "examples/";
  const run = async (s: string) => {
    const { c, m } = build(s, dir), r = rng(77);
    const ses = await Session.open(c.bytes!, m, { entities: 500, seed: 3, init: "cubes", per_tick: ["steer", "tick"] });
    let bursts = 0;
    for (let t = 0; t < 600; t++) { ses.step({ brake: r() < 0.2, burst: r() < 0.02, wind: r() * 2 - 1, drift: r() * 2 - 1 }); if (m.fx) bursts += readFx(ses.sim.memory, m.fx).length; }
    return { hash: ses.columnsHash(), bursts };
  };
  const a = await run(src), b = await run(strip(src));
  expect(a.hash).toBe(b.hash);
  expect(a.bursts).toBeGreaterThan(500 * 5);
});

test("light records: the 8 nearest the eye, colour times intensity, blended by alpha; no lights is the old flat ambient", async () => {
  const { c, m } = build(`
component Pos v3 interpolated
device Screen { light ( Pos u32 f32 -- ) }
layer Host  Screen draw-list ;
system move ( p:Pos -- Pos )  p.x 1.0 f+  p.y p.z Pos ;
system glow ( p:Pos -- ) +Screen  p 0xff800080u 4.0 Screen.light ;
: tick ( World -- World )  [ move ] each ;
: draw ( World -- World ) +Screen  [ glow ] each ;
export tick draw
`);
  const s = await Session.open(c.bytes!, m, { entities: 10, init: "none", per_tick: ["tick"] });
  for (let i = 0; i < 10; i++) s.sim.f32[i] = i * 10;                    // Pos.x 0, 10, ... 90
  s.run(); s.call("draw");                                               // x now 1, 11, ... 91; prev 0, 10, ...
  const sc = scene(s.sim as any, m as any, { alpha: 0.5, end: m.draw + 10 * m.records![0].bytes }), L = lightsOf(s.sim, sc, m.records!, "Screen.light", [95, 0, 0]);
  expect(L.count).toBe(8);
  const k = 128 / 255 * 2;                                              // alpha 0x80: intensity ~1
  expect(Array.from(L.data.subarray(0, 8))).toEqual([90.5, 0, 0, 4, k, 128 / 255 * k, 0, 0].map(Math.fround));   // the nearest: x 90 -> 91 at alpha 0.5
  expect(Array.from(L.data.subarray(56, 60))).toEqual([20.5, 0, 0, 4]);   // the 8th nearest; 0.5 and 10.5 are dropped
  const u = new Float32Array(LIGHT_FLOATS);
  lightUniform({}, u, 0);
  expect(Array.from(u.subarray(0, 8))).toEqual([0.38, 0.38, 0.38, 0, 0.38, 0.38, 0.38, 0.62].map(Math.fround));
});

test("frustum culling: spheres in front pass, behind or beside the camera fail, a margin keeps one straddling an edge", async () => {
  const { frustum, inside } = await import("../runtime/cull");
  const { viewProj } = await import("../runtime/render");
  for (const z01 of [false, true]) {
    const P = frustum(viewProj({ eye: [0, 0, 10], at: [0, 0, 0], fovy: Math.PI / 2, near: 0.1, far: 100 }, 1, z01), z01);
    expect(inside(P, 0, 0, 0, 0.1)).toBe(true);                 // straight ahead
    expect(inside(P, 0, 0, 20, 0.1)).toBe(false);               // behind the eye
    expect(inside(P, 30, 0, 0, 1)).toBe(false);                 // 90° fov: x 30 at distance 10 is far outside
    expect(inside(P, 11, 0, 0, 0.5)).toBe(false);              // 1 past the edge at 45°: 0.71 away
    expect(inside(P, 11, 0, 0, 2)).toBe(true);                  // the edge is x = 10 here: radius 2 reaches in
    expect(inside(P, 0, 0, -200, 1)).toBe(false);               // past far
  }
});

test("compact: the records in view copied out; a long list wholly in view is drawn as it is (-1)", async () => {
  const { cullerOf, compact } = await import("../runtime/cull");
  const keep = cullerOf({ camera: { eye: [0, 0, 10], at: [0, 0, 0], fovy: Math.PI / 2, near: 0.1, far: 100 }, width: 1, height: 1 })!;
  const f32 = new Float32Array([0, 0, 0, 7, 0, 0, 30, 8, 1, 1, 0, 9]), out = { buf: new Float32Array(0) };   // stride 4: x y z tag
  expect(compact(f32, 0, 3, 4, keep, () => 0.5, out)).toBe(2);
  expect(Array.from(out.buf.subarray(0, 8))).toEqual([0, 0, 0, 7, 1, 1, 0, 9]);
  const long = new Float32Array(5000 * 4);                                     // all at the origin: in view
  expect(compact(long, 0, 5000, 4, keep, () => 0.5, out)).toBe(-1);
  long[4999 * 4] = 500;                                                        // one far off: the probe may miss it (drawn anyway)
  long[64 * 4] = 500;                                                          // a probed one: the full pass runs
  expect(compact(long, 0, 5000, 4, keep, () => 0.5, out)).toBe(4998);
});

test("spot records: recognised by shape, direction normalised, cones as cosines, the 4 nearest; specular and spots in the uniform", async () => {
  const { c, m } = build(`
component Pos v3
device Screen { spot ( Pos v3 u32 f32 f32 -- ) }
layer Host  Screen draw-list ;
system beam ( p:Pos -- ) +Screen  p  0.0 -2.0 0.0 v3  0xff000080u 9.0 30.0 Screen.spot ;
: draw ( World -- World ) +Screen  [ beam ] each ;
export draw
`);
  const s = await Session.open(c.bytes!, m, { entities: 6, init: "none", per_tick: [] });
  for (let i = 0; i < 6; i++) s.sim.f32[i] = i;                          // Pos.x 0..5
  s.call("draw");
  const sc = scene(s.sim as any, m as any, { end: m.draw + 6 * m.records![0].bytes }), L = lightsOf(s.sim, sc, m.records!, "Screen.spot", [5, 0, 0]);
  expect([L.spot, L.count]).toEqual([true, 4]);
  const k = 128 / 255 * 2;
  expect(Array.from(L.data.subarray(0, 12))).toEqual([5, 0, 0, 9, k, 0, 0, Math.cos(Math.PI / 6), 0, -1, 0, Math.cos(Math.PI / 6 * 0.8)].map(Math.fround));
  const u = new Float32Array(LIGHT_FLOATS);
  lightUniform({ spots: L, specular: { strength: 0.25, shininess: 16 } }, u, 0);
  expect(Array.from(u.subarray(92, 96))).toEqual([0.25, 16, 4, 0]);
  expect(Array.from(u.subarray(96, 99))).toEqual([5, 0, 0]);
  lightUniform({}, u, 0);
  expect(u[92]).toBe(0);                                                  // no specular unless asked: the old pixels
});
