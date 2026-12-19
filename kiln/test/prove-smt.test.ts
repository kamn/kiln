// kiln prove with Z3: word contracts and array bounds (src/vc.ts over src/smt.ts), bounds-check elision, induction.
import { test, expect } from "bun:test";
import { compile } from "../src/compile";
import { load } from "../src/host";
import { proveWords, proveInductive, elidable } from "../src/vc";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const root = new URL("../", import.meta.url).pathname;
const WORDS = `enum S { A | B { t:i32 } }
: clampi ( x:i32 lo:i32 hi:i32 -- i32 )
  requires [ drop drop drop lo hi i<= ]
  ensures [ :> r r lo i>= r hi i<= and ]
  x lo i< [ lo ] [ x hi i> [ hi ] [ x ] if ] if ;
: bad-clamp ( x:i32 lo:i32 hi:i32 -- i32 )
  ensures [ :> r r lo i>= r hi i<= and ]
  x lo i< [ lo ] [ x hi i> [ hi ] [ x ] if ] if ;
: get ( xs:i32[4] i:i32 -- i32 )  xs i at ;
: get-safe ( xs:i32[4] i:i32 -- i32 )  i 0 i>=  i xs len i<  and  [ xs i at ]  [ 0 ]  if ;
: nth ( xs:i32[4] i:i32 -- i32 )  requires [ drop drop  i 0 i>=  i xs len i<  and ]  xs i at ;
: last ( xs:i32[4] -- i32 )  xs len 0 i>  [ xs  xs len 1 i-  nth ]  [ -1 ]  if ;
: use ( a:i32 -- i32 )  a 0 10 clampi ;
: use-bad ( a:i32 -- i32 )  0 a 5 clampi ;
: abs-pos ( x:i32 -- i32 )  ensures [ 0 i>= ]  x 0 i< [ 0 x i- ] [ x ] if ;
: tag-ok ( s:S -- i32 )  ensures [ 0 i>= ]  s { A [ 0 ] B [ drop 1 ] } match ;
: sum4 ( xs:i32[4] -- i32 )  0  4 [ :> i  i xs len i< [ xs i at i+ ] when ] times ;
: halve ( x:f32 -- f32 )  ensures [ 0.0 f>= ]  x 0.5 f* ;
`;
const status = (r: Awaited<ReturnType<typeof proveWords>>, word: string) => r.words.find(w => w.word === word)!.obligations.map(o => [o.kind, o.status]);

test("words: proved, counterexample (replayed as a prop), unknown", async () => {
  const r = await proveWords(WORDS, root);
  expect(status(r, "clampi")).toEqual([["ensures", "proved"]]);
  expect(status(r, "use")).toEqual([["requires", "proved"]]);
  expect(status(r, "get-safe")).toEqual([["bounds", "proved"]]);
  expect(status(r, "nth")).toEqual([["bounds", "proved"]]);                 // given its requires
  expect(status(r, "last")).toEqual([["requires", "proved"]]);              // and its caller proves them
  expect(status(r, "tag-ok")).toEqual([["ensures", "proved"]]);
  expect(status(r, "sum4")).toEqual([["bounds", "proved"]]);
  expect(status(r, "halve")).toEqual([["ensures", "counterexample"]]);      // f32 is IEEE binary32 (Z3 floating point): x = -1.0
  const bad = r.words.find(w => w.word === "bad-clamp")!.obligations[0];
  expect(bad).toMatchObject({ status: "counterexample", fault: { error: "K201 contract-failed", word: "bad-clamp", clause: "ensures" } });
  expect(bad.prop).toMatch(/^prop prove-bad-clamp given \{ -?\d+ -?\d+ -?\d+ \} \[ bad-clamp \] runs 1 ;$/);
  expect(r.words.find(w => w.word === "use-bad")!.obligations[0]).toMatchObject({ kind: "requires", status: "counterexample", fault: { word: "clampi", clause: "requires" } });
  expect(r.words.find(w => w.word === "get")!.obligations[0]).toMatchObject({ status: "counterexample", fault: { error: "K204 out-of-range" } });
  expect(r.words.find(w => w.word === "abs-pos")!.obligations[0]).toMatchObject({ status: "counterexample", inputs: { x: "-2147483648" } }); // 0 x i- overflows
  // the emitted prop fails now, as a regression test should
  const c = compile(`${WORDS}\n${bad.prop}\n`, { tests: true });
  expect(c.errors).toEqual([]);
}, 60000);

test("elision: only proved sites whose assumptions are proved; the state is the same", async () => {
  const r = await proveWords(WORDS, root, { replay: false });
  const e = elidable(r.words, r.c, WORDS);
  expect([...e].sort()).toEqual(["get-safe:10:74:at", "nth:11:91:at", "sum4:17:62:at"]);
  // the program with and without those checks: same results, fewer bytes
  const prog = `${WORDS}\ncomponent Out i32\nresource Bag { xs:i32[4] }\n: fill ( World -- World ) +Bag  [ 3 5 7 ] i32[4] Bag.set-xs ;\n: tick ( World -- World ) +Bag  [ add ] each ;\nsystem add ( o:Out -- Out ) +Bag  o  Bag.xs sum4 i+  Bag.xs last i+  Bag.xs 1 get-safe i+ Out ;\nexport fill tick\n`;
  const a = compile(prog), pr = await proveWords(prog, root, { replay: false }), b = compile(prog, { elide: elidable(pr.words, pr.c, prog) });
  expect(b.bytes!.length).toBeLessThan(a.bytes!.length);
  const run = async (bytes: Uint8Array) => { const s = await load(bytes); s.exports.fill(4); for (let t = 0; t < 3; t++) s.exports.tick(4); return Array.from(s.i32.slice(0, 4)); };
  expect(await run(b.bytes!)).toEqual(await run(a.bytes!));
  expect(await run(a.bytes!)).toEqual([81, 81, 81, 81]); // (15 + 7 + 5) a tick, three ticks
}, 60000);

const GAME = (hurt: string) => `const MAX-ENTITIES 2
component Hp i32
resource Score { points:i32 }
input Pad { hit:pressed  heal:pressed }
system fill ( -- Hp )  2 Hp ;
system hurt ( h:Hp -- Hp ) +Pad  ${hurt} ;
system low? ( h:Hp -- bool )  h 0 i< ;
: reset ( World -- World ) +Score  Score.reset  [ fill ] each ;
: tick ( World -- World ) +Pad +Score  [ hurt ] each  Pad.heal-pressed? [ Score.points 1 i+ :> p  p 3 i> [ 3 ] [ p ] if Score.set-points ] when ;
export reset tick
invariant hp-ok [ [ low? ] count 0 i= ]
invariant points-capped [ Score.points 3 i<= ]
`;

test("induction: inductive, or a counterexample to induction", async () => {
  const good = await proveInductive(GAME("h  Pad.hit-pressed? h 0 i> and [ 1 i- ] when"), root, { entities: 2 });
  expect(good.map(r => [r.invariant, r.status])).toEqual([["hp-ok", "inductive"], ["points-capped", "inductive"]]);
  const bad = await proveInductive(GAME("h  Pad.hit-pressed? [ 1 i- ] when"), root, { entities: 2 });
  expect(bad[0]).toMatchObject({ invariant: "hp-ok", status: "not-inductive" });
  expect(Object.values(bad[0].cti!)).toContain(0); // an entity at 0 hp, about to be hit
}, 60000);

test("kiln prove: JSON lines, exit 1 on a refuted contract", async () => {
  const dir = mkdtempSync(tmpdir() + "/kiln-prove-");
  try {
    await Bun.write(`${dir}/w.kiln`, WORDS);
    const r = Bun.spawnSync(["bun", "run", "src/cli.ts", "prove", "--words", "--word", "clampi,bad-clamp", `${dir}/w.kiln`], { cwd: root });
    const lines = r.stdout.toString().trim().split("\n").map(l => JSON.parse(l));
    expect(r.exitCode).toBe(1);
    expect(lines.map(l => [l.word, l.status, l.error])).toEqual([["clampi", "proved", undefined], ["bad-clamp", "counterexample", "K216 contract-refuted"], [undefined, undefined, undefined]]);
    expect(lines.at(-1)).toEqual({ summary: true, obligations: { proved: 1, counterexample: 1, unknown: 0 } });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 60000);
