import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { compile } from "../src/compile";
import { bindingsSource } from "../src/bindings";
import { diagnostics } from "../src/lsp";
import { format } from "../src/fmt";
import { imports, program } from "../src/modules";
import { runTests } from "../src/cli";
import { open, reload } from "../src/reload";
import { meta, persistentFields } from "../runtime/meta";
import { bind } from "../runtime/bind";
import { proveInductive, proveWords } from "../src/vc";

const dir = mkdtempSync(join(tmpdir(), "kiln-alias-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const put = (name: string, text: string) => { const file = join(dir, name + ".kiln"); writeFileSync(file, text); return file; };
const build = (s: string) => compile(s, { dir, tests: true });
test("proofs and generated invariants use nested offsets of imported refined fields", async () => {
  const module = `refine Positive i32 [ 0 i>= ]
record Counter { ok:bool count:Positive }
record Wrapped { unused:i32 value:Counter }
resource State { wrapped:Wrapped }`;
  put("counter", module);
  const src = `use "counter.kiln" as L
: current ( -- i32 ) +L.State ensures [ 0 i>= ] L.State.wrapped.value.count ;
: reset ( World -- World ) +L.State L.State.reset ;
export reset`;
  const r = await proveWords(src, dir);
  expect(r.c.errors).toEqual([]);
  expect(r.words.find(w => w.word === "current")!.obligations.map(o => o.status)).toEqual(["proved"]);
  expect(await proveInductive(src, dir)).toMatchObject([{ invariant: "refine-L.State-wrapped", status: "inductive" }]);
  put("counter", module.replace("[ 0 i>= ]", "[ -1 i>= ]"));
  const weaker = await proveWords(src, dir);
  expect(weaker.c.errors).toEqual([]);
  expect(weaker.words.find(w => w.word === "current")!.obligations[0].status).not.toBe("proved");
});
async function passing(src: string) {
  const c = build(src);
  expect(c.errors).toEqual([]);
  expect((await runTests(c)).map(r => r.status)).toEqual(["pass"]);
  return c;
}

test("qualified std names include dotted words and transitive public names, leaving bare names local", async () => {
  const src = `use std.math as Math
use std.geom as Shape
: lerp ( -- i32 ) 17 ;
test t { } [ lerp  2.0 8.0 0.5 Math.lerp  1.0 2.0 v2 2.0 3.0 v2 Shape.v2.dot ] => { 17 5.0 8.0 } ;`;
  await passing(src);
  expect(format(format(src))).toBe(format(src));
  expect(build("use std.math as Math\n: f ( -- ) lerp ;").errors[0].error).toBe("K110 unknown-word");
  expect(build("use std.math\n: lerp ( -- i32 ) 4 ;").errors[0].error).toBe("K122 name-clash");
  const simple = ": f ( -- i32 ) 5 ;";
  expect(build("use std.math as Math\n" + simple).bytes).toEqual(build(simple).bytes);
  await passing(`use std.grid as G
test path { } [ 0 3 8 8 G.grid-path G.PathGrid.cells cap ] => { true 256 } ;`);
});

const library = (v: number) => `const LANES 3
private const LIMIT 2
private record Hidden { x:i32 }
private : offset ( -- i32 ) ${v} Hidden .x ;
enum Mode { Idle | Active }
record Item { hp:i32 mode:Mode }
resource State persist { items:Item[LANES] size:i32 }
resource Last persist Item
resource Small { xs:i32[LIMIT] }
error EmptyBag { n:i32 }
effects Storage +State +Last ;
: size ( -- i32 ) +State State.size ;
: add-one ( x:i32 -- Item ) +Storage
  x offset i+ Active Item :> item  [ item ] Item[LANES] State.set-items
  1 State.set-size item Last.set item ;
: read ( -- Item ) +State !EmptyBag
  size 0 i= [ 0 EmptyBag fail ] when  State.items 0 at ;
: limit ( -- i32 ) +Small Small.xs cap ;
: local ( size:i32 -- i32 ) size 1 i+ :> offset offset ;`;
put("left", library(10));
put("right", library(20));

test("two libraries may share words, records, variants, ports, effect groups, errors, constants and private helpers", async () => {
  const src = `use "left.kiln" as L
use "right.kiln" as R
const LANES 10
: size ( -- i32 ) 8 ;
resource State i32 5
: take ( a:L.Item -- i32 ) a.hp ;
: read-left ( -- i32 ) +L.State [ L.read .hp ] L.EmptyBag [ L.EmptyBag.n ] catch ;
: swap-left ( -- ) +L.Last
  ensures [ [ L.Last.get.hp ] old L.Last.get.hp i= ]
  L.Last.get L.Idle >>mode L.Last.set ;
test both { }
  [ read-left 1 L.add-one take 2 R.add-one .hp swap-left L.Last.get.mode R.Last.get.mode
    L.State.items 0 at .hp L.size R.size size State.get L.limit 41 L.local L.Item[L.LANES] cap i32[LANES] cap ]
  => { 0 11 22 L.Idle R.Active 11 1 1 8 5 2 42 3 10 } ;`;
  const c = await passing(src);
  const m = meta(program(src, dir), c);
  expect(m.resources!["L.State.items"].type).toBe("L.Item[3]");
  expect(persistentFields(m).map(f => f.name)).toEqual(["L.State", "L.State", "L.Last", "R.State", "R.State", "R.Last"]);
  expect(diagnostics(src, new URL("file://" + dir + "/main.kiln").href)).toEqual([]);
});

test("bare imports, qualified imports and a diamond share a single resource and type", async () => {
  put("wrapper", `use "left.kiln" as Internal
: indirect ( -- i32 ) +Internal.State  Internal.size ;`);
  const src = `use "wrapper.kiln"
use "left.kiln" as A
use "left.kiln" as B
: value ( x:B.Item -- i32 ) x.hp ;
test diamond { } [ 1 A.add-one value B.size indirect A.State.items len ] => { 11 1 1 1 } ;`;
  const c = await passing(src);
  expect(Object.keys(c.memory!.resources!).filter(k => k.endsWith("State.items"))).toEqual(["A.State.items"]);
  expect(imports(put("main", src)).sort()).toEqual([join(dir, "left.kiln"), join(dir, "wrapper.kiln")]);
  await passing(src.replace('use "left.kiln" as B', 'use "left.kiln"').replaceAll("B.", ""));
});

test("private and missing members and alias conflicts are reported at the original source", () => {
  const before = 'use "left.kiln" as L\n';
  for (const word of ["L.offset", "L.Hidden", "i32[L.LIMIT]"]) {
    const c = build(before + `: f ( -- ) ${word} drop ;`);
    expect(c.errors[0]).toMatchObject({ error: "K123 private-name", at: { line: 2, token: word } });
  }
  expect(build(before + ": f ( -- ) L.absent ;").errors[0]).toMatchObject({ error: "K110 unknown-word", at: { token: "L.absent" } });
  expect(build(before + 'use "right.kiln" as L').errors[0].error).toBe("K122 name-clash");
  expect(build(before + "resource L i32").errors[0].error).toBe("K122 name-clash");
  expect(build(before + ": f ( -- L.Item ) R.Last.get ;").errors[0].error).toBe("K110 unknown-word");
  expect(build(before + ": f ( x:L.Item -- ) +R.Last x R.Last.set ;\nuse \"right.kiln\" as R").errors[0].error).toBe("K101 stack-mismatch");
  expect(build("use std.math as bad.name").errors[0].error).toBe("K100 syntax");
  expect(build("use std.math as").errors[0].error).toBe("K100 syntax");
  put("cycle-a", 'use "cycle-b.kiln" as B'); put("cycle-b", 'use "cycle-a.kiln" as A');
  expect(build('use "cycle-a.kiln" as A').errors[0].error).toBe("K121 import-cycle");
});

test("internal names and an importer's private declarations are inaccessible across files", async () => {
  put("reader", ": read-hidden ( -- i32 ) hidden ;");
  const src = 'use "reader.kiln" as R\nprivate : hidden ( -- i32 ) 9 ;\n: go ( -- i32 ) R.read-hidden ;';
  expect(build(src).errors[0]).toMatchObject({ error: "K123 private-name", name: "hidden" });
  expect(build('use "left.kiln"\n: go ( -- i32 ) offset~left ;').errors[0].error).toBe("K123 private-name");
  put("outer", 'use "left.kiln" as Inside\n: limit ( -- i32 ) +Inside.Small Inside.limit ;');
  await passing('use "outer.kiln"\ntest capacity { } [ limit ] => { 2 } ;');
  for (const name of ["Inside.limit", "Module_outer.Inside.limit"])
    expect(build(`use "outer.kiln"\n: go ( -- i32 ) ${name} ;`).errors[0].error).toBe("K110 unknown-word");
});

test("generated draw bindings use legal distinct parameter names for qualified types", () => {
  const src = `use "left.kiln" as L
device View { draw ( L.Item L.Item -- ) }
layer Host View draw-list ;
: draw ( World -- World ) +View 1 L.Idle L.Item dup View.draw ;
export draw`;
  const c = build(src);
  expect(c.errors).toEqual([]);
  const ts = bindingsSource(meta(program(src, dir), c), { hash: 0, runtime: "../runtime" });
  expect(ts).toContain('"View.draw"(l_Item: ');
  expect(ts).toContain(", l_Item_1: ");
});

test("qualified components and devices support world ports, component access, and reload by qualified paths", async () => {
  put("units", `component Life i32
device Cmd { spawn ( Life -- Entity ) kill ( Entity -- ) }
resource Target { ref:EntityRef seen:i32 }
: remember ( r:EntityRef -- ) +Target r Target.set-ref ;`);
  const src = `const MAX-ENTITIES 2
use "units.kiln" as U
layer Host U.Cmd world ;
: start ( World -- World ) +U.Cmd +U.Target +World
  [ 7 U.Life U.Cmd.spawn entity-ref U.remember ] NoEntity [ ] catch ;
: tick ( World -- World ) +U.Target +World
  [ U.Target.ref U.Life@ U.Target.set-seen ] NoEntity [ -1 U.Target.set-seen ] catch ;
export start tick`;
  const s = await open(src, { dir });
  s.sim.exports.start(2);
  expect((await reload(s, src + "\nresource Extra v2")).ok).toBe(true);
  s.sim.exports.tick(2);
  const r = bind(s.sim, meta(program(s.source, dir), s.build.compiled)).resources;
  expect(r["U.Target.seen"]).toBe(7);
});
