// kiln prove, the specification layer (src/spec.ts): refinement types, assert/assume, loop invariants and measures,
// lemmas with induction, ghost words, quantifiers, old, f32 as IEEE binary32; and that builds erase all of it.
import { test, expect } from "bun:test";
import { compile } from "../src/compile";
import { proveWords } from "../src/vc";
import { wordLines } from "../src/prove";
import { guard } from "../src/guard";

const root = new URL("../", import.meta.url).pathname;
type R = Awaited<ReturnType<typeof proveWords>>;
const status = (r: R, word: string) => r.words.find(w => w.word === word)!.obligations.map(o => [o.kind, o.status]).sort();
const errs = (r: R, word: string) => wordLines(r.words.filter(w => w.word === word)).flatMap(l => l.error ? [String(l.error).split(" ")[0]] : []);

const REFINE = `
refine Slot i32 [ :> s  s 0 i>=  s 16 i<  and ]
: get ( xs:i32[16] s:Slot -- i32 )  s xs len i< [ xs s at ] [ 0 ] if ;
: next-slot ( s:Slot -- Slot )  s 15 i< [ s 1 i+ ] [ 0 ] if ;
: bad-next ( s:Slot -- Slot )  s 1 i+ ;
: use-ok ( xs:i32[16] -- i32 )  xs 3 get ;
: use-bad ( xs:i32[16] k:i32 -- i32 )  xs k get ;
test next { 3 } [ next-slot ] => { 4 } ;
`;

test("refinement types: inputs are assumed, outputs and arguments proved; a refuted one is K220 with a prop", async () => {
  const r = await proveWords(REFINE, root);
  expect(status(r, "get")).toEqual([["bounds", "proved"]]);                 // s in 0..15 is known inside get
  expect(status(r, "next-slot")).toEqual([["ensures", "proved"]]);
  expect(status(r, "bad-next")).toEqual([["ensures", "counterexample"]]);   // 15 + 1
  expect(status(r, "use-ok")).toEqual([["requires", "proved"]]);
  expect(status(r, "use-bad")).toEqual([["requires", "counterexample"]]);
  expect(errs(r, "bad-next")).toEqual(["K220"]);
  const bad = r.words.find(w => w.word === "bad-next")!.obligations[0];
  expect(bad.inputs).toEqual({ s: "15" });
  expect(bad.prop).toBe("prop prove-bad-next given { 15 } [ bad-next ] runs 1 ;");
  // a refinement is its base on the stack (a Slot plus 1 is an i32) and is checked like a contract in debug builds
  const c = compile(REFINE + "test oob { 16 } [ next-slot ] => { 0 } ;", { tests: true });
  expect(c.errors).toEqual([]);
});

const SPEC = `
ghost : tri ( n:i32 -- i32 ) decreases [ n ]  n 0 i<= [ 0 ] [ n 1 i- tri n i+ ] if ;
ghost : loop-forever ( n:i32 -- i32 )  n loop-forever ;
: sum-to ( n:i32 -- r:i32 )
  requires [ n 0 i>= n 100 i<= and ]
  ensures [ r 0 i>= ]
  0 [ :> i dup :> acc  i 0 i>=  acc 0 i>= and  acc i 100 i* i<= and ] invariant n [ i+ ] times ;
: sum-weak ( n:i32 -- r:i32 )
  requires [ n 0 i>= n 100 i<= and ]
  ensures [ r 0 i>= ]
  0 [ :> i dup 0 i>= ] invariant n [ i+ ] times ;
: count-up ( n:i32 -- i32 )
  requires [ n 0 i>= n 1000 i<= and ]
  0 [ dup :> x  x 0 i>=  x n i<= and ] invariant [ dup n i- 0 swap i- ] decreases [ dup n i< ] [ 1 i+ ] while max 1000 ;
: bad-entry ( n:i32 -- i32 )  0 [ drop dup 1 i>= ] invariant n [ i+ ] times ;
lemma tri-bound ( n:i32 -- ) requires [ n 0 i>= n 1000 i<= and ] ensures [ n tri 0 i>=  n tri n n i* i<= and ] decreases [ n ]
  n 0 i> [ n 1 i- tri-bound ] when ;
lemma tri-wrong ( n:i32 -- ) requires [ n 0 i>= ] ensures [ n tri 0 i>= ] decreases [ n ]  n 0 i> [ n 1 i- tri-wrong ] when ;
lemma bad-measure ( n:i32 -- ) requires [ n 0 i>= n 10 i<= and ] decreases [ n ]  n 5 i< [ n 1 i+ bad-measure ] when ;
: tri-use ( n:i32 -- i32 )  requires [ n 0 i>= n 10 i<= and ]  [ n tri-bound ] ghost  [ n tri 0 i>= ] assert  n ;
: halves ( x:i32 -- i32 )  [ x 0 i>= ] assume  [ x 2 i/ x i<= ] assert  x 2 i/ ;
: wrap ( x:i32 -- i32 )  [ x 1 i+ x i> ] assert  x ;
: gives-up ( x:i32 -- i32 )  admit  [ x 0 i> ] assert  x ;
: all-small ( xs:i32[8] -- bool )  0 xs len [ :> i  xs i at 100 i< ] forall ;
: first-small ( xs:i32[8] -- i32 )  requires [ xs all-small ]  ensures [ 100 i< ]  xs len 0 i> [ xs 0 at ] [ 0 ] if ;
resource Score { points:i32 }
: score ( k:i32 -- ) +Score  requires [ k 0 i>= Score.points 1000000 i< and ]  ensures [ Score.points [ Score.points ] old i>= ]
  Score.points k 1000 imod i+ Score.set-points ;
: clamp01 ( x:f32 -- r:f32 )  ensures [ r 0.0 f>=  r 1.0 f<= and ]  x 0.0 fmax 1.0 fmin ;
: clamp01-nan ( x:f32 -- r:f32 )  ensures [ r 0.0 f>=  r 1.0 f<= and ]  x x f= [ x 0.0 fmax 1.0 fmin ] [ 0.0 ] if ;
`;

test("asserts, loop invariants, measures, lemmas by induction, quantifiers, old, f32", async () => {
  const r = await proveWords(SPEC, root);
  expect(status(r, "tri")).toEqual([["decreases", "proved"]]);
  expect(status(r, "loop-forever")).toEqual([["decreases", "unknown"]]);    // recursive without decreases: K224
  expect(status(r, "sum-to")).toEqual([["ensures", "proved"], ["invariant", "proved"], ["invariant", "proved"]]);
  expect(status(r, "sum-weak")).toContainEqual(["invariant", "counterexample"]); // i < 0 is allowed by it: not kept
  expect(errs(r, "sum-weak")).toContain("K222");
  expect(status(r, "count-up").filter(([k]) => k !== "loop")).toEqual([["decreases", "proved"], ["invariant", "proved"], ["invariant", "proved"]]);
  expect(status(r, "bad-entry")).toContainEqual(["invariant", "counterexample"]); // 0 >= 1 fails on entry
  expect(status(r, "tri-bound")).toEqual([["decreases", "proved"], ["ensures", "proved"], ["requires", "proved"]]);
  expect(status(r, "tri-wrong")).toContainEqual(["ensures", "counterexample"]); // i32 overflow for a large n
  expect(status(r, "bad-measure")).toContainEqual(["decreases", "counterexample"]);
  expect(errs(r, "bad-measure")).toContain("K223");
  expect(status(r, "tri-use")).toEqual([["assert", "proved"], ["requires", "proved"]]);
  expect(status(r, "halves")).toEqual([["assert", "proved"]]);
  expect(wordLines(r.words.filter(w => w.word === "halves")).find(l => l.error === "K225 assume-used")).toBeDefined();
  expect(status(r, "wrap")).toEqual([["assert", "counterexample"]]);
  expect(status(r, "gives-up")).toEqual([["assert", "proved"]]);              // after admit, anything: reported as K225
  expect(r.words.find(w => w.word === "gives-up")!.assumes).toEqual(["assume admit (line 23)"]);
  expect(errs(r, "wrap")).toEqual(["K221"]);
  expect(status(r, "first-small")).toEqual([["bounds", "proved"], ["ensures", "proved"]]);
  expect(status(r, "score")).toEqual([["ensures", "proved"]]);
  expect(status(r, "clamp01")).toEqual([["ensures", "counterexample"]]);    // NaN: fmax(NaN, 0) is NaN
  expect(r.words.find(w => w.word === "clamp01")!.obligations[0].inputs).toEqual({ x: "0.0 0.0 f/" });
  expect(status(r, "clamp01-nan")).toEqual([["ensures", "proved"]]);
}, 60000);

test("proof code is erased: the same bytes with and without asserts, assumes, ghost blocks and loop clauses", () => {
  const a = `: f ( x:i32 n:i32 -- r:i32 )
  [ x 0 i>= ] assert  x :> y  [ y x i= ] assume  [ y x i= ] assert
  0 [ :> i dup 0 i>= ] invariant
  n [ i+ ] times
  [ dup 0 i>= ] invariant [ dup ] decreases
  [ dup 10 i> ] [ 1 i- ] while max 100  y i+ ;
: tick ( World -- World )  3 4 f drop ;
export tick`;
  const b = `: f ( x:i32 n:i32 -- r:i32 )
  x :> y
  0
  n [ i+ ] times

  [ dup 10 i> ] [ 1 i- ] while max 100  y i+ ;
: tick ( World -- World )  3 4 f drop ;
export tick`;
  for (const o of [{}, { contracts: true }, { opt: false }, { tests: true }]) expect(compile(a, o).bytes).toEqual(compile(b, o).bytes);
});

test("ghost words and lemmas only in proof code (K226); clause misuse is K100/K101", () => {
  const src = `ghost : g ( x:i32 -- i32 )  x ;\nlemma l ( x:i32 -- ) ensures [ x g x i= ] ;\n`;
  expect(compile(src + ": f ( x:i32 -- i32 )  x g ;").errors.map(e => e.error)).toEqual(["K226 ghost-in-code"]);
  expect(compile(src + ": f ( x:i32 -- i32 )  x l x ;").errors.map(e => e.error)).toEqual(["K226 ghost-in-code"]);
  expect(compile(src + ": f ( x:i32 -- i32 )  [ x l ] ghost  [ x g x i= ] assert  x ;").errors).toEqual([]);
  expect(compile(src + ": f ( x:i32 -- i32 )  [ x ] assert  x ;").errors.map(e => e.error)).toEqual(["K101 stack-mismatch"]);
  expect(compile(": f ( x:i32 -- i32 )  x [ dup 0 i>= ] invariant ;").errors.map(e => e.error)).toEqual(["K100 syntax"]);
  expect(compile("lemma l ( x:i32 -- i32 ) x ;").errors[0].fix).toContain("a lemma has no outputs");
  expect(compile("refine Big v2 [ drop true ]").errors[0].fix).toContain("a refinement's base is");
});

test("the guard refuses weakening a proof: assume/admit added, refinement, decreases, loop invariant, lemma removed", () => {
  const kinds = (o: string, n: string) => guard(o, n).reasons.map(r => r.kind);
  const base = `refine Slot i32 [ :> s  s 0 i>=  s 16 i< and ]
: f ( s:Slot n:i32 -- i32 )  0 [ drop dup 0 i>= ] invariant n [ i+ ] times ;
lemma l ( n:i32 -- ) requires [ n 0 i>= ] ensures [ n 0 i>= ] decreases [ n ]  ;
`;
  expect(kinds(base, base)).toEqual([]);
  expect(kinds(base, base.replace("s 16 i<", "s 17 i<"))).toEqual(["refinement-removed"]);
  expect(kinds(base, base.replace("s:Slot", "s:i32"))).toEqual(["refinement-removed"]);
  expect(kinds(base, base.replace("[ drop dup 0 i>= ] invariant ", ""))).toEqual(["invariant-removed"]);
  expect(kinds(base, base.replace(" decreases [ n ]", ""))).toEqual(["decreases-removed"]);
  expect(kinds(base, base.replace("ensures [ n 0 i>= ] ", ""))).toEqual(["contract-removed"]);
  expect(kinds(base, base.replace("0 [ drop", "[ s 0 i>= ] assume  0 [ drop"))).toEqual(["assume-added"]);
  expect(kinds(base, base + ": g ( -- )  admit ;\n")).toEqual(["assume-added"]);
});

test("demos: glide (f32 bound, world refinement inductive) and the garden reference (lemma, refinements, invariants) are proved", async () => {
  const { prove } = await import("../src/prove");
  const g = await prove(root + "examples/proofs/glide.kiln", { modes: ["words", "induct"] });
  expect(g.failed).toBe(false);
  expect(g.lines.filter(l => l.status && l.status !== "proved")).toEqual([]);
  expect(g.lines.find(l => l.invariant === "refine-Paddle-x")).toMatchObject({ induction: "inductive", holds: "every reachable state" });
  const r = await prove(root + "../eval/reference/garden.kiln", { modes: ["words", "induct"] });
  expect(r.lines.filter(l => (l.status && l.status !== "proved") || (l.induction && l.induction !== "inductive"))).toEqual([]);
  expect(r.failed).toBe(false);
  expect(r.lines.find(l => l.word === "growth-bounded")).toMatchObject({ status: "proved" });
  expect(r.lines.filter(l => l.induction).map(l => [l.invariant, l.induction])).toEqual([["moisture-in-range", "inductive"], ["ripe-is-planted", "inductive"], ["refine-Crop", "inductive"]]);
}, 60000);
