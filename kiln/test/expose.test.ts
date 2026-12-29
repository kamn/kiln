import { expect, test } from "bun:test";
import { compile } from "../src/compile";
import { program } from "../src/modules";
import { Session } from "../runtime/session";
import { meta } from "../runtime/meta";
import { bind } from "../runtime/bind";
import { bindingsSource } from "../src/bindings";

const lib = `
const MAX-ENTITIES 2
resource Compass { sector:i32 }
record Marker { at:v2 valid:bool tint:u32 }
device Ink { dot ( v2 -- ) bar ( f32 -- ) }
layer Surface Ink draw-list ;
: point ( x:f32 y:f32 ok:bool c:u32 -- Marker ) x y v2 ok c Marker ;
: select-sector ( i:i32 -- ) +Compass i Compass.set-sector ;
: label ( -- Text i32 ) +Compass "Sector " Compass.sector fmt-int concat Compass.sector ;
: paint ( x:f32 -- ) +Ink x 0.0 v2 Ink.dot x Ink.bar ;
: tick ( World -- World ) +Compass Compass.sector 1 i+ Compass.set-sector ;
expose point select-sector label paint
export tick
`;

test("host calls return typed results and never run in the simulation loop", async () => {
  const c = compile(lib);
  expect(c.errors).toEqual([]);
  const m = meta(program(lib), c);
  const s = await Session.open(c.bytes!, m);
  const k = bind(s.sim, m);
  expect(Object.keys(m.exports)).toEqual(["tick"]);
  expect(s.perTick).toEqual(["tick"]);
  expect(k.call["select-sector"](12)).toBeUndefined();
  s.step();
  expect(k.call.label()).toEqual(["Sector 13", 13]);
  const before = s.snapshot();
  k.call.paint(4.5);
  expect(k.call.point(3, 5, true, 0xffffeeee)).toEqual({ at: { x: 3, y: 5 }, valid: true, tint: 0xffffeeee });
  expect(k.draw.list()).toEqual([{ port: "Ink.dot", args: [{ x: 4.5, y: 0 }] }, { port: "Ink.bar", args: [4.5] }]);
  k.call.paint(0);
  expect(k.draw.list()).toHaveLength(2);
  expect(s.snapshot()).toEqual(before);
  expect(() => k.call.point(1, 2)).toThrow("expected 4");
  expect(bindingsSource(m, { hash: 1, runtime: "." })).toContain('"label"(): [string, number]');
});

test("the host cannot inject pointer types, dispatch a tick, or bypass effects", () => {
  for (const src of ["expose", "expose no-such-word", ": foo ( a:Entity -- Entity ) a ; expose foo",
    ": tick ( World -- World ) ; expose tick", "private : foo ( -- ) ; expose foo",
    ": foo ( -- ) ; expose foo foo", "input Pad { a:held } : foo ( -- bool ) +Pad Pad.a? ; expose foo"]) {
    expect(compile(src).errors.length).toBeGreaterThan(0);
  }
});

test("exposed calls can drive an imported Kiln handler on the default layer", async () => {
  const src = `use std.random
layer View Rng 42u seeded ;
: random ( -- f32 ) +Rng Rng.unit ;
expose random rng-range`;
  const c = compile(src, { dir: import.meta.dir });
  expect(c.errors).toEqual([]);
  const m = meta(program(src, import.meta.dir), c);
  const s = await Session.open(c.bytes!, m), k = bind(s.sim, m);
  const before = s.snapshot(), a = k.call.random();
  expect(k.call.random()).not.toBe(a);
  s.restore(before);
  expect(k.call["rng-range"](0, 1)).toBe(a);
});

test("named enum arguments and grouped settings use the same live fields", async () => {
  const src = `
enum Page { Title | Playing | Paused }
resource App { page:Page enabled:bool true }
: visit ( page:Page -- Page ) +App App.page page App.set-page ;
expose visit`;
  const c = compile(src);
  expect(c.errors).toEqual([]);
  const m = meta(program(src), c), s = await Session.open(c.bytes!, m), k = bind(s.sim, m);
  const app = k.group("App");
  expect(k.call.visit("Playing")).toBe("Title");
  expect(app.page).toBe("Playing");
  app.page = "Paused"; app.enabled = false;
  expect(k.resources["App.page"]).toBe("Paused");
  expect(JSON.parse(JSON.stringify(app))).toEqual({ page: "Paused", enabled: false });
  expect(() => k.call.visit("Unknown")).toThrow("Page");
  expect(() => k.group("Missing")).toThrow("Missing");
});

test("call arguments use bounded UTF-8 scratch, separate from labels and snapshots", async () => {
  const src = `
device Ink { label ( Text -- ) clear ( -- ) }
layer Page Ink draw-list ;
: pair ( a:Text v:i32 b:Text -- Text i32 ) +Ink
  b Ink.label a " / " concat v fmt-int concat b concat b text-len ;
: echo ( x:Text -- Text ) x ;
expose pair echo`;
  const c = compile(src);
  expect(c.errors).toEqual([]);
  const m = meta(program(src), c);
  const s = await Session.open(c.bytes!, m);
  const k = bind(s.sim, m), state = s.snapshot();
  expect(k.call.pair("北", 18, "°")).toEqual(["北 / 18°", 2]);
  expect(k.draw.list()).toEqual([{ port: "Ink.label", args: ["°"] }]);
  expect(k.call.pair("", -1, "")).toEqual([" / -1", 0]);
  expect(k.invoke("echo", { x: "☀️", ignored: true })).toBe("☀️");
  expect(() => k.invoke("echo", {})).toThrow("missing named argument x");
  expect(k.call.echo("☀️")).toBe("☀️");
  expect(k.call.echo("ø".repeat(4096))).toHaveLength(4096);
  expect(() => k.call.pair("0", 0, "ø".repeat(4096))).toThrow("8192 UTF-8 bytes");
  expect(() => k.call.echo(12)).toThrow("string");
  expect(() => s.sim.exports["call:pair"](-1, 1, 2)).toThrow();
  expect(() => s.sim.exports["call:pair"](8192, 1, 1)).toThrow();
  expect(s.snapshot()).toEqual(state);
});
