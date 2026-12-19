// kiln prove's int (src/spec.ts, src/smt.ts): unbounded integers for specs, lemma patterns (SMT triggers), calc
// chains; soundness of the int encoding against BigInt; erasure (builds are the same bytes without the specs).
import { test, expect } from "bun:test";
import { compile } from "../src/compile";
import { proveWords, specOf } from "../src/vc";
import { wordLines } from "../src/prove";
import { Exec, Z3, type St, type V } from "../src/smt";

const root = new URL("../", import.meta.url).pathname;
type R = Awaited<ReturnType<typeof proveWords>>;
const lines = (r: R, word: string) => wordLines(r.words.filter(w => w.word === word));
const bad = (r: R, word: string) => lines(r, word).filter(l => l.status !== "proved" && l.status !== "warning");
const codes = (r: R, word: string) => lines(r, word).flatMap(l => l.error ? [String(l.error).split(" ")[0]] : []);

const SUM = (pattern: boolean) => `
ghost : sum ( n:int -- int )  decreases [ n ]  n 0n int<= [ 0n ] [ n 1n int- sum  n int+ ] if ;
lemma sum-closed ( n:nat -- )
  ensures [ n sum 2n int*  n n 1n int+ int*  int= ]
  ${pattern ? "pattern [ n sum ]" : ""}
  decreases [ n ]
  n 0n int> [ n 1n int- sum-closed ] when ;
lemma sum-bound ( n:nat -- )  requires [ n 46340n int<= ]  ensures [ n sum 1073741823n int<= ]  pattern [ n sum ]  ;
: sum-to ( n:i32 -- r:i32 )
  requires [ n 0 i>=  n 46340 i<= and ]
  ensures [ r i32>int  n i32>int sum  int= ]
  0 [ :> i dup :> acc  i 0 i>=  i n i<= and  acc i32>int  i i32>int sum int= and ] invariant
  n [ 1 i+ i+ ] times ;
: clamp-hp ( hp:i32 lo:i32 hi:i32 -- r:i32 )
  requires [ lo hi i<= ]
  ensures [ r i32>int  hp i32>int lo i32>int intmax  hi i32>int intmin  int= ]
  hp lo i<  [ lo ]  [ hp hi i>  [ hi ]  [ hp ]  if ]  if ;
: add-bad ( a:i32 b:i32 -- r:i32 )  ensures [ r i32>int  a i32>int b i32>int int+  int= ]  a b i+ ;
test sum-4 { 4 } [ sum-to ] => { 10 } ;
`;

test("int specs: a sum lemma by induction, an i32 loop proved free of overflow by it, clamp against an int spec", async () => {
  const r = await proveWords(SUM(true), root, { replay: false });
  expect(r.c.errors).toEqual([]);
  for (const w of ["sum", "sum-closed", "sum-bound", "sum-to", "clamp-hp"]) expect(bad(r, w)).toEqual([]);
  expect(codes(r, "add-bad")).toEqual(["K216"]); // i32 wraps: the int sum differs
  const ce = r.words.find(w => w.word === "add-bad")!.obligations[0].inputs!;
  expect(BigInt(ce.a) + BigInt(ce.b)).not.toBe(BigInt(BigInt.asIntN(32, BigInt(ce.a) + BigInt(ce.b))));
}, 60000);

test("patterns: Z3 uses a pattern lemma with no call; without the pattern the same proofs are not found", async () => {
  const off = await proveWords(SUM(false), root, { replay: false });
  expect(bad(off, "sum-bound").length).toBeGreaterThan(0);          // needs sum-closed: no call, no pattern
  expect(codes(off, "sum-bound")).toContain("K224");
  const on = await proveWords(SUM(true), root, { replay: false });
  expect(lines(on, "sum-bound")[0].checks).toContain("ensures [ n sum 1073741823n int<= ]");
  expect(lines(on, "sum-closed")[0].checks).toContainEqual(expect.stringContaining("pattern [ n sum ]"));
  // a lemma's proof may use only the pattern lemmas before it (else two could prove each other)
  const circ = await proveWords(`ghost : g ( n:int -- int )  n ;
lemma a ( n:int -- )  ensures [ n g n int= ]  pattern [ n g ]  ;
lemma b ( n:int -- )  ensures [ n g 0n int* 0n int= ]  pattern [ n g ]  ;
lemma c ( n:int -- )  ensures [ n g n 1n int+ int= ]  pattern [ n g ]  ;`, root, { replay: false });
  expect(bad(circ, "c").length).toBeGreaterThan(0);                // false: a's axiom refutes it, and it can't use itself
}, 120000);

test("a matching loop ends as unknown (K224) at the solver timeout, not a hang", async () => {
  const t = performance.now();
  const r = await proveWords(`ghost : f ( n:int -- int )  decreases [ n intabs ]  n 0n int= [ 0n ] [ n 1n int- intabs f ] if ;
lemma up ( n:int -- )  ensures [ n f  n 1n int+ f  int<= ]  pattern [ n f ]  admit ;
: uses ( x:i32 -- )  [ x i32>int f 5n int= ] assert ;`, root, { replay: false });
  expect(lines(r, "uses").some(l => l.status === "unknown" || l.status === "counterexample")).toBe(true);
  expect(performance.now() - t).toBeLessThan(30000);
}, 60000);

test("int>i32 in range, divisors not 0 (K221), Euclidean int/ and intmod, calc names its failing step, int quantifiers and measures", async () => {
  const r = await proveWords(`ghost : sq ( x:int -- int )  x x int* ;
: calc-ok ( a:i32 -- )  requires [ a 0 i>=  a 1000 i<= and ]
  [ [ a i32>int 1n int+ sq ]  int=  [ a i32>int sq  2n a i32>int int*  int+  1n int+ ]  int<=  [ a i32>int sq  2002n int+ ] ] calc ;
: calc-bad ( a:i32 -- )  requires [ a 0 i>=  a 1000 i<= and ]
  [ [ a i32>int 1n int+ sq ]  int=  [ a i32>int sq  1n int+ ]  int<=  [ a i32>int sq  2002n int+ ] ] calc ;
: narrow ( x:i32 -- )  [ x i32>int 2n int* int>i32 drop true ] assert ;
: divz ( x:i32 y:i32 -- )  [ x i32>int y i32>int int/  0n int>= ] assume ;
: euclid ( a:i32 b:i32 -- )  requires [ b 0 i= not ]
  [ a i32>int b i32>int intmod :> r  r 0n int>=  r b i32>int intabs int< and  b i32>int  a i32>int b i32>int int/ int*  r int+  a i32>int int= and ] assert
  [ -7n 2n int/ -4n int=  -7n 2n intmod 1n int= and  7n -2n int/ -3n int= and ] assert ;
ghost : f ( x:int -- int )  decreases [ x ]  x 0n int<= [ 0n ] [ x 1n int- f 1n int+ ] if ;
: q ( n:i32 -- )  requires [ n 0 i>= n 10 i<= and ]
  [ [ :> k  k f ] pattern  0n n i32>int [ :> k  k f k int= ] forall ] assume
  [ 0n n i32>int [ :> k  k f 0n int>= ] forall ] assert ;
: lp ( n:i32 -- i32 )  requires [ n 0 i>= n 100 i<= and ]
  0 [ dup :> x  x 0 i>=  x n i<= and ] invariant [ dup :> x  n i32>int x i32>int int- ] decreases [ dup n i< ] [ 1 i+ ] while max 1000 ;`, root, { replay: false });
  expect(r.c.errors).toEqual([]);
  for (const w of ["calc-ok", "euclid", "q", "lp", "f"]) expect(bad(r, w)).toEqual([]);
  const step = bad(r, "calc-bad");
  expect(step.map(l => [l.error, l.check])).toEqual([["K221 assertion-refuted", "assert calc step 1 of 2: [ a i32>int 1n int+ sq ] int= [ a i32>int sq 1n int+ ] (line 5)"]]);
  expect(codes(r, "narrow")).toEqual(["K221"]);                     // 2x out of i32 range
  expect(bad(r, "narrow")[0].check).toContain("int>i32: the value is in i32 range");
  expect(bad(r, "divz")[0]).toMatchObject({ status: "counterexample", check: expect.stringContaining("int/: the divisor is not 0") });
}, 60000);

test("int never runs: K226 outside specs; no int in fields, tests or world invariants; bad patterns and calc are K100", () => {
  const e = (s: string) => compile(s).errors.map(x => x.error.split(" ")[0]);
  expect(e(": f ( x:i32 -- i32 )  x i32>int drop x ;")).toEqual(["K226"]);
  expect(e(": f ( x:int -- int )  x ;")).toEqual(["K226"]);
  expect(e("resource R { a:int }")).toEqual(["K226"]);
  expect(e("ghost : g ( x:int -- int )  x ;\ntest t { 1n } [ g ] => { 1n } ;")).toEqual(["K226"]);
  expect(e("invariant big [ 1n 0n int> ]")).toEqual(["K226"]);
  expect(e(": f ( x:i32 -- bool )  0n 3n [ drop true ] forall ;")).toEqual(["K226"]);
  expect(e(": f ( x:i32 -- i32 )  [ 0n 3n [ drop true ] forall ] assert  x ;")).toEqual([]);
  expect(e("lemma l ( n:int -- )  ensures [ n 0n int>= ]  pattern [ n 1n int+ ]  ;")).toEqual(["K100"]);
  expect(e("ghost : g ( x:int -- int )  x ;\nlemma l ( n:int m:int -- )  pattern [ n g ]  ;")).toEqual(["K100"]);
  expect(e(": f ( x:i32 -- )  [ [ x ] i= ] calc ;")).toEqual(["K100"]);
});

test("int specs are erased: the same bytes as the program without them (release, debug, tests, unoptimized)", () => {
  const a = `ghost : sum ( n:int -- int )  decreases [ n ]  n 0n int<= [ 0n ] [ n 1n int- sum  n int+ ] if ;
lemma sum-closed ( n:nat -- )  ensures [ n sum 2n int*  n n 1n int+ int*  int= ]  pattern [ n sum ]  decreases [ n ]
  n 0n int> [ n 1n int- sum-closed ] when ;
resource Score { points:i32 }
: add ( k:i32 -- r:i32 ) +Score
  requires [ k 0 i>= ]
  ensures [ r i32>int  [ Score.points ] old i32>int k i32>int int+  int= ]
  ensures [ r 0 i>= ]
  [ k i32>int 0n int>= ] assert
  [ [ k i32>int ] int<= [ k i32>int 1n int+ ] ] calc
  0 [ :> i dup :> acc  acc i32>int i i32>int sum int= ] invariant
  k [ 1 i+ i+ ] times drop
  Score.points k i+ dup Score.set-points ;
: tick ( World -- World ) +Score  3 add drop ;
export tick`;
  const b = `resource Score { points:i32 }
: add ( k:i32 -- r:i32 ) +Score
  requires [ k 0 i>= ]
  ensures [ r 0 i>= ]
  0
  k [ 1 i+ i+ ] times drop
  Score.points k i+ dup Score.set-points ;
: tick ( World -- World ) +Score  3 add drop ;
export tick`;
  for (const o of [{}, { contracts: true }, { opt: false }, { tests: true }]) {
    const x = compile(a, o), y = compile(b, o);
    expect(x.errors).toEqual([]);
    expect(x.bytes).toEqual(y.bytes);
  }
  expect(compile(a, { proof: true }).errors).toEqual([]);
});

// soundness: each int operation (and i32>int of i32 arithmetic, which the encoding translates to Int) is executed
// symbolically on fixed inputs; Z3 must give exactly BigInt's result and no other
const ediv = (a: bigint, b: bigint) => { const q = a / b, r = a % b; return r < 0n ? (b > 0n ? q - 1n : q + 1n) : q; };
const emod = (a: bigint, b: bigint) => { const r = a % b; return r < 0n ? r + (b < 0n ? -b : b) : r; };
const I32 = (x: bigint) => BigInt.asIntN(32, x);
const OPS: [string, string, string, string, (a: bigint, b: bigint, c: bigint) => bigint | boolean | undefined][] = [ // name, inputs, output, body, BigInt
  ["add", "a:int b:int", "int", "a b int+", (a, b) => a + b], ["sub", "a:int b:int", "int", "a b int-", (a, b) => a - b],
  ["mul", "a:int b:int", "int", "a b int*", (a, b) => a * b], ["div", "a:int b:int", "int", "a b int/", (a, b) => b === 0n ? undefined : ediv(a, b)],
  ["mod", "a:int b:int", "int", "a b intmod", (a, b) => b === 0n ? undefined : emod(a, b)],
  ["min", "a:int b:int", "int", "a b intmin", (a, b) => a < b ? a : b], ["max", "a:int b:int", "int", "a b intmax", (a, b) => a > b ? a : b],
  ["neg", "a:int", "int", "a intneg", a => -a], ["abs", "a:int", "int", "a intabs", a => a < 0n ? -a : a],
  ["lt", "a:int b:int", "bool", "a b int<", (a, b) => a < b], ["le", "a:int b:int", "bool", "a b int<=", (a, b) => a <= b], ["eq", "a:int b:int", "bool", "a b int=", (a, b) => a === b],
  ["toi32", "a:int", "i32", "a int>i32", a => a >= -(2n ** 31n) && a < 2n ** 31n ? a : undefined],
  ["fromi32", "a:i32", "int", "a i32>int", a => I32(a)], ["fromu32", "a:u32", "int", "a u32>int", a => BigInt.asUintN(32, a)],
  ["wadd", "a:i32 b:i32", "int", "a b i+ i32>int", (a, b) => I32(a + b)], ["wsub", "a:i32 b:i32", "int", "a b i- i32>int", (a, b) => I32(a - b)],
  ["wmul", "a:i32 b:i32", "int", "a b i* i32>int", (a, b) => I32(a * b)],
  ["wmix", "a:i32 b:i32 c:i32", "int", "a b i* c i+ a i- i32>int", (a, b, c) => I32(a * b + c - a)],
  ["wite", "a:i32 b:i32", "int", "a b i< [ a 1 i+ ] [ b a i* ] if i32>int", (a, b) => I32(a) < I32(b) ? I32(a + 1n) : I32(b * a)],
  ["lit", "a:int", "int", "a 4294967296n int+ -12345678901234567890n int*", a => (a + 4294967296n) * -12345678901234567890n],
];

test("the int encoding agrees with BigInt (random and edge inputs), conversions are exact", async () => {
  const src = OPS.map(([n, ins, out, body]) => `ghost : op-${n} ( ${ins} -- ${out} )  ${body} ;`).join("\n");
  const c = compile(src, { proof: true, opt: false, keep: true });
  expect(c.errors).toEqual([]);
  const Z = await Z3(), E = new Exec(Z, c.module!, () => {});
  E.spec = specOf(c);
  let seed = 11;
  const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  const EDGE = [0n, 1n, -1n, 2n, -2n, 7n, -7n, 2n ** 31n - 1n, -(2n ** 31n), 2n ** 31n, 2n ** 32n, -(2n ** 63n), 10n ** 30n, -(10n ** 25n) + 3n];
  const pick = (t: string, k: number): bigint => {
    const e = EDGE[Math.floor(rnd() * EDGE.length)], r = BigInt(Math.floor((rnd() - 0.5) * 2 ** 53)) * (rnd() < 0.3 ? 10n ** 12n : 1n);
    const v = k < 4 ? e : r;
    return t === "int" ? v : t === "u32" ? BigInt.asUintN(32, v) : I32(v);
  };
  let checked = 0;
  for (const [n, ins, out, , ref] of OPS) {
    const types = ins.split(" ").map(p => p.split(":")[1]);
    const solver = new Z.Solver();
    solver.set("timeout", 20000);
    const syms = types.map((t, k) => t === "int" ? { int: Z.Int.const(`${n}_${k}`) } : { bv: Z.BitVec.const(`${n}_${k}`, 32) });
    Object.assign(E, { leaves: new Map(), bridge: [], steps: 0, paths: 0, over: false });
    const traps: unknown[][] = [];
    E.policy = (_t, s) => traps.push(s.pc);
    const st: St = { stack: [], locals: [], g: new Map(), mem: E.memory("mem"), pc: [] };
    const [r] = E.call(c.fns![`op-${n}`], syms as V[], st, 0);
    const res = r.res[0], pc = [...r.s.pc, ...E.bridge];
    for (let k = 0; k < 10; k++) {
      const args = types.map(t => pick(t, k)), want = ref(args[0], args[1], args[2]);
      const fix = syms.map((s, j) => "int" in s ? s.int.eq(Z.Int.val(args[j])) : s.bv.eq(Z.BitVec.val(BigInt.asUintN(32, args[j]), 32)));
      if (want === undefined) { // an obligation: some trap path is feasible for these inputs, the result path is not
        expect(await solver.check(...pc, ...fix)).toBe("unsat");
        expect((await Promise.all(traps.map(t => solver.check(...(t as never[]), ...fix)))).includes("sat")).toBe(true);
        continue;
      }
      const got = out === "bool" ? (typeof res === "object" && "b" in res ? res.b : E.truth(res)) : out === "int" ? E.int(res) : E.bv(res);
      const eq = out === "bool" ? (want ? got : Z.Not(got)) : out === "int" ? got.eq(Z.Int.val(want as bigint)) : got.eq(Z.BitVec.val(BigInt.asUintN(32, want as bigint), 32));
      const v = await solver.check(...pc, ...fix, Z.Not(eq));
      if (v !== "unsat") throw new Error(`${n}(${args.join(", ")}): the encoding allows a result other than ${want} (${v})`);
      expect(await solver.check(...pc, ...fix)).toBe("sat");
      checked++;
    }
  }
  expect(checked).toBeGreaterThan(180);
}, 180000);
