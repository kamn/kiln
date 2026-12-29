// Events (src/events.ts) and aggregation queries (src/query.ts): next-tick delivery, order, overflow,
// snapshots/rollback, migration, emits in tests, every aggregate (ties, empty sets), effect checking.
import { test, expect, describe } from "bun:test";
import { compile, type Compiled } from "../src/compile";
import { runTests } from "../src/cli";
import { load, snapshot, restore, hash, type Sim } from "../src/host";
import { bind } from "../runtime/bind";
import { meta } from "../runtime/meta";
import { program } from "../src/modules";
import { readEvents } from "../src/events";
import { open, reload } from "../src/reload";

const root = new URL("../", import.meta.url).pathname;
const N = 64;

// rocks emit Hit while Pad.fire? is held; the reader spawns a Mark copying the event, so delivery is visible
const game = (order = "[ on-hit ] each-event  [ shout ] each", cap = 4, extra = "") => `
const MAX-ENTITIES ${N}
component Pos  v2
component Rock { radius:f32 }
component Mark { rock:i32 seq:i32 }
${extra}
event Hit { rock:Entity seq:i32 } cap ${cap}
device Cmd { spawn-rock ( Pos Rock -- )  spawn-mark ( Mark -- )  despawn ( Entity -- ) }
input Pad { fire:held }
layer Host  Cmd world ;
system shout ( e:Entity k:Rock -- ) +Hit +Pad  Pad.fire? [ e  k.radius f>i  Hit.emit ] when ;
: on-hit ( h:Hit -- ) +Cmd  h.rock h.seq Mark Cmd.spawn-mark ;
: tick ( World -- World ) +Hit +Cmd +Pad  ${order} ;
: rock ( x:f32 r:f32 -- ) +Cmd  x 0.0 Pos  r Rock  Cmd.spawn-rock ;
: reset ( World -- World ) +Cmd  drop empty-world  1.0 10.0 rock  2.0 20.0 rock  3.0 30.0 rock ;
export reset tick
`;

const build = (src: string) => { const c = compile(src); if (c.errors.length) throw new Error(JSON.stringify(c.errors)); return c; };
async function boot(c: Compiled) { const sim = await load(c.bytes!); sim.exports.reset(N); return sim; }
const tick = (sim: Sim, c: Compiled, fire: boolean) => { new Uint32Array(sim.memory.buffer)[c.memory!.input / 4] = fire ? 1 : 0; sim.exports.tick(N); };
const pending = (sim: Sim, c: Compiled) => readEvents(sim.memory, c.memory!.events!, "Hit");
// the Mark entities, in slot order: [rock, seq]
function marks(sim: Sim, c: Compiled) {
  const L = c.memory!.life!, u = new Uint32Array(sim.memory.buffer), i32 = new Int32Array(sim.memory.buffer), M = c.memory!.max;
  const col = (n: string) => c.memory!.columns.indexOf(n) * M;
  const out: number[][] = [];
  for (let i = 0; i < u[L.count / 4]; i++) if (u[L.mask / 4 + i] & L.bits.Mark) out.push([i32[col("Mark.rock") + i], i32[col("Mark.seq") + i]]);
  return out;
}

describe("events", () => {
  test("emitted this tick, read next tick, in emission order, then gone", async () => {
    const c = build(game(undefined, 8)), sim = await boot(c);
    tick(sim, c, true);
    expect(pending(sim, c)).toEqual({ count: 3, dropped: 0, records: [[0, 10], [1, 20], [2, 30]] });
    expect(marks(sim, c)).toEqual([]);                       // not read in the tick that emitted them
    tick(sim, c, false);
    expect(pending(sim, c).count).toBe(0);
    expect(marks(sim, c)).toEqual([[0, 10], [1, 20], [2, 30]]); // read once, in order
    tick(sim, c, false);
    expect(marks(sim, c).length).toBe(3);                    // and not again
  });

  test("reader before or after the emitter in the tick: identical states every tick", async () => {
    const a = build(game("[ on-hit ] each-event  [ shout ] each", 8)), b = build(game("[ shout ] each  [ on-hit ] each-event", 8));
    expect(a.memory!.snapshot.hash).toBe(b.memory!.snapshot.hash);
    const sa = await boot(a), sb = await boot(b);
    for (let t = 0; t < 10; t++) { const f = t % 3 !== 2; tick(sa, a, f); tick(sb, b, f); expect(hash(sb)).toBe(hash(sa)); }
    expect(marks(sa, a).length).toBeGreaterThan(0);
  });

  test("overflow: past cap the event is dropped and counted", async () => {
    const c = build(game(undefined, 2)), sim = await boot(c);
    tick(sim, c, true);
    expect(pending(sim, c)).toEqual({ count: 2, dropped: 1, records: [[0, 10], [1, 20]] });
    tick(sim, c, true);
    expect(pending(sim, c).dropped).toBe(2);                 // cumulative, and in the state
  });

  test("snapshot with pending events: save, step k, restore, re-step gives the same hashes (rollback)", async () => {
    const c = build(game(undefined, 8)), sim = await boot(c);
    tick(sim, c, true);
    const saved = snapshot(sim), h0 = hash(sim);
    const inputs = [false, true, false, false, true, false];
    const run = () => inputs.map(f => (tick(sim, c, f), hash(sim)));
    const first = run();
    restore(sim, saved);
    expect(hash(sim)).toBe(h0);
    expect(pending(sim, c).count).toBe(3);
    expect(run()).toEqual(first);
    // the pending events are part of the hash: same world, no pending events, different hash
    const fresh = await boot(c);
    tick(fresh, c, false);
    const other = await boot(c);
    tick(other, c, true);
    expect(hash(other)).not.toBe(hash(fresh));
    // a snapshot restored into a fresh instance delivers the events there
    const into = await load(c.bytes!);
    restore(into, saved);
    tick(into, c, false);
    expect(marks(into, c)).toEqual([[0, 10], [1, 20], [2, 30]]);
  });

  test("empty-world drops pending events: a reset equals a fresh instance", async () => {
    const c = build(game(undefined, 8)), sim = await boot(c);
    tick(sim, c, true); tick(sim, c, true);
    sim.exports.reset(N);
    expect(hash(sim)).toBe(hash(await boot(c)));
  });

  test("hot reload migrates pending events by name; changed fields reset the queue with a warning", async () => {
    const s = await open(game(undefined, 8));
    s.sim.exports.reset(N);
    const fire = (on: boolean) => { new Uint32Array(s.sim.memory.buffer)[s.build.compiled.memory!.input / 4] = on ? 1 : 0; s.sim.exports.tick(N); };
    fire(true);
    let r = await reload(s, game(undefined, 2, "component Extra f32"));   // new component, smaller cap
    if (!r.ok) throw new Error(JSON.stringify(r.errors));
    expect(r.report.events).toEqual({ kept: ["Hit"], reset: [] });
    const p = readEvents(s.sim.memory, s.build.compiled.memory!.events!, "Hit");
    expect(p).toEqual({ count: 2, dropped: 1, records: [[0, 10], [1, 20]] });
    fire(false);
    expect(marks(s.sim, s.build.compiled)).toEqual([[0, 10], [1, 20]]);
    fire(true);
    r = await reload(s, game(undefined, 8).replace("event Hit { rock:Entity seq:i32 }", "event Hit { rock:Entity seq:f32 }").replace("k.radius f>i", "k.radius").replace("h.seq Mark", "h.seq f>i Mark"));
    if (!r.ok) throw new Error(JSON.stringify(r.errors));
    expect(r.report.events).toEqual({ kept: [], reset: ["Hit"] });
    expect(r.report.warnings.some(w => w.includes("event Hit changed its fields"))).toBe(true);
  });

  test("emits Hit { ... } in Kiln tests: pass, wildcard, silence, and a readable failure", async () => {
    const src = game() + `
test shouts   { 2 Entity 5.0 Rock }  [ shout ]  =>  { }  emits Hit { Hit 2 5 } ;
test any-seq  { 2 Entity 5.0 Rock }  [ shout ]  =>  { }  emits Hit { Hit 2 _ } ;
test silent   { }  [ ]  =>  { }  emits Hit { } ;
test wrong    { 2 Entity 5.0 Rock }  [ shout ]  =>  { }  emits Hit { Hit 3 0 } ;`;
    // tests run with an all-zero Pad record, so shout is quiet: an emitter that always fires instead
    const c = compile(src.replace("Pad.fire? [ e  k.radius f>i  Hit.emit ] when", "e  k.radius f>i  Hit.emit  Pad.fire? drop"), { tests: true });
    expect(c.errors).toEqual([]);
    const rs = Object.fromEntries((await runTests(c)).map(r => [r.test, r]));
    expect(rs.shouts.status).toBe("pass");
    expect(rs["any-seq"].status).toBe("pass");
    expect(rs.silent.status).toBe("pass");
    expect(rs.wrong).toMatchObject({ status: "fail", error: "emits", message: "expected Hit { Hit 3 0 } but the test emitted Hit { Hit 2 5 }" });
    const err = (t: string) => compile(game() + t, { tests: true }).errors[0]?.error;
    expect(err(`test a { } [ ] => { } emits Hit { Hit 1 } ;`)).toBe("K101 stack-mismatch");
    expect(err(`test a { } [ ] => { } emits Hit { 1 2 } ;`)).toBe("K100 syntax");
    expect(err(`test a { } [ ] => { } emits Hit { Hit 1 nope } ;`)).toBe("K110 unknown-word");
  });

  test("effects: emit and each-event need +Hit (K102/K104); bad readers and names are reported", () => {
    const err = (src: string) => compile(src).errors[0];
    const base = `component Rock { radius:f32 }\nevent Hit { rock:Entity }\n`;
    expect(err(base + `system s ( e:Entity k:Rock -- )  e Hit.emit ;`)).toMatchObject({ error: "K102 missing-need", fix: "add +Hit to the signature of s" });
    expect(err(base + `system s ( e:Entity k:Rock -- ) +Hit  ;`).error).toBe("K104 unused-effect");
    expect(err(base + `: r ( h:Hit -- ) ;\n: t ( World -- World )  [ r ] each-event ;`)).toMatchObject({ error: "K102 missing-need", fix: "add +Hit to the signature of t" });
    expect(err(base + `: r ( x:f32 -- ) ;\n: t ( World -- World ) +Hit [ r ] each-event ;`).error).toBe("K101 stack-mismatch");
    expect(err(base + `: r ( h:Hit -- ) ;\n: t ( -- ) +Hit [ r ] each-event ;`).error).toBe("K101 stack-mismatch"); // needs World
    expect(err(`component Hit f32\nevent Hit { a:i32 }`).error).toBe("K100 syntax");
    expect(err(`event Hit { a:nope }`).error).toBe("K110 unknown-word");
    expect(compile(`event Over { }\n: t ( World -- World ) +Over  Over.emit ;\nexport t`).errors).toEqual([]); // zero fields
  });
});

// ---- aggregates ----
const world = `
const MAX-ENTITIES ${N}
component Pos   v2
component Rock  { radius:f32 }
component Hp    i32
component Probe { count:i32 big:i32 sum:f32 lo:f32 hi:f32 any:bool all:bool first:i32 near:i32 dist:f32 hsum:i32 hlo:i32 hhi:i32 tie:i32 none:i32 nd:f32 }
device Cmd { spawn-rock ( Pos Rock Hp -- )  spawn-probe ( Probe -- )  spawn-ghost ( Pos -- ) }
layer Host  Cmd world ;
system rock?  ( k:Rock -- ) ;
system big?   ( k:Rock -- bool )  k.radius 15.0 f> ;
system radius ( k:Rock -- f32 )  k.radius ;
system hp     ( h:Hp -- i32 )  h ;
system huge?  ( k:Rock -- bool )  k.radius 100.0 f> ;
system probe ( p:Probe -- Probe ) +World
  [ rock? ] count  [ big? ] count  [ radius ] sum  [ radius ] min  [ radius ] max  [ big? ] any  [ big? ] all  [ big? ] first
  10.0 0.0 v2 [ rock? ] nearest :> d :> e  e d  [ hp ] sum  [ hp ] min  [ hp ] max
  5.0 5.0 v2 [ rock? ] nearest drop  [ huge? ] first  0.0 0.0 v2 [ huge? ] nearest :> nd :> ne  nd
  Probe ;
: tick ( World -- World ) +World  [ probe ] each ;
: rock ( x:f32 y:f32 r:f32 h:i32 -- ) +Cmd  x y Pos  r Rock  h Hp  Cmd.spawn-rock ;
: reset ( World -- World ) +Cmd
  drop empty-world  0 0 0.0 0.0 0.0 false false 0 0 0.0 0 0 0 0 0 0.0 Probe Cmd.spawn-probe
  0.0 0.0 10.0 -3 rock  10.0 10.0 20.0 7 rock  0.0 10.0 30.0 2 rock  10.0 1.0 Pos Cmd.spawn-ghost ;
export reset tick
test empty { }  [ [ rock? ] count  [ radius ] sum  [ radius ] min  [ radius ] max  [ big? ] any  [ big? ] all  [ big? ] first  0.0 0.0 v2 [ rock? ] nearest ]
  =>  { 0 0.0 1.0 0.0 f/  -1.0 0.0 f/  false true -1 Entity -1 Entity 1.0 0.0 f/ } ;
`;

describe("aggregates", () => {
  test("count sum min max any all first nearest over live entities, with ties and empty sets", async () => {
    const c = build(world), sim = await boot(c);
    sim.exports.tick(N);
    const M = c.memory!.max, col = (n: string) => c.memory!.columns.indexOf(n) * M;
    const i32 = new Int32Array(sim.memory.buffer), f32 = new Float32Array(sim.memory.buffer);
    const get = (f: string, t = "i") => (t === "f" ? f32 : i32)[col(`Probe.${f}`)];   // the probe is slot 0
    // rocks: slot 1 r10 hp-3 at (0,0), slot 2 r20 hp7 at (10,10), slot 3 r30 hp2 at (0,10); slot 4 has Pos but no Rock
    expect([get("count"), get("big"), get("sum", "f"), get("lo", "f"), get("hi", "f")]).toEqual([3, 2, 60, 10, 30]);
    expect([get("any"), get("all"), get("first")]).toEqual([1, 0, 2]);
    expect([get("near"), get("dist", "f")]).toEqual([1, 10]);            // (10,0): rocks 1 and 2 are both 10 away: the tie goes to slot 1
    expect([get("hsum"), get("hlo"), get("hhi")]).toEqual([6, -3, 7]);
    expect(get("tie")).toBe(1);                                          // (5,5) is equidistant from all three rocks: slot 1
    expect([get("none"), get("nd", "f")]).toEqual([-1, Infinity]);       // no rock is huge
    expect((await runTests(compile(world, { tests: true }))).map(r => r.status)).toEqual(["pass"]); // empty world in tests
  });

  test("despawned entities stop counting", async () => {
    const src = world.replace("spawn-ghost ( Pos -- ) }", "spawn-ghost ( Pos -- )  despawn ( Entity -- ) }")
      .replace(": tick ( World -- World ) +World  [ probe ] each ;", ": tick ( World -- World ) +World +Cmd  [ probe ] each  [ kill ] each ;\nsystem kill ( e:Entity k:Rock -- ) +Cmd  k.radius 25.0 f> [ e Cmd.despawn ] when ;");
    const c = build(src), sim = await boot(c), col = c.memory!.columns.indexOf("Probe.count") * c.memory!.max;
    sim.exports.tick(N);
    expect(new Int32Array(sim.memory.buffer)[col]).toBe(3);
    sim.exports.tick(N);
    expect(new Int32Array(sim.memory.buffer)[col]).toBe(2);
  });

  test("without a world handler a query runs over entities 0..n", async () => {
    const c = build(`component Rock f32\ncomponent Sum f32\nsystem r ( k:Rock -- f32 ) k ;\nsystem s ( -- Sum ) +World  [ r ] sum Sum ;\nexport s`);
    const sim = await load(c.bytes!), f = new Float32Array(sim.memory.buffer), M = c.memory!.max;
    [1, 2, 4, 8].forEach((v, i) => f[i] = v);
    sim.exports.s(3);
    expect(f[M]).toBe(7);
  });

  test("effects and shapes: +World (K102/K104), contracts (K113), each over a query (K101), wrong system shape (K101)", () => {
    const err = (src: string) => compile(`component Rock { radius:f32 }\nsystem rock? ( k:Rock -- ) ;\nsystem r ( k:Rock -- f32 ) k.radius ;\n` + src).errors[0];
    expect(err(`: n ( -- i32 )  [ rock? ] count ;`)).toMatchObject({ error: "K102 missing-need", fix: "add +World to the signature of n" });
    expect(err(`: n ( -- i32 ) +World  1 ;`).error).toBe("K104 unused-effect");
    expect(err(`: n ( x:i32 -- i32 ) requires [ drop [ rock? ] count 0 i> ]  x ;`).error).toBe("K113 impure-contract");
    expect(err(`: t ( World -- World )  [ r ] each ;`).error).toBe("K101 stack-mismatch");
    expect(err(`: n ( -- i32 ) +World  [ r ] count ;`).error).toBe("K101 stack-mismatch");     // count wants a filter or predicate
    expect(err(`: n ( -- bool ) +World  [ rock? ] any ;`).error).toBe("K101 stack-mismatch");  // any wants a predicate
    expect(err(`: n ( -- Entity f32 ) +World  0.0 0.0 v2 [ rock? ] nearest ;`).error).toBe("K110 unknown-word"); // no Pos component
  });
});

test("programs without events or queries: no events layout and no events key in the snapshot hash", () => {
  const c = compile(require("fs").readFileSync(root + "examples/cubes.kiln", "utf8"), { dir: root + "examples" });
  expect(c.memory!.events).toBeUndefined();
  expect("events" in c.memory!.snapshot).toBe(false);
});

// ---- asteroids (examples/asteroids/asteroids.kiln): Hit and Crash events; test/asteroids.test.ts covers the rest ----
describe("asteroids events", async () => {
  const src = await Bun.file(root + "examples/asteroids/asteroids.kiln").text();
  const c = build(src), AN = 128;
  const rng = (seed: number) => { let s = seed >>> 0 || 1; return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; }; };
  const boot = async (seed = 42) => { const sim = await load(c.bytes!); sim.exports.reset(AN, seed); return sim; };
  const step = (sim: Sim, thrust: boolean, fire: boolean, turn: number) => {
    const at = c.memory!.input / 4, u = new Uint32Array(sim.memory.buffer);
    u[at] = +thrust; u[at + 1] = +fire; new Float32Array(sim.memory.buffer)[at + 2] = turn;
    sim.exports.tick(AN, 1 / 60);
  };
  const points = (sim: Sim) => new Int32Array(sim.memory.buffer)[c.memory!.resources!["Score.points"].at / 4];

  test("a Hit is scored by its reader one tick later", async () => {
    const sim = await boot();
    let t = 0;
    for (; t < 3600; t++) { step(sim, false, t % 5 === 0, 0.7); if (readEvents(sim.memory, c.memory!.events!, "Hit").count) break; }
    expect(t).toBeLessThan(3600);
    const before = points(sim), hits = readEvents(sim.memory, c.memory!.events!, "Hit").count;
    step(sim, false, false, 0);
    expect(points(sim)).toBe(before + hits);
  });

  test("rollback across a tick with pending Hit events replays exactly", async () => {
    const sim = await boot(), r = rng(3);
    let t = 0;
    for (; t < 3600; t++) { step(sim, false, t % 5 === 0, 0.7); if (readEvents(sim.memory, c.memory!.events!, "Hit").count) break; }
    expect(t).toBeLessThan(3600);
    const saved = snapshot(sim), inputs = Array.from({ length: 30 }, () => [r() < 0.5, r() < 0.2, r() * 2 - 1] as const);
    const go = () => inputs.map(([a, b, d]) => (step(sim, a, b, d), hash(sim)));
    const first = go();
    restore(sim, saved);
    expect(go()).toEqual(first);
  });
});

test("argmin and argmax work with nested positions, numeric ties and empty queries", async () => {
  const src = `
const MAX-ENTITIES 4
component Actor { pos:v2 rank:i32 }
resource Result { best:i32 d:f32 last:i32 score:i32 }
system distance ( a:Actor -- f32 ) a.pos v2.len ;
system rank ( a:Actor -- i32 ) a.rank ;
: select ( World -- World ) +World +Result
  [ distance ] argmin Result.set-d Result.set-best
  [ rank ] argmax Result.set-score Result.set-last ;
export select
test empty { } [ [ distance ] argmin [ rank ] argmax ] => { -1 Entity 1.0 0.0 f/ -1 Entity -2147483648 } ;
`;
  const c = build(src), sim = await load(c.bytes!), k = bind(sim, meta(program(src), c));
  k.columns["Actor.pos.x"].set([NaN, 4, 4, 9]);
  k.columns["Actor.rank"].set([-9, -8, -4, -4]);
  sim.exports.select(4);
  const r = k.resources;
  expect([r["Result.best"], r["Result.d"], r["Result.last"], r["Result.score"]]).toEqual([1, 4, 2, -4]);
  expect((await runTests(compile(src, { tests: true }))).map(r => r.status)).toEqual(["pass"]);
  expect(compile(src.replace("distance ( a:Actor -- f32 ) a.pos v2.len", "distance ( a:Actor -- bool ) true")).errors[0].error).toContain("K101");
});

test("an exported draw can't take the tick's events (K100), directly, through a word or from a scene", () => {
  const src = (tail: string) => `event Hit { n:i32 }
resource R i32
: on-hit ( h:Hit -- ) +R  h.n R.set ;
: read ( World -- World ) +Hit +R  [ on-hit ] each-event ;
: play ( World -- World ) +Hit +R  read  1 Hit.emit ;
${tail}`;
  const first = (s: string) => compile(src(s)).errors[0]?.error;
  expect(first(": tick ( World -- World ) +Hit +R  play ;\nexport tick")).toBeUndefined();
  expect(first(": tick ( World -- World ) +Hit +R  play ;\n: draw ( World -- World ) +Hit +R  read ;\nexport tick draw")).toBe("K100 syntax");
  expect(first("scene Main tick play draw read ;\nexport tick draw")).toBe("K100 syntax");
});
