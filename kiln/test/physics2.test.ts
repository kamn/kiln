// Box3D beyond boxes (examples/physics/playground.kiln and small programs): shapes, body removal with id and
// slot reuse, raycasts and overlaps, joints, the character mover. Each feature: determinism (two fresh runs,
// same hash) and rollback (snapshot, run on, restore, run again: same hash).
import { test, expect } from "bun:test";
import { compile } from "../src/compile";
import { runTests } from "../src/cli";
import { open, replays, src, dir, root, type World, type Rec } from "./physics-harness";

// the playground's bodies after reset: 108 in the pile, 8 chain links, the door, 6 static course pieces, the plate,
// the lift, its crate, the gate, the turnstile, the bungee ball, the walker's capsule,
// the half-pipe mesh and three hull rocks; UNBODIED: entities without a body (none) less bodies without one (the pipe)
const BODIES = 134, UNBODIED = -1;

test("playground: builds, links with the extended ports, Kiln tests pass", async () => {
  const c = compile(src, { dir });
  expect(c.errors).toEqual([]);
  const rs = await runTests(compile(src, { tests: true, dir }));
  expect(rs.every(r => r.status === "pass")).toBe(true);
  const w = await open();
  expect(w.sim.physics).toBeDefined();
});

test("shapes: boxes, spheres and capsules come to rest at their analytic heights", async () => {
  const w = await open();
  w.ticks(400);
  const rest = { 0: [0.4], 1: [0.45], 2: [0.3, 0.65] } as Record<number, number[]>;   // half extent; radius; lying (r) or standing (h + r)
  let onGround = 0;
  for (let e = 0; e < 108; e++) {
    const y = w.f("Pos.y", e), k = w.i("Shape.kind", e);   // the pile: entities 0..107
    expect(y).toBeGreaterThan(Math.min(...rest[k]) - 0.01);                 // nothing sinks into the ground
    if (rest[k].some(r => Math.abs(y - r) < 0.01)) onGround++;
  }
  expect(onGround).toBeGreaterThan(60);
  expect(w.sim.physics!.exports.kiln_bodies()).toBe(BODIES);
});

test("shapes: determinism and rollback", async () => {
  await replays((w, a, b) => w.ticks(b - a));
});

// pop at tick 100 (every sphere despawns), drop at 130 and 160 (6 new shapes each, into freed slots and ids)
const popDrop = (t: number): Rec => ({ pop: t === 100, drop: t === 130 || t === 160 });

test("removal: a despawned entity's body is destroyed by the next step; slots and ids are reused", async () => {
  const w = await open();
  w.ticks(100, popDrop);
  const spheres = Array.from({ length: 108 }, (_, e) => e).filter(e => w.i("Shape.kind", e) === 1);
  const sphereIds = spheres.map(e => w.i("Body", e));
  expect(spheres.length).toBe(36);
  expect(w.P.kiln_live()).toBe(BODIES);
  w.ticks(1, popDrop);                                   // tick 100: pop; the despawns apply at its end
  expect(spheres.every(e => !w.alive(e))).toBe(true);
  expect(w.P.kiln_live()).toBe(BODIES);                  // bodies still there: no step since
  w.ticks(1, popDrop);
  expect(w.P.kiln_live()).toBe(BODIES - 36);                      // tick 101's step destroyed them first
  w.ticks(30, popDrop);                                  // tick 130: drop 6
  expect(w.P.kiln_live()).toBe(BODIES - 30);
  expect(w.P.kiln_bodies()).toBe(BODIES);                   // no new ids: the freed ones were reused
  const fresh = spheres.filter(e => w.alive(e));
  expect(fresh.length).toBe(6);                          // the new entities sit in freed sphere slots
  expect(Array.from({ length: 256 }, (_, e) => e).filter(e => w.alive(e)).length).toBe(BODIES - 30 + UNBODIED);
  for (const e of fresh) expect(sphereIds).toContain(w.i("Body", e));
  w.ticks(200, popDrop);
  for (const e of fresh) expect(w.f("Pos.y", e)).toBeLessThan(4);   // they fell onto the pile: their poses sync
  expect(spheres.filter(e => !w.alive(e)).length).toBe(36 - 12);   // the second drop took 6 more freed slots
  expect(w.P.kiln_live()).toBe(BODIES - 24);
});

test("removal: Physics.remove destroys at once; remove of a removed or unknown id is ignored", async () => {
  const w = await open();
  w.ticks(10);
  const id = w.i("Body", 0);
  w.P.remove(id); w.P.remove(id); w.P.remove(0); w.P.remove(99999);
  expect(w.P.kiln_live()).toBe(BODIES - 1);
  w.ticks(1);                                           // entity 0 still lives, with no body: its pose stays
  const y = w.f("Pos.y", 0);
  w.ticks(5);
  expect(w.f("Pos.y", 0)).toBe(y);
});

test("removal: determinism and rollback across despawn, removal and reuse", async () => {
  await replays((w, a, b) => { w.s.tick = a; w.ticks(b - a, popDrop); }, src, 240);
});

test("removal: reset inside one instance (Physics.clear) gives the same columns as a fresh instance", async () => {
  const a = await open(), b = await open();
  b.ticks(150, popDrop);
  b.call("reset");                                      // clear destroys every body; the pile is rebuilt
  a.ticks(200); b.ticks(200);
  const cols = (w: World) => Array.from({ length: 108 }, (_, e) => [w.f("Pos.x", e), w.f("Pos.y", e), w.f("Pos.z", e)]);
  expect(cols(b)).toEqual(cols(a));
});

// a small world for analytic queries: two static boxes in the same place (a tie), a sphere at x = 6
const QUERY = `
const MAX-ENTITIES 8
component Pos  v3
component Rot  { angle:f32 axis:v3 }
component Body i32
device Physics {
  fixed-box ( Pos v3 f32 v3 -- i32 )  sphere ( Pos f32 f32 -- i32 )  ground ( f32 -- )  step ( -- )  sync ( i32 -- )
  ray ( v3 v3 -- bool Entity v3 v3 f32 )  overlap-sphere ( v3 f32 -- i32 Entity )  overlap-box ( v3 v3 -- i32 Entity )
}
extern handler box3d for Physics
device Cmd { spawn ( Pos Rot Body -- Entity )  despawn ( Entity -- ) }
device Aim { from ( -- f32 )  to ( -- f32 ) }
layer Host  Physics box3d  Cmd world  Aim arg ;
resource Seen { hit:bool e:Entity x:f32 y:f32 z:f32 nx:f32 ny:f32 nz:f32 f:f32 count:i32 first:Entity }
: still ( -- Rot )  0.0  0.0 1.0 0.0 v3  Rot ;
: wall ( p:Pos -- Body ) +Physics  p 1.0 1.0 1.0 v3 0.0 0.0 1.0 0.0 v3 Physics.fixed-box Body ;
: reset ( World -- World ) +Physics +Cmd
  drop empty-world
  0.0 1.0 0.0 Pos :> a
  a wall :> b1  a wall :> b2
  a still b2 Cmd.spawn drop   a still b1 Cmd.spawn drop        # slot 0 holds the second body made
  6.0 3.0 0.0 Pos :> c  c still  c 0.5 1.0 Physics.sphere Body  Cmd.spawn drop ;
: tick ( World -- World ) +Physics  0.0 Physics.ground  Physics.step  MAX-ENTITIES Physics.sync ;
: keep ( h:bool e:Entity p:v3 n:v3 f:f32 -- ) +Seen
  h Seen.set-hit  e Seen.set-e  p.x Seen.set-x  p.y Seen.set-y  p.z Seen.set-z
  n.x Seen.set-nx  n.y Seen.set-ny  n.z Seen.set-nz  f Seen.set-f ;
# rays along x at height 1 (from x = Aim.from to Aim.to), and straight down at x = Aim.from
: across ( World -- World ) +Physics +Seen +Aim  Aim.from 1.0 0.0 v3  Aim.to 1.0 0.0 v3  Physics.ray keep ;
: down   ( World -- World ) +Physics +Seen +Aim  Aim.from 5.0 0.0 v3  Aim.from -5.0 0.0 v3  Physics.ray keep ;
: near   ( World -- World ) +Physics +Seen +Aim  Aim.from 1.0 0.0 v3  Aim.to  Physics.overlap-sphere Seen.set-first Seen.set-count ;
: inbox  ( World -- World ) +Physics +Seen +Aim  Aim.from 0.5 0.0 v3  Aim.to dup dup v3  Physics.overlap-box Seen.set-first Seen.set-count ;
export reset tick across down near inbox
`;

test("raycasts and overlaps: analytic hits on boxes, a sphere and the ground; ties go to the lowest body id", async () => {
  const w = await open(QUERY);
  w.ticks(120);                                          // the sphere falls onto the ground and rests at y = 0.5
  const R = w.c.memory!.resources!, seen = (k: string) => R[`Seen.${k}`].type === "f32" ? w.sim.f32[R[`Seen.${k}`].at / 4] : w.sim.i32[R[`Seen.${k}`].at / 4];
  const q = (word: string, from: number, to: number) => {
    w.s.args = { "Aim.from": from, "Aim.to": to }; w.call(word);
    return Object.fromEntries(["hit", "e", "x", "y", "z", "nx", "ny", "nz", "f", "count", "first"].map(k => [k, seen(k)]));
  };
  const like = (got: Record<string, number>, want: Record<string, number>) => { for (const k in want) expect([k, got[k]]).toEqual([k, expect.closeTo(want[k], 5)]); };
  const sy = w.f("Pos.y", 2);
  expect(sy).toBeCloseTo(0.5, 3);
  // along +x at y = 1 into the two coincident boxes: the face at x = -1, 9/20 of the way; entity 1 owns body 1
  like(q("across", -10, 10), { hit: 1, e: 1, x: -1, y: 1, z: 0, nx: -1, ny: 0, nz: 0, f: 0.45 });
  // from the other side: the face at x = 1
  like(q("across", 4, -6), { hit: 1, e: 1, x: 1, nx: 1, f: 0.3 });
  // straight down onto the sphere: its top at y = sy + 0.5, normal up
  const s = q("down", 6, 0);
  like(s, { hit: 1, e: 2, nx: 0, nz: 0 });
  expect(s.y).toBeCloseTo(sy + 0.5, 4); expect(s.ny).toBeCloseTo(1, 5); expect(s.f).toBeCloseTo((5 - sy - 0.5) / 10, 5);
  // onto the ground slab (no entity): y = 0, half way
  like(q("down", 20, 0), { hit: 1, e: -1, y: 0, ny: 1, f: 0.5 });
  // a miss: hit false, entity -1, fraction 1
  like(q("across", 30, 40), { hit: 0, e: -1, f: 1 });
  // overlaps: a small sphere inside both boxes (count 2, lowest entity 0), around the sphere, and empty space
  like(q("near", 0, 0.1), { count: 2, first: 0 });
  like(q("inbox", 6, 0.2), { count: 1, first: 2 });
  like(q("near", 15, 1), { count: 0, first: -1 });
  like(q("inbox", 3, 2.6), { count: 3, first: 0 });   // x 0.4 .. 5.6 reaches both boxes and the sphere (5.5 .. 6.5)
  like(q("inbox", 3, 2.2), { count: 2, first: 0 });   // x 0.8 .. 5.2: the boxes only
});

test("raycasts: the laser and zap in the playground replay identically, with rollback", async () => {
  const zap = (t: number): Rec => ({ zap: t % 40 === 39 });
  const a = await replays((w, from, to) => { w.s.tick = from; w.ticks(to - from, zap); }, src, 240);
  expect(a.P.kiln_live()).toBeLessThan(BODIES);             // zapped bodies are gone
});

test("joints: the chain keeps its links 0.5 m apart and the door turns about its hinge, within 2 cm", async () => {
  const w = await open();
  const links = Array.from({ length: 8 }, (_, k) => 108 + k), door = 116, anchor = [8, 7, -6], hinge = [-8.8, 1.25, 6];
  const p = (e: number) => [w.f("Pos.x", e), w.f("Pos.y", e), w.f("Pos.z", e)];
  const d = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  let worst = 0, lowest = 7, turned = 0;
  for (let t = 0; t < 300; t++) {
    w.ticks(1);
    worst = Math.max(worst, Math.abs(d(anchor, p(links[0])) - 0.5));
    for (let k = 1; k < 8; k++) worst = Math.max(worst, Math.abs(d(p(links[k - 1]), p(links[k])) - 0.5));
    lowest = Math.min(lowest, p(links[7])[1]);
    // the door's centre stays 0.8 m from the hinge line, at its height
    const c = p(door);
    worst = Math.max(worst, Math.abs(Math.hypot(c[0] - hinge[0], c[2] - hinge[2]) - 0.8), Math.abs(c[1] - 1.25));
    turned = Math.max(turned, Math.abs(w.f("Rot.angle", door)));
  }
  expect(worst).toBeLessThan(0.02);                      // measured 1.1 cm: soft joints stretch a little as the chain swings through
  expect(lowest).toBeLessThan(7 - 3);                    // the chain swung down (4 m long)
  expect(turned).toBeGreaterThan(1);                     // the door swung more than a radian
});

test("joints: determinism and rollback, and a removed link takes its joints with it", async () => {
  await replays((w, a, b) => { w.s.tick = a; w.ticks(b - a); });
  const w = await open();
  w.ticks(60);
  w.P.remove(w.i("Body", 111));                         // cut the chain at link 3: links 4..7 fall free
  w.ticks(200);
  expect(w.f("Pos.y", 115)).toBeLessThan(1);             // the cut end lies on the ground
  expect(w.f("Pos.y", 109)).toBeGreaterThan(5);          // the held end still hangs from the anchor
});

// ---- the character mover, driven straight through Box3D's exports on a flat ground, far from QUERY's bodies ----
async function course() {
  const w = await open(QUERY);
  w.ticks(1);                                            // the ground exists
  const P = w.P, wall = (x: number, y: number, z: number, hx: number, hy: number, hz: number, angle = 0, ax = 0, ay = 1, az = 0) =>
    P["fixed-box"](x, y, z, hx, hy, hz, angle, ax, ay, az);
  // one mover per test; walk(k, wish) steps the world k ticks, returns the last [x, y, z, ground] and the whole path
  const mover = (x: number, z: number, y = 1) => {
    const id = P.mover(x, y, z, 0.4, 0.35);
    const walk = (k: number, wx: number, wz: number, jump = false) => {
      const path: number[][] = [];
      for (let t = 0; t < k; t++) { path.push(P.walk(id, wx, 0, wz, jump && t === 0 ? 1 : 0)); P.step(); }
      return { at: path[path.length - 1], path };
    };
    return Object.assign(walk, { id });
  };
  return { w, P, wall, mover };
}

test("mover: rests on the ground at its pogo height, and walks at its top speed", async () => {
  const { mover } = await course();
  const walk = mover(40, 0);
  const rest = walk(120, 0, 0).at;
  expect(rest[3]).toBe(1);                               // on the ground
  expect(rest[1]).toBeCloseTo(0.88, 1);                  // bottom sphere 0.5 up on the spring, less its sag, + half height 0.4
  const { path } = walk(120, 6, 0);
  const v = (path[119][0] - path[59][0]) / 1;            // m over the last second
  expect(v).toBeGreaterThan(5.9); expect(v).toBeLessThan(6.01);
  expect(Math.max(...path.map(p => Math.abs(p[1] - rest[1])))).toBeLessThan(0.02);   // no bobbing on flat ground
});

test("mover: never tunnels through a 10 cm wall at full speed, or through the ground from 20 m", async () => {
  const { wall, mover } = await course();
  wall(50, 1, 0, 0.05, 1, 3);                            // faces at x = 49.95 and 50.05
  const walk = mover(46, 0);
  const { path } = walk(240, 6, 0);
  expect(Math.max(...path.map(p => p[0]))).toBeLessThan(49.95 - 0.35 + 0.01);
  const fall = mover(60, 0, 20)(240, 0, 0).path;         // ~19 m/s at the ground
  expect(Math.min(...fall.map(p => p[1]))).toBeGreaterThan(0.35 + 0.4 - 0.01);
  expect(fall[239][3]).toBe(1);
});

test("mover: slides along a wall and out of a corner instead of sticking", async () => {
  const { wall, mover } = await course();
  wall(70, 1, 10, 0.25, 1, 10);                          // a long wall along z, face at x = 69.75
  const slide = mover(68, 0)(120, 6 / Math.SQRT2, 6 / Math.SQRT2).path;   // diagonally into it
  const along = (slide[119][2] - slide[59][2]);          // z over the last second
  expect(along).toBeGreaterThan(4);                      // its z speed survives (4.24 m/s wished, more once x is clipped)
  expect(slide[119][0]).toBeLessThan(69.75 - 0.35 + 0.01);
  wall(66, 1, 20.25, 4, 1, 0.25);                        // a wall across its path: a corner at (69.75, 20)
  const walk = mover(68, 17);
  const stuck = walk(120, 6, 6).at;                      // pushed into the corner
  expect(stuck[0]).toBeLessThan(69.41); expect(stuck[2]).toBeLessThan(20 - 0.34);
  const out = walk(60, -6, -6).at;                       // and straight back out
  expect(stuck[0] - out[0]).toBeGreaterThan(3);
});

test("mover: climbs 20 cm steps and a 20 degree ramp, not a 60 degree slope; jumps and lands", async () => {
  const { wall, mover } = await course();
  for (let k = 0; k < 3; k++) wall(83 + k, 0.1 * (k + 1), 0, 0.5, 0.1 * (k + 1), 1.5);   // tops at 0.2, 0.4, 0.6, x 82.5 .. 85.5
  const steps = mover(80, 0)(180, 3, 0);
  expect(steps.at[0]).toBeGreaterThan(85.5);
  expect(steps.path.some(p => p[0] > 84.6 && p[0] < 85.4 && p[1] > 0.6 + 0.8)).toBe(true);   // stood on the top step
  // ramp: 3.2 m half length, 20 degrees, rising toward +x, low end at x = 97
  wall(100, 1, 20, 3.2, 0.1, 1.5, 0.349066, 0, 0, 1);
  const ramp = mover(95, 20)(150, 3, 0).path;
  expect(Math.max(...ramp.map(p => p[1]))).toBeGreaterThan(1.9);   // near the top (2.19 m) plus its height
  // steep: 60 degrees, rising toward +x from x = 117
  wall(118, 1.68, 40, 2, 0.1, 1.5, 1.047198, 0, 0, 1);
  const steep = mover(114, 40)(180, 6, 0).path;
  expect(Math.max(...steep.map(p => p[1]))).toBeLessThan(1.6);      // it can't walk up it
  expect(steep[179][0]).toBeLessThan(117.5);
  // jump: up, off the ground, and back down onto it
  const walk = mover(130, 0);
  walk(60, 0, 0);
  const jump = walk(90, 0, 0, true).path;
  expect(Math.max(...jump.map(p => p[1]))).toBeGreaterThan(0.88 + 0.7);   // 5 m/s up at 15 m/s^2: 0.83 m
  expect(jump[5][3]).toBe(0);
  expect(jump[89][3]).toBe(1); expect(jump[89][1]).toBeCloseTo(0.88, 1);
});

test("mover: pushes dynamic bodies out of its way", async () => {
  const { P, mover } = await course();
  P.box(145, 0.5, 0, 0.5, 0.5, 0.5, 1);
  const walk = mover(141, 0);
  walk(30, 0, 0);
  const { path } = walk(180, 4, 0);
  expect(path[179][0]).toBeGreaterThan(146);              // walked through where the box was
});

test("mover: the playground walker, its pushes, determinism and rollback", async () => {
  const input = (t: number): Rec => ({ "move-x": t < 120 ? 0.3 : 0, "move-z": t < 120 ? -1 : 0.5, jump: t === 150 });  // into the pile, then back
  const a = await replays((w, from, to) => { w.s.tick = from; w.ticks(to - from, input); }, src, 240);
  let hero = -1;
  for (let e = 0; e < 256; e++) if (a.alive(e) && a.i("Hero.mover", e) === 1) hero = e;
  expect(hero).toBeGreaterThan(0);
  const b = await open();
  b.ticks(60);
  const before = Array.from({ length: 108 }, (_, e) => b.f("Pos.z", e));
  b.ticks(60, t => input(t));
  const moved = Array.from({ length: 108 }, (_, e) => Math.abs(b.f("Pos.z", e) - before[e])).filter(d => d > 0.3).length;
  expect(moved).toBeGreaterThan(3);                       // walking into the pile shoved some of it
});

test("snapshots: Box3D's world goes in as its nonzero 256-byte blocks (freed memory is zero); paged and raw (older) snapshots still restore", async () => {
  const { snapshot, restore, hash } = await import("../src/host");
  const { encodeWorld, physicsRanges } = await import("../src/physics");
  const w = await open();
  w.ticks(120);
  const P = w.sim.physics!, snap = snapshot(w.sim), raw = P.exports.kiln_heap_top() - P.base;
  expect(snap.length).toBeLessThan(raw / 3);                 // the playground: a fifth of the range (with stale memory in it, as 1 KB pages, over a third)
  const head = encodeWorld(P).reduce((n, r) => n + r.length, 0);   // the world is the snapshot's tail
  const kiln = snap.subarray(0, snap.length - head), [lo, hi] = physicsRanges(P);
  const frame = (world: Uint8Array) => { const o = new Uint8Array(kiln.length + world.length); o.set(kiln); o.set(world, kiln.length); new DataView(o.buffer).setUint32(12, o.length - 16, true); return o; };
  // the format before paging: u32 length and the whole range, stack included
  const old = frame(new Uint8Array(4 + raw)); new DataView(old.buffer).setUint32(kiln.length, raw, true); old.set(new Uint8Array(w.sim.memory.buffer, P.base, raw), kiln.length + 4);
  // the 1 KB paged format before dead ranges: every nonzero page, dead bytes and all
  const pages: Uint8Array[] = [], bits: number[] = [];
  for (const r of [lo, hi]) for (let at = 0; at < r.length; at += 1024) { const pg = r.subarray(at, at + 1024), keep = pg.some(x => x !== 0); bits.push(keep ? 1 : 0); if (keep) pages.push(pg); }
  const map = new Uint32Array(Math.ceil(bits.length / 32)); bits.forEach((b, i) => { if (b) map[i >> 5] |= 1 << (i & 31); });
  const body = map.byteLength + pages.reduce((n, pg) => n + pg.length, 0), paged = new Uint8Array(8 + body);
  new DataView(paged.buffer).setUint32(0, (hi.length | 0x80000000) >>> 0, true); new DataView(paged.buffer).setUint32(4, body, true);
  paged.set(new Uint8Array(map.buffer), 8); let at = 8 + map.byteLength; for (const pg of pages) { paged.set(pg, at); at += pg.length; }
  const h = hash(w.sim);
  w.ticks(60); const later = hash(w.sim);
  for (const bytes of [snap, old, frame(paged)]) {
    const f = await open();
    f.ticks(200);                                            // a different world in the target: restore replaces all of it
    restore(f.sim, bytes); f.s.tick = 120;
    expect(hash(f.sim)).toBe(h);
    f.ticks(60);
    expect(hash(f.sim)).toBe(later);
  }
});

test("the page's determinism check gives the same hashes in Bun as in Chromium, Firefox and WebKit", async () => {
  const { columnsHash, bytesHash } = await import("../runtime/hash");
  const { physicsState } = await import("../src/physics");
  const html = await Bun.file(root + "../docs/kiln-physics2.html").text();
  const h = new Function(`${html.slice(html.indexOf("// <host>"), html.indexOf("// </host>"))}; return { makeRng, randomInput };`)();
  const w = await open(), next = h.randomInput(h.makeRng(0x6b696c6e), w.s.m.inputs.flatMap(i => i.actions));
  for (let t = 0; t < 600; t++) w.s.step(next(t));
  // was 0x0e80970a / 0x9bef3490 before the plate, kinematic bodies, joint motors, tuned movers and hulls: the
  // playground itself changed (new bodies, new Kiln state), see test/pages.test.ts
  expect(columnsHash(w.sim.u32, w.L.max, w.L.columns.length, w.L.max)).toBe(0xeeccfd8f);
  // world was 0x6efa28f7 until Box3D zeroed the memory it frees and the scratch a step used (physics/box3d/kiln.c,
  // for smaller snapshots): the same simulation (same columns), zeros where dead data used to be
  expect(bytesHash(physicsState(w.sim.physics!))).toBe(0x2d5bb66a);
});

// ---- contact events ----
// a table (a static box, top at y = 1, entity 0) and two spheres of radius 0.5 dropped onto it: A from 3 m (entity 1),
// B from 5 m (entity 2). No ground: the table is all there is to touch.
const TABLE = `
const MAX-ENTITIES 8
component Pos  v3
component Rot  { angle:f32 axis:v3 }
component Body i32
device Physics {
  fixed-box ( Pos v3 f32 v3 -- i32 )  sphere ( Pos f32 f32 -- i32 )  step ( -- )  sync ( i32 -- )
  contacts ( -- i32 )  contact ( i32 -- i32 Entity Entity f32 )
}
extern handler box3d for Physics
device Cmd { spawn ( Pos Rot Body -- Entity )  despawn ( Entity -- ) }
layer Host  Physics box3d  Cmd world ;
resource Seen { begins:i32 ends:i32 hits:i32 fast:f32 }
: still ( -- Rot )  0.0  0.0 1.0 0.0 v3  Rot ;
: put ( p:Pos b:i32 -- ) +Cmd  p still b Body Cmd.spawn drop ;
: reset ( World -- World ) +Physics +Cmd
  drop empty-world
  0.0 0.5 0.0 Pos :> t   t  t 2.0 0.5 2.0 v3 0.0 0.0 1.0 0.0 v3 Physics.fixed-box  put
  -1.0 3.0 0.0 Pos :> a  a  a 0.5 1.0 Physics.sphere  put
  1.0 5.0 0.0 Pos :> b   b  b 0.5 1.0 Physics.sphere  put ;
: count ( k:i32 -- ) +Physics +Seen
  k Physics.contact :> s drop drop :> kind
  kind 0 i=  [ Seen.begins 1 i+ Seen.set-begins ] when
  kind 1 i=  [ Seen.ends 1 i+ Seen.set-ends ] when
  kind 2 i=  [ Seen.hits 1 i+ Seen.set-hits  Seen.fast s fmax Seen.set-fast ] when ;
: tick ( World -- World ) +Physics +Seen  Physics.step  MAX-ENTITIES Physics.sync  Physics.contacts [ count ] times ;
export reset tick
`;

test("contacts: begin, hit and end events of a scripted collision, in a fixed order, with entities", async () => {
  const w = await open(TABLE);
  const R = w.c.memory!.resources!, seen = (k: string) => R[`Seen.${k}`].type === "f32" ? w.sim.f32[R[`Seen.${k}`].at / 4] : w.sim.i32[R[`Seen.${k}`].at / 4];
  const log: number[][] = [];                                // [tick, kind, a, b, speed] from the exports, every tick
  const run = (k: number) => { for (let t = 0; t < k; t++) { w.ticks(1); for (let i = 0; i < w.P.contacts(); i++) log.push([w.s.tick, ...w.P.contact(i)]); } };
  run(120);
  expect([seen("begins"), seen("ends"), seen("hits")]).toEqual([2, 0, 2]);   // each sphere lands once, no bounce
  const begins = log.filter(e => e[1] === 0), hits = log.filter(e => e[1] === 2);
  expect(begins.map(e => [e[2], e[3]])).toEqual([[0, 1], [0, 2]]);         // table with A, table with B: a is the lower body id
  expect(begins[0][0]).toBeLessThan(begins[1][0]);                          // A lands first (1.5 m against 3.5 m)
  // approach speeds: free fall through 1.5 m and 3.5 m, sqrt(2 g h) = 5.42 and 8.29 m/s, give or take a step
  expect(hits.map(e => e[3])).toEqual([1, 2]);
  expect(hits[0][4]).toBeGreaterThan(5.0); expect(hits[0][4]).toBeLessThan(5.6);
  expect(hits[1][4]).toBeGreaterThan(7.9); expect(hits[1][4]).toBeLessThan(8.4);
  expect(seen("fast")).toBe(hits[1][4]);                                    // the Kiln reader saw the same events
  w.P.contact(99).forEach((v: number, i: number) => expect(v).toBe([-1, -1, -1, 0][i]));   // out of range
  // B rolls off the table's edge: one end event; then A is removed: an end event that still names entity 1
  w.P.impulse(w.i("Body", 2), 3, 0, 0);
  run(120);
  expect(seen("ends")).toBe(1);
  expect(log.filter(e => e[1] === 1).map(e => [e[2], e[3]])).toEqual([[0, 2]]);
  w.P.remove(w.i("Body", 1));
  run(1);
  expect(seen("ends")).toBe(2);
  expect(log.filter(e => e[1] === 1).map(e => [e[2], e[3]])).toEqual([[0, 2], [0, 1]]);
});

test("contacts: the playground's plate counts what rests on it; determinism and rollback through pops and drops", async () => {
  const a = await replays((w, from, to) => { w.s.tick = from; w.ticks(to - from, popDrop); }, src, 240);
  const R = a.c.memory!.resources!, plate = (k: string) => a.sim.i32[R[`Plate.${k}`].at / 4];
  // what Box3D finds within 2 cm of the plate's slab (contacts touch within that speculative margin), less the plate
  const [near] = a.P["overlap-box"](3.2, 0.05, 3.2, 1.62, 0.07, 1.62);
  expect(plate("load")).toBeGreaterThan(3);
  expect(plate("load")).toBe(near - 1);
  expect(plate("hits")).toBeGreaterThan(100);                // the pile's landing alone
});

// ---- kinematic bodies ----
test("kinematic: the playground's lift carries its crate up 2 m and back, and the gate follows move-to exactly", async () => {
  const w = await open();
  const R = w.c.memory!.resources!, kin = (k: string) => w.sim.i32[R[`Kin.${k}`].at / 4];
  const ent = (id: number) => Array.from({ length: 256 }, (_, e) => e).find(e => w.alive(e) && w.i("Body", e) === id)!;
  const lift = ent(kin("lift")), crate = lift + 1, gate = ent(kin("gate"));
  let low = 9, high = 0, gap = 0, off = 0, turn = 0;
  for (let t = 0; t < 480; t++) {
    w.ticks(1);
    const y = w.f("Pos.y", lift);
    low = Math.min(low, y); high = Math.max(high, y);
    // the crate (half 0.4) rests on the slab (half 0.1) as it rises; it flies off a little when the lift turns down
    if (w.s.tick % 240 >= 20 && w.s.tick % 240 <= 120) gap = Math.max(gap, Math.abs(w.f("Pos.y", crate) - y - 0.5));
    // the gate's pose after the step is the one move-to asked for: angle a(t) about y, centre 1.2 m from the hinge
    const a = Math.sin(w.s.tick * 0.02) * 0.9, cx = -7 + 1.2 * Math.cos(a), cz = -1 - 1.2 * Math.sin(a);
    off = Math.max(off, Math.abs(w.f("Pos.x", gate) - cx), Math.abs(w.f("Pos.z", gate) - cz));
    turn = Math.max(turn, Math.abs(w.f("Rot.angle", gate) * w.f("Rot.axis.y", gate) - a));
  }
  expect(low).toBeCloseTo(0.3, 4); expect(high).toBeGreaterThan(2.25);
  expect(w.f("Pos.y", lift)).toBeCloseTo(0.3, 4);                        // two whole cycles: back where it started
  expect(gap).toBeLessThan(0.01);                                         // the crate rode it up
  expect(w.f("Pos.y", crate) - w.f("Pos.y", lift)).toBeCloseTo(0.5, 2);   // and is back on it at the bottom
  expect(off).toBeLessThan(1e-6);                                         // its centre lands exactly
  expect(turn).toBeLessThan(0.005);                                       // its angle within 0.2 degrees: Box3D integrates the turn to first order
});

test("kinematic: a moving platform carries a box and the mover; a moving wall pushes a box; determinism and rollback", async () => {
  const { P, mover } = await course();
  const plat = P["kinematic-box"](160, 0.3, 20, 2, 0.1, 2);               // top at 0.4
  P.box(159, 0.8, 21, 0.4, 0.4, 0.4, 1);
  const walk = mover(160.5, 19, 1.6);
  const start = walk(60, 0, 0).at;                                          // settle: the box and the mover stand on it
  expect(start[3]).toBe(1);
  const ray = (x: number, z: number) => P.ray(x, 3, z, x, 0, z);            // the box's top, read with a ray
  const box0 = ray(159, 21)[3];
  P.velocity(plat, 2, 0, 0);
  const rode = walk(60, 0, 0).at;                                           // one second at 2 m/s, no input
  expect(rode[0] - start[0]).toBeGreaterThan(1.95); expect(rode[0] - start[0]).toBeLessThan(2.05);
  expect(rode[3]).toBe(1);
  expect(ray(161, 21)[0]).toBe(1); expect(ray(161, 21)[3]).toBeCloseTo(box0, 2);   // the box moved 2 m with it
  expect(ray(159, 21)[3]).toBeLessThan(0.5);                                // and is no longer where it was (slab top 0.4)
  // a wall of a kinematic box moving at 2 m/s into a box on the ground pushes it along
  const wall = P["kinematic-box"](170, 1, 30, 0.1, 1, 1);
  P.box(171, 0.5, 30, 0.5, 0.5, 0.5, 1);
  for (let t = 0; t < 30; t++) P.step();
  P.velocity(wall, 2, 0, 0);
  for (let t = 0; t < 60; t++) P.step();
  expect(P.ray(169, 0.5, 30, 180, 0.5, 30)[2]).toBeGreaterThan(171.9);    // the wall's face: it moved 2 m
  expect(P.ray(175, 0.5, 30, 180, 0.5, 30)[0]).toBe(0);                     // nothing beyond the wall's reach
  expect(P.ray(180, 0.5, 30, 169, 0.5, 30)[2]).toBeGreaterThan(172.9);    // the box's far face, pushed ahead of the wall
  await replays((w, a, b) => { w.s.tick = a; w.ticks(b - a); });
});

// ---- joint limits, motors, springs, removing a joint ----
const find = (w: World, tint: number) => Array.from({ length: 256 }, (_, e) => e).find(e => w.alive(e) && Math.abs(w.f("Tint", e) - tint) < 1e-6)!;
const signed = (w: World, e: number) => w.f("Rot.angle", e) * Math.sign(w.f("Rot.axis.y", e) || 1);   // turn about +y

test("joints: the door's hinge stays within its limits; the turnstile's motor reaches its speed", async () => {
  const w = await open();
  const door = 116, turn = find(w, 0.9);
  let widest = 0, speeds: number[] = [], prev = 0;
  for (let t = 0; t < 300; t++) {
    w.ticks(1);
    widest = Math.max(widest, Math.abs(signed(w, door)));
    const a = signed(w, turn), d = Math.atan2(Math.sin(a - prev), Math.cos(a - prev));   // per tick, unwrapped
    prev = a;
    if (t >= 60) speeds.push(d * 60);
  }
  expect(widest).toBeGreaterThan(1.2);                     // the push opens it to its stop
  expect(widest).toBeLessThan(1.3 + 0.02);                 // and no further (75 degrees, 1 degree of slop)
  const mean = speeds.reduce((a, b) => a + b, 0) / speeds.length;
  expect(Math.abs(mean)).toBeCloseTo(1.5, 2);             // 1.5 rad/s, steady after the first second
  expect(Math.max(...speeds.map(s => Math.abs(Math.abs(s) - 1.5)))).toBeLessThan(0.01);
});

test("joints: the bungee springs at about its frequency within its length limits, until cut removes the joint", async () => {
  const w = await open();
  const ball = find(w, 0.55), top = [-10, 8, -6];
  const len = () => Math.hypot(w.f("Pos.x", ball) - top[0], w.f("Pos.y", ball) - top[1], w.f("Pos.z", ball) - top[2]);
  const ls: number[] = [];
  for (let t = 0; t < 240; t++) { w.ticks(1); ls.push(len()); }
  expect(Math.min(...ls)).toBeGreaterThan(1 - 0.02); expect(Math.max(...ls)).toBeLessThan(4 + 0.02);
  // upward crossings of the mean length over the first 2 s: one per period, 1.5 Hz (light damping lowers it a little)
  const mid = ls.slice(0, 120).reduce((a, b) => a + b, 0) / 120, ups: number[] = [];
  for (let t = 1; t < 120; t++) if (ls[t - 1] < mid && ls[t] >= mid) ups.push(t);
  const period = (ups[ups.length - 1] - ups[0]) / (ups.length - 1) / 60;
  expect(1 / period).toBeGreaterThan(1.35); expect(1 / period).toBeLessThan(1.55);
  w.ticks(1, () => ({ cut: true }));
  w.ticks(60);
  expect(len()).toBeGreaterThan(4.5);                      // free: it fell past the limit
  w.P["remove-joint"](1); w.P["remove-joint"](1); w.P["remove-joint"](0); w.P["remove-joint"](9999);   // ignored or harmless
  w.P["hinge-motor"](9999, 1, 1); w.P["distance-spring"](1, 1, 1);          // unknown id; a removed joint: ignored
});

test("joints: determinism and rollback with limits, the motor, the spring and a cut", async () => {
  await replays((w, a, b) => { w.s.tick = a; w.ticks(b - a, t => ({ cut: t === 150 })); });
});

// ---- mover tuning and movers seen by queries ----
test("mover: tuned from Kiln: speed, gravity and jump, step height, steepest slope", async () => {
  const { P, wall, mover } = await course();
  const tune = (walk: { id: number }, speed = 6, gravity = 15, jump = 5, step = 0.5, slope = 0.9273) => P["mover-tune"](walk.id, speed, gravity, jump, step, slope);
  const slow = mover(-100, 0); tune(slow, 3);
  slow(60, 0, 0);
  const run = slow(120, 6, 0).path;                                       // wishes 6 m/s, gets its top speed of 3
  expect(run[119][0] - run[59][0]).toBeCloseTo(3, 1);
  const floaty = mover(-100, 10); tune(floaty, 6, 5, 5);
  floaty(60, 0, 0);
  const rest = floaty(1, 0, 0).at[1], up = floaty(150, 0, 0, true).path;
  expect(Math.max(...up.map(p => p[1])) - rest).toBeCloseTo(5 * 5 / (2 * 5), 1);   // v^2 / 2g: 2.5 m, against 0.83 at g 15
  // a 0.6 m ledge. The ground spring holds the bottom sphere's centre `step` up; the sphere rides over an edge it
  // meets at a walkable angle, one lower than step - radius x cos(slope): a wall at the default 0.5 m, walked onto with 0.9 m
  wall(-85, 0.3, 20, 1, 0.3, 3);                                           // top at 0.6, x -86 .. -84
  const plain = mover(-89, 19), tall = mover(-89, 21); tune(tall, 6, 15, 5, 0.9);
  expect(plain(120, 3, 0).at[0]).toBeLessThan(-86);
  const top = tall(120, 3, 0).at;
  expect(top[0]).toBeGreaterThan(-84);                                     // over the ledge and down its far side
  // a 45 degree ramp, rising toward +x from x ~ -63.4 to its top at y ~ 2.8: walked up at the default 53 degrees,
  // too steep at 30
  for (const z of [40, 44]) wall(-62, 1.36, z, 2, 0.1, 1.5, 0.785398, 0, 0, 1);
  const climber = mover(-66, 40), timid = mover(-66, 44); tune(timid, 6, 15, 5, 0.5, 30 * Math.PI / 180);
  expect(Math.max(...climber(150, 4, 0).path.map(p => p[1]))).toBeGreaterThan(2.5);
  expect(Math.max(...timid(150, 4, 0).path.map(p => p[1]))).toBeLessThan(1.5);
});

test("mover: rays and overlaps see its capsule; bodies don't collide with it; the playground's walker by entity", async () => {
  const { P, mover } = await course();
  const walk = mover(-150, 0);
  const at = walk(60, 0, 0).at;                                            // standing, centre at y ~0.88
  const hit = P.ray(-155, at[1], 0, -145, at[1], 0);
  expect(hit[0]).toBe(1); expect(hit[2]).toBeCloseTo(-150 - 0.35, 3); expect(hit[5]).toBeCloseTo(-1, 3);   // its side, normal -x
  expect(P["overlap-sphere"](-150, at[1], 0, 0.1)[0]).toBe(1);
  P.sphere(-150, 4, 0, 0.3, 1);                                             // a ball dropped on its head falls through to the ground
  for (let t = 0; t < 120; t++) { walk(1, 0, 0); }
  expect(P.ray(-150, 0.1, -1, -150, 0.1, 1)[0]).toBe(1);                   // the ball (radius 0.3) lies on the ground
  expect(walk(1, 0, 0).at[0]).toBeCloseTo(-150, 3);                         // and never pushed the mover
  // the playground: the laser hits the walker's entity when it stands in the beam
  const w = await open();
  const hero = Array.from({ length: 256 }, (_, e) => e).find(e => w.alive(e) && w.i("Hero.mover", e) === 1)!;
  w.ticks(30);
  const y = w.f("Pos.y", hero), [h, e] = w.P.ray(w.f("Pos.x", hero) - 3, y, w.f("Pos.z", hero), w.f("Pos.x", hero) + 3, y, w.f("Pos.z", hero));
  expect([h, e]).toEqual([1, hero]);
  expect(w.f("Rot.angle", hero)).toBe(0);                                  // sync writes its upright pose
});

test("mover: the playground walker with moon gravity toggled, determinism and rollback", async () => {
  const input = (t: number): Rec => ({ "move-x": t < 120 ? 0.3 : 0, "move-z": t < 120 ? -1 : 0.5, moon: t === 40 || t === 200, jump: t % 50 === 10 });
  await replays((w, from, to) => { w.s.tick = from; w.ticks(to - from, input); }, src, 240);
});

// ---- convex hulls and static meshes ----
test("hulls: the hull of a box's corners rests like that box; degenerate points make none; density 0 is static", async () => {
  const { P } = await course();
  const corners = (hx: number, hy: number, hz: number) => { for (let i = 0; i < 8; i++) P.point(i & 1 ? hx : -hx, i & 2 ? hy : -hy, i & 4 ? hz : -hz); };
  corners(0.5, 0.25, 0.5); P.point(0, 0, 0); P.point(0.1, 0.1, 0.1);   // inner points don't change the hull
  const slab = P.hull(-120, 2, -20, 1);
  corners(0.5, 0.5, 0.5);
  const shelf = P.hull(-120, 3, -30, 0);                                     // static: it stays in the air
  P.point(0, 0, 0); P.point(1, 0, 0); P.point(0, 0, 1); P.point(1, 0, 1);  // all in one plane
  expect(P.hull(-120, 2, -40, 1)).toBe(0);
  P.point(0, 0, 0); P.point(1, 0, 0); P.point(0, 1, 0);                     // too few
  expect(P.hull(-120, 2, -40, 1)).toBe(0);
  expect(P.hull(-120, 2, -40, 1)).toBe(0);                                   // and the queue is empty after each
  expect(slab).toBeGreaterThan(0); expect(shelf).toBeGreaterThan(0);
  for (let t = 0; t < 120; t++) P.step();
  const top = (x: number, z: number) => P.ray(x, 5, z, x, -1, z);
  expect(top(-120, -20)[3]).toBeCloseTo(0.5, 3);                             // 0.25 half height, resting on the ground
  expect(top(-120.45, -20.45)[3]).toBeCloseTo(0.5, 3);                       // flat: a box, not a blob
  expect(top(-120, -30)[3]).toBeCloseTo(3.5, 5);
});

test("meshes: the playground's half-pipe from pipe.glb: rays hit its panels where make-level.ts put them; rocks come to rest in it", async () => {
  const w = await open();
  // the 20, 40 and 60 degree panels on the +x side start at x 0.6, 1.728, 2.647 (local), at heights 0, 0.410, 1.181
  const at = (lx: number) => { const r = w.P.ray(-18 + lx, 5, 4, -18 + lx, -1, 4); return [r[3], Math.atan2(-r[5], r[6]) * 180 / Math.PI]; };
  const [y20, a20] = at(1.2), [y40, a40] = at(2.2), [y60, a60] = at(3.0), [ym, am] = at(-2.2);
  expect(y20).toBeCloseTo((1.2 - 0.6) * Math.tan(20 * Math.PI / 180), 4); expect(a20).toBeCloseTo(20, 3);
  expect(y40).toBeCloseTo(0.410424 + (2.2 - 1.727631) * Math.tan(40 * Math.PI / 180), 3); expect(a40).toBeCloseTo(40, 3);
  expect(y60).toBeCloseTo(1.181770 + (3.0 - 2.646886) * Math.tan(60 * Math.PI / 180), 3); expect(a60).toBeCloseTo(60, 3);
  expect(ym).toBeCloseTo(y40, 5); expect(am).toBeCloseTo(-40, 3);            // mirrored on the -x side
  const rocks = Array.from({ length: 256 }, (_, e) => e).filter(e => w.alive(e) && Math.abs(w.f("Tint", e) - 0.02) < 1e-6);
  expect(rocks.length).toBe(3);
  w.ticks(240);
  for (const e of rocks) {
    expect(Math.abs(w.f("Pos.x", e) + 18)).toBeLessThan(0.6);                 // on the flat bottom panel
    expect(w.f("Pos.y", e)).toBeGreaterThan(0.14); expect(w.f("Pos.y", e)).toBeLessThan(0.35);   // lying on it, not sunk
  }
  // removing the mesh (its body id: the first after the bungee ball) leaves the ground under the slope
  const pipe = w.P.kiln_bodies() - 3;
  expect(w.P.ray(-15.4, 5, 4, -15.4, -1, 4)[0]).toBe(1);
  w.P.remove(pipe);
  expect(w.P.ray(-15.4, 5, 4, -15.4, -1, 4)[3]).toBeCloseTo(0, 5);
});

test("meshes: data ... mesh reads a .glb's triangles; bad tables are K114", async () => {
  const head = `const MAX-ENTITIES 4\ncomponent Pos v3\n`;
  const ok = await runTests(compile(head + `data t v3[] mesh "pipe.glb"\ntest corners { } [ t len  t 1 at ] => { 42  0.6 0.0 4.0 v3 } ;\n`, { dir, tests: true }));
  expect(ok.map(r => r.status)).toEqual(["pass"]);                           // the first triangle: (-0.6 0 -4) (0.6 0 4) (0.6 0 -4)
  for (const [decl, msg] of [[`data t f32[] mesh "pipe.glb"`, /corners/], [`data t v3[] mesh "nope.glb"`, /no file/], [`data t v3[] mesh "pipe-panels.json"`, /pipe-panels.json/]] as const) {
    const c = compile(head + decl + `\n`, { dir });
    expect(c.errors[0]?.error).toMatch(/K114/);
    expect(c.errors[0]?.message).toMatch(msg);
  }
});

test("hulls and meshes: determinism and rollback, with the pipe removed half way", async () => {
  await replays((w, a, b) => { w.s.tick = a; if (a <= 60 && b > 60) { w.ticks(60 - a); w.P.remove(w.P.kiln_bodies() - 3); w.ticks(b - 60); } else w.ticks(b - a); });
});

// Physics.remove frees the id at once and the next body made reuses it (last in, first out). Removing a ball and
// despawning its entity in one export, then making a new ball: the old entity's Body column must not keep the id,
// or the next step's sweep (dead entity, owner at the last sync) would destroy the new ball's body.
const SWAP = `const MAX-ENTITIES 16
component Pos v3
component Rot { angle:f32 axis:v3 }
component Body i32
device Physics { sphere ( Pos f32 f32 -- i32 )  ground ( f32 -- )  step ( -- )  sync ( i32 -- )  remove ( i32 -- ) }
extern handler box3d for Physics
device Cmd { spawn ( Pos Rot Body -- Entity )  despawn ( Entity -- ) }
layer Host  Physics box3d  Cmd world ;
: ball ( p:Pos -- ) +Physics +Cmd  p  0.0 0.0 1.0 0.0 v3 Rot  p 0.5 1.0 Physics.sphere Body  Cmd.spawn drop ;
: reset ( World -- World ) +Physics +Cmd  drop empty-world  0.0 Physics.ground  0.0 3.0 0.0 Pos ball ;
system swap-one ( e:Entity b:Body -- ) +Physics +Cmd  b Physics.remove  e Cmd.despawn  2.0 5.0 0.0 Pos ball ;
: swap-ball ( World -- World ) +Physics +Cmd  [ swap-one ] each  Physics.step  MAX-ENTITIES Physics.sync ;   # a tick that swaps
: tick ( World -- World ) +Physics  Physics.step  MAX-ENTITIES Physics.sync ;
export reset tick swap-ball
`;

test("removal: remove + despawn, then a new body reusing the id: the sweep leaves the new body alone", async () => {
  const w = await open(SWAP);
  w.ticks(5);
  const id = w.i("Body", 0);
  w.call("swap-ball");                                   // entity 0 despawned; entity 1 holds the reused id
  expect(w.alive(0)).toBe(false);
  expect(w.alive(1)).toBe(true);
  expect(w.i("Body", 1)).toBe(id);
  expect(w.i("Body", 0)).toBe(0);                        // remove let go of the id in its old owner's column
  w.ticks(60);
  expect(w.P.kiln_live()).toBe(1);                       // the new ball's body survived the sweep
  expect(w.f("Pos.y", 1)).toBeLessThan(1);               // and it fell onto the ground
});
