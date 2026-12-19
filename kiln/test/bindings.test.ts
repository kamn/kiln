// Host bindings: Kiln.bind (runtime/bind.ts) decodes draw records, resources, columns, events and the input record
// from the layout alone, and kiln bindings (src/bindings.ts) generates the same object's TypeScript types, which
// compile (tsc --noEmit, when TypeScript is in Bun's cache or reachable) and reject a wrongly typed handler.
import { test, expect } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { compile } from "../src/compile";
import { parse } from "../src/parse";
import { meta } from "../runtime/meta";
import { Session } from "../runtime/session";
import { bind } from "../runtime/bind";
import { readRecords, gameCamera } from "../runtime/records";
import { compileGame, writeBindings } from "../src/project";

const root = new URL("../", import.meta.url).pathname;
const SRC = `
const MAX-ENTITIES 8
component Pos v2 interpolated
component Vel v2
record Tint { rgb:u32 glow:f32 }
enum Shape { Dot | Circle { r:f32 } | Box { w:f32 n:i32 } }
resource Score { points:i32 best:f32 }
input Pad { left:held fire:pressed steer:axis aim:point }
device Screen { blob ( pos:Pos shape:Shape tint:Tint on:bool -- ) label ( Str v2 -- ) }
layer Host Screen draw-list ;
system move ( p:Pos v:Vel -- Pos ) +Pad +Score  p v v2.add Pad.steer 0.0 v2 v2.add  Pad.fire-pressed? [ Score.points 1 i+ Score.set-points ] when ;
system show ( p:Pos -- ) +Screen  p 2.5 Circle 0xff0000ffu 0.5 Tint true Screen.blob  p 1.5 7 Box 1u 0.0 Tint false Screen.blob ;
: tick ( World -- World ) +Pad +Score [ move ] each ;
: draw ( World -- World ) +Screen [ show ] each  names 1 at 1.0 2.0 v2 Screen.label ;
data names Str[]  { "Ada" "Bo" }
export tick draw
`;

async function game() {
  const c = compile(SRC), m = meta(parse(SRC), c);
  expect(c.errors).toEqual([]);
  const s = await Session.open(c.bytes!, m, { entities: 2 }), k = bind(s.sim, m);
  return { c, m, s, k };
}

test("draw records decoded in order: interpolated fields blended, enums with payloads, records, bool, Str", async () => {
  const { s, k } = await game();
  k.columns["Vel.x"][0] = 1; k.columns["Vel.y"][1] = -2;
  s.step({ steer: 0.5, fire: true }); s.step({});
  k.exports.draw();
  const circle = { tag: "Circle", r: 2.5 }, box = { tag: "Box", w: 1.5, n: 7 }, red = { rgb: 0xff0000ff, glow: 0.5 }, dim = { rgb: 1, glow: 0 };
  // entity 0 went 0 → 1.5 → 2.5 (vel 1, steer 0.5 once); at alpha 0.25 it is drawn at 1.75. Entity 1: y 0 → -2 → -4.
  expect(k.draw.list({ alpha: 0.25 })).toEqual([
    { port: "Screen.blob", args: [{ x: 1.75, y: 0 }, circle, red, true] }, { port: "Screen.blob", args: [{ x: 1.75, y: 0 }, box, dim, false] },
    { port: "Screen.blob", args: [{ x: 0.5, y: -2.5 }, circle, red, true] }, { port: "Screen.blob", args: [{ x: 0.5, y: -2.5 }, box, dim, false] },
    { port: "Screen.label", args: ["Bo", { x: 1, y: 2 }] },
  ]);
  const seen: string[] = [];
  expect(k.draw.each({ "Screen.label"(text: string, at: { x: number }) { seen.push(text + at.x); } })).toBe(5);   // blobs skipped, still counted
  expect(seen).toEqual(["Bo1"]);
  expect(k.draw.list()[0].args[0]).toEqual({ x: 2.5, y: 0 });   // alpha 1: the current value
  expect(k.resources["Score.points"]).toBe(2);                   // fire, once, for each of 2 entities
  k.resources["Score.best"] = 1.5;
  expect(k.resources["Score.best"]).toBe(1.5);
  expect(k.n).toBe(2);
  expect(() => k.input.write({ jump: true })).toThrow(/unknown input action "jump"/);
});

test("input writes the bytes Session.write does; columns are the session's columns", async () => {
  const a = await game(), b = await game(), rec = { left: true, fire: true, steer: -0.25, aim: [3, 4] };
  a.s.write(rec); b.k.input.write(rec);
  expect(b.s.record()).toEqual(a.s.record());
  a.s.step(rec); b.s.step(rec);
  expect(Array.from(b.k.columns["Pos.x"].subarray(0, 2))).toEqual([0, 1].map(a.s.column("Pos.x")));
});

test("the example games: every record slot matches the raw memory; the camera blends as records.gameCamera", async () => {
  for (const f of ["tiles/tiles.kiln", "assets/assets.kiln"]) {
    const { c, meta: m } = await compileGame(root + "examples/" + f);
    const s = await Session.open(c.bytes!, m, { entities: Math.min(m.max, 64) }), k = bind(s.sim, m);
    for (let t = 0; t < 40; t++) s.step(f.startsWith("tiles") ? { right: true, jump: t % 20 === 0 } : {});
    s.call("draw");
    const end = s.sim.exports.draw_end.value, ats = readRecords(s.sim.memory.buffer, m.draw, end, m.records!), list = k.draw.list();
    expect(list.length).toBe([...ats.values()].reduce((n, a) => n + a.length, 0));
    // flatten each decoded record back to numbers: they are the slots at the fields' current offsets
    const flat = (v: unknown): number[] => typeof v === "number" ? [v] : typeof v === "boolean" ? [+v] : Array.isArray(v) ? [v.length, ...v.flatMap(flat)] : Object.values(v as object).flatMap(flat);
    const seen = new Map<number, number>();
    for (const r of list) {
      const l = m.records!.find(x => `${x.device}.${x.port}` === r.port)!, i = seen.get(l.tag) ?? 0, at = ats.get(l.tag)![i];
      seen.set(l.tag, i + 1);
      r.args.forEach((v, j) => {
        const fl = l.fields[j], words = Array.from({ length: fl.slots }, (_, q) => fl.type === "f32" || /^(v2|v3|Pos|Rot|Eye)$/.test(fl.type) ? s.sim.f32[(at + fl.at) / 4 + q] : fl.type === "u32" || fl.type === "Asset" ? s.sim.u32[(at + fl.at) / 4 + q] : s.sim.i32[(at + fl.at) / 4 + q]);
        const got = flat(v);
        if (/\[\d+\]$/.test(fl.type)) expect(got.slice(0, 1 + got[0])).toEqual(words.slice(0, 1 + got[0]).map(Number));
        else if (typeof v === "object") expect(got.length).toBe(fl.slots);
        else expect(got).toEqual(words);
      });
    }
    const cam = m.records!.find(x => x.device === "Camera" && x.port === "look");
    if (cam) {
      const want = gameCamera(s.sim.f32, ats.get(cam.tag)!, cam, 0.3)!, got = k.draw.list({ alpha: 0.3 }).filter(r => r.port === "Camera.look").at(-1)!.args as any[];
      [got[0].x, got[0].y, got[0].z].forEach((x, j) => expect(x).toBeCloseTo(want.eye[j], 5));
      [got[1].x, got[1].y, got[1].z].forEach((x, j) => expect(x).toBeCloseTo(want.at[j], 5));
    }
    if (f.startsWith("tiles")) expect(k.resources["Bricks.cells"]).toEqual([...s.sim.i32.subarray(m.resources!["Bricks.cells"].at / 4 + 1, m.resources!["Bricks.cells"].at / 4 + 7)]);
  }
});

test("asteroids: events by field name, the audio list, an untagged list read with { count }", async () => {
  const { c, meta: m } = await compileGame(root + "examples/asteroids/asteroids.kiln");
  const s = await Session.open(c.bytes!, m, { entities: 64, seed: 3 }), k = bind(s.sim, m);
  expect(Object.keys(k.events)).toEqual(["Hit", "Crash"]);
  expect(k.events.Hit()).toEqual([]);
  expect(k.audio().records).toBeArray();
  s.call("draw");
  expect(k.draw.list({ count: 1 })).toHaveLength(1);
  expect(() => k.draw.list()).toThrow(/untagged draw list/);
  expect(k.assets).toMatchObject({ bang: 1, boom: 2 });
});

test("kiln bindings: the generated file type-checks, rejects a wrong handler, and refuses another build (K203)", async () => {
  const dir = root + "build/bindings-test/";
  rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
  await Bun.write(dir + "game.kiln", SRC);
  expect(await writeBindings(dir + "game.kiln", dir + "game.bindings.ts")).toMatchObject({ ok: true, ports: 2, actions: 4 });
  const gen = await import(dir + "game.bindings.ts");
  const { s, k } = await game();
  expect(Object.keys(gen.bind(s.sim))).toEqual(Object.keys(k));
  expect(gen.assets).toEqual({});
  const other = await Session.open(compile(SRC.replace("best:f32", "best:f32 worst:f32")).bytes!, meta(parse(SRC), compile(SRC)));
  expect(() => gen.bind(other.sim)).toThrow(/K203/);

  await Bun.write(dir + "use.ts", `import { bind, type Draw, type Input } from "./game.bindings";
import type { Sim } from "../../runtime/load";
export function frame(sim: Sim) {
  const k = bind(sim);
  const on: Partial<Draw> = { "Screen.blob"(pos, shape, tint, on) { const n: number = pos.x + tint.glow + (on ? 1 : 0); if (typeof shape === "object" && shape.tag === "Circle") return void (n + shape.r); },
                              "Screen.label"(text, at) { text.toUpperCase(); at.y.toFixed(); } };
  k.draw.each(on, { alpha: 0.5 });
  const rec: Input = { left: true, steer: 0.5, aim: [1, 2] };
  k.input.write(rec);
  k.resources["Score.points"] += 1;
  const xs: Float32Array = k.columns["Pos.x"];
  k.exports.tick();
  return xs.length + k.assets.constructor.length;
}
`);
  await Bun.write(dir + "bad.ts", `import { bind } from "./game.bindings";
import type { Sim } from "../../runtime/load";
export const f = (sim: Sim) => { const k = bind(sim); k.draw.each({ "Screen.label"(text: number) {} }); k.input.write({ jump: true }); k.resources["Nope.x"] = 1; };
`);
  const tsc = (file: string) => Bun.spawnSync(["bunx", "-p", "typescript@7.0.2", "tsc", "--noEmit", "--strict", "--target", "es2022", "--module", "esnext", "--moduleResolution", "bundler",
    "--lib", "es2023,dom", "--types", "", "--skipLibCheck", file], { cwd: dir, stdout: "pipe", stderr: "pipe" });
  const errorsIn = (r: ReturnType<typeof tsc>, f: string) => r.stdout.toString().split("\n").filter(l => l.startsWith(f) && l.includes("error TS"));
  const ok = tsc("use.ts");
  if (!/error TS|^$/.test(ok.stdout.toString()) && ok.exitCode !== 0) return console.warn("no TypeScript here; the type check is skipped:", ok.stderr.toString().slice(0, 200));
  expect(errorsIn(ok, "use.ts")).toEqual([]);
  expect(errorsIn(ok, "game.bindings.ts")).toEqual([]);
  expect(errorsIn(tsc("bad.ts"), "bad.ts").length).toBe(3);   // the label's text is a string, no action "jump", no resource Nope.x
}, 60_000);
