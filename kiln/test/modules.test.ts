// Modules (src/modules.ts), the tools that follow imports, and the std library (kiln/std/).
import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { compile } from "../src/compile";
import { runTests } from "../src/cli";
import { imports } from "../src/modules";
import { load, hash } from "../src/host";
import { open, reload } from "../src/reload";
import { grade } from "../src/grade";
import { mutate } from "../src/mutate";

const root = new URL("../", import.meta.url).pathname;
const tmp = mkdtempSync(join(tmpdir(), "kiln-modules-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const put = (rel: string, src: string) => { const p = join(tmp, rel); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, src); return p; };
const build = (file: string, tests = true) => compile(readFileSync(file, "utf8"), { tests, dir: dirname(file) });
const cli = (...a: string[]) => {
  const r = Bun.spawnSync(["bun", "run", join(root, "src/cli.ts"), ...a], { cwd: tmp });
  return { code: r.exitCode, lines: r.stdout.toString().trim().split("\n").filter(Boolean).map(l => JSON.parse(l)) };
};
const sha = (b: Uint8Array) => new Bun.CryptoHasher("sha256").update(b).digest("hex");

put("lib/shapes.kiln", "record Circle { at:v2 r:f32 }\n");
put("lib/collide.kiln", `use "shapes.kiln"
private : sq ( x:f32 -- f32 )  x x f* ;
: hit? ( a:Circle b:Circle -- bool )  a.at b.at v2.dist  a.r b.r f+  f< ;
: square ( x:f32 -- f32 )  x sq ;
test sq-private-inside { 3.0 }  [ sq ]  =>  { 9.0 } ;
`);
// a diamond: main -> shapes and collide, collide -> shapes; shapes compiles once
const main = put("main.kiln", `use "lib/shapes.kiln"
use "lib/collide.kiln"
: c0 ( -- Circle )  0.0 0.0 v2 1.0 Circle ;
: c3 ( -- Circle )  3.0 0.0 v2 1.0 Circle ;
test touching  { }  [ c0 c0 hit? ]  =>  { true } ;
test apart     { }  [ c0 c3 hit? ]  =>  { false } ;
test square-it { 4.0 }  [ square ]  =>  { 16.0 } ;
`);

// ---------------------------------------------------------------- linking

test("imports, a diamond import, unqualified names; only the entry file's tests run", async () => {
  const c = build(main);
  expect(c.errors).toEqual([]);
  expect(c.tests).toEqual(["touching", "apart", "square-it"]); // collide's sq-private-inside runs with collide.kiln only
  expect(c.files!.map(f => f.slice(tmp.length + 1))).toEqual(["lib/shapes.kiln", "lib/collide.kiln"]);
  expect((await runTests(c)).every(r => r.status === "pass")).toBe(true);
  expect((await runTests(build(join(tmp, "lib/collide.kiln")))).map(r => r.status)).toEqual(["pass"]);
});

test("a module keeps referenced data, including its row type and local paths", async () => {
  put("data/items.json", '[{"label":"Torch","cost":4}]');
  put("data/shop.kiln", `record Ware { label:Str cost:i32 }
data goods Ware[] "items.json"
data prices i32[] { 9 12 }
data unused-items Ware[] "unused.json"
: charge ( -- i32 ) goods 0 at .cost prices 1 at i+ ;
`);
  const f = put("shop-game.kiln", `data levels i32[] { 1 }
use "data/shop.kiln"
data gold i32[] { 20 }
test checkout { } [ charge ] => { 16 } ;
`);
  const c = build(f);
  expect(c.errors).toEqual([]);
  expect(c.data!.map(d => d.name)).toEqual(["levels", "goods", "prices", "gold"]);
  expect(c.strings).toEqual(["Torch"]);
  expect((await runTests(c)).map(r => r.status)).toEqual(["pass"]);
});

test("an import cycle is K121 with the chain", () => {
  put("cyc/a.kiln", 'use "b.kiln"\n: a ( -- ) ;\n');
  put("cyc/b.kiln", '\nuse "a.kiln"\n: b ( -- ) ;\n');
  const c = build(put("cyc/main.kiln", 'use "a.kiln"\n'));
  expect(c.errors).toHaveLength(1);
  expect(c.errors[0]).toMatchObject({ error: "K121 import-cycle", at: { line: 2, col: 5, token: '"a.kiln"' } });
  expect((c.errors[0].file as string).endsWith("cyc/b.kiln")).toBe(true);
  expect((c.errors[0].cycle as string[]).map(f => f.split("/").pop())).toEqual(["a.kiln", "b.kiln", "a.kiln"]);
  const self = build(put("cyc/self.kiln", 'use "self.kiln"\n'));
  expect(self.errors[0].error).toBe("K121 import-cycle");
});

test("a name declared in two files is K122 with both locations, whatever the kind", () => {
  const c = build(put("clash.kiln", 'use "lib/collide.kiln"\n\n: square ( -- f32 )  2.0 ;\n'));
  expect(c.errors).toHaveLength(1);
  const e = c.errors[0] as any;
  expect(e.error).toBe("K122 name-clash");
  expect(e.name).toBe("square");
  expect(e.first).toEqual({ file: "(entry file)", line: 3, col: 3 });
  expect(e.second.file.endsWith("lib/collide.kiln")).toBe(true);
  expect(e.second.line).toBe(4);
  expect(e.fix).toContain("rename one of them");
  // a record in one file, a word in another: still one namespace
  expect(build(put("clash2.kiln", 'use "lib/shapes.kiln"\n: Circle ( -- ) ;\n')).errors[0].error).toBe("K122 name-clash");
  // and between two modules
  put("lib/other.kiln", ": hit? ( -- bool ) true ;\n");
  const two = build(put("clash3.kiln", 'use "lib/collide.kiln"\nuse "lib/other.kiln"\n'));
  expect(two.errors[0]).toMatchObject({ error: "K122 name-clash", name: "hit?" });
});

test("private words, records, enums and consts stay in their module (K123)", () => {
  const c = build(put("priv.kiln", 'use "lib/collide.kiln"\n: z ( -- f32 )  2.0 sq ;\n'));
  expect(c.errors[0]).toMatchObject({ error: "K123 private-name", name: "sq", at: { line: 2, col: 21, token: "sq" } });
  expect((c.errors[0].declared as any).line).toBe(2);
  put("lib/hidden.kiln", "private record Secret { v:i32 }\nprivate enum Mood { Calm | Wild }\nprivate const K 3\n: k3 ( -- i32 )  K ;\n");
  expect(build(put("priv2.kiln", 'use "lib/hidden.kiln"\n: s ( x:Secret -- i32 )  x.v ;\n')).errors[0]).toMatchObject({ error: "K123 private-name", name: "Secret" });
  expect(build(put("priv3.kiln", 'use "lib/hidden.kiln"\n: m ( -- bool )  Calm drop true ;\n')).errors[0]).toMatchObject({ error: "K123 private-name", name: "Calm" });
  expect(build(put("priv4.kiln", 'use "lib/hidden.kiln"\n: m ( -- i32 )  K ;\n')).errors[0]).toMatchObject({ error: "K123 private-name", name: "K" });
  expect(build(put("priv5.kiln", 'use "lib/hidden.kiln"\ntest k { } [ k3 ] => { 3 } ;\n')).errors).toEqual([]);   // public word over a private const
  expect(build(put("priv6.kiln", "private system s ( -- ) ;\n")).errors[0]).toMatchObject({ error: "K100 syntax" });
});

test("private names are scoped to their module: no clash with the importer's names or another module's privates", async () => {
  // std.grid has a private walk; yours (private or public) is a different word
  for (const kw of ["private :", ":"]) {
    const c = build(put(`walk-${kw.length}.kiln`, `use std.grid\n${kw} walk ( n:i32 -- i32 )  n 1 i+ ;\ntest w { 1 } [ walk ] => { 2 } ;\ntest g { } [ 0 3 8 8 grid-path ] => { true } ;\n`));
    expect(c.errors).toEqual([]);
    expect((await runTests(c)).map(r => r.status)).toEqual(["pass", "pass"]);
  }
  // two modules with the same private helper, each calling its own; and a private record/const per module
  put("lib/p1.kiln", "private const K 1\nprivate record R { v:i32 }\nprivate : helper ( -- i32 )  K R .v ;\n: one ( -- i32 )  helper ;\n");
  put("lib/p2.kiln", "private const K 2\nprivate enum R { A | B }\nprivate : helper ( -- i32 )  B { A [ 0 ] B [ K ] } match ;\n: two ( -- i32 )  helper ;\n");
  const c = build(put("twoprivs.kiln", 'use "lib/p1.kiln"\nuse "lib/p2.kiln"\ntest t { } [ one two ] => { 1 2 } ;\n'));
  expect(c.errors).toEqual([]);
  expect((await runTests(c))[0].status).toBe("pass");
  // still K123 from outside, and public names still clash (K122)
  expect(build(put("twoprivs2.kiln", 'use "lib/p1.kiln"\n: z ( -- i32 )  helper ;\n')).errors[0]).toMatchObject({ error: "K123 private-name", name: "helper" });
  expect(build(put("pubclash.kiln", 'use "lib/p1.kiln"\n: one ( -- i32 )  5 ;\n')).errors[0]).toMatchObject({ error: "K122 name-clash", name: "one" });
});

test("errors inside an imported file carry that file and its line", () => {
  put("lib/bad.kiln", ": fine ( -- f32 )  1.0 ;\n\n: broken ( -- f32 )  1 ;\n");
  const c = build(put("bad.kiln", 'use "lib/bad.kiln"\n: x ( -- f32 )  broken ;\n'));
  expect(c.errors).toHaveLength(1);
  expect(c.errors[0]).toMatchObject({ error: "K101 stack-mismatch", word: "broken", at: { line: 3, col: 3 } });
  expect((c.errors[0].file as string).endsWith("lib/bad.kiln")).toBe(true);
  put("lib/syntax.kiln", ": a ( -- )\n  ] ;\n");
  const p = build(put("syntax.kiln", 'use "lib/syntax.kiln"\n'));
  expect(p.errors[0]).toMatchObject({ error: "K100 syntax", at: { line: 2 } });
  expect((p.errors[0].file as string).endsWith("lib/syntax.kiln")).toBe(true);
  // the CLI keeps the imported file in "file"; errors in the entry file get the path you passed
  const r = cli("check", "bad.kiln");
  expect(r.code).toBe(1);
  expect(r.lines[0].file).toBe("lib/bad.kiln");
  expect(cli("check", "priv.kiln").lines[0].file).toBe("priv.kiln");
  // missing files and bad use syntax
  expect(build(put("missing.kiln", 'use "lib/nope.kiln"\n')).errors[0]).toMatchObject({ error: "K120 unresolved-import", at: { line: 1, col: 5 } });
  const modules = readdirSync(join(root, "std")).filter(f => f.endsWith(".kiln")).sort()
    .map(f => "std." + f.slice(0, -5));
  expect(build(put("missing2.kiln", "use std.nope\n")).errors[0].fix).toContain(modules.join(" "));
  expect(build(put("badsyntax.kiln", "use collide\n")).errors[0].error).toBe("K120 unresolved-import");
});

test("unused imports cost nothing: same bytes with or without use std.math", () => {
  const plain = ": double ( x:f32 -- f32 )  x 2.0 f* ;\nexport\n";
  const a = compile(plain), b = compile("use std.math\nuse std.tween\n" + plain);
  expect(b.errors).toEqual([]);
  expect(sha(b.bytes!)).toBe(sha(a.bytes!));
  // using one word brings that word and what it calls, nothing else
  const one = compile("use std.math\n: f ( -- f32 )  0.0 1.0 0.5 lerp ;\ntest f { } [ f ] => { 0.5 } ;\n", { tests: true });
  expect(one.errors).toEqual([]);
});

test("the entry file's first layer stays the default; imported layers are used by name", async () => {
  put("lib/layers.kiln", "device Dice { roll ( -- i32 ) }\nhandler six for Dice  : roll ( -- i32 )  6 ;\n;\nhandler one for Dice  : roll ( -- i32 )  1 ;\n;\nlayer Sixes  Dice six ;\n");
  const c = build(put("layers.kiln", 'use "lib/layers.kiln"\nlayer Ones  Dice one ;\ntest default { } [ Dice.roll ] => { 1 } ;\ntest by-name { } [ [ Dice.roll ] Sixes provide ] => { 6 } ;\n'));
  expect(c.errors).toEqual([]);
  expect((await runTests(c)).map(r => r.status)).toEqual(["pass", "pass"]);
});

test("modules bring resources and events; unused ones are dropped", async () => {
  put("lib/score.kiln", "resource Score { points:i32 lives:i32 3 }\nevent Ping { v:i32 }\nresource Unused f32\nevent Silent { }\n: score+ ( k:i32 -- ) +Score  Score.points k i+ Score.set-points ;\n");
  const c = build(put("res.kiln", 'use "lib/score.kiln"\n: on-ping ( p:Ping -- ) +Score  p.v score+ ;\n: tick ( World -- World ) +Ping +Score  [ on-ping ] each-event  2 Ping.emit ;\nexport tick\ntest adds { } [ 5 score+ Score.points Score.lives ] => { 5 3 } ;\ntest pings { } [ 7 Ping.emit ] => { } emits Ping { Ping 7 } ;\n'));
  expect(c.errors).toEqual([]);
  expect((await runTests(c)).map(r => r.status)).toEqual(["pass", "pass"]);
  expect(Object.keys(c.memory!.resources!)).toEqual(["Score.points", "Score.lives"]);
  expect(c.memory!.events!.queues.map(q => q.name)).toEqual(["Ping"]);
  expect(build(put("res2.kiln", 'use "lib/score.kiln"\nresource Score f32\n')).errors[0]).toMatchObject({ error: "K122 name-clash", name: "Score" });
});

// ---------------------------------------------------------------- tools

test("kiln check / test / build follow imports", () => {
  const ck = cli("check", "main.kiln");
  expect(ck.code).toBe(0);
  expect(ck.lines.at(-1)).toMatchObject({ ok: true, tests: 3, imports: ["lib/shapes.kiln", "lib/collide.kiln"] });
  const t = cli("test", "main.kiln");
  expect(t.lines.at(-1)).toEqual({ passed: 3, failed: 0 });
  const b = cli("build", join(root, "examples/grid/chase.kiln"), "-o", join(tmp, "out/chase.wasm"));
  expect(b.code).toBe(0);
  expect(b.lines.at(-1)).toMatchObject({ ok: true, columns: ["Agent.cell", "Agent.to", "Agent.leg", "Agent.t"] });
});

test("kiln grade copies the import closure (also from outside the file's directory) into its clean directory", async () => {
  put("g/shared/phys.kiln", "component Pos f32\nsystem fall ( p:Pos -- Pos ) +Time  p Time.dt f+ Pos ;\n");
  put("g/game/dev.kiln", "device Time { dt ( -- f32 ) }\n");
  const game = put("g/game/main.kiln", 'use "dev.kiln"\nuse "../shared/phys.kiln"\nlayer Host  Time arg ;\n: tick ( World -- World ) +Time  [ fall ] each ;\nexport tick\ntest falls { 1.0 Pos } [ fall ] => { 1.0 1/60 f+ Pos } ;\n');
  put("g/suite/suite.json", '{ "entities": 1, "init": "none", "per_tick": ["tick"], "args": { "Time.dt": 0.5 } }');
  put("g/suite/rules.tests.kiln", "test fall-half { 0.0 Pos } [ fall ] => { 1/60 Pos } ;\n");
  put("g/suite/s.scenario.json", '{ "script": [ { "ticks": 2 } ], "expect": [ { "label": "moved", "at": 2, "column": "Pos", "op": "==", "value": 1 } ] }');
  const s = await grade(game, join(tmp, "g/suite"));
  expect(s.failed).toEqual([]);
  expect(s.verdict).toBe("pass");
  expect(s.groups.heldout).toEqual({ passed: 2, total: 2 });
});

test("kiln mutate mutates only the target file", async () => {
  const r = await mutate(readFileSync(main, "utf8"), { dir: tmp });
  expect(r.generated).toBeGreaterThan(0);
  expect(new Set(r.results.map(m => m.word))).toEqual(new Set(["c0", "c3"]));
});

test("hot reload picks up an edit to an imported file and keeps the state", async () => {
  const lib = put("hot/lib.kiln", ": speed ( -- f32 )  1.0 ;\n");
  const file = put("hot/game.kiln", 'use "lib.kiln"\ncomponent X f32\nsystem move ( x:X -- X )  x speed f+ X ;\n: tick ( World -- World )  [ move ] each ;\nexport tick\n');
  const s = await open(readFileSync(file, "utf8"), { dir: dirname(file) });
  const col = () => new Float32Array(s.sim.memory.buffer)[s.sim.layout.columns.indexOf("X") * s.sim.layout.max];
  s.sim.exports.tick(1); s.sim.exports.tick(1);
  expect(col()).toBe(2);
  expect(imports(file)).toEqual([lib]);
  writeFileSync(lib, ": speed ( -- f32 )  10.0 ;\n");
  const r = await reload(s, s.source); // same entry source; the module is re-read from disk
  expect(r.ok).toBe(true);
  expect(col()).toBe(2);
  s.sim.exports.tick(1);
  expect(col()).toBe(12);
  writeFileSync(lib, ": speed ( -- f32 )  10 ;\n"); // an i32: the type error is in lib.kiln, and the session keeps the old code
  const bad = await reload(s, s.source);
  expect(bad.ok).toBe(false);
  if (!bad.ok) expect((bad.errors[0].file as string).endsWith("hot/lib.kiln")).toBe(true);
});

test("the edit hook rechecks the examples that import an edited std module", async () => {
  const p = Bun.spawn(["bun", "run", join(root, "scripts/kiln-hook.ts")], {
    stdin: new TextEncoder().encode(JSON.stringify({ tool_name: "Edit", tool_input: { file_path: join(root, "std/random.kiln") }, cwd: root })),
    stdout: "pipe", stderr: "pipe", env: { ...process.env, CLAUDE_PROJECT_DIR: join(root, "..") },
  });
  const [out, code] = [await new Response(p.stdout).text(), await p.exited];
  expect(code).toBe(0);
  const r = JSON.parse(out);   // other examples may import std.random too: check these three are among them
  expect(r).toMatchObject({ ok: true, tests: 21 });
  expect(r.importers).toEqual(expect.arrayContaining(["examples/asteroids/asteroids.kiln", "examples/scenes/scenes.kiln", "examples/walk/walk.kiln"]));
}, 30000);

// ---------------------------------------------------------------- the std library

for (const [m, minimum] of Object.entries({
  math: 16, tween: 16, random: 16, grid: 16, tiles: 16, transform: 3, stage: 2, store: 2,
}))
  test(`std.${m}: its own test blocks pass`, async () => {
    const c = build(join(root, `std/${m}.kiln`));
    expect(c.errors).toEqual([]);
    const rs = await runTests(c);
    expect(rs.filter(r => r.status !== "pass")).toEqual([]);
    expect(rs.length).toBeGreaterThanOrEqual(minimum);
  });

// std.grid's A* has its own test blocks; here random mazes are driven through exports and compared with a
// reference A* in TypeScript that follows the documented order (f, then h, then cell number; N E S W).
const harness = compile(`use std.grid
device Q { start ( -- i32 ) goal ( -- i32 ) cell ( -- i32 ) }
layer Host  Q arg ;
: probe ( World -- World ) +PathGrid +Q  Q.start Q.goal 8 8 grid-path drop ;
: wall ( World -- World ) +PathGrid +Q  Q.cell true grid-set-wall ;
export probe wall
`);
function astar(walls: Set<number>, start: number, goal: number, w = 8, h = 8) {
  const n = w * h, g = Array(n).fill(1000000), parent = Array(n).fill(-1), state = Array(n).fill(0);
  const man = (a: number) => Math.abs(a % w - goal % w) + Math.abs(Math.floor(a / w) - Math.floor(goal / w));
  if (walls.has(start) || walls.has(goal)) return null;
  g[start] = 0; parent[start] = start; state[start] = 1;
  for (;;) {
    let b = -1;
    for (let i = 0; i < n; i++) if (state[i] === 1 && (b < 0 || g[i] + man(i) < g[b] + man(b) || (g[i] + man(i) === g[b] + man(b) && man(i) < man(b)))) b = i;
    if (b < 0) return null;
    if (b === goal) return { g, parent };
    state[b] = 2;
    const x = b % w, y = Math.floor(b / w);
    for (const [dx, dy] of [[0, -1], [1, 0], [0, 1], [-1, 0]]) {
      const nx = x + dx, ny = y + dy, nb = ny * w + nx;
      if (nx < 0 || ny < 0 || nx >= w || ny >= h || walls.has(nb) || state[nb] === 2 || g[b] + 1 >= g[nb]) continue;
      g[nb] = g[b] + 1; parent[nb] = b; state[nb] = 1;
    }
  }
}
test("std.grid A*: shortest paths, the documented tie-breaking, unreachable goals", async () => {
  expect(harness.errors).toEqual([]);
  const mem = harness.memory!;
  // PathGrid.cells (its length, then one i32 per cell) packs (g * 512 + parent + 1) * 4 + state; 0 is unseen
  const base = mem.resources["PathGrid.cells"].at / 4 + 1;
  const cells = (sim: Awaited<ReturnType<typeof load>>) => Array.from(new Int32Array(sim.memory.buffer).subarray(base, base + 64));
  const decode = (v: number) => ({ g: v % 4 ? Math.floor(v / 2048) : 1000000, parent: Math.floor(v / 4) % 512 - 1, state: v % 4 });
  let seed = 7;
  const rnd = () => { seed ^= seed << 13; seed >>>= 0; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0; return seed / 2 ** 32; };
  let found = 0, missing = 0;
  for (let k = 0; k < 40; k++) {
    const sim = await load(harness.bytes!), ex = sim.exports;
    const walls = new Set<number>();
    for (let i = 0; i < 64; i++) if (rnd() < 0.3) { walls.add(i); ex.wall(64, 0, 0, i); }
    const start = Math.floor(rnd() * 64), goal = Math.floor(rnd() * 64);
    ex.probe(64, start, goal, 0);
    const ref = astar(walls, start, goal);
    const got = cells(sim).map(decode);
    if (ref) {
      found++;
      expect(got.map(c => c.g)).toEqual(ref.g);
      expect(got.map(c => c.parent)).toEqual(ref.parent);
    } else { missing++; expect(got[goal].state).toBe(0); }
  }
  expect(found).toBeGreaterThan(5);
  expect(missing).toBeGreaterThan(5);
  // an open 8 x 8 grid: 14 steps corner to corner, and the tie-breaking picks one exact path
  const sim = await load(harness.bytes!);
  sim.exports.probe(64, 0, 63, 0);
  const parent = cells(sim).map(v => decode(v).parent), path = [63];
  while (path[0] !== 0) path.unshift(parent[path[0]]);
  expect(path).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 15, 23, 31, 39, 47, 55, 63]);
}, 30000); // slow under a full parallel run

test("examples/grid/chase.kiln walks corner to corner along shortest paths, deterministically", async () => {
  const c = build(join(root, "examples/grid/chase.kiln"), false);
  const walls = new Set([3, 11, 19, 27, 35, 21, 29, 37, 45, 53, 61]);
  const run = async () => {
    const sim = await load(c.bytes!), mem = c.memory!, f32 = () => new Float32Array(sim.memory.buffer), i32 = () => new Int32Array(sim.memory.buffer);
    const at = (name: string) => mem.columns.indexOf(name) * mem.max;
    sim.exports.reset(64);
    const cells = [0], hashes: number[] = [];
    for (let t = 0; t < 2400; t++) {
      sim.exports.tick(64, 1 / 60); sim.exports.draw(64);
      const cell = i32()[at("Agent.to")];
      if (cell !== cells.at(-1)) cells.push(cell);
      hashes.push(hash(sim));
    }
    return { cells, hashes, leg: i32()[at("Agent.leg")], t: f32()[at("Agent.t")] };
  };
  const a = await run(), b = await run();
  expect(a.hashes).toEqual(b.hashes);
  for (let k = 1; k < a.cells.length; k++) {
    const p = a.cells[k - 1], q = a.cells[k];
    expect(Math.abs(p % 8 - q % 8) + Math.abs(Math.floor(p / 8) - Math.floor(q / 8))).toBe(1);
    expect(walls.has(q)).toBe(false);
  }
  // legs: 0 -> 63 -> 7 -> 56 -> 0, each a shortest path (as long as the reference A*'s)
  const legs = [63, 7, 56, 0], visits = legs.map(g => a.cells.indexOf(g, 1));
  let from = 0, prev = 0;
  for (let k = 0; k < 3; k++) {
    const ref = astar(walls, from, legs[k])!;
    expect(a.cells.indexOf(legs[k], prev + 1) - prev).toBe(ref.g[legs[k]]);
    prev = a.cells.indexOf(legs[k], prev + 1); from = legs[k];
  }
  expect(visits.every(v => v > 0)).toBe(true);
  expect(a.leg).toBeGreaterThanOrEqual(3);
});

// ---------------------------------------------------------------- the ported examples keep their hashes

// what the examples had inline before they imported std.random: std.random's device, xorshift32 and handler
const RANDOM = readFileSync(join(root, "std/random.kiln"), "utf8");
const DEVICE = RANDOM.match(/^device Rng .*$/m)![0];
const CORE = RANDOM.slice(RANDOM.indexOf(": xorshift32"), RANDOM.indexOf("\n;\n", RANDOM.indexOf("handler seeded")) + 3);
const USE = /^use std\.random.*$/m;
const inline = (src: string, core = CORE, device = DEVICE) => src.replace(USE, `${device}\n${core}`);

for (const ex of ["walk/walk", "asteroids/asteroids"])
  test(`${ex}.kiln: importing std.random gives byte-identical wasm to the single-file program`, () => {
    const src = readFileSync(join(root, `examples/${ex}.kiln`), "utf8"), dir = join(root, "examples", dirname(ex));
    expect(src).toMatch(USE);
    expect(src).not.toContain(": xorshift32");
    const ported = compile(src, { dir }), single = compile(inline(src), { dir });
    expect(ported.errors).toEqual([]);
    expect(single.errors).toEqual([]);
    expect(sha(ported.bytes!)).toBe(sha(single.bytes!));
  });

// scenes' own Rng had only unit; std.random's adds reseed (one more function), so compare the state instead
test("scenes.kiln: importing std.random keeps the snapshot layout and every state hash over 3,600 ticks", async () => {
  const src = readFileSync(join(root, "examples/scenes/scenes.kiln"), "utf8"), dir = join(root, "examples/scenes");
  const original = inline(src, CORE.replace(/^ {2}: reseed.*\n/m, ""), "device Rng    { unit ( -- f32 ) }");
  const run = async (s: string) => {
    const c = compile(s, { dir });
    expect(c.errors).toEqual([]);
    const sim = await load(c.bytes!), at = c.memory!.input / 4;
    let r = 12345;
    const rnd = () => { r ^= r << 13; r >>>= 0; r ^= r >>> 17; r ^= r << 5; r >>>= 0; return r / 2 ** 32; };
    const hs: number[] = [];
    for (let t = 0; t < 3600; t++) {
      const u32 = new Uint32Array(sim.memory.buffer), f32 = new Float32Array(sim.memory.buffer);
      u32[at] = 0; u32[at + 1] = rnd() < 0.05 ? 1 : 0; f32[at + 2] = rnd() * 2 - 1;
      sim.exports.tick(1); sim.exports.draw(1);
      hs.push(hash(sim));
    }
    return { layout: c.memory!.snapshot.hash, hs };
  };
  const a = await run(src), b = await run(original);
  expect(a.layout).toBe(b.layout);
  expect(a.hs).toEqual(b.hs);
  expect(new Set(a.hs).size).toBeGreaterThan(100); // the game actually ran
}, 30000);

test("K123 respects another module's parameters, scoped locals and device ports", () => {
  put("lib/locals.kiln", "private : prev ( -- i32 ) 4 ;\nprivate : sample ( -- ) ;\n");
  const base = 'use "lib/locals.kiln"\n';
  expect(build(put("scoped.kiln", base + `
device Output { sample ( i32 -- ) }
: distance ( prev:v2 -- f32 ) prev.x prev.y f+ ;
: echo ( x:i32 -- i32 ) x :> prev prev ;
`)).errors).toEqual([]);
  expect(build(put("escape.kiln", base + ": x ( -- i32 ) true [ 1 :> prev prev drop ] when prev ;")).errors[0]).toMatchObject({ name: "prev", error: "K123 private-name" });
});

test("a private helper can call a same-named device port", () => {
  put("lib/ports.kiln", `
device Draw { band ( x:f32 -- ) }
private : band ( -- ) 0.5 Draw.band ;
: bands ( -- ) +Draw band band ;
`);
  const c = build(put("pair.kiln", 'use "lib/ports.kiln"\nlayer View Draw draw-list ;\nexpose bands\n'));
  expect(c.errors).toEqual([]);
  expect(c.memory?.records?.[0]?.port).toBe("band");
});
