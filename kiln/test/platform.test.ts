// The host handler (src/platform.ts) and persist resources: compile checks, the command queue, the fact args.
import { test, expect } from "bun:test";
import { compile } from "../src/compile";
import { parse } from "../src/parse";
import { meta } from "../runtime/meta";
import { Session } from "../runtime/session";
import { bind } from "../runtime/bind";

const SRC = `
component Pos v2 interpolated
device View { width ( -- f32 ) touch ( -- i32 ) }
device Shell { live ( on:bool -- ) announce ( text:Text -- ) mix ( muted:bool master:f32 music:f32 sfx:f32 -- ) listener ( at:Pos -- ) exit ( -- ) }
device Screen { dot ( at:v2 -- ) }
resource Options persist { volume:i32 7 loud:bool }
layer Host  View host  Shell host  Screen draw-list ;
: report ( World -- World ) +View +Shell +Options
  View.touch 1 i=  Shell.live  "Volume " Options.volume fmt-int concat  Shell.announce
  Options.loud  1.0 0.5 View.width  Shell.mix  2.0 3.0 Pos  Shell.listener ;
: tick ( World -- World ) +Shell  Shell.exit ;
: draw ( World -- World ) +Screen  1.0 2.0 v2 Screen.dot ;
export report tick draw
test facts-read-like-args { } [ View.width View.touch ] => { 1/60 0 } ;
`;
const err = (src: string) => compile(src).errors[0];

test("host commands queue across exports until the host takes them; facts are export args", async () => {
  const c = compile(SRC), m = meta(parse(SRC), c);
  expect(c.errors).toEqual([]);
  expect(m.exports.report.args).toEqual([{ port: "View.width", slot: "f32" }, { port: "View.touch", slot: "i32" }]);
  expect(m.persist).toEqual(["Options"]);
  const s = await Session.open(c.bytes!, m, { per_tick: ["tick"] }), k = bind(s.sim, m);
  Object.assign(s.args, { "View.width": 0.25, "View.touch": 1 });
  s.call("report"); s.step(); s.call("draw");
  expect(k.host()).toEqual([
    { port: "Shell.live", args: [true] },
    { port: "Shell.announce", args: ["Volume 7"] },
    { port: "Shell.mix", args: [false, 1, 0.5, 0.25] },
    { port: "Shell.listener", args: [{ x: 2, y: 3 }] },
    { port: "Shell.exit", args: [] },
  ]);
  expect(k.host()).toEqual([]);                      // taking empties the queue
  expect(k.draw.list()).toEqual([{ port: "Screen.dot", args: [{ x: 1, y: 2 }] }]);
  for (let i = 0; i < 3000; i++) s.call("tick");     // never taken (headless): full, the rest is dropped
  expect(k.host().length).toBe(2048);
  const a = await Session.open(c.bytes!, m, { per_tick: ["tick"] }), b = await Session.open(c.bytes!, m, { per_tick: ["tick"] });
  a.step(); b.step(); bind(a.sim, m).host();
  expect(a.hash()).toBe(b.hash());                   // the queue is not state
});

test("host ports are checked by name and shape", () => {
  const host = (ports: string) => `device D { ${ports} }\nlayer Host  D host ;`;
  expect(err(host("widht ( -- f32 )"))).toMatchObject({ error: "K100 syntax" });
  expect(err(host("widht ( -- f32 )")).fix).toContain("width");
  expect(err(host("width ( -- i32 )")).fix).toContain("D.width is ( -- f32 )");
  expect(err(host("cursor ( style:f32 -- )")).fix).toContain("( style:i32 -- )");
  expect(err(host("beep ( -- )")).fix).toContain("toggle-fullscreen");
  expect(compile(host("cursor ( style:i32 -- ) toggle-fullscreen ( -- ) lock-landscape ( -- ) clear-input ( -- ) announce ( s:Str -- )")).errors).toEqual([]);
});

test("persist resources hold scalars only", () => {
  expect(err("resource Bag persist { items:i32[4] }")).toMatchObject({ error: "K101 stack-mismatch" });
  expect(compile("resource Clock persist f32 0.5").errors).toEqual([]);
});
