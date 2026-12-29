import { expect, test } from "bun:test";
import { compile } from "../src/compile";
import { runTests } from "../src/cli";
import { hash, restore, snapshot } from "../src/host";
import { open, reload, type Session } from "../src/reload";
import { program } from "../src/modules";
import { bind } from "../runtime/bind";
import { meta } from "../runtime/meta";

const hit = `record RayHit { point:v3 fraction:f32 }
resource Probe { hit:bool last:RayHit }
resource Aim v2
: remember ( p:v3 f:f32 -- ) +Probe  p f RayHit Probe.set-last true Probe.set-hit ;
: retarget ( p:v3 -- ) +Probe
  ensures [ Probe.last.fraction [ Probe.last ] old .fraction f= ]
  Probe.last p >>point Probe.set-last ;
: start ( World -- World ) +Probe +Aim  1.0 2.0 3.0 v3 0.5 remember  7.0 8.0 v2 Aim.set ;
: move ( World -- World ) +Probe  4.0 5.0 6.0 v3 retarget ;
: clear ( World -- World ) +Probe +Aim  Probe.reset Aim.reset ;
export start move clear`;

async function passing(source: string, opt: boolean) {
  const c = compile(source, { tests: true, opt });
  expect(c.errors).toEqual([]);
  expect((await runTests(c)).filter(r => r.status !== "pass")).toEqual([]);
  return c;
}

for (const opt of [false, true]) test(`resource getters copy structured values, resets and fresh tests restore zero (opt=${opt})`, async () => {
  const c = await passing(hit + `
test copy { 1.0 2.0 3.0 v3 0.5 remember }
  [ Probe.last :> old-hit  4.0 5.0 6.0 v3 retarget  old-hit.point.z Probe.last .point .z Probe.last.fraction ] => { 3.0 6.0 0.5 } ;
test stack-copy { 1.0 2.0 3.0 v3 0.5 remember }
  [ Probe.last  4.0 5.0 6.0 v3 retarget  .point .z Probe.last.point.z ] => { 3.0 6.0 } ;
test fresh { } [ Probe.last.point.x Probe.hit Aim.get.y ] => { 0.0 false 0.0 } ;
test reset { 1.0 2.0 v2 Aim.set 1.0 2.0 3.0 v3 0.5 remember }
  [ Aim.get Aim.reset Probe.reset .y Aim.get.x Probe.last.fraction Probe.hit ] => { 2.0 0.0 0.0 false } ;`, opt);
  expect(c.memory!.snapshot.state.slots).toEqual(["n:i32", "Probe.hit:i32", "Probe.last.point.x:f32",
    "Probe.last.point.y:f32", "Probe.last.point.z:f32", "Probe.last.fraction:f32", "Aim.x:f32", "Aim.y:f32"]);
});

const fields = (s: Session) => bind(s.sim, meta(program(s.source), s.build.compiled)).resources;
test("structured snapshots restore exactly and hot reload matches nested fields by name", async () => {
  const s = await open(hit);
  s.sim.exports.start(8);
  const h = hash(s.sim), bytes = snapshot(s.sim);
  s.sim.exports.move(8);
  const after = hash(s.sim);
  expect(after).not.toBe(h);
  expect(fields(s)["Probe.last"]).toEqual({ point: { x: 4, y: 5, z: 6 }, fraction: 0.5 });
  restore(s.sim, bytes);
  expect(hash(s.sim)).toBe(h);
  expect(fields(s)["Probe.last"].point.z).toBe(3);
  s.sim.exports.move(8);
  expect(hash(s.sim)).toBe(after);
  const next = hit.replace("point:v3 fraction:f32", "fraction:f32 point:v3").replace("p f RayHit", "f p RayHit")
    .replace("hit:bool last:RayHit", "last:RayHit extra:i32 9 hit:bool");
  expect(await reload(s, next)).toMatchObject({ ok: true, report: { identical: false } });
  expect({ ...fields(s) }).toEqual({ Aim: { x: 7, y: 8 }, "Probe.hit": true, "Probe.extra": 9,
    "Probe.last": { point: { x: 4, y: 5, z: 6 }, fraction: 0.5 } });
  s.sim.exports.clear(8);
  const fresh = await open(next);
  fresh.sim.exports.clear(8); // the world size is part of the snapshot
  expect(hash(s.sim)).toBe(hash(fresh.sim));
});

test("records with arrays, a one-field wrapper, enum, refinement and Entity keep their declared types", async () => {
  const c = await passing(`refine Hp i32 [ 0 i>= ]
enum Kind { Hero | Villain }
record Link { id:Entity }
record Row { hp:Hp link:Link kind:Kind }
record Roster { rows:Row[2] active:Row }
resource Team Roster
resource Owner Link
test update { [ 4 1 Entity Link Hero Row ] Row[2]  9 3 Entity Link Villain Row Roster Team.set }
 [ Team.get :> r  r.active.link Owner.set  Team.reset  r.rows 0 at .hp Owner.get.id r.active.kind Team.get.rows len ]
 => { 4 3 Entity Villain 0 } ;`, true);
  expect(c.memory!.snapshot.state.slots).toContain("Owner.id:i32");
  expect(c.memory!.snapshot.state.types).toContain("enum:Hero|Villain");
  expect(c.memory!.snapshot.state.types).toContain("Entity");
});

test("ordinary arrays keep component values and tagged unions, with read-only host access to unions", async () => {
  const src = `component Point v2
enum Item { NoItem | WithId { id:i32 } | Trail { points:v2[2] } }
resource Bag { ps:Point[2] items:Item[2] }
: tick ( World -- World ) +Bag
  [ 1.0 2.0 Point ] Point[2] Bag.set-ps
  [ 7 WithId [ 3.0 4.0 v2 ] v2[2] Trail ] Item[2] Bag.set-items ;
export tick`;
  const s = await open(src);
  s.sim.exports.tick(8);
  const r = fields(s);
  expect(r["Bag.ps"]).toEqual([{ x: 1, y: 2 }]);
  expect(r["Bag.items"]).toEqual([{ tag: "WithId", id: 7 }, { tag: "Trail", points: [{ x: 3, y: 4 }] }]);
  expect(Object.getOwnPropertyDescriptor(r, "Bag.items")!.set).toBeUndefined();
  for (const type of ["Item", "Point"])
    expect(compile(src + `\nresource Saved persist ${type}[2]`).errors[0].error).toStartWith("K101");
  expect(compile("enum Bad { B { s:Str } } resource R Bad[2]").errors[0].error).toStartWith("K101");
});

test("structured resources keep effect, contract and storage checks", () => {
  const code = (src: string) => compile(src, { tests: true }).errors[0]?.error.split(" ")[0];
  const r = "record Hit { p:v2 }\nresource Found { h:Hit }\n";
  expect(code(r + ": f ( -- Hit ) Found.h ;")).toBe("K102");
  expect(code(r + ": f ( -- ) +Found 1.0 2.0 v2 Found.set-h ;")).toBe("K101");
  expect(code(r + ": f ( -- ) requires [ Found.h Found.set-h true ] ;")).toBe("K113");
  expect(code(r + ": f ( -- ) requires [ Found.h.p.x 1.0 f= ] ;")).toBeUndefined();
  for (const bad of ["World", "Str", "Asset", "i32[]", "Str[2]"])
    expect(code(`record Bad { ok:bool bad:${bad} } resource R Bad`)).toBe("K101");
  expect(code("enum Mode { A | B { x:i32 } } record Bad { mode:Mode } resource R Bad")).toBe("K101");
  expect(code("component Pos v2 resource R Pos")).toBe("K101");
  for (const src of ["resource R { a:i32 a:i32 }", "resource R { reset:i32 }", "resource R { set-a:i32 }",
    "resource R { a.x:i32 }", "resource R { x:i32 } resource R.x i32", "record R { x:i32 x:i32 }", "resource R v2 : R.get ( -- ) ;",
    "event E { x:i32 x:i32 } resource Recent E", "component C { a.x:i32 } resource Bag C[2]"])
    expect(code(src)).toBe("K100");
});

test("named capacities are identical to literal capacities across types, constructors, tests and host metadata", async () => {
  const named = `const LANES 4
record Team { ids:i32[LANES] }
component Pack { rows:Team[LANES] }
resource Stats { teams:Team[LANES] }
: return-ids ( t:Team -- i32[LANES] ) t.ids ;
: store ( ids:i32[LANES] -- ) +Stats [ ids Team ] Team[LANES] Stats.set-teams ;
test capacity { [ 3 5 ] i32[LANES] store } [ Stats.teams 0 at return-ids :> ids ids cap ids 1 at ] => { 4 5 } ;`;
  // Keep later source coordinates (embedded fault locations) identical.
  const c = await passing(named, true), literal = compile(named.replaceAll("[LANES]", "[4]    "), { tests: true });
  expect(c.bytes).toEqual(literal.bytes!);
  const m = meta(program(named), c);
  expect(m.types!.Team.fields![0].type).toBe("i32[4]");
  expect(m.resources!["Stats.teams"].type).toBe("Team[4]");
  expect(m.kinds.length).toBe(21);
  for (const n of ["3u", "0x4", "4"]) expect(compile(`resource R v2[N] const N ${n}`).errors).toEqual([]);
  for (const n of ["0", "-1", "1.0", "true", "NO", "1/2", "4097", "99999999999999999999"]) {
    const errors = compile(`const N ${n}\nresource R i32[N]`).errors;
    expect(errors[0]).toMatchObject({ error: "K100 syntax", at: { line: 2 } });
  }
  expect(compile("resource R i32[BAD]").errors[0].fix).toContain("BAD");
  expect(compile("const N 257 : f ( x:i32[N] -- ) x drop ;").errors[0].error).toBe("K100 syntax");
  expect(compile("const N 4096 resource R i32[N]").errors).toEqual([]);
});
