// Quotation values, call dip keep bi tri bi* bi@ v2.bi, and inline words (src/combinators.ts).
import { test, expect } from "bun:test";
import { compile } from "../src/compile";
import { runTests } from "../src/cli";
import { mutate } from "../src/mutate";

const run = async (src: string) => {
  const c = compile(src, { tests: true });
  if (c.errors.length) throw new Error(JSON.stringify(c.errors[0]));
  return Object.fromEntries((await runTests(c)).map(r => [r.test, r.status]));
};
const err = (src: string) => compile(src).errors[0];

const SRC = `
device Rng { unit ( -- f32 ) }
layer Host  Rng arg ;
: area ( r:f32 -- f32 )  r [ ] [ ] bi f*  3.0 f* ;
: add-under ( a:i32 b:i32 -- i32 i32 )  a b [ 10 i+ ] dip ;
: kept ( a:i32 -- i32 i32 )  a [ 1 i+ ] keep ;
: both-sq ( a:f32 b:f32 -- f32 f32 )  a b [ dup f* ] bi@ ;
: pair ( a:f32 b:f32 -- f32 f32 )  a b [ 1.0 f+ ] [ 2.0 f* ] bi* ;
: three ( a:i32 -- i32 i32 i32 )  a [ 1 i+ ] [ 2 i+ ] [ 3 i+ ] tri ;
: absv ( v:v2 -- v2 )  v [ fabs ] [ fneg ] v2.bi ;
: stored ( x:i32 -- i32 )  [ 3 i* ] :> q  x q call q dup drop call ;
: twice ( x:i32 q:[ i32 -- i32 ] -- i32 )  x q call q call ;
: k ( x:i32 -- i32 )  5 :> five  x [ five i+ ] twice ;
: pass-on ( x:i32 q:[ i32 -- i32 ] -- i32 )  x q twice ;
: unnamed ( i32 [ i32 -- i32 ] -- i32 )  call ;
: noisy ( x:f32 -- f32 ) +Rng  x [ Rng.unit f+ ] call ;
: under-fail ( x:i32 -- i32 )  [ x [ Full fail ] dip ] Full [ 0 ] catch ;
test area   { 2.0 } [ area ] => { 12.0 } ;
test dip    { 1 2 } [ add-under ] => { 11 2 } ;
test keep   { 1 } [ kept ] => { 2 1 } ;
test bi@    { 2.0 3.0 } [ both-sq ] => { 4.0 9.0 } ;
test bi*    { 2.0 3.0 } [ pair ] => { 3.0 6.0 } ;
test tri    { 1 } [ three ] => { 2 3 4 } ;
test v2.bi  { -1.0 2.0 v2 } [ absv ] => { 1.0 -2.0 v2 } ;
test stored { 2 } [ stored ] => { 18 } ;
test inline { 3 } [ [ 2 i* ] twice ] => { 12 } ;
test scope  { 1 } [ k ] => { 11 } ;
test passed { 1 } [ [ 1 i+ ] pass-on ] => { 3 } ;
test unnamed { 4 [ 1 i- ] } [ unnamed ] => { 3 } ;
test call-literal { } [ 1 [ 2 i+ ] call ] => { 3 } ;
test fail-in-dip { 7 } [ under-fail ] => { 0 } ;
test noisy  { 1.0 } [ noisy ] => { 1.0 1/60 f+ } ;
`;

test("combinators and inline words run", async () => {
  const r = await run(SRC);
  expect(Object.values(r).every(s => s === "pass")).toBe(true);
  expect(Object.keys(r).length).toBe(15);
});

test("the quotation's needs belong to the word it is inlined into", () => {
  expect(err(`device Rng { unit ( -- f32 ) }\nlayer Host  Rng arg ;\n: twice ( x:f32 q:[ f32 -- f32 ] -- f32 )  x q call q call ;\n: u ( -- f32 )  1.0 [ Rng.unit f+ ] twice ;`).error).toBe("K102 missing-need");
  expect(err(`device Rng { unit ( -- f32 ) }\nlayer Host  Rng arg ;\n: twice ( x:f32 q:[ f32 -- f32 ] -- f32 ) +Rng  x q call q call ;`).error).toBe("K104 unused-effect");
});

test("negative cases have precise codes", () => {
  const T = ": twice ( x:i32 q:[ i32 -- i32 ] -- i32 )  x q call q call ;\n";
  const bad = err(T + ": u ( -- i32 )  1 [ drop 1.5 ] twice ;");
  expect(bad.error).toBe("K101 stack-mismatch");
  expect(bad.fix).toContain("must be [ i32 -- i32 ]");
  expect(err(T + ": u ( -- i32 )  1 2 twice ;").fix).toContain("takes a quotation [ i32 -- i32 ]");
  expect(err(": u ( -- i32 )  1 [ 1 i+ ] call call ;").fix).toContain("call takes a quotation");
  expect(err(": u ( b:bool -- i32 )  [ 1 ] [ 2 ] :> q :> p  b p q if ;").error).toBe("K100 syntax");
  const pick = err(": u ( b:bool -- i32 )  1 b [ [ 1 i+ ] ] [ [ 2 i+ ] ] if call ;");
  expect(pick.error).toBe("K101 stack-mismatch");
  expect(pick.fix).toContain("resolved at compile time");
  expect(err(": u ( -- i32 )  1 [ 2 ] i+ ;").fix).toContain("is a quotation");
  expect(err(": t ( q:[ -- ] -- )  q call t ;\n: u ( -- )  [ ] t ;").error).toBe("K100 syntax");
  expect(err(": t ( q:[ i32 -- i32 ] -- [ i32 -- i32 ] )  q ;").error).toBe("K101 stack-mismatch");
  expect(err(T + "export twice").error).toBe("K101 stack-mismatch");
  expect(err("component P f32\nsystem s ( p:P q:[ -- ] -- ) ;").error).toBe("K101 stack-mismatch");
  expect(err(": t ( q:[ i32 -- ] -- )  q call ;").error).toBe("K101 stack-mismatch");
  expect(err(": t ( q:[ Nope -- ] -- )  ;").error).toBe("K110 unknown-word");
  expect(err(": t ( q:[ i32 i32 ] -- )  ;").error).toBe("K100 syntax");
  expect(err(": u ( v:v2 -- v2 )  v [ drop 1 ] [ ] v2.bi ;").fix).toContain("( f32 -- f32 )");
  expect(err(": t ( x:i32 q:[ i32 -- i32 ] -- i32 ) requires [ drop true ]  x q call ;").error).toBe("K100 syntax");
});

test("kiln mutate handles quotation values and inline words", async () => {
  const r = await mutate(SRC.replace(/test noisy.*\n/, ""));
  expect(r.generated).toBeGreaterThan(10);
  expect(r.killed).toBeGreaterThan(0);
});
