// Observations for the Kiln review. Run with Bun, without arguments.
// All state stays in memory. The only game file read is the repository's tank example.
import { compile } from "../../../kiln/src/compile"
import { program } from "../../../kiln/src/modules"
import { describe, swap } from "../../../kiln/src/reload"
import { migrate } from "../../../kiln/src/migrate"
import { readEvents } from "../../../kiln/src/events"
import { meta } from "../../../kiln/runtime/meta"
import { Session } from "../../../kiln/runtime/session"
import { fromBytes } from "../../../kiln/runtime/debugger"

const show = (probe: string, result: object) => console.log(JSON.stringify({ probe, ...result }))

function game(src: string) {
  const c = compile(src, { maxEntities: 16 })
  if (c.errors.length) throw new Error(JSON.stringify(c.errors))
  const m = meta(program(src), c)
  return {
    open: (entities = 1) => Session.open(c.bytes!, m, { entities }),
    debug: () => fromBytes(c.bytes!, m, { entities: 1 }),
    compiled: c,
    schema: describe(program(src), c)
  }
}

function read(s: Session, name: string) {
  const { type, at } = s.m.resources![name]
  return (type === "f32" ? s.sim.f32 : s.sim.i32)[at / 4]
}

function attempt(f: () => unknown) {
  try { f(); return "accepted" }
  catch (err) {
    const code = String(err).match(/K\d{3} [a-z-]+/)?.[0]
    if (!code) throw err
    return code
  }
}

// Record left once. Change only the declaration order of the actions.
const controls = (fields: string) => game(`
input Pad { ${fields} }
resource Run { x:i32 }
: tick ( World -- World ) +Pad +Run
  Pad.left? [ Run.x 1 i- Run.set-x ] when
  Pad.right? [ Run.x 1 i+ Run.set-x ] when ;
export tick
`)
const a = controls("left:held right:held"), b = controls("right:held left:held")
const first = await a.open(), same = await a.open(), reordered = await b.open()
const tape = first.startRecording()
first.step({ left: true })
first.stopRecording()
same.replay(tape)
const replay = attempt(() => reordered.replay(tape))
show("input order", {
  bytes: [first.m.record, reordered.m.record], sameLayout: a.schema.layout.hash === b.schema.layout.hash,
  recorded: read(first, "Run.x"), sameBuild: read(same, "Run.x"), replay, reordered: read(reordered, "Run.x")
})

// Press only the last action. Pressed and released share an edge word.
for (const kind of ["held", "pressed", "released"]) {
  for (const count of [32, 33]) {
    const port = (i: number) => "Pad.k" + i + (kind === "held" ? "" : "-" + kind) + "?"
    const actions = Array.from({ length: count }, (_, i) => "k" + i + ":" + kind).join(" ")
    const src = `
input Pad { ${actions} }
resource Check { first:bool last:bool }
: tick ( World -- World ) +Pad +Check
  ${port(0)} Check.set-first  ${port(count - 1)} Check.set-last ;
export tick
`
    const e = compile(src).errors[0]
    if (e) { show("button count", { kind, count, result: e.error }); continue }
    const s = await game(src).open()
    s.step({ ["k" + (count - 1)]: true })
    show("button count", { kind, count, first: !!read(s, "Check.first"), last: !!read(s, "Check.last") })
  }
}

const pads = await game(`
input P1 { go:held }
input P2 { go:held }
resource Check { first:bool second:bool }
: tick ( World -- World ) +P1 +P2 +Check
  P1.go? Check.set-first  P2.go? Check.set-second ;
export tick
`).open()
pads.step({ go: true })
show("same action name", { first: !!read(pads, "Check.first"), second: !!read(pads, "Check.second") })

// Compare ordinary restore and explicit migration for a shortened snapshot and a type change.
const hp = (type: string, extra = "") => game(`
${extra}
component Hp ${type}
system heal ( h:Hp -- Hp )  ${type === "f32" ? "37.0" : "37"} Hp ;
: tick ( World -- World )  [ heal ] each ;
export tick
`)
const old = hp("i32"), changed = hp("f32")
const saved = await old.open(), target = await old.open(), typed = await changed.open()
saved.step()
const complete = saved.snapshot(), short = complete.slice(0, -4)
target.restore(migrate(complete, old.schema, old.schema).snapshot)
const control = target.column("Hp")(0)
const direct = attempt(() => target.restore(short))
const viaMigration = attempt(() => target.restore(migrate(short, old.schema, old.schema).snapshot))
show("snapshot length", {
  completeBytes: complete.length, shortBytes: short.length, control, direct, viaMigration,
  after: target.column("Hp")(0)
})
const raw = attempt(() => typed.restore(complete))
const rawValue = typed.column("Hp")(0)
typed.restore(migrate(complete, old.schema, changed.schema).snapshot)
show("column type", { raw, rawValue, migrated: typed.column("Hp")(0) })

// Does an unrelated Target column change the treatment of Hp during the actual hot swap?
for (const targetType of ["i32", "Entity"]) {
  const extra = "component Target " + targetType
  const src = hp("i32", extra), dst = hp("f32", extra)
  const current = await src.open(), next = await dst.open()
  current.step()
  const reload = await swap(current.sim, src.schema, { compiled: dst.compiled, meta: dst.schema })
  next.rebind(reload.sim, next.m)
  show("hot reload column", {
    targetType, from: src.schema.types, to: dst.schema.types, before: current.column("Hp")(0),
    after: next.column("Hp")(0), identical: reload.report.identical, warnings: reload.report.warnings
  })
}

// Observe the meaning of a resource enum after a declaration order change.
const mode = (variants: string) => game(`
enum Mode { ${variants} }
resource Run { mode:Mode seen:i32 }
: tick ( World -- World ) +Run  Run.mode { Idle [ 1 ] Active [ 2 ] } match Run.set-seen ;
export tick
`)
const left = mode("Idle | Active"), right = mode("Active | Idle")
const original = await left.open(), updated = await right.open()
original.step()
const result = migrate(original.snapshot(), left.schema, right.schema)
updated.restore(result.snapshot)
updated.step()
show("resource enum", {
  before: read(original, "Run.seen"), after: read(updated, "Run.seen"),
  identical: result.report.identical, warnings: result.report.warnings
})

// A saved target and its replacement both have Hp. -1 is the catch branch.
const refs = await game(`
component Hp i32
device Cmd { make ( Hp -- Entity ) remove ( Entity -- ) }
resource Lock { target:Entity -1 seen:i32 }
layer Host Cmd world ;
: reset ( World -- World ) +Cmd +Lock  7 Hp Cmd.make Lock.set-target ;
: remove ( World -- World ) +Cmd +Lock  Lock.target Cmd.remove ;
: replace ( World -- World ) +Cmd  99 Hp Cmd.make drop ;
: inspect ( World -- World ) +World +Lock
  [ Lock.target Hp@ ] NoEntity [ -1 Hp ] catch Lock.set-seen ;
export reset remove replace inspect
`).open()
function inspect() { refs.call("inspect"); return read(refs, "Lock.seen") }
const before = inspect()
refs.call("remove")
const absent = inspect()
refs.call("replace")
show("slot reuse", { slot: read(refs, "Lock.target"), before, absent, after: inspect() })

// Compare the watch condition and the debugger's displayed value at the stopping tick.
const d = await game(`
resource Run { speed:f32 }
: tick ( World -- World ) +Run  Run.speed 0.5 f+ Run.set-speed ;
export tick
`).debug()
const hit = d.watch("Run.speed >= 1", 3)
show("float watch", { hit: hit.hit, tick: hit.tick, displayed: d.state().slots["Run.speed"] })

// An extra presentation call between ticks reads a pending event.
const events = game(`
event Hit { damage:i32 } cap 1
resource Score { points:i32 }
: score ( h:Hit -- ) +Score  Score.points h.damage i+ Score.set-points ;
: mark ( h:Hit -- ) ;
: tick ( World -- World ) +Hit +Score  [ score ] each-event  5 Hit.emit  6 Hit.emit ;
: draw ( World -- World ) +Hit  [ mark ] each-event ;
export tick draw
`)
const plain = await events.open(), drawn = await events.open()
plain.call("tick")
const pending = readEvents(plain.sim.memory, plain.m.events!, "Hit")
plain.call("tick")
drawn.call("tick")
drawn.call("draw")
drawn.call("tick")
show("events", { pending, twoTicks: read(plain, "Score.points"), withDraw: read(drawn, "Score.points") })

// Run the repository's actual hull, turret and muzzle spawn code at different capacities.
const tank = game(await Bun.file(new URL("../../../kiln/examples/hierarchy/tank.kiln", import.meta.url)).text())
function tankParts(s: Session) {
  const { mask, bits } = s.m.life!
  return ["Hull", "Turret", "Muzzle"].filter((name, i) =>
    i < s.n && (s.sim.i32[mask / 4 + i] & bits[name]) !== 0)
}
for (const capacity of [1, 2, 3]) {
  const s = await tank.open(capacity)
  show("tank", { capacity, live: s.sim.i32[s.m.life!.live / 4], parts: tankParts(s) })
}

// Same source, same build, same capacity. Compare direct restore with a no-change hot swap.
const full = await tank.open(3), restored = await tank.open(3), swapped = await tank.open(3)
restored.call("destroy")
restored.restore(full.snapshot())
const reload = await swap(full.sim, tank.schema, { compiled: tank.compiled, meta: tank.schema })
swapped.rebind(reload.sim, swapped.m)
show("tank hot reload", {
  before: tankParts(full), direct: tankParts(restored), hot: tankParts(swapped),
  live: swapped.sim.i32[swapped.m.life!.live / 4], identical: reload.report.identical, warnings: reload.report.warnings
})

const grid = await game(`
use std.grid
resource Route { small:bool large:bool }
: tick ( World -- World ) +PathGrid +Route
  0 255 16 16 grid-path Route.set-small  0 271 17 16 grid-path Route.set-large ;
export tick
`).open()
grid.step()
show("open grids", { "16x16": !!read(grid, "Route.small"), "17x16": !!read(grid, "Route.large") })

// Minimal language checks with supported controls.
const declarations = {
  "scalar state": "resource Run { x:f32 y:f32 }",
  "vector state": "resource Run { pos:v2 }",
  "record state": "record Point { x:f32 y:f32 }\nresource Run { pos:Point }",
  "array of records": "record Point { x:f32 y:f32 }\nresource Run { pos:Point[2] }",
  "persisted array": "resource Bag persist { items:i32[8] }",
  "simple enum": "enum Mode { Idle | Run }\nresource Actor { mode:Mode }",
  "enum with payload": "enum Mode { Idle | Run { ticks:i32 } }\nresource Actor { mode:Mode }",
  "numeric capacity": "resource Bag { items:i32[8] }",
  "named capacity": "const SLOTS 8\nresource Bag { items:i32[SLOTS] }",
  "shared public name": "use std.math\n: lerp ( a:f32 b:f32 t:f32 -- f32 ) a ;",
  "scene enter": ": play ( World -- World ) ;\nscene Play tick play enter play ;",
  "player count": "input Pad players 2 { fire:pressed }",
  "array generator": "prop example given xs:i32[4] { xs } [ len ] => { 0 } ;",
}
for (const [probe, src] of Object.entries(declarations)) {
  const e = compile(src, { tests: true }).errors[0]
  show(probe, e ? { result: e.error, fix: e.fix } : { result: "accepted" })
}
