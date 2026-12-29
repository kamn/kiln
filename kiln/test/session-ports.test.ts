import { test, expect } from "bun:test";
import { compile } from "../src/compile";
import { program } from "../src/modules";
import { meta } from "../runtime/meta";
import { Session } from "../runtime/session";
import { bind } from "../runtime/bind";
import { linkClient } from "../runtime/client";
import { SessionPorts } from "../runtime/session-ports";

function build(src: string) {
  const c = compile(src, { drawCursor: true });
  expect(c.errors).toEqual([]);
  return { bytes: c.bytes!, m: meta(program(src), c) };
}

const simulation = `
const MAX-ENTITIES 2
input Pad { aim:point fire:pressed retry:pressed }
resource Aim { x:f32 y:f32 shots:i32 }
component Dot { center:v2 hue:i32 }
event Hit { at:v2 amount:i32 } cap 2
device Ink { disk ( v2 i32 -- ) }
layer Host Ink draw-list ;
: tick ( World -- World ) +Aim +Pad +Hit
  Pad.aim :> p p.x Aim.set-x p.y Aim.set-y
  Pad.fire-pressed? [ Aim.shots 1 i+ Aim.set-shots Aim.x Aim.y v2 3 Hit.emit ] when
  Pad.retry-pressed? [ Aim.reset ] when ;
: paint ( World -- World ) +Ink +Aim Aim.x Aim.y v2 Aim.shots Ink.disk ;
: sum ( n:i32 -- i32 ) +Aim Aim.shots n i+ ;
expose sum
export tick paint`;

const view = `
use std.session
record Button { aim:v2 fire:bool }
record Read { x:f32 y:f32 shots:i32 }
record Mark { center:v2 hue:i32 }
record Notice { at:v2 amount:i32 }
device State { Aim ( -- Read ) Dot ( i32 -- Mark ) }
device Events { Hit ( i32 -- Notice ) }
device Tick { Pad ( Button -- ) retry ( -- ) }
device Query { sum ( i32 -- i32 ) }
device Ink { disk ( i32 -- v2 i32 ) }
extern handler get for State
extern handler take for Events
extern handler send for Tick
extern handler ask for Query
extern handler ink for Ink
layer Display Sim liveSession State get Events take Tick send Query ask Ink ink ;
: act ( x:f32 -- i32 i32 Notice ) +Sim +Tick +Query +Events
  x 4.0 v2 true Button Tick.Pad 9 Query.sum "Hit" Sim.pending 0 Events.Hit ;
: inspect ( -- Read Mark i32 v2 i32 ) +Sim +State +Ink
  State.Aim 1 State.Dot "paint" Sim.collect "Ink.disk" Sim.count 0 Ink.disk ;
: again ( -- ) +Tick Tick.retry ;
: restart ( -- ) +Sim Sim.reset ;
expose act inspect again restart`;

async function setup() {
  const game = build(simulation), client = build(view);
  const session = await Session.open(game.bytes, game.m, { entities: 2, per_tick: ["tick"] });
  const k = bind(session.sim, game.m);
  const ports = new SessionPorts(session, k, client.m);
  const page = await linkClient(client.bytes, client.m, ports.ports);
  return { session, k, ports, page, client };
}

test("a second module can send point and edge actions, inspect events, fields and a single-port draw list", async () => {
  const { session, k, ports, page } = await setup();
  const call = page.binding.call, at = { x: -1.25, y: 4 };
  expect(page.sim.memory).not.toBe(session.sim.memory);
  k.columns["Dot.center.x"][1] = 0.5;
  k.columns["Dot.hue"][1] = 12;
  expect(call.act(at.x)).toEqual([10, 1, { at, amount: 3 }]);
  const snapshot = session.snapshot();
  for (let i = 0; i < 3; ++i) {
    expect(call.inspect()).toEqual([{ ...at, shots: 1 }, { center: { x: 0.5, y: 0 }, hue: 12 }, 1, at, 1]);
    expect(session.snapshot()).toEqual(snapshot);
  }
  expect(session.tick).toBe(1);
  call.again();
  expect(k.resources["Aim.shots"]).toBe(0);
  expect(session.tick).toBe(2);
  call.restart();
  expect(session.snapshot()).toEqual(ports.initial);
  expect(ports.ports["Sim.count"]("Ink.disk")).toBe(0);
  expect(() => ports.ports["Events.Hit"](0)).toThrow("out of bounds");
});

test("a bad view contract fails at link time and a draw cannot dispatch tick", async () => {
  const { session, k, ports, client } = await setup();
  const wrong = (key: string, inputs: string[], results: string[]) => {
    const m = structuredClone(client.m);
    m.extern!.ports[key] = { inputs, results };
    return () => new SessionPorts(session, k, m);
  };
  expect(wrong("Query.sum", ["f32"], ["i32"])).toThrow("signature");
  expect(wrong("State.Aim", [], ["Notice"])).toThrow("resource");
  expect(wrong("Events.Hit", ["i32"], ["Read"])).toThrow("event");
  expect(wrong("Ink.disk", ["i32"], ["v2"])).toThrow("record");
  expect(wrong("Tick.Pad", ["i32"], [])).toThrow("record");
  expect(wrong("Tick.aim", [], [])).toThrow("expected v2");
  expect(() => ports.ports["State.Dot"](2)).toThrow("out of bounds");
  expect(() => ports.ports["Sim.collect"]("tick")).toThrow("draw export");
  expect(() => ports.ports["Sim.pending"]("Other")).toThrow("unknown event");
  expect(session.snapshot()).toEqual(ports.initial);
});
