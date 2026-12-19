// Entity hierarchy: Parent links, Local transforms, follow-parents, cascade despawn, K208 (src/hierarchy.ts).
import { test, expect } from "bun:test";
import { compile, type Compiled } from "../src/compile";
import { runTests } from "../src/cli";
import { load, hash, snapshot, restore } from "../src/host";
import { fault } from "../src/contracts";
import { mutate } from "../src/mutate";

const root = new URL("../", import.meta.url).pathname;
const TANK = await Bun.file(root + "examples/hierarchy/tank.kiln").text();
const open = async (c: Compiled) => {
  const sim = await load(c.bytes!), M = c.memory!, f32 = () => new Float32Array(sim.memory.buffer), i32 = () => new Int32Array(sim.memory.buffer);
  const at = (name: string, e: number) => (M.columns.indexOf(name) * M.max + e);
  return { sim, ex: sim.exports, f: (n: string, e: number) => f32()[at(n, e)], i: (n: string, e: number) => i32()[at(n, e)], live: () => i32()[M.life!.live / 4] };
};

test("tank: the turret and muzzle follow the hull, parents first, rotation composed", async () => {
  const c = compile(TANK, { dir: root + "examples/hierarchy/" });
  expect(c.errors).toEqual([]);
  expect(c.memory!.columns).toContain("Parent"); // the link is a column: snapshots and hashes see it
  const t = await open(c);
  t.ex.reset(16);
  for (let k = 0; k < 90; k++) t.ex.tick(16, 1 / 60);
  expect(t.live()).toBe(3);
  const [hull, turret, muzzle] = [0, 1, 2];
  expect(t.i("Parent", turret)).toBe(hull);
  expect(t.i("Parent", muzzle)).toBe(turret);
  const near = (a: number, b: number) => expect(Math.abs(a - b)).toBeLessThan(1e-3);
  for (const [kid, par, dx] of [[turret, hull, 4], [muzzle, turret, 12]]) {
    const a = t.f("Angle", par);
    near(t.f("Pos.x", kid), t.f("Pos.x", par) + dx * Math.cos(a));
    near(t.f("Pos.y", kid), t.f("Pos.y", par) + dx * Math.sin(a));
    near(t.f("Angle", kid), a + t.f("Local.angle", kid));
  }
  expect(t.f("Local.angle", turret)).toBeGreaterThan(1.4); // the turret swivelled 1.5 rad relative to the hull
  // deterministic: a second instance gives the same hash, and a restore replays exactly
  const u = await open(c);
  u.ex.reset(16);
  for (let k = 0; k < 90; k++) u.ex.tick(16, 1 / 60);
  expect(hash(u.sim)).toBe(hash(t.sim));
  const snap = snapshot(t.sim);
  t.ex.tick(16, 1 / 60); const h1 = hash(t.sim);
  restore(t.sim, snap); t.ex.tick(16, 1 / 60);
  expect(hash(t.sim)).toBe(h1);
  // despawning the hull despawns the turret and the muzzle in the same apply
  t.ex.destroy(16);
  expect(t.live()).toBe(0);
  const r = await runTests(compile(TANK, { tests: true, dir: root + "examples/hierarchy/" }));
  expect(r.every(x => x.status === "pass")).toBe(true);
});

const CHAIN = (setup: string) => `
const MAX-ENTITIES 32
component Pos v2
component Vel v2
component Parent Entity
component Local v2
device Cmd { spawn-root ( Pos Vel -- Entity )  spawn-kid ( Pos Parent Local -- Entity )  despawn ( Entity -- ) }
layer Host  Cmd world ;
system move ( p:Pos v:Vel -- Pos )  p v v2.add ;
: tick ( World -- World )  [ move ] each  follow-parents ;
: setup ( World -- World ) +Cmd  ${setup} ;
: kill-root ( World -- World ) +Cmd  2 Entity Cmd.despawn ;
export setup tick kill-root`;
const kid = (parent: number, x: number) => `0.0 0.0 Pos ${parent} Entity Parent ${x}.0 0.0 Local Cmd.spawn-kid drop`;

test("a grandchild in a lower slot than its parent still sees this tick's parent Pos (offset form)", async () => {
  const c = compile(CHAIN(`${kid(1, 3)}  ${kid(2, 5)}  10.0 0.0 Pos 1.0 0.0 Vel Cmd.spawn-root drop`));
  expect(c.errors).toEqual([]);
  const t = await open(c);
  t.ex.setup(32); t.ex.tick(32);
  expect([t.f("Pos.x", 2), t.f("Pos.x", 1), t.f("Pos.x", 0)]).toEqual([11, 16, 19]);
  t.ex["kill-root"](32);
  expect(t.live()).toBe(0); // root, child, grandchild
});

test("a cycle or a chain deeper than 16 is K208 parent-chain; 16 is fine", async () => {
  const cyc = await open(compile(CHAIN(`${kid(1, 1)}  ${kid(0, 1)}`)));
  cyc.ex.setup(32);
  expect(() => cyc.ex.tick(32)).toThrow();
  expect(fault(cyc.ex, [])).toEqual({ error: "K208 parent-chain", entity: 0 });
  const chain = (n: number) => [...Array(n)].map((_, k) => kid(k + 1, 1)).join("  ") + "  0.0 0.0 Pos 0.0 0.0 Vel Cmd.spawn-root drop";
  const ok = await open(compile(CHAIN(chain(16))));
  ok.ex.setup(32); ok.ex.tick(32);
  expect(ok.f("Pos.x", 0)).toBe(16);
  const deep = await open(compile(CHAIN(chain(17))));
  deep.ex.setup(32);
  expect(() => deep.ex.tick(32)).toThrow();
  expect(fault(deep.ex, [])).toMatchObject({ error: "K208 parent-chain" });
});

test("missing pieces are compile errors", () => {
  const err = (s: string) => compile(s).errors[0];
  expect(err("component Pos v2\n: t ( World -- World )  follow-parents ;").fix).toContain("world handler");
  const base = "component Pos v2\ndevice Cmd { despawn ( Entity -- ) }\nlayer Host  Cmd world ;\n";
  expect(err(base + ": t ( World -- World )  follow-parents ;").fix).toContain("component Parent Entity");
  expect(err(base + "component Parent Entity\ncomponent Local v3\n: t ( World -- World )  follow-parents ;").fix).toContain("component Local v2");
  expect(err(base + "component Parent Entity\ncomponent Local { at:v2 angle:f32 }\n: t ( World -- World )  follow-parents ;").fix).toContain("component Angle f32");
});

test("kiln mutate runs on the tank", async () => {
  const r = await mutate(TANK, { dir: root + "examples/hierarchy/" });
  expect(r.generated).toBeGreaterThan(10);
});
