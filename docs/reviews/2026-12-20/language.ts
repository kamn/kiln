// Run with Bun. Parse each file once, without counting imported declarations
// again. Deliberately exclude defective and alternate benchmark solutions.
import { resolve } from "node:path"
import assert from "node:assert/strict"
import { compile } from "../../../kiln/src/compile"
import { parse } from "../../../kiln/src/parse"
import { runTests } from "../../../kiln/src/cli"
import { runScenarios } from "../../../kiln/src/scenario"

const root = resolve(import.meta.dir, "../../..")
const totals = { files: 0, withResources: 0, resources: 0, fields: 0, arrays: 0, persisted: 0 }
const coordinates: string[] = []
for (const dir of ["kiln/examples", "kiln/std", "kiln/templates", "eval/reference"]) {
  const glob = new Bun.Glob("**/*.kiln")
  for (const path of [...glob.scanSync({ cwd: resolve(root, dir) })].sort()) {
    if (path.split("/").some(p => ["alt", "broken", "build", "node_modules"].includes(p))) continue
    const file = dir + "/" + path
    const program = parse(await Bun.file(resolve(root, file)).text())
    totals.files++
    if (program.resources.length) totals.withResources++
    for (const r of program.resources) {
      totals.resources++
      totals.fields += r.fields.length
      totals.arrays += r.fields.filter(f => /\[\d+\]$/.test(f.type)).length
      if (r.persist) totals.persisted++
      const names = new Set(r.fields.filter(f => f.type === "f32").map(f => f.name))
      if ([...names].some(n => n.endsWith("x") && names.has(n.slice(0, -1) + "y"))) coordinates.push(file + " " + r.name)
    }
  }
}
console.log(JSON.stringify({ totals, coordinates }))

const point = "record Point { x:f32 y:f32 }\n"
const hit = "record RayHit { point:v3 fraction:f32 }\n"
const checks = {
  "scalar wrapper": hit + `resource Probe { x:f32 y:f32 z:f32 fraction:f32 }
: read-hit ( -- RayHit ) +Probe Probe.x Probe.y Probe.z v3 Probe.fraction RayHit ;
: write-hit ( r:RayHit -- ) +Probe
  r.point.x Probe.set-x r.point.y Probe.set-y r.point.z Probe.set-z r.fraction Probe.set-fraction ;
: retarget ( p:v3 -- ) +Probe read-hit p >>point write-hit ;
test round-trip { 0.5 Probe.set-fraction 3.0 4.0 5.0 v3 retarget }
  [ read-hit :> h h.point.z h.fraction ] => { 5.0 0.5 } ;
test fresh { } [ read-hit .point .z ] => { 0.0 } ;`,
  "record update on the stack": hit + `: move ( r:RayHit p:v3 -- RayHit ) r p >>point ;
test keeps-fraction { 1.0 2.0 3.0 v3 0.5 RayHit 4.0 5.0 6.0 v3 }
  [ move :> r r.point.z r.fraction ] => { 6.0 0.5 } ;`,
  "array of records": point + `resource Run { points:Point[2] }
test sample { [ 1.0 2.0 Point ] Point[2] Run.set-points } [ Run.points 0 at .y ] => { 2.0 } ;`,
  "record in a component": hit + "component Scan { result:RayHit }",
  "Entity in a resource": "resource Probe { target:Entity -1 }",
  "Entity in a record": "record Target { target:Entity }",
  "existing record in a resource": "use std.clock\nresource Saved { at:UtcStamp }",
  "fieldless enum": `enum Mode { Idle | Active }
resource Run { mode:Mode }
test set-mode { Active Run.set-mode } [ Run.mode ] => { Active } ;`,
  "v2 field": "resource Aim { at:v2 }",
  "bare v3": "resource Origin v3",
  "one-field record": "record Level { id:i32 }\nresource Run { level:Level }",
  "single record": point + "resource Run { point:Point }",
  "bare record": hit + "resource Probe RayHit",
  "record containing a vector": hit + "resource Probe { last:RayHit crowd:i32 }",
  "enum with payload": "enum Phase { Rest | Wait { ticks:i32 } }\nresource Run { phase:Phase }",
  "persistent array": "resource Bag persist { items:i32[8] }",
  "literal capacity": "resource Bag { items:i32[8] }",
  "named capacity": "const SLOTS 8\nresource Bag { items:i32[SLOTS] }",
  "import clash": "use std.math\n: lerp ( a:f32 b:f32 t:f32 -- f32 ) a ;",
  "duplicate field": "resource Run { x:i32 x:i32 }",
  "qualified import": "use std.math as Math\n: lerp ( -- i32 ) 17 ;\ntest both { } [ lerp 1.0 3.0 0.5 Math.lerp ] => { 17 2.0 } ;",
  "persistent record": hit + "resource Probe persist RayHit",
  "persistent reference": "resource Target persist EntityRef",
  "target lock": await Bun.file(resolve(import.meta.dir, "target.kiln")).text(),
}
const rejected: Record<string, string> = {
  "enum with payload": "K101", "import clash": "K122", "duplicate field": "K100", "persistent reference": "K101",
}
for (const [check, source] of Object.entries(checks)) {
  const c = compile(source, { tests: true })
  const error = c.errors[0]
  const tests = !error && c.tests.length ? (await runTests(c)).map(t => t.status) : undefined
  const slots = c.memory?.snapshot.state.slots
  console.log(JSON.stringify({ check, result: error?.error ?? "accepted", tests, fix: error?.fix,
    ...(slots && new Set(slots).size < slots.length && { duplicateSlots: slots }) }))
  assert.equal(error?.error.split(" ")[0], rejected[check], check)
  if (tests) assert.ok(tests.every(status => status === "pass"), check)
  if (slots) assert.equal(new Set(slots).size, slots.length, check)
}
const results = await runScenarios(resolve(import.meta.dir, "target.kiln"))
assert.ok(results.length === 6 && results.every(r => r.status === "pass"), JSON.stringify(results))
console.log(JSON.stringify({ checks: Object.keys(checks).length, scenarios: results.length, status: "pass" }))
