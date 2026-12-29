import { expect, test } from "bun:test";
import { compile } from "../src/compile";
import { hash, load, restore, save, snapshot } from "../src/host";
import { open, reload, type Session } from "../src/reload";
import { program } from "../src/modules";
import { meta } from "../runtime/meta";
import { bind } from "../runtime/bind";

const world = `const MAX-ENTITIES 3
component Hp i32
device Cmd { spawn ( Hp -- Entity ) kill ( Entity -- ) }
layer H Cmd world ;`;
const game = world + `
record Target { owner:EntityRef }
component Link { target:EntityRef }
resource Held { raw:Entity -1 aim:Target targets:EntityRef[2] seen:i32 alive:bool id:i32 -2 }
: lock ( e:Entity -- ) +Held +World !NoEntity
  e entity-ref :> r  r Target Held.set-aim  [ r ] EntityRef[2] Held.set-targets ;
: first ( World -- World ) +Cmd +Held +World
  7 Hp Cmd.spawn :> e  e Held.set-raw
  [ e lock ] NoEntity [ -8 Held.set-seen ] catch
  Held.aim.owner ref-alive? Held.set-alive ;
: look ( World -- World ) +Held +World
  Held.targets 0 at ref-alive? Held.set-alive
  [ Held.aim.owner Hp@ ] NoEntity [ -1 Hp ] catch Held.set-seen
  [ Held.aim.owner resolve-ref ] NoEntity [ -1 Entity ] catch Held.set-id ;
: edit ( World -- World ) +Held +World
  [ 25 Hp Held.aim.owner Hp! ] NoEntity [ -2 Held.set-seen ] catch ;
: kill ( World -- World ) +Held +Cmd Held.raw Cmd.kill ;
: replace ( World -- World ) +Cmd 99 Hp Cmd.spawn drop ;
: raw ( World -- World ) +Held +World [ Held.raw Hp@ ] NoEntity [ -1 Hp ] catch Held.set-seen ;
: clear ( World -- World ) drop empty-world ;
: lock-raw ( World -- World ) +Held +World [ Held.raw lock ] NoEntity [ NoEntity.id Held.set-id ] catch ;
: invalid ( World -- World ) +Held +World
  no-ref ref-alive? Held.set-alive
  [ -1 Entity entity-ref drop ] NoEntity [ NoEntity.id Held.set-id ] catch ;
export first look edit kill replace raw clear lock-raw invalid`;
const view = (s: Session) => bind(s.sim, meta(program(s.source), s.build.compiled)).resources;

for (const opt of [true, false]) test(`a checked target cannot read or overwrite the entity that reuses its slot (opt=${opt})`, async () => {
  const c = compile(game, { opt });
  expect(c.errors).toEqual([]);
  const sim = await load(c.bytes!), ex = sim.exports, r = bind(sim, meta(program(game), c)).resources;
  ex.invalid(3);
  expect(r["Held.id"]).toBe(-1);
  expect(r["Held.alive"]).toBe(false);
  ex.first(3);
  expect(r["Held.alive"]).toBe(false); // reserved but not yet visible
  expect(r["Held.raw"]).toBe(0);
  expect(r["Held.aim"]).toEqual({ owner: { id: 0, generationLo: 1, generationHi: 0 } });
  expect(r["Held.targets"]).toEqual([r["Held.aim"].owner]);
  expect(Object.getOwnPropertyDescriptor(r, "Held.aim")!.set).toBeUndefined();
  ex.look(3);
  expect([r["Held.alive"], r["Held.seen"], r["Held.id"]]).toEqual([true, 7, 0]);
  ex.edit(3);
  ex.look(3);
  expect(r["Held.seen"]).toBe(25);
  const before = snapshot(sim), h = hash(sim);
  const reuse = () => {
    ex.kill(3);
    ex.look(3);
    expect([r["Held.alive"], r["Held.seen"], r["Held.id"]]).toEqual([false, -1, -1]);
    ex["lock-raw"](3);
    expect(r["Held.id"]).toBe(0); // NoEntity.id from the dead slot
    ex.replace(3);
    ex.look(3);
    expect([r["Held.alive"], r["Held.seen"], r["Held.id"]]).toEqual([false, -1, -1]);
    ex.edit(3);
    expect(r["Held.seen"]).toBe(-2);
    ex.raw(3);
    expect(r["Held.seen"]).toBe(99);
    return hash(sim);
  };
  const after = reuse();
  restore(sim, before);
  expect(hash(sim)).toBe(h);
  expect(reuse()).toBe(after);
  const fresh = await load(c.bytes!);
  restore(fresh, save(sim));
  fresh.exports.look(3);
  expect(bind(fresh, meta(program(game), c)).resources["Held.alive"]).toBe(false);
  restore(sim, before);
  ex.clear(3);
  ex.replace(3);
  ex.look(3);
  expect(r["Held.alive"]).toBe(false);
  ex["lock-raw"](3);
  ex.look(3);
  expect([r["Held.alive"], r["Held.seen"]]).toEqual([true, 99]);
});

test("generation state migrates by slot through component reordering, capacity changes, and adoption in an existing world", async () => {
  const old = world + `
resource Held { raw:Entity -1 }
: first ( World -- World ) +Cmd +Held 7 Hp Cmd.spawn Held.set-raw ;
export first`;
  const s = await open(old);
  expect(s.sim.layout.generations).toBeUndefined();
  expect(s.sim.layout.life![1] - s.sim.layout.life![0]).toBe(16 + 8 * 3);
  s.sim.exports.first(3);
  expect((await reload(s, game)).ok).toBe(true);
  s.sim.exports["lock-raw"](3);
  s.sim.exports.look(3);
  expect(view(s)["Held.alive"]).toBe(true);
  const bigger = game.replace("ENTITIES 3", "ENTITIES 5").replace("component Hp", "component Extra v2\ncomponent Hp");
  expect((await reload(s, bigger)).ok).toBe(true);
  s.sim.exports.look(5);
  expect(view(s)["Held.seen"]).toBe(7);
  s.sim.exports.first(5); // retains a reference to slot 1
  s.sim.exports.kill(5);
  expect((await reload(s, game.replace("ENTITIES 3", "ENTITIES 1"))).ok).toBe(true);
  expect((await reload(s, game)).ok).toBe(true);
  s.sim.exports.replace(3);
  s.sim.exports.look(3);
  expect(view(s)["Held.alive"]).toBe(false);
});

test("references survive component and event round trips and fail after reuse", async () => {
  const src = `const MAX-ENTITIES 3
component Hp i32
component Link EntityRef
event Shot { target:EntityRef } cap 2
resource Recent Shot
resource Seen i32
device Cmd { spawn ( Hp -- Entity ) follow ( Link -- Entity ) kill ( Entity -- ) }
layer H Cmd world ;
: start ( World -- World ) +Cmd +Shot +World +Recent
  [ 7 Hp Cmd.spawn entity-ref ] NoEntity [ no-ref ] catch :> r
  r Link Cmd.follow drop r Shot.emit r Shot.emit r Shot Recent.set ;
: read ( World -- World ) +World +Seen
  [ 1 Entity Link@ Hp@ ] NoEntity [ -1 Hp ] catch Seen.set ;
: kill ( World -- World ) +Cmd 0 Entity Cmd.kill ;
: replace ( World -- World ) +Cmd 99 Hp Cmd.spawn drop ;
export start read kill replace`;
  const s = await open(src);
  s.sim.exports.start(3);
  const pending = () => bind(s.sim, meta(program(s.source), s.build.compiled)).events.Shot();
  const ref = { target: { id: 0, generationLo: 1, generationHi: 0 } };
  expect(pending()).toEqual([ref, ref]);
  expect(view(s).Recent).toEqual(ref);
  const saved = snapshot(s.sim);
  s.sim.exports.kill(3);
  restore(s.sim, saved);
  expect(pending()).toEqual([ref, ref]);
  expect((await reload(s, src.replace("component Hp", "component Other v2\ncomponent Hp"))).ok).toBe(true);
  expect(pending()).toEqual([ref, ref]);
  s.sim.exports.read(3);
  expect(view(s).Seen).toBe(7);
  s.sim.exports.kill(3);
  s.sim.exports.replace(3);
  s.sim.exports.read(3);
  expect(view(s).Seen).toBe(-1);
});

test("checked references are opaque, world-scoped and require explicit effects", () => {
  const error = (s: string) => compile(s).errors[0]?.error.split(" ")[0];
  for (const bad of ["component EntityRef i32", "error EntityRef", "refine EntityRef i32 [ 0 i>= ]", "component Entity i32"])
    expect(error(bad)).toBe("K100");
  expect(error(world + "\n: save ( e:Entity -- EntityRef ) !NoEntity e entity-ref ;")).toBe("K102");
  expect(error(world + "\n: save ( e:Entity -- EntityRef ) +World e entity-ref ;")).toBe("K103");
  expect(error(world + "\n: save ( -- EntityRef ) 0 1 0 EntityRef ;")).toBe("K110");
  expect(error(world + "\n: save ( -- Entity ) no-ref ;")).toBe("K101");
  expect(error(": save ( e:Entity -- EntityRef ) +World !NoEntity e entity-ref ;")).toBe("K100");
  expect(error(world + "\nrecord Target { ref:EntityRef } resource Held persist Target[2]")).toBe("K101");
  expect(error(world + "\n: alive ( r:EntityRef -- bool ) +World r ref-alive? ;")).toBeUndefined();
});

test("snapshots reject missing, future and malformed generations, and counter carry is deterministic", async () => {
  const s = await open(game);
  const life = s.build.compiled.memory!.life!, sim = s.sim;
  sim.u32[life.sequence! / 4] = 0xffffffff;
  sim.exports.first(3);
  const r = view(s);
  expect(r["Held.aim"].owner).toEqual({ id: 0, generationLo: 0, generationHi: 1 });
  sim.exports.look(3);
  expect(r["Held.alive"]).toBe(true);
  const bytes = snapshot(sim), offset = 16 + sim.layout.state.bytes + life.generations! - life.at;
  const at = 16 + s.build.compiled.memory!.resources!["Held.aim"].at - sim.layout.state.at + 4;
  for (const [pos, v] of [[offset, 0n], [offset, 0x100000001n], [at, 0x100000001n]] as const) {
    const bad = bytes.slice();
    new DataView(bad.buffer).setBigUint64(pos, v, true);
    expect(() => restore(sim, bad)).toThrow(/K203/);
    expect(snapshot(sim)).toEqual(bytes);
  }
});
