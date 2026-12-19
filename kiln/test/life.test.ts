// Entity lifecycle (Cmd + world handler), where filters, pairs/each-pair, std.math, and the honest T@/T!.
import { test, expect } from "bun:test";
import { compile } from "../src/compile";
import { runTests } from "../src/cli";

const MAX = 262144;
async function load(src: string) {
  const c = compile(src);
  expect(c.errors).toEqual([]);
  expect(WebAssembly.validate(c.bytes!)).toBe(true);
  const { instance } = await WebAssembly.instantiate(c.bytes!);
  const ex = instance.exports as any, buf = ex.memory.buffer;
  const i32 = new Int32Array(buf), f32 = new Float32Array(buf), L = c.memory!.life;
  const col = (name: string) => c.memory!.columns.indexOf(name) * MAX;
  const hdr = () => ({ count: i32[L!.count / 4], free: i32[L!.free / 4], cmds: i32[L!.cmds / 4], live: i32[L!.live / 4] });
  const mask = (i: number) => i32[L!.mask / 4 + i];
  return { c, ex, i32, f32, L: L!, col, hdr, mask };
}
const errs = (s: string) => compile(s).errors;

// ---- spawn / despawn ----
const WORLD = `
component Pos v2
component Tag { }
component Hp i32
device Cmd { spawn-a ( Pos -- )  spawn-b ( Pos Tag -- )  spawn-h ( Hp -- )  kill ( Entity -- ) }
layer Host Cmd world ;
: three ( World -- World ) +Cmd  1.0 0.0 Pos Cmd.spawn-a  2.0 0.0 Pos Tag Cmd.spawn-b  3.0 0.0 Pos Cmd.spawn-a ;
system kill-plain ( e:Entity p:Pos -- ) +Cmd  where without Tag  e Cmd.kill ;
system kill-twice ( e:Entity p:Pos -- ) +Cmd  where without Tag  e Cmd.kill  e Cmd.kill ;
system bump ( p:Pos -- Pos )  p  p.y 1.0 f+ >>y ;
system ids ( e:Entity p:Pos -- Pos )  p  e i>f >>x ;
system tagged ( p:Pos -- Pos )  where with Tag  p  p.y 100.0 f+ >>y ;
: kill-then-bump ( World -- World ) +Cmd  [ kill-plain ] each  [ bump ] each ;
: kill2 ( World -- World ) +Cmd  [ kill-twice ] each ;
: abc ( World -- World ) +Cmd  7 Hp Cmd.spawn-h  8 Hp Cmd.spawn-h  9 Hp Cmd.spawn-h ;
: number ( World -- World )  [ ids ] each  [ tagged ] each ;
: wipe ( World -- World )  drop empty-world ;
export three kill-then-bump kill2 abc number wipe`;

test("spawns apply at the end of the export, in emission order, into fresh slots", async () => {
  const w = await load(WORLD);
  const { Pos, Tag, Hp } = w.L.bits;
  w.ex.three(16);
  expect(w.hdr()).toEqual({ count: 3, free: 0, cmds: 0, live: 3 });
  expect([w.mask(0), w.mask(1), w.mask(2), w.mask(3)]).toEqual([1 | Pos, 1 | Pos | Tag, 1 | Pos, 0]);
  expect([...w.f32.subarray(w.col("Pos.x"), w.col("Pos.x") + 3)]).toEqual([1, 2, 3]);
  expect(Hp).toBe(8);
});

test("despawn is deferred: later systems in the same tick still see the entity; then the slot is dead", async () => {
  const w = await load(WORLD);
  w.ex.three(16);
  w.ex["kill-then-bump"](16);
  const y = (i: number) => w.f32[w.col("Pos.y") + i];
  expect([y(0), y(1), y(2)]).toEqual([1, 1, 1]); // bump ran on 0 and 2 although they were despawned
  expect(w.hdr()).toEqual({ count: 3, free: 2, cmds: 0, live: 1 });
  expect([w.mask(0), w.mask(2)]).toEqual([0, 0]);
  w.ex["kill-then-bump"](16); // only entity 1 is left, and it is tagged
  expect([y(0), y(1), y(2)]).toEqual([1, 2, 1]);
});

test("freed slots are reused last-freed first; a double despawn frees once; capacity n drops extra spawns", async () => {
  const w = await load(WORLD);
  w.ex.three(16);
  w.ex.kill2(16);                              // kill 0, 0, 2, 2: the second kill of each is ignored
  expect(w.hdr()).toEqual({ count: 3, free: 2, cmds: 0, live: 1 });
  w.ex.abc(16);                                // free stack [0, 2]: 7 -> slot 2, 8 -> slot 0, 9 -> new slot 3
  const hp = (i: number) => w.i32[w.col("Hp") + i];
  expect([hp(2), hp(0), hp(3)]).toEqual([7, 8, 9]);
  expect(w.hdr()).toEqual({ count: 4, free: 0, cmds: 0, live: 4 });
  w.ex.abc(5);                                 // capacity 5: one more slot, two spawns dropped
  expect(w.hdr()).toEqual({ count: 5, free: 0, cmds: 0, live: 5 });
  expect(hp(4)).toBe(7);
  w.ex.wipe(5);                                // empty-world: header and used slots zeroed
  expect(w.hdr()).toEqual({ count: 0, free: 0, cmds: 0, live: 0 });
  expect([w.mask(0), w.mask(4), hp(4)]).toEqual([0, 0, 0]);
});

test("where with / without, components as implicit filters, Entity gives the slot id", async () => {
  const w = await load(WORLD);
  w.ex.three(16);
  w.ex.abc(16);                                // slots 3..5 have only Hp: ids and tagged skip them
  w.ex.number(16);
  const x = (i: number) => w.f32[w.col("Pos.x") + i], y = (i: number) => w.f32[w.col("Pos.y") + i];
  expect([x(0), x(1), x(2), x(3)]).toEqual([0, 1, 2, 0]);
  expect([y(0), y(1), y(2)]).toEqual([0, 100, 0]);
});

// ---- pairs ----
const PAIRS = `
component Pos v2
component Hit i32
component Big { }
device Cmd { spawn ( Pos -- )  spawn-big ( Pos Big -- )  note ( Hit -- ) }
layer Host Cmd world ;
pairs log ( a:Entity _:Pos & b:Entity _2:Pos -- ) +Cmd  near 10.0  a 1000 i* b i+ Hit Cmd.note ;
pairs big-first ( a:Entity _:Pos & b:Entity _2:Pos -- ) +Cmd  where with Big second without Big  a 1000 i* b i+ Hit Cmd.note ;
pairs push ( p:Pos & q:Pos -- Pos & Pos )  near 10.0  p  p.y 1.0 f+ >>y  q  q.y 10.0 f+ >>y ;
: log-all ( World -- World ) +Cmd  [ log ] each-pair ;
: log-big ( World -- World ) +Cmd  [ big-first ] each-pair ;
: push-all ( World -- World )  [ push ] each-pair ;
export log-all log-big push-all`;

// PAIRS plus a put export that spawns entities at x (Big for the indices in big), exporting put and `exp`
async function pairsWorld(xs: number[], exp: string, big: number[] = []) {
  const spawns = xs.map((x, i) => `${x.toFixed(1)} 0.0 Pos ${big.includes(i) ? "Big Cmd.spawn-big" : "Cmd.spawn"}`).join(" ");
  const w = await load(PAIRS.replace("export log-all log-big push-all", `: put ( World -- World ) +Cmd ${spawns} ;\nexport put ${exp}`));
  w.ex.put(1000);
  return w;
}
const hits = (w: Awaited<ReturnType<typeof load>>, from: number) => [...w.i32.subarray(w.col("Hit") + from, w.col("Hit") + w.hdr().count)];

test("each-pair: every ordered pair i != j within near, i then j ascending, against a brute-force check", async () => {
  let seed = 3;
  const xs = Array.from({ length: 40 }, () => Math.round(((seed = (seed * 48271) % 2147483647) / 2147483647) * 200));
  const w = await pairsWorld(xs, "log-all");
  w.ex["log-all"](1000);
  const want: number[] = [];
  for (let i = 0; i < xs.length; i++) for (let j = 0; j < xs.length; j++)
    if (i !== j && (xs[i] - xs[j]) ** 2 <= 100) want.push(i * 1000 + j);
  expect(want.length).toBeGreaterThan(40);
  expect(hits(w, xs.length)).toEqual(want);
});

test("where first/second filters pick each group", async () => {
  const w = await pairsWorld([0, 1, 2, 3], "log-big", [1, 3]);
  w.ex["log-big"](1000);
  expect(hits(w, 4)).toEqual([1000, 1002, 3000, 3002]);
});

test("pair outputs are stored back to both entities after each call, so later pairs see them", async () => {
  const w = await pairsWorld([0, 1, 50], "push-all");
  w.ex["push-all"](1000);
  // pairs (0,1) then (1,0), still within near after the first moved them apart in y:
  // 0 gets +1 then +10, 1 gets +10 then +1; 2 is out of reach
  const y = w.col("Pos.y");
  expect([w.f32[y], w.f32[y + 1], w.f32[y + 2]]).toEqual([11, 11, 0]);
});

test("pairs without a world handler run over 0..n with no filters", async () => {
  const src = `component Pos v2  component N i32
pairs count ( n:N & q:Pos -- N )  n 1 i+ N ;
: tick ( World -- World )  [ count ] each-pair ;  export tick`;
  const c = compile(src);
  expect(c.errors).toEqual([]);
  const { instance } = await WebAssembly.instantiate(c.bytes!);
  const ex = instance.exports as any, i32 = new Int32Array(ex.memory.buffer), n = c.memory!.columns.indexOf("N") * MAX;
  ex.tick(4);
  expect([...i32.subarray(n, n + 5)]).toEqual([3, 3, 3, 3, 0]);
});

test("lifecycle errors are one-line JSON with K codes and fixes", () => {
  expect(errs(`component Pos v2  component T { }  system s ( p:Pos -- Pos ) where with T  p ;`)[0]).toMatchObject({ error: "K100 syntax", at: { token: "T" } });
  expect(errs(`component Pos v2  device Cmd { s ( Pos -- ) }  layer H Cmd world ;  system s ( p:Pos -- Pos ) where with Nope  p ;`)[0]).toMatchObject({ error: "K110 unknown-word", at: { token: "Nope" } });
  expect(errs(`component Pos v2  device Cmd { bad ( f32 -- ) }  layer H Cmd world ;`)[0]).toMatchObject({ error: "K100 syntax", at: { token: "bad" } });
  expect(errs(`component Pos v2  pairs p ( a:Pos & b:Pos -- )  ;  : t ( World -- World ) [ p ] each ;`)[0]).toMatchObject({ error: "K101 stack-mismatch" });
  expect(errs(`component Pos v2  pairs p ( a:Pos b:Pos -- )  ;`)[0]).toMatchObject({ error: "K100 syntax" });
  expect(errs(`component Vel v2  pairs p ( a:Vel & b:Vel -- ) near 4.0 ;  : t ( World -- World ) [ p ] each-pair ;`)[0]).toMatchObject({ error: "K101 stack-mismatch", at: { token: "p" } });
  expect(errs(`: t ( World -- World ) drop empty-world ;`)[0]).toMatchObject({ error: "K100 syntax", at: { token: "empty-world" } });
});

// ---- determinism over a long run with spawns ----
const CHURN = `
component Pos v2
component Life i32
device Cmd { spawn ( Pos Life -- )  kill ( Entity -- ) }
device Rng { unit ( -- f32 ) }
: xorshift32 ( x:u32 -- u32 )  x  x 13 shl xor :> a  a  a 17 shr xor :> b  b  b 5 shl xor ;
handler seeded for Rng ( seed:u32 )  state s u32 seed  : unit ( -- f32 )  s xorshift32 dup set-s  u32>unit ;  ;
layer Host Cmd world Rng 9u seeded ;
system decay ( e:Entity l:Life -- Life ) +Cmd  l 1 i- :> k  k 0 i<= [ e Cmd.kill ] when  k ;
pairs bump ( p:Pos & q:Pos -- Pos ) near 3.0  p  p.y 1.0 f+ >>y ;
: one ( -- ) +Cmd +Rng  Rng.unit 0.6 f< [ Rng.unit 100.0 f* 0.0 Pos  Rng.unit 40.0 f* f>i 1 i+ Life  Cmd.spawn ] when ;
: tick ( World -- World ) +Cmd +Rng  [ decay ] each  [ bump ] each-pair  one one one ;
export tick`;

test("5,000 ticks of random spawns and despawns: two instances hash the same; the free list stays consistent", async () => {
  const run = async () => {
    const w = await load(CHURN);
    let peak = 0;
    for (let t = 0; t < 5000; t++) { w.ex.tick(48); peak = Math.max(peak, w.hdr().live); }
    const { count, free, live } = w.hdr();
    let h = 0x811c9dc5;
    const words = [...w.i32.subarray(w.L.at / 4, w.L.mask / 4 + count), ...w.i32.subarray(w.L.freeList / 4, w.L.freeList / 4 + free),
      ...w.c.memory!.columns.flatMap((_, k) => [...w.i32.subarray(k * MAX, k * MAX + count)])];
    for (const v of words) { h ^= v; h = Math.imul(h, 0x01000193); }
    // invariants: live = alive masks, free + live = count, the free list holds distinct dead slots
    const alive = [...Array(count).keys()].filter(i => w.mask(i) & 1).length;
    const fl = [...w.i32.subarray(w.L.freeList / 4, w.L.freeList / 4 + free)];
    expect(alive).toBe(live);
    expect(free + live).toBe(count);
    expect(new Set(fl).size).toBe(free);
    expect(fl.every(i => i < count && w.mask(i) === 0)).toBe(true);
    expect(count).toBeLessThanOrEqual(48);
    return { h: h >>> 0, count, live, peak };
  };
  const a = await run(), b = await run();
  expect(a).toEqual(b);
  expect(a.peak).toBe(48); // the run hits capacity, so dropped spawns are exercised too
});

// ---- std.math ----
const MATH = `
component X f32  component Y f32  component S f32  component C f32  component A f32  component M f32
system go ( x:X y:Y -- S C A M )  x fsin S  x fcos C  y x fatan2 A  x y fmod M ;
: tick ( World -- World ) [ go ] each ;  export tick`;
const ulp = (v: number) => { const a = Math.abs(Math.fround(v)); return a < 2 ** -126 ? 2 ** -149 : 2 ** (Math.floor(Math.log2(a)) - 23); };

async function mathRun(xs: number[], ys: number[]) {
  const w = await load(MATH);
  xs.forEach((x, i) => { w.f32[i] = x; w.f32[MAX + i] = ys[i]; });
  w.ex.tick(xs.length);
  const out = (k: number) => [...w.f32.subarray(k * MAX, k * MAX + xs.length)];
  return { s: out(2), c: out(3), a: out(4), m: out(5) };
}

test("fsin fcos fatan2: within 1 f32 ulp of Math.* (measured: under 0.5); fmod equals JS %", async () => {
  let seed = 1;
  const r = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const xs: number[] = [], ys: number[] = [];
  for (let i = 0; i < 100000; i++) {
    xs.push(Math.fround((r() * 2 - 1) * [1, 10, 1000, 1e5][i % 4]));
    ys.push(Math.fround((r() * 2 - 1) * [1, 10, 1000, 0.5][(i >> 2) % 4]));
  }
  const { s, c, a, m } = await mathRun(xs, ys);
  let es = 0, ec = 0, ea = 0;
  xs.forEach((x, i) => {
    es = Math.max(es, Math.abs(s[i] - Math.sin(x)) / ulp(Math.sin(x)));
    ec = Math.max(ec, Math.abs(c[i] - Math.cos(x)) / ulp(Math.cos(x)));
    ea = Math.max(ea, Math.abs(a[i] - Math.atan2(ys[i], x)) / ulp(Math.atan2(ys[i], x)));
    if (Math.abs(x / ys[i]) < 2 ** 29) expect(m[i]).toBe(Math.fround(x % ys[i]));
  });
  expect(Math.max(es, ec, ea)).toBeLessThanOrEqual(1);
  // special values
  const sp = await mathRun([0, -0, -1, Infinity, NaN, 5, -5, 1, 0], [0, -0, 0, Infinity, 1, -3, 3, Infinity, -1]);
  expect(Object.is(sp.s[1], -0)).toBe(true);
  expect(sp.a.slice(0, 4)).toEqual([0, Math.fround(-Math.PI), Math.fround(Math.PI), Math.fround(Math.PI / 4)]);
  expect(Number.isNaN(sp.s[3]) && Number.isNaN(sp.s[4]) && Number.isNaN(sp.m[0]) && Number.isNaN(sp.m[3])).toBe(true);
  expect(sp.m.slice(5, 8)).toEqual([2, -2, 1]);
  expect(Object.is(sp.a[8], Math.fround(Math.atan2(-1, 0)))).toBe(true);
});

test("std.math is bit-identical across two separate module instances", async () => {
  const xs = Array.from({ length: 5000 }, (_, i) => Math.fround(Math.sin(i * 12.9898) * 43758.5453 % 1000));
  const ys = xs.map((x, i) => Math.fround(x * 0.37 + i * 0.01 + 0.5));
  const a = await mathRun(xs, ys), b = await mathRun(xs, ys);
  const bits = (o: typeof a) => [...new Uint32Array(new Float32Array([...o.s, ...o.c, ...o.a, ...o.m]).buffer)];
  expect(bits(a)).toEqual(bits(b));
});

test("v2.add v2.sub v2.len v2.dist (Kiln tests)", async () => {
  const c = compile(`component Pos v2
test add  { 1.0 2.0 Pos 3.0 4.0 v2 }  [ v2.add ]  => { 4.0 6.0 Pos } ;
test sub  { 1.0 2.0 v2 3.0 5.0 v2 }   [ v2.sub ]  => { -2.0 -3.0 v2 } ;
test len  { 3.0 4.0 v2 }              [ v2.len ]  => { 5.0 } ;
test dist { 1.0 1.0 v2 4.0 5.0 v2 }   [ v2.dist ] => { 5.0 } ;
test mod  { -7.5 2.0 }                [ fmod ]    => { -1.5 } ;`, { tests: true });
  expect(c.errors).toEqual([]);
  expect((await runTests(c)).filter(r => r.status !== "pass")).toEqual([]);
});

// ---- the escape hatch: T@ / T! ----
const HATCH = `
component Hp i32
component Probe { at:i32 got:i32 }
device Cmd { spawn ( Hp -- )  probe ( Probe -- )  kill ( Entity -- ) }
layer Host Cmd world ;
: peek ( e:Entity -- i32 ) +World !NoEntity  e Hp@ ;
: safe ( e:Entity -- i32 ) +World  [ e peek ] NoEntity [ -1 ] catch ;
system look ( p:Probe -- Probe ) +World  p  p.at Entity safe >>got ;
: setup ( World -- World ) +Cmd  10 Hp Cmd.spawn  20 Hp Cmd.spawn  1 Entity Cmd.kill ;
: probes ( World -- World ) +Cmd  0 0 Probe Cmd.probe  1 0 Probe Cmd.probe  99 0 Probe Cmd.probe  -5 0 Probe Cmd.probe ;
: tick ( World -- World ) +World  [ look ] each ;
export setup probes tick`;

test("T@ on a dead or out-of-range entity raises NoEntity instead of reading garbage", async () => {
  const w = await load(HATCH);
  // slots: 0 Hp 10; 1 Hp 20, freed at the end of setup, then reused by the first probe (a slot freed in a
  // tick is reused from the next one); the other probes take 2, 3, 4.
  // So entity 1 is alive but holds no Hp: that also raises NoEntity, rather than reading the stale 20.
  const at = w.col("Probe.at"), got = w.col("Probe.got");
  const probes = () => [1, 2, 3, 4].map(i => [w.i32[at + i], w.i32[got + i]]);
  w.ex.setup(16);
  w.ex.probes(16);
  w.ex.tick(16);
  expect(probes()).toEqual([[0, 10], [1, -1], [99, -1], [-5, -1]]);
});

test("T@ / T! need +World (K102), raise !NoEntity (K103 if uncaught), take an Entity, and are K111 warnings", () => {
  const base = `component Hp i32\n`;
  expect(errs(base + `: f ( e:Entity -- i32 ) !NoEntity  e Hp@ ;`)[0]).toMatchObject({ error: "K102 missing-need", word: "f", fix: "add +World to the signature of f" });
  expect(errs(base + `: f ( e:Entity -- i32 ) +World  e Hp@ ;`)[0]).toMatchObject({ error: "K103 unhandled-fail", word: "f" });
  expect(errs(base + `: f ( i:i32 -- i32 ) +World !NoEntity  i Hp@ ;`)[0]).toMatchObject({ error: "K101 stack-mismatch", expected: ["Entity"] });
  const c = compile(base + `: f ( e:Entity -- i32 ) +World !NoEntity  e Hp@ ;\n: g ( v:Hp e:Entity -- ) +World !NoEntity\n  v e Hp! ;`);
  expect(c.errors).toEqual([]);
  expect(c.warnings!.map(w => [w.error, w.word, (w.at as any).line, (w as any).severity])).toEqual([
    ["K111 escape-hatch", "f", 2, "warning"], ["K111 escape-hatch", "g", 4, "warning"]]);
});

test("kiln check prints each K111 warning as a JSON line and counts them", async () => {
  const dir = new URL("../", import.meta.url).pathname, file = `${dir}build/hatch.kiln`;
  await Bun.write(file, HATCH);
  const p = Bun.spawnSync(["bun", "run", "src/cli.ts", "check", file], { cwd: dir });
  const lines = p.stdout.toString().trim().split("\n").map(l => JSON.parse(l));
  expect(lines[0]).toMatchObject({ error: "K111 escape-hatch", word: "peek", severity: "warning", at: { line: 6, token: "Hp@" } });
  expect(lines.at(-1)).toMatchObject({ ok: true, warnings: 1 });
});
