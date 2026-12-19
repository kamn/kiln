// Global resources (src/resources.ts) and spawn ports that return the new entity's id (src/life.ts).
import { test, expect } from "bun:test";
import { compile } from "../src/compile";
import { runTests } from "../src/cli";
import { load, snapshot, restore, hash, save } from "../src/host";
import { open, reload } from "../src/reload";

const errs = (s: string) => compile(s).errors;

// ---- resources ----
const GAME = `
resource Score { points:i32 deaths:i32 lives:i32 3 }
resource Clock f32 0.5
component Pos v2
device Cmd { spawn ( Pos -- ) }
layer Host Cmd world ;
: score ( k:i32 -- ) +Score  Score.points k i+ Score.set-points ;
system tally ( p:Pos -- ) +Score  1 score ;
: tick ( World -- World ) +Score +Clock  [ tally ] each  Clock.get 0.25 f+ Clock.set  10 score ;
: reset ( World -- World ) +Score +Clock +Cmd  drop empty-world  Score.reset  Clock.reset  1.0 1.0 Pos Cmd.spawn  2.0 2.0 Pos Cmd.spawn ;
: lose ( World -- World ) +Score  Score.lives 1 i- Score.set-lives  Score.deaths 1 i+ Score.set-deaths ;
: alive? ( -- bool ) +Score  Score.lives 0 i> ;
: spend ( -- i32 ) +Score
  requires [ Score.lives 0 i> ]                        # contracts may read a resource
  Score.lives 1 i- :> l  l Score.set-lives  l ;
export reset tick lose
test starts-at-initial  { }  [ Score.points Score.lives Clock.get ]  =>  { 0 3 0.5 } ;
test add-five           { 5 }  [ score Score.points ]  =>  { 5 } ;
test add-five-again     { 5 }  [ score Score.points ]  =>  { 5 } ;   # each test starts from the initial values
test spend-one          { }  [ spend spend ]  =>  { 2 1 } ;
test reset-restores     { }  [ 7 score  Score.reset  Score.points ]  =>  { 0 } ;`;

test("resource declarations, access words, Kiln tests, and the per-test reset", async () => {
  const c = compile(GAME, { tests: true });
  expect(c.errors).toEqual([]);
  expect((await runTests(c)).filter(r => r.status !== "pass")).toEqual([]);
  expect(c.memory!.snapshot.state.slots).toEqual(["n:i32", "Score.points:i32", "Score.deaths:i32", "Score.lives:i32", "Clock:f32"]);
  expect(Object.keys(c.memory!.resources!)).toEqual(["Score.points", "Score.deaths", "Score.lives", "Clock"]);
  // a contract that reads a resource fails like any other: spend with no lives left is K201
  const c2 = compile(GAME.replace("lives:i32 3", "lives:i32 0"), { tests: true });
  expect((await runTests(c2)).find(r => r.test === "spend-one")).toMatchObject({ status: "fail", error: "K201 contract-failed", word: "spend", clause: "requires" });
});

test("resources are effects: K102 without +R, K104 for an unused +R, K113 for a write in a contract; typed declarations", () => {
  const base = `resource Score { points:i32 }\nresource Clock f32\n`;
  expect(errs(base + `: f ( -- i32 )  Score.points ;`)[0]).toMatchObject({ error: "K102 missing-need", fix: "add +Score to the signature of f" });
  expect(errs(base + `: f ( k:i32 -- )  k Score.set-points ;`)[0]).toMatchObject({ error: "K102 missing-need" });
  expect(errs(base + `: f ( -- )  Clock.reset ;`)[0]).toMatchObject({ error: "K102 missing-need", fix: "add +Clock to the signature of f" });
  expect(errs(base + `: f ( -- i32 ) +Score +Clock  Score.points ;`)[0]).toMatchObject({ error: "K104 unused-effect", at: { token: "+Clock" } });
  expect(errs(base + `: f ( -- f32 ) +Score  Score.points ;`)[0]).toMatchObject({ error: "K101 stack-mismatch" });
  expect(errs(base + `: f ( -- ) +Score  1.5 Score.set-points ;`)[0]).toMatchObject({ error: "K101 stack-mismatch" });
  expect(errs(base + `: f ( -- i32 ) +Score  Score.score ;`)[0]).toMatchObject({ error: "K110 unknown-word", fix: expect.stringContaining("points set-points reset") });
  expect(errs(base + `: f ( x:i32 -- i32 ) ensures [ drop 1 Score.set-points true ]  x ;`)[0]).toMatchObject({ error: "K113 impure-contract", word: "f", clause: "ensures" });
  expect(errs(base + `: f ( x:i32 -- i32 ) ensures [ Score.points i> ]  x ;`)).toEqual([]);
  expect(errs(`resource Bad { p:v2 }`)[0]).toMatchObject({ error: "K101 stack-mismatch", fix: expect.stringContaining("scalar") });
  expect(errs(`resource Bad f32 3`)[0]).toMatchObject({ error: "K101 stack-mismatch", at: { token: "3" } });
  expect(errs(`resource Ok { e:Entity -1 b:bool true u:u32 7 }`)).toEqual([]);
  expect(errs(`component Score i32\nresource Score i32`)[0]).toMatchObject({ error: "K100 syntax" });
  expect(errs(`resource Score { points }`)[0]).toMatchObject({ error: "K100 syntax" });
  // a test or export needs no layer entry for a resource
  expect(errs(base + `: tick ( World -- World ) +Score  Score.points 1 i+ Score.set-points ;\nexport tick\ntest t { } [ Score.points ] => { 0 } ;`)).toEqual([]);
});

async function boot(src = GAME) {
  const c = compile(src);
  expect(c.errors).toEqual([]);
  const sim = await load(c.bytes!), R = c.memory!.resources!, dv = () => new DataView(sim.memory.buffer);
  const get = (k: string) => R[k].type === "f32" ? dv().getFloat32(R[k].at, true) : dv().getInt32(R[k].at, true);
  return { c, sim, ex: sim.exports, get };
}

test("resources are in snapshots, hashes, rollback and saves", async () => {
  const a = await boot();
  a.ex.reset(16);
  expect([a.get("Score.points"), a.get("Score.lives"), a.get("Clock")]).toEqual([0, 3, 0.5]);
  a.ex.tick(16); // two entities tally 1 each, then 10
  expect([a.get("Score.points"), a.get("Clock")]).toEqual([12, 0.75]);
  const saved = snapshot(a.sim), h = hash(a.sim);
  a.ex.lose(16);
  expect([a.get("Score.lives"), a.get("Score.deaths")]).toEqual([2, 1]);
  expect(hash(a.sim)).not.toBe(h);           // a resource-only change changes the hash
  restore(a.sim, saved);
  expect([a.get("Score.lives"), a.get("Score.deaths"), a.get("Score.points")]).toEqual([3, 0, 12]);
  expect(hash(a.sim)).toBe(h);
  // rollback: save, step k, restore, re-step: same hashes
  for (let k = 1; k <= 5; k++) {
    const s = snapshot(a.sim), seen: number[] = [];
    for (let j = 0; j < k; j++) { a.ex.tick(16); if (j % 2) a.ex.lose(16); seen.push(hash(a.sim)); }
    restore(a.sim, s);
    for (let j = 0; j < k; j++) { a.ex.tick(16); if (j % 2) a.ex.lose(16); expect(hash(a.sim)).toBe(seen[j]); }
  }
  // a save string carries them into a fresh instance
  const b = await boot();
  restore(b.sim, save(a.sim));
  expect([b.get("Score.points"), b.get("Score.lives"), b.get("Clock")]).toEqual([a.get("Score.points"), a.get("Score.lives"), a.get("Clock")]);
  // reset puts them back to the declared values: same hash as a fresh instance after reset
  a.ex.reset(16);
  const fresh = await boot();
  fresh.ex.reset(16);
  expect(hash(a.sim)).toBe(hash(fresh.sim));
});

test("hot reload carries resources by name: kept values survive reordering and new fields, new ones start at their initial value", async () => {
  const s = await open(GAME);
  s.sim.exports.reset(16);
  for (let t = 0; t < 3; t++) s.sim.exports.tick(16);
  s.sim.exports.lose(16);
  const R = () => s.build.compiled.memory!.resources!, v = (k: string) => {
    const dv = new DataView(s.sim.memory.buffer), r = R()[k];
    return r.type === "f32" ? dv.getFloat32(r.at, true) : dv.getInt32(r.at, true);
  };
  expect([v("Score.points"), v("Score.lives"), v("Score.deaths"), v("Clock")]).toEqual([36, 2, 1, 1.25]);
  // fields reordered, a new field with an initial value, a new resource, Clock moved first
  const next = GAME.replace("resource Score { points:i32 deaths:i32 lives:i32 3 }\nresource Clock f32 0.5",
    "resource Clock f32 0.5\nresource Wave i32 4\nresource Score { lives:i32 3 bonus:i32 9 deaths:i32 points:i32 }");
  const r: any = await reload(s, next);
  expect(r.ok).toBe(true);
  expect(r.report.slots.added).toEqual(["Wave:i32", "Score.bonus:i32"]);
  expect([v("Score.points"), v("Score.lives"), v("Score.deaths"), v("Clock"), v("Score.bonus"), v("Wave")]).toEqual([36, 2, 1, 1.25, 9, 4]);
  // a resource whose type changes converts like a column: 4 is exact as f32
  const r2: any = await reload(s, next.replace("resource Wave i32 4", "resource Wave f32 1.5"));
  expect(r2.ok).toBe(true);
  expect(r2.report.converted).toEqual([{ name: "Wave:f32", from: "i32", to: "f32", lossless: true }]);
  expect([v("Wave"), v("Score.points")]).toEqual([4, 36]);
});

// ---- spawn returning the id ----
const IDS = `
const MAX-ENTITIES 8
resource Last { id:Entity -1 seen:i32 -1 }
component Pos v2
component Hp i32
device Cmd { spawn ( Pos -- Entity )  spawn-hp ( Hp -- )  kill ( Entity -- ) }
layer Host Cmd world ;
: one ( World -- World ) +Cmd +Last  1.0 0.0 Pos Cmd.spawn Last.set-id ;
: peek ( e:Entity -- i32 ) +World  [ e Pos@ .x f>i ] NoEntity [ -2 ] catch ;
: early ( World -- World ) +Cmd +Last +World  7.0 0.0 Pos Cmd.spawn :> e  e Last.set-id  e peek Last.set-seen ;
: look ( World -- World ) +Last +World  Last.id peek Last.set-seen ;
: blink ( World -- World ) +Cmd +Last  9.0 0.0 Pos Cmd.spawn :> e  e Last.set-id  e Cmd.kill ;
: kill-last ( World -- World ) +Cmd +Last  Last.id Cmd.kill ;
: mixed ( World -- World ) +Cmd +Last  3 Hp Cmd.spawn-hp  2.0 0.0 Pos Cmd.spawn Last.set-id ;
export one early look blink kill-last mixed
test spawn-id-in-a-test   { }  [ 1.0 2.0 Pos Cmd.spawn  1.0 2.0 Pos Cmd.spawn ]  =>  { 0 Entity 1 Entity } ;
test pool-full-in-a-test  { }  [ 1.0 1.0 Pos Cmd.spawn drop  1.0 1.0 Pos Cmd.spawn drop  1.0 1.0 Pos Cmd.spawn drop  1.0 1.0 Pos Cmd.spawn drop
                                 1.0 1.0 Pos Cmd.spawn drop  1.0 1.0 Pos Cmd.spawn drop  1.0 1.0 Pos Cmd.spawn drop  1.0 1.0 Pos Cmd.spawn drop
                                 1.0 1.0 Pos Cmd.spawn ]  =>  { -1 Entity } ;`;

async function idWorld() {
  const w = await boot(IDS);
  const L = w.c.memory!.life!, i32 = () => new Int32Array(w.sim.memory.buffer);
  const hdr = () => ({ count: i32()[L.count / 4], free: i32()[L.free / 4], live: i32()[L.live / 4] });
  const fl = () => [...i32().subarray(L.freeList / 4, L.freeList / 4 + hdr().free)];
  return { ...w, hdr, fl, mask: (i: number) => i32()[L.mask / 4 + i], L };
}

test("spawn ports return the reserved id: the slot the entity lands in, in free-list order", async () => {
  const c = compile(IDS, { tests: true });
  expect(c.errors).toEqual([]);
  expect((await runTests(c)).filter(r => r.status !== "pass")).toEqual([]);   // tests: capacity is MAX-ENTITIES
  const w = await idWorld();
  const ids: number[] = [];
  for (let k = 0; k < 4; k++) { w.ex.one(8); ids.push(w.get("Last.id")); }
  expect(ids).toEqual([0, 1, 2, 3]);
  expect(w.hdr()).toEqual({ count: 4, free: 0, live: 4 });
  // free 1 then 3: the free stack is [1, 3], so the next spawns reuse 3, then 1, then take 4
  for (const id of [1, 3]) { new DataView(w.sim.memory.buffer).setInt32(w.c.memory!.resources!["Last.id"].at, id, true); w.ex["kill-last"](8); }
  expect(w.fl()).toEqual([1, 3]);
  const next: number[] = [];
  for (let k = 0; k < 3; k++) { w.ex.one(8); next.push(w.get("Last.id")); }
  expect(next).toEqual([3, 1, 4]);
  for (const id of next) expect(w.mask(id) & (1 | w.L.bits.Pos)).toBe(1 | w.L.bits.Pos);   // each id is where the entity is
  // a spawn port without the id reserves too, in call order
  w.ex.mixed(8);
  expect(w.get("Last.id")).toBe(6);
  expect(w.mask(5) & w.L.bits.Hp).toBe(w.L.bits.Hp);
});

test("using a reserved id in the same tick: T@ raises NoEntity, a despawn applies after the spawn", async () => {
  const w = await idWorld();
  w.ex.early(8);                                    // spawn, then read it in the same export: not alive yet
  expect([w.get("Last.id"), w.get("Last.seen")]).toEqual([0, -2]);
  w.ex.look(8);                                     // next export: the spawn has applied
  expect(w.get("Last.seen")).toBe(7);
  w.ex.blink(8);                                    // spawn and despawn in one export: never alive, slot freed
  expect(w.get("Last.id")).toBe(1);
  expect(w.mask(1)).toBe(0);
  expect(w.hdr()).toEqual({ count: 2, free: 1, live: 1 });
  expect(w.fl()).toEqual([1]);
  w.ex.look(8);
  expect(w.get("Last.seen")).toBe(-2);
  w.ex.one(8);                                      // and the next spawn reuses it
  expect(w.get("Last.id")).toBe(1);
});

test("a full pool: the spawn returns -1 and is dropped; despawning -1 does nothing", async () => {
  const w = await idWorld();
  for (let k = 0; k < 3; k++) w.ex.one(3);          // capacity n = 3
  expect(w.get("Last.id")).toBe(2);
  w.ex.one(3);
  expect(w.get("Last.id")).toBe(-1);
  expect(w.hdr()).toEqual({ count: 3, free: 0, live: 3 });
  const h = hash(w.sim);
  w.ex["kill-last"](3);                             // despawn -1: ignored
  expect(hash(w.sim)).toBe(h);
  w.ex.one(8);                                      // MAX-ENTITIES 8 caps a larger n too
  expect(w.get("Last.id")).toBe(3);
  for (let k = 0; k < 4; k++) w.ex.one(100);
  expect(w.get("Last.id")).toBe(7);
  w.ex.one(100);
  expect(w.get("Last.id")).toBe(-1);
  expect(errs(`component Pos v2\ndevice Cmd { s ( Pos -- i32 ) }\nlayer H Cmd world ;`)[0]).toMatchObject({ error: "K100 syntax", at: { token: "s" } });
  expect(errs(`component Pos v2\ndevice Cmd { k ( Entity -- Entity ) }\nlayer H Cmd world ;`)[0]).toMatchObject({ error: "K100 syntax", at: { token: "k" } });
});
