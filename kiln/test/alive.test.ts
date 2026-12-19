// Pending despawns (src/life.ts): `where alive` and `despawning?` see a despawn queued earlier in the same export.
import { test, expect } from "bun:test";
import { compile } from "../src/compile";
import { runTests } from "../src/cli";
import { Module } from "../src/wasm";
import { decode } from "../src/opt";

const codes = (src: string) => compile(src).errors.map(e => e.error.split(" ")[0]);

// a ring of zombies at x = 0..n-1 (hp = slot), bullets at the same spots; kill despawns hp 0 and hp 2
const GAME = (extra: string, gridMin?: number) => ({ gridMin, src: `
const MAX-ENTITIES 64
component Pos v2
component Hp i32
component Shot { }
device Cmd { zombie ( Pos Hp -- )  shot ( Pos Shot -- )  despawn ( Entity -- ) }
resource Log { kills:i32 seen:i32 alive:i32 hits:i32 marked:i32 }
layer Host Cmd world ;
system kill ( e:Entity h:Hp -- ) +Cmd  h 2 imod 0 i= h 4 i< and [ e Cmd.despawn ] when ;
system seen ( h:Hp -- ) +Log  Log.seen 1 i+ Log.set-seen ;
system alive ( h:Hp -- ) +Log where alive  Log.alive 1 i+ Log.set-alive ;
system doomed? ( e:Entity h:Hp -- bool ) +World  e despawning? ;
${extra}
: reset ( World -- World ) +Cmd  drop empty-world  6 [ :> k k i>f 0.0 Pos k Hp Cmd.zombie ] times  6 [ i>f 0.0 Pos Shot Cmd.shot ] times ;
export reset tick
` });

async function run(g: { src: string; gridMin?: number }, ticks = 1) {
  const c = compile(g.src, { gridMin: g.gridMin });
  expect(c.errors).toEqual([]);
  const { instance } = await WebAssembly.instantiate(c.bytes!), ex = instance.exports as any;
  ex.reset(64);
  for (let t = 0; t < ticks; t++) ex.tick(64);
  const dv = new DataView(ex.memory.buffer), R = c.memory!.resources!;
  return Object.fromEntries(["kills", "seen", "alive", "hits", "marked"].map(k => [k, dv.getInt32(R[`Log.${k}`].at, true)]));
}

test("where alive skips entities despawned earlier in the export; plain systems still see them", async () => {
  const r = await run(GAME(`: tick ( World -- World ) +Cmd +Log +World  [ kill ] each [ seen ] each [ alive ] each  [ doomed? ] count Log.set-marked ;`));
  expect(r).toEqual({ kills: 0, seen: 6, alive: 4, hits: 0, marked: 2 });
  const r2 = await run(GAME(`: tick ( World -- World ) +Cmd +Log +World  [ kill ] each [ seen ] each [ alive ] each  [ doomed? ] count Log.set-marked ;`), 2);
  expect(r2).toEqual({ kills: 0, seen: 10, alive: 8, hits: 0, marked: 0 }); // the next tick: they're gone, and nothing is marked any more
});

test("a query with where alive counts only entities without a pending despawn", async () => {
  const r = await run(GAME(`system living ( h:Hp -- ) where alive ;
: tick ( World -- World ) +Cmd +Log +World  [ kill ] each  [ living ] count Log.set-alive ;`));
  expect(r.alive).toBe(4);
});

// a bullet that hits despawns the zombie and itself; with where alive, a dead zombie takes no second hit, and
// a spent bullet hits nothing else. The grid (near, gridMin 0) must visit the same pairs as the N^2 loop.
const PAIRS = (where: string) => `pairs hit ( z:Entity p:Pos h:Hp & b:Entity q:Pos s:Shot -- ) +Cmd +Log near 1.5 ${where}
  Log.hits 1 i+ Log.set-hits  z Cmd.despawn  b Cmd.despawn ;
: tick ( World -- World ) +Cmd +Log  [ hit ] each-pair ;`;

test("pairs with where alive: both sides are checked again for every pair, in the N^2 loop and the grid", async () => {
  // without the filter every zombie meets its neighbours' bullets too: 6 + 5 + 5 = 16 pairs within 1.5
  expect((await run(GAME(PAIRS("")))).hits).toBe(16);
  // with it: zombie 0 takes bullet 0, zombie 1 bullet 1, ... each pair consumes both: 6 hits
  for (const gridMin of [Infinity, 0]) expect((await run(GAME(PAIRS("where alive"), gridMin))).hits).toBe(6);
});

test("despawning? in tests, and a test never sees another test's marks", async () => {
  const c = compile(GAME(`: tick ( World -- World ) +Cmd  [ kill ] each ;
test marks { } [ 1.0 1.0 Pos 3 Hp Cmd.zombie  0 Entity Cmd.despawn  0 Entity despawning?  1 Entity despawning? ] => { true false } ;
test fresh { } [ 1.0 1.0 Pos 3 Hp Cmd.zombie  0 Entity despawning? ] => { false } ;
test out-of-range { } [ -1 Entity Cmd.despawn  -1 Entity despawning?  99 Entity despawning? ] => { false false } ;`).src, { tests: true });
  expect(c.errors).toEqual([]);
  expect((await runTests(c)).map(r => r.status)).toEqual(["pass", "pass", "pass"]);
});

test("empty-world forgets the marks queued before it", async () => {
  const c = compile(GAME(`: tick ( World -- World ) +Cmd +World +Log
  0 Entity Cmd.despawn  drop empty-world  1.0 1.0 Pos 3 Hp Cmd.zombie  0 Entity despawning? [ 1 ] [ 0 ] if Log.set-marked ;`).src);
  expect(c.errors).toEqual([]);
  const { instance } = await WebAssembly.instantiate(c.bytes!), ex = instance.exports as any;
  ex.reset(64); ex.tick(64);
  expect(new DataView(ex.memory.buffer).getInt32(c.memory!.resources!["Log.marked"].at, true)).toBe(0);
});

test("K100 without a world handler; despawning? needs +World (K102)", () => {
  expect(codes(`component Hp i32\nsystem s ( h:Hp -- Hp ) where alive  h ;\n`)).toEqual(["K100"]);
  expect(codes(`: d ( -- bool ) +World  0 Entity despawning? ;\n`)).toEqual(["K100"]);
  expect(codes(`component Hp i32\ndevice Cmd { despawn ( Entity -- ) }\nlayer Host Cmd world ;\n: d ( -- bool )  0 Entity despawning? ;\n`)).toEqual(["K102"]);
});

test("a program that doesn't ask has the same bytes as before; fusion keeps alive and plain loops apart", () => {
  const base = `const MAX-ENTITIES 64
component Pos v2
component Hp i32
device Cmd { despawn ( Entity -- ) }
layer Host Cmd world ;
system a ( p:Pos -- Pos )  p 1.0 1.0 v2 v2.add ;
system b ( p:Pos -- Pos ) WHERE p 2.0 v2.scale ;
system c ( p:Pos -- Pos ) WHERE p 0.5 v2.scale ;
: tick ( World -- World )  [ a ] each [ b ] each [ c ] each ;
export tick`;
  let mod!: Module;
  const orig = Module.prototype.bytes;
  Module.prototype.bytes = function () { mod = this; return orig.call(this); };
  try {
    const loops = (src: string) => { expect(compile(src).errors).toEqual([]); return decode(mod.funcs[mod.exports.find(e => e[0] === "tick")![2]].code).filter(i => i.o === 0x03).length; };
    // (one more loop: the command buffer's apply, inlined into the export)
    expect(loops(base.replace(/WHERE/g, ""))).toBe(2);            // all three fuse
    expect(loops(base.replace(/WHERE/g, "where alive"))).toBe(3); // a | b+c: same filter
  } finally { Module.prototype.bytes = orig; }
  // the marks region and the serial global exist only when the program uses where alive or despawning?
  const plain = compile(base.replace(/WHERE/g, ""));
  expect(plain.memory!.draw).toBe(compile(base.replace(/WHERE/g, "") + "\n# where alive\n").memory!.draw);
  expect(compile(base.replace(/WHERE/g, "where alive")).memory!.draw).toBe(plain.memory!.draw + 64 * 4);
});
