// Headless bug hunt for walk.kiln. Runs many seeded sessions with scripted and random input, watches every
// tick for the walker leaving the world, ending a tick inside an obstacle, getting stuck while pushing
// away from everything it touches, jittering between two places, or going non-finite. Each finding is
// re-found with the debugger core (debug/session.ts: watch / bisect), shrunk, and saved to bugs/<name>.json
// with the seed, the input records, the bug tick, the state hash there and a host.ts save string.
//
//   bun run examples/walk/hunt.ts [--sessions 3000] [--write]
//
// The helpers above main() are shared with test/walk.test.ts.
import { compile } from "../../src/compile";
import { load, hash, save, type Sim } from "../../src/host";
import { open } from "../../debug/session";

export const SRC = new URL("./walk.kiln", import.meta.url).pathname;
export const BUGS = new URL("./bugs/", import.meta.url).pathname;
export const N = 1024, HALF = 100, R = 0.4, DT = 1 / 60, VIEW = [960, 540] as const;
const WALK = 4, RUN = 8, TURN = 6;

// one input record: forward, strafe, turn, look (axes -1..1) and run (0/1); a stream is run-length
// encoded as [count, forward, strafe, turn, look, run]
export type Rec = [number, number, number, number, number];
export type Rle = [number, number, number, number, number, number][];
export const rle = (recs: Rec[]): Rle => {
  const out: Rle = [];
  for (const r of recs) {
    const last = out.at(-1);
    if (last && r.every((v, j) => v === last[j + 1])) last[0]++; else out.push([1, ...r]);
  }
  return out;
};
export const expand = (s: Rle): Rec[] => s.flatMap(([k, ...r]) => Array.from({ length: k }, () => r as Rec));
const f32 = (x: number) => Math.fround(x);
const q = (x: number) => Math.round(x * 64) / 64;   // axis values on a 1/64 grid: short files, exact in f32

export type Ob = { id: number; kind: "rock" | "tree" | "block"; x: number; z: number; r: number; hx: number; hz: number };

const built = compile(await Bun.file(SRC).text(), { dir: new URL(".", import.meta.url).pathname });
if (built.errors.length) throw new Error(JSON.stringify(built.errors[0]));
export const BYTES = built.bytes!, MEM = built.memory!;
// a frozen build (examples/walk/freeze.ts): the exact module a saved bug was found on
export const buildBytes = (id: string) => new Uint8Array(require("node:fs").readFileSync(BUGS + "builds/" + id + "/walk.wasm"));
const COL = Object.fromEntries(MEM.columns.map((c, k) => [c, k * MEM.max]));

// a running game: reset(N, seed), one record per tick, reads straight from memory
export class Walk {
  f32: Float32Array; u32: Uint32Array; t = 0; obs: Ob[] = [];
  private constructor(public sim: Sim, public seed: number) {
    this.f32 = new Float32Array(sim.memory.buffer); this.u32 = new Uint32Array(sim.memory.buffer);
  }
  // bytes: the module to run; a saved bug passes its frozen build (buildBytes) so it replays after fixes
  static async create(seed: number, bytes: Uint8Array = BYTES) {
    const w = new Walk(await load(bytes), seed);
    w.sim.exports.reset(N, seed);
    w.obs = w.readObstacles();
    return w;
  }
  private readObstacles(): Ob[] {
    const life = MEM.life!, out: Ob[] = [];
    for (let i = 0; i < this.u32[life.count / 4]; i++) {
      const m = this.u32[life.mask / 4 + i], g = (c: string) => this.f32[COL[c] + i];
      const base = { id: i, x: g("Pos.x"), z: g("Pos.y"), r: 0, hx: 0, hz: 0 };
      if (m & life.bits.Rock) out.push({ ...base, kind: "rock", r: g("Rock.r") });
      else if (m & life.bits.Tree) out.push({ ...base, kind: "tree", r: g("Tree.r") });
      else if (m & life.bits.Block) out.push({ ...base, kind: "block", hx: g("Block.hx"), hz: g("Block.hz") });
    }
    return out;
  }
  // the Pad record (24 bytes at MEM.input): held bits (run), edge bits (none), forward strafe turn look
  write([fwd, str, turn, look, run]: Rec) {
    const i = MEM.input / 4;
    this.u32[i] = run ? 1 : 0; this.u32[i + 1] = 0;
    this.f32[i + 2] = fwd; this.f32[i + 3] = str; this.f32[i + 4] = turn; this.f32[i + 5] = look;
    this.f32[MEM.ui!.viewport / 4] = VIEW[0]; this.f32[MEM.ui!.viewport / 4 + 1] = VIEW[1];
  }
  step(r: Rec) { this.write(r); this.sim.exports.tick(N); this.t++; }
  get x() { return this.f32[COL["Pos.x"]]; }
  get z() { return this.f32[COL["Pos.y"]]; }
  get yaw() { return this.f32[COL["Walker.yaw"]]; }
  hash() { return hash(this.sim); }
  save() { return save(this.sim); }
}

// how far the walker's circle (centre x z, radius R) is inside an obstacle; > 0 is overlap.
// core: the centre itself is inside the obstacle's shape (tunnelled through its surface)
export function overlap(o: Ob, x: number, z: number) {
  if (o.kind !== "block") { const d = Math.hypot(x - o.x, z - o.z); return { depth: o.r + R - d, core: d < o.r, nx: (x - o.x) / d, nz: (z - o.z) / d }; }
  const cx = Math.min(Math.max(x, o.x - o.hx), o.x + o.hx), cz = Math.min(Math.max(z, o.z - o.hz), o.z + o.hz);
  const d = Math.hypot(x - cx, z - cz);
  if (d > 0) return { depth: R - d, core: false, nx: (x - cx) / d, nz: (z - cz) / d };
  const ex = o.hx - Math.abs(x - o.x), ez = o.hz - Math.abs(z - o.z);   // centre inside: out through the nearest face
  return ex < ez ? { depth: R + ex, core: true, nx: Math.sign(x - o.x) || 1, nz: 0 } : { depth: R + ez, core: true, nx: 0, nz: Math.sign(z - o.z) || 1 };
}
export const near = (w: Walk, x = w.x, z = w.z, pad = 4) => w.obs.filter(o => Math.abs(o.x - x) < pad + Math.max(o.r, o.hx) && Math.abs(o.z - z) < pad + Math.max(o.r, o.hz));
export const describe = (o: Ob) => o.kind === "block" ? `block ${o.id} (${o.hx.toFixed(2)} x ${o.hz.toFixed(2)} m half extents)` : `${o.kind} ${o.id} (radius ${o.r.toFixed(2)} m)`;

// the world direction an input record asks for (before collision), unit length or 0
export function wishDir(yaw: number, [fwd, str]: Rec) {
  let dx = Math.cos(yaw) * fwd - Math.sin(yaw) * str, dz = Math.sin(yaw) * fwd + Math.cos(yaw) * str;
  const l = Math.hypot(dx, dz);
  return l > 1e-6 ? [dx / l, dz / l] : [0, 0];
}

// ---------------------------------------------------------------- detectors

export type Kind = "non-finite" | "out-of-bounds" | "inside" | "stuck" | "jitter";
export type Finding = { kind: Kind; tick: number; detail: string; obstacles: number[]; measure: Record<string, number> };
const INSIDE = 0.05;     // m: an overlap this deep after a tick is visible clipping
const STUCK_T = 90, STUCK_D = 0.02, JITTER_T = 30, JITTER_D = 0.03;

export class Detector {
  trail: { x: number; z: number; yaw: number; rec: Rec }[] = [];
  constructor(public w: Walk) {}
  // call after each tick with the record that tick used; returns the first finding, if any
  check(rec: Rec): Finding | null {
    const w = this.w, x = w.x, z = w.z, t = w.t;
    this.trail.push({ x, z, yaw: w.yaw, rec });
    if (!Number.isFinite(x) || !Number.isFinite(z))
      return { kind: "non-finite", tick: t, detail: `walker position is ${x}, ${z}`, obstacles: near(w, this.trail.at(-2)?.x, this.trail.at(-2)?.z, 2).map(o => o.id), measure: {} };
    const lim = HALF - R + 1e-4;
    if (Math.abs(x) > lim || Math.abs(z) > lim)
      return { kind: "out-of-bounds", tick: t, detail: `walker at ${x.toFixed(3)}, ${z.toFixed(3)}: outside the ±${lim.toFixed(1)} m the clamp allows`, obstacles: [], measure: { x, z } };
    const all = near(w).map(o => ({ o, ...overlap(o, x, z) })), ins = all.filter(v => v.depth > INSIDE).sort((a, b) => b.depth - a.depth)[0];
    if (ins) {
      const edge = Math.abs(x) > lim - 2e-4 || Math.abs(z) > lim - 2e-4, contacts = all.filter(v => v.depth > -0.01).length;
      return { kind: "inside", tick: t, detail: `walker ends the tick inside ${describe(ins.o)} by ${ins.depth.toFixed(3)} m${ins.core ? " (its centre is inside the shape)" : ""}` +
        (edge ? ", pressed against the world edge" : contacts > 1 ? `, touching ${contacts - 1} other obstacle${contacts > 2 ? "s" : ""}` : ""),
        obstacles: [ins.o.id], measure: { depth: ins.depth, core: ins.core ? 1 : 0, edge: edge ? 1 : 0, contacts } };
    }
    return this.stuck() ?? this.jitter();
  }
  // the same non-zero input for STUCK_T ticks, every contact (and the world edge) behind the direction it
  // asks for, and the walker moved less than STUCK_D
  private stuck(): Finding | null {
    const tr = this.trail, n = tr.length;
    if (n <= STUCK_T) return null;
    const a = tr[n - 1 - STUCK_T], b = tr[n - 1];
    if (Math.hypot(b.x - a.x, b.z - a.z) >= STUCK_D) return null;
    for (let k = n - STUCK_T; k < n; k++) if (tr[k].rec.join() !== b.rec.join()) return null;
    const [dx, dz] = wishDir(b.yaw, b.rec);
    if (!dx && !dz) return null;
    const contacts = near(this.w, b.x, b.z, 2).map(o => ({ o, ...overlap(o, b.x, b.z) })).filter(c => c.depth > -0.02);
    if (contacts.some(c => c.nx * dx + c.nz * dz < 0.2)) return null;            // pushing into something
    const lim = HALF - R - 0.02;
    if ((b.x > lim && dx > -0.2) || (b.x < -lim && dx < 0.2) || (b.z > lim && dz > -0.2) || (b.z < -lim && dz < 0.2)) return null;
    const moved = Math.hypot(b.x - a.x, b.z - a.z);
    return { kind: "stuck", tick: this.w.t, detail: `input asks to move away from every contact for ${STUCK_T} ticks (${(STUCK_T * DT * (b.rec[4] ? RUN : WALK)).toFixed(1)} m of travel), the walker moved ${moved.toFixed(4)} m`,
      obstacles: contacts.map(c => c.o.id), measure: { moved, ticks: STUCK_T } };
  }
  // the same input for JITTER_T ticks and the walker alternates between two spots at least JITTER_D apart
  private jitter(): Finding | null {
    const tr = this.trail, n = tr.length;
    if (n <= JITTER_T + 2) return null;
    const last = tr[n - 1].rec.join();
    for (let k = n - JITTER_T; k < n; k++) {
      const p = tr[k], p1 = tr[k - 1], p2 = tr[k - 2];
      if (p.rec.join() !== last) return null;
      if (Math.hypot(p.x - p2.x, p.z - p2.z) > 0.002 || Math.hypot(p.x - p1.x, p.z - p1.z) < JITTER_D) return null;
    }
    const p = tr[n - 1], p1 = tr[n - 2];
    return { kind: "jitter", tick: this.w.t, detail: `for ${JITTER_T} ticks of the same input the walker flips between two spots ${Math.hypot(p.x - p1.x, p.z - p1.z).toFixed(3)} m apart`,
      obstacles: near(this.w, p.x, p.z, 1.5).filter(o => overlap(o, p.x, p.z).depth > -0.1).map(o => o.id), measure: { flip: Math.hypot(p.x - p1.x, p.z - p1.z), ticks: JITTER_T } };
  }
}

// replay a stream from reset with a detector; the first finding (or null) and the walk
// (only findings that match count; others are skipped and the replay goes on)
export async function replay(seed: number, recs: Rec[], match: (f: Finding) => boolean = () => true) {
  const w = await Walk.create(seed), d = new Detector(w);
  for (let t = 0; t < recs.length; t++) { w.step(recs[t]); const f = d.check(recs[t]); if (f && match(f)) return { f, w }; }
  return { f: null, w };
}

// ---------------------------------------------------------------- scripted input

function mulberry(seed: number) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const wrapPi = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
// turn toward a yaw; full turn axis is TURN rad/s
const turnTo = (yaw: number, want: number) => q(Math.max(-1, Math.min(1, wrapPi(want - yaw) / (TURN * DT))));

// a phase gets the walk and its own tick count and returns a record, or null when it is done
type Phase = (w: Walk, k: number) => Rec | null;
const goTo = (tx: number, tz: number, run: boolean, max = 1500): Phase => (w, k) => {
  const d = Math.hypot(tx - w.x, tz - w.z);
  if (d < 0.6 || k >= max) return null;
  const want = Math.atan2(tz - w.z, tx - w.x), turn = turnTo(w.yaw, want);
  return [Math.abs(wrapPi(want - w.yaw)) < 0.5 ? 1 : 0, 0, turn, 0, run ? 1 : 0];
};
const face = (tx: number, tz: number): Phase => (w, k) => {
  const want = Math.atan2(tz - w.z, tx - w.x), turn = turnTo(w.yaw, want);
  return k > 40 || turn === 0 ? null : [0, 0, turn, 0, 0];
};
const faceAway = (cx: number, cz: number): Phase => (w, k) => {
  const want = Math.atan2(w.z - cz, w.x - cx), turn = turnTo(w.yaw, want);
  return k > 40 || turn === 0 ? null : [0, 0, turn, 0, 0];
};
const hold = (rec: Rec, ticks: number): Phase => (_w, k) => k < ticks ? rec : null;
const orbit = (cx: number, cz: number, dir: number, ticks: number, run: boolean): Phase => (w, k) => {
  if (k >= ticks) return null;
  const want = Math.atan2(cz - w.z, cx - w.x);
  return [0.35, dir, turnTo(w.yaw, want), 0, run ? 1 : 0];
};
const randomWalk = (r: () => number, ticks: number): Phase => {
  let rec: Rec = [0, 0, 0, 0, 0], left = 0;
  return (_w, k) => {
    if (k >= ticks) return null;
    if (left-- <= 0) { left = 20 + Math.floor(r() * 100); rec = [q(r() * 2 - 1), r() < 0.4 ? q(r() * 2 - 1) : 0, r() < 0.5 ? q(r() * 0.6 - 0.3) : 0, 0, r() < 0.4 ? 1 : 0]; }
    return rec;
  };
};

type Plan = { name: string; phases: Phase[] };
const centre = (os: Ob[]) => [os.reduce((s, o) => s + o.x, 0) / os.length, os.reduce((s, o) => s + o.z, 0) / os.length];

// groups of 2+ obstacles whose surfaces are within the walker's diameter of each other: pockets and gaps
function clusters(w: Walk) {
  const out: Ob[][] = [];
  for (const o of w.obs) {
    const g = near(w, o.x, o.z, 3.5).filter(p => p !== o);
    if (g.length >= 2) out.push([o, ...g]);
  }
  return out;
}
function gaps(w: Walk) {
  const out: [Ob, Ob][] = [];
  for (const a of w.obs) for (const b of near(w, a.x, a.z, 3)) {
    if (b.id <= a.id || a.kind === "block" || b.kind === "block") continue;
    const gap = Math.hypot(a.x - b.x, a.z - b.z) - a.r - b.r;
    if (gap > 0.3 && gap < 2 * R + 0.25) out.push([a, b]);
  }
  return out;
}

function plan(w: Walk, r: () => number): Plan {
  const pick = <T>(xs: T[]) => xs[Math.floor(r() * xs.length)];
  const kind = Math.floor(r() * 7), run = r() < 0.5;
  if (kind === 0) {                              // straight at an obstacle from some angle, then turn and leave
    const o = pick(w.obs), a = r() * Math.PI * 2, s = Math.max(o.r, o.hx, o.hz) + 5;
    return { name: "approach", phases: [goTo(o.x + Math.cos(a) * s, o.z + Math.sin(a) * s, true), face(o.x, o.z), hold([1, 0, 0, 0, run ? 1 : 0], 150), faceAway(o.x, o.z), hold([1, 0, 0, 0, 0], 120)] };
  }
  if (kind === 1) {                              // circle-strafe around a cluster, pressing in a little
    const [cx, cz] = centre(pick(clusters(w)));
    return { name: "orbit", phases: [goTo(cx + 5, cz, true), orbit(cx, cz, r() < 0.5 ? 1 : -1, 500, run), faceAway(cx, cz), hold([1, 0, 0, 0, 0], 120)] };
  }
  if (kind === 2) {                              // push diagonally into a cluster, then try to walk out
    const g = pick(clusters(w)), [cx, cz] = centre(g), a = r() * Math.PI * 2;
    const diag: Rec = [1, r() < 0.5 ? 1 : -1, 0, 0, run ? 1 : 0];
    return { name: "corner", phases: [goTo(cx + Math.cos(a) * 6, cz + Math.sin(a) * 6, true), face(cx, cz), hold([1, 0, 0, 0, 1], 40), hold(diag, 150), faceAway(cx, cz), hold([1, 0, 0, 0, 0], 150)] };
  }
  if (kind === 3) {                              // hug a world edge, strafing into it
    const side = Math.floor(r() * 4), t = r() * 160 - 80, e = HALF - 2;
    const [sx, sz, yaw] = [[e, t, Math.PI / 2], [-e, t, -Math.PI / 2], [t, e, Math.PI], [t, -e, 0]][side];
    return { name: "edge", phases: [goTo(sx, sz, true), face(sx + Math.cos(yaw) * 10, sz + Math.sin(yaw) * 10), hold([1, -1, 0, 0, run ? 1 : 0], 900)] };   // strafe -1 is toward the edge for each heading
  }
  if (kind === 4) {                              // run through a gap about the walker's width
    const gs = gaps(w);
    if (gs.length) {
      const [a, b] = pick(gs), mx = (a.x + b.x) / 2, mz = (a.z + b.z) / 2, nx = -(b.z - a.z), nz = b.x - a.x, l = Math.hypot(nx, nz), s = r() < 0.5 ? 6 : -6;
      return { name: "gap", phases: [goTo(mx + nx / l * s, mz + nz / l * s, true), face(mx, mz), hold([1, 0, 0, 0, 1], 120), faceAway(mx, mz), hold([1, 0, 0, 0, 0], 90)] };
    }
  }
  if (kind === 5) {                              // along the wall into an obstacle that leaves no room to pass it
    const lim = HALF - 2 * R, ext = (o: Ob) => [Math.max(o.r, o.hx), Math.max(o.r, o.hz)];
    const at = w.obs.flatMap(o => {
      const [ex, ez] = ext(o);
      return [o.x + ex > lim ? [o, 0] : null, o.x - ex < -lim ? [o, 1] : null, o.z + ez > lim ? [o, 2] : null, o.z - ez < -lim ? [o, 3] : null].filter(Boolean) as [Ob, number][];
    });
    if (at.length) {
      const [o, side] = pick(at), dir = r() < 0.5 ? 1 : -1, e = HALF - 1.5, back = 10 * dir;
      // start 10 m before it along the wall, heading toward it; strafe -1 or +1 is into the wall
      const [sx, sz] = side < 2 ? [side === 0 ? e : -e, o.z - back] : [o.x - back, side === 2 ? e : -e];
      const [fx, fz] = side < 2 ? [sx, o.z + back] : [o.x + back, sz];
      const yaw = Math.atan2(fz - sz, fx - sx), [wx, wz] = [[1, 0], [-1, 0], [0, 1], [0, -1]][side];
      const into = -Math.sin(yaw) * wx + Math.cos(yaw) * wz > 0 ? 1 : -1;
      return { name: "edge-obstacle", phases: [goTo(sx, sz, true), face(fx, fz), hold([1, into, 0, 0, run ? 1 : 0], 300)] };
    }
  }
  return { name: "random", phases: [randomWalk(r, 2400)] };
}

// run one session: the records it used and its first finding
async function session(seed: number, script: number) {
  const w = await Walk.create(seed), d = new Detector(w), r = mulberry(seed * 7919 + script), p = plan(w, r), recs: Rec[] = [];
  const found = new Map<string, { f: Finding; recs: Rec[] }>();
  for (const ph of p.phases) for (let k = 0; ; k++) {
    const rec = ph(w, k);
    if (!rec || w.t >= 4000) break;
    w.step(rec); recs.push(rec);
    const f = d.check(rec);
    if (!f) continue;
    const b = key(f), had = found.get(b);
    if (!had || (f.kind === "inside" && f.measure.depth > had.f.measure.depth)) found.set(b, { f, recs: recs.slice() });
    if (f.kind === "non-finite") break;   // nothing moves after this
  }
  return { plan: p.name, seed, script, ticks: recs.length, found };
}
// a finding's bucket: a walker centre inside the shape is worse than an overlap, so it is its own kind
// an overlap is bucketed by what it is wedged against, and counted as a bug from that bucket's depth
export const DEPTH: Record<string, number> = { "edge-clip": 0.3, squeeze: 0.2 };
export const key = (f: Finding) => {
  if (f.kind !== "inside") return f.kind;
  const b = f.measure.edge ? "edge-clip" : f.measure.contacts > 1 ? "squeeze" : "inside-single";
  return f.measure.depth > (DEPTH[b] ?? INSIDE) ? b : "inside-shallow";
};

// ---------------------------------------------------------------- shrinking

// keep a bug of the same kind (on the same obstacle, when it names one) reproducing while dropping records
async function shrink(seed: number, recs: Rec[], want: Finding) {
  const same = (f: Finding) => key(f) === key(want) && (want.obstacles.length === 0 || f.obstacles.some(o => want.obstacles.includes(o)));
  const test = async (rs: Rec[]) => (await replay(seed, rs, same)).f;
  let cur = recs.slice(0, want.tick), runs = 0;
  for (let chunk = Math.floor(cur.length / 2); chunk >= 1; chunk = Math.floor(chunk / 2)) {
    for (let at = 0; at + chunk <= cur.length; ) {
      const cand = [...cur.slice(0, at), ...cur.slice(at + chunk)];
      const f = runs++ < 4000 ? await test(cand) : null;
      if (f) cur = cand.slice(0, f.tick); else at += chunk;
    }
  }
  const { f } = await replay(seed, cur, same);
  return { recs: cur.slice(0, f!.tick), f: f!, runs };
}

// ---------------------------------------------------------------- the debugger core: first tick, exactly

// a watch expression that holds on the walker (entity 0) at the bug
function condition(w: Walk, f: Finding) {
  const depth = DEPTH[key(f)] ?? INSIDE;
  if (f.kind === "non-finite") return "nonfinite";
  if (f.kind === "out-of-bounds") return `i == 0 && (abs(Pos.x) > ${HALF - R + 1e-4} || abs(Pos.y) > ${HALF - R + 1e-4})`;
  if (f.kind === "inside") {
    const o = w.obs.find(o => o.id === f.obstacles[0])!;
    if (o.kind !== "block") return `i == 0 && sqrt((Pos.x - ${o.x}) * (Pos.x - ${o.x}) + (Pos.y - ${o.z}) * (Pos.y - ${o.z})) < ${o.r + R - depth}`;
    const dx = `max(abs(Pos.x - ${o.x}) - ${o.hx}, 0)`, dz = `max(abs(Pos.y - ${o.z}) - ${o.hz}, 0)`;
    return `i == 0 && sqrt(${dx} * ${dx} + ${dz} * ${dz}) < ${R - depth}`;
  }
  return null;   // stuck and jitter are about a window of ticks, not one state
}

async function confirm(seed: number, recs: Rec[], f: Finding) {
  const d = await open(SRC, { entities: N, seed, per_tick: ["tick"], viewport: [...VIEW] });
  const inputs = recs.map(([forward, strafe, turn, look, run]) => ({ forward, strafe, turn, look, run: !!run }));
  d.step(inputs.length, inputs);
  const w = await Walk.create(seed), expr = condition(w, f);
  let first = f.tick, how = "detector window";
  if (expr) {
    if (f.kind === "non-finite") { const b = d.bisect(expr, 0, d.end); first = b.first; how = `bisect(${expr}): ${b.probes} probes`; }
    else { d.rewind(0); const h = d.watch(expr, d.end); if (!h.hit) throw new Error(`watch missed ${expr}`); first = h.tick; how = `watch(${expr})`; }
  }
  d.rewind(f.tick);
  return { first, how, hash: d.hash() };
}

// what each bucket is, from reading the per-tick positions and pushes around the findings (see the report)
const DIAGNOSIS: Record<string, { title: string; description: string; rootCause: string; fix: string }> = {
  "edge-clip": {
    title: "Walks through a rock that reaches the world edge",
    description: "Pressing along the world edge into a rock that reaches the edge band, the walker is not stopped at the rock's surface: it slides into the rock along the wall, more than 0.3 m deep at the bug tick. Held, the same input takes it about 0.5 m in (its centre inside the rock) before it rests there. A rock that only just reaches the band is passed entirely, walking along the wall through it (seed 31, rock 43, in the first hunt).",
    rootCause: "tick runs `resolve resolve` and then `[ bound ] each`. push-circle moves the walker out along the line from the rock's centre, which near the wall points mostly out of the world; clamp-world then moves it straight back in, onto the rock. The clamp undoes the push every tick, so only the small along-the-wall part of the push resists the walker, and the forward step wins. Any rock or trunk closer than the walker's diameter (0.8 m) to the edge leaves no room to pass, and the walker goes through it.",
    fix: "Make the walls part of the same solver as the obstacles: after `[ bound ] each`, resolve again and repeat (push-out, clamp) until nothing overlaps, with a cap; if the cap is reached, put the walker back at Prev. Placement can also keep every obstacle either at least 2R inside the bounds or outside them.",
  },
  squeeze: {
    title: "Squeezes through a gap narrower than the walker",
    description: "Pushing into a gap between two obstacles that is narrower than the walker's 0.8 m body, the walker is not stopped at the mouth of the gap: it sinks into one of them a little more each tick, more than 0.2 m at the bug tick. Held, the same input takes it about 0.22 m in, then it wedges there, still 0.1 m inside the rock. Where both sides are round it comes out the other side of a gap it does not fit through (seed 22, rocks 10 and 59, a 0.58 m gap, in the first hunt).",
    rootCause: "resolve pushes out of each obstacle in turn, in slot order (rocks, then trees, then blocks), and tick runs it only twice. In a gap narrower than the walker the two pushes oppose each other: whichever obstacle is resolved last wins, so the walker ends the tick exactly on that one's surface and inside the other. The forward step adds to that overlap every tick, the sideways part of the pushes lets it slide along, and nothing ever rejects the move.",
    fix: "Resolve until no overlap remains (iterate with a cap) and, if the cap is reached, revert to Prev or project the move onto the contact normals (collide and slide) instead of keeping the last push. Summing every push before applying it, or resolving the deepest overlap first, removes the dependence on slot order.",
  },
};

// ---------------------------------------------------------------- main

if (import.meta.main) {
  const arg = (k: string, v: number) => { const i = process.argv.indexOf(k); return i > 0 ? Number(process.argv[i + 1]) : v; };
  const SESSIONS = arg("--sessions", 3000), write = process.argv.includes("--write"), t0 = performance.now();
  const byKind = new Map<string, { seed: number; plan: string; f: Finding; recs: Rec[] }[]>(), plans: Record<string, number> = {};
  let ticks = 0;
  for (let s = 0; s < SESSIONS; s++) {
    const seed = 1 + (s % 100), res = await session(seed, s);
    ticks += res.ticks; plans[res.plan] = (plans[res.plan] ?? 0) + 1;
    for (const [k, v] of res.found) byKind.set(k, [...(byKind.get(k) ?? []), { seed, plan: res.plan, ...v }]);
  }
  const worst = (v: { f: Finding }[]) => v.reduce((a, b) => (b.f.measure.depth ?? 0) > (a.f.measure.depth ?? 0) ? b : a);
  console.log(JSON.stringify({ sessions: SESSIONS, ticks, seconds: +((performance.now() - t0) / 1000).toFixed(1), plans,
    findings: Object.fromEntries([...byKind].map(([k, v]) => [k, { sessions: v.length, seeds: new Set(v.map(x => x.seed)).size, plans: [...new Set(v.map(x => x.plan))], worst: worst(v).f.detail }])) }));

  // one bug per bucket, shrunk; buckets with a diagnosis are saved
  for (const [kind, list] of byKind) {
    // the plainest case: fewest obstacles touching, then the earliest
    const best = list.sort((a, b) => (a.f.measure.contacts ?? 0) - (b.f.measure.contacts ?? 0) || a.f.tick - b.f.tick)[0];
    const s = await shrink(best.seed, best.recs, best.f);
    const c = await confirm(best.seed, s.recs, s.f);
    const { w } = await replay(best.seed, s.recs, f => key(f) === kind);
    const out = { kind, seed: best.seed, plan: best.plan, ticksBefore: best.f.tick, ticks: s.recs.length, shrinkRuns: s.runs, firstTick: c.first, how: c.how,
      hash: c.hash, detail: s.f.detail, measure: s.f.measure };
    console.log(JSON.stringify(out));
    const why = DIAGNOSIS[kind];
    if (!write || !why) continue;
    const o = w.obs.find(o => o.id === s.f.obstacles[0])!;
    await Bun.write(`${BUGS}${kind}.json`, JSON.stringify({
      name: kind, title: why.title, seed: best.seed, entities: N, tick: s.recs.length, hash: c.hash,
      condition: { obstacle: o, depth: +s.f.measure.depth.toFixed(4), threshold: DEPTH[kind], detail: s.f.detail },
      camera: { x: w.x, z: w.z, yaw: w.yaw },
      description: why.description, rootCause: why.rootCause, fix: why.fix,
      found: { plan: best.plan, sessions: list.length, seeds: new Set(list.map(x => x.seed)).size, ticksBeforeShrink: best.f.tick, shrinkRuns: s.runs, firstTick: c.first, how: c.how },
      inputs: rle(s.recs), save: w.save(),
    }, null, 1) + "\n");
  }
}
