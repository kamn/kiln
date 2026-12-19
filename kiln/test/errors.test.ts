// Error payloads (error E { f:T }, Err.field in a catch handler), NoEntity.id, and !PoolFull on world spawn ports.
import { test, expect } from "bun:test";
import { compile } from "../src/compile";
import { runTests } from "../src/cli";
import { mutate } from "../src/mutate";
import { load } from "../src/host";

const SRC = `
const MAX-ENTITIES 2
error OutOfAmmo { needed:i32 }
error Blocked { at:v2 }
component Hp i32
device Cmd { spawn ( Hp -- Entity ) !PoolFull  spawn-quiet ( Hp -- ) !PoolFull  spawn-old ( Hp -- Entity ) }
layer Host  Cmd world ;
: shoot ( ammo:i32 -- i32 ) !OutOfAmmo  ammo 3 i<  [ 3 ammo i- OutOfAmmo fail ]  [ ammo 3 i- ]  if ;
: try-shoot ( ammo:i32 -- i32 )  [ ammo shoot ] OutOfAmmo [ OutOfAmmo.needed 100 i* ] catch ;
: walk ( p:v2 -- v2 ) !Blocked  p.x 10.0 f> [ p Blocked fail ] [ p 1.0 0.0 v2 v2.add ] if ;
: try-walk ( p:v2 -- v2 )  [ p walk ] Blocked [ Blocked.at.y Blocked.at.x v2 ] catch ;
: hp-of ( e:Entity -- Hp ) +World  [ e Hp@ ] NoEntity [ NoEntity.id 1000 i+ Hp ] catch ;
: three ( -- i32 ) +Cmd  [ 1 Hp Cmd.spawn drop  2 Hp Cmd.spawn drop  3 Hp Cmd.spawn ] PoolFull [ -7 Entity ] catch ;
: quiet ( -- bool ) +Cmd  [ 1 Hp Cmd.spawn-quiet  1 Hp Cmd.spawn-quiet  1 Hp Cmd.spawn-quiet false ] PoolFull [ true ] catch ;
: old ( -- i32 ) +Cmd  1 Hp Cmd.spawn-old drop  1 Hp Cmd.spawn-old drop  1 Hp Cmd.spawn-old ;
test ok { 5 } [ try-shoot ] => { 2 } ;
test short { 1 } [ try-shoot ] => { 200 } ;
test blocked { 12.0 3.0 v2 } [ try-walk ] => { 3.0 12.0 v2 } ;
test walk { 1.0 3.0 v2 } [ try-walk ] => { 2.0 3.0 v2 } ;
test noent { 7 Entity } [ hp-of ] => { 1007 Hp } ;
test full { } [ three ] => { -7 } ;
test quiet { } [ quiet ] => { true } ;
test old { } [ old ] => { -1 } ;
`;
const err = (s: string) => compile(s).errors[0];

test("payloads reach the handler; NoEntity carries the id; !PoolFull raises on a full pool", async () => {
  const c = compile(SRC, { tests: true });
  expect(c.errors).toEqual([]);
  const r = await runTests(c);
  expect(r.filter(t => t.status !== "pass")).toEqual([]);
  expect(r.length).toBe(8);
});

test("a full pool in an export: !PoolFull caught, the -1 port unchanged", async () => {
  const src = SRC.replace(/^test .*$/gm, "") + `
resource Seen { full:i32 }
: tick ( World -- World ) +Cmd +Seen  [ 1 Hp Cmd.spawn drop 0 ] PoolFull [ 1 ] catch  Seen.full i+ Seen.set-full ;
export tick`;
  const c = compile(src);
  expect(c.errors).toEqual([]);
  const sim = await load(c.bytes!), at = c.memory!.resources!["Seen.full"].at, mem = () => new Int32Array(sim.memory.buffer, at, 1)[0];
  for (let t = 0; t < 4; t++) sim.exports.tick(2);
  expect(mem()).toBe(2); // two spawns fit, the next two raise PoolFull
});

test("programs that don't use the new features keep their code", () => {
  const plain = `component Hp i32\n: hp-of ( e:Entity -- Hp ) +World  [ e Hp@ ] NoEntity [ 0 Hp ] catch ;`;
  const withId = plain.replace("[ 0 Hp ]", "[ NoEntity.id Hp ]");
  expect(compile(withId).bytes!.length).toBeGreaterThan(compile(plain).bytes!.length); // the id store exists only when read
});

test("negative cases", () => {
  expect(err("error E { x:Nope }").error).toBe("K110 unknown-word");
  expect(err("error E { x:i32 }\n: f ( -- i32 )  E.x ;").fix).toContain("only inside a catch handler");
  expect(err("error E { x:i32 }\n: f ( -- ) !E  E fail ;").error).toBe("K101 stack-mismatch");
  expect(err("error E { x:i32 }\n: f ( -- i32 )  [ 1 ] E [ E.y ] catch ;").fix).toContain("no payload field y");
  expect(err("component Hp i32\ndevice Cmd { spawn ( Hp -- Entity ) !PoolFull }\nlayer Host  Cmd world ;\n: f ( -- Entity ) +Cmd  1 Hp Cmd.spawn ;").error).toBe("K103 unhandled-fail");
});

test("kiln mutate runs on payload errors", async () => {
  const r = await mutate(SRC);
  expect(r.generated).toBeGreaterThan(20);
  expect(r.killed).toBeGreaterThan(10);
});
