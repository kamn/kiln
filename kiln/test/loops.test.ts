// Bounded loops: n [ q ] times, [ cond ] [ body ] while max N, the K207 loop-bound fault (src/combinators.ts).
import { test, expect } from "bun:test";
import { compile } from "../src/compile";
import { runTests } from "../src/cli";
import { mutate } from "../src/mutate";
import { load } from "../src/host";
import { fault, rangeTable } from "../src/contracts";

const SRC = `
const LIMIT 100
: sum-to ( n:i32 -- i32 )  0 n [ i+ ] times ;
: pow2 ( n:i32 -- i32 )  1 n [ drop 2 i* ] times ;
: collatz ( x:i32 -- i32 i32 )  x 0
  [ :> s :> v  v s  v 1 i> ] [ :> s :> v  v 2 imod 0 i=  [ v 2 i/ ] [ v 3 i* 1 i+ ] if  s 1 i+ ] while max LIMIT ;
: spin ( -- i32 )  0 [ true ] [ 1 i+ ] while max 5 ;
: grid ( -- i32 )  0 3 [ :> y  4 [ :> x  x y i* i+ ] times ] times ;
: twice-loop ( n:i32 q:[ i32 -- i32 ] -- i32 )  0 n [ drop q call ] times ;
test sum   { 5 } [ sum-to ] => { 10 } ;
test zero  { 0 } [ sum-to ] => { 0 } ;
test neg   { -3 } [ pow2 ] => { 1 } ;
test pow   { 10 } [ pow2 ] => { 1024 } ;
test coll  { 6 } [ collatz ] => { 1 8 } ;
test one   { 1 } [ collatz ] => { 1 0 } ;
test grid  { } [ grid ] => { 18 } ;
test passq { 3 } [ [ 2 i+ ] twice-loop ] => { 6 } ;
test spin  { } [ spin ] => { 5 } ;
`;

test("times and while run, and an exceeded bound is K207", async () => {
  const c = compile(SRC, { tests: true });
  expect(c.errors).toEqual([]);
  const r = Object.fromEntries((await runTests(c)).map(r => [r.test, r]));
  for (const k of ["sum", "zero", "neg", "pow", "coll", "one", "grid", "passq"]) expect(r[k].status).toBe("pass");
  expect(r.spin).toMatchObject({ status: "fail", error: "K207 loop-bound", word: "spin", max: 5, at: { line: 7 } });
});

test("a host reads K207 from a built module", async () => {
  const c = compile(SRC + "\n: tick ( World -- World )  spin drop ;\nexport tick");
  const sim = await load(c.bytes!);
  expect(() => sim.exports.tick(0)).toThrow();
  expect(fault(sim.exports, [], rangeTable(new WebAssembly.Module(c.bytes!)))).toMatchObject({ error: "K207 loop-bound", word: "spin", max: 5 });
});

test("negative cases", () => {
  const err = (s: string) => compile(s).errors[0];
  expect(err(": f ( -- i32 )  0 [ true ] [ 1 i+ ] while ;").error).toBe("K100 syntax");
  expect(err(": f ( -- i32 )  0 [ true ] [ 1 i+ ] while max 0 ;").error).toBe("K100 syntax");
  expect(err(": f ( -- i32 )  0 [ true ] [ 1 i+ ] while max n ;").fix).toContain("whole number");
  expect(err(": f ( -- i32 )  0 [ 1 ] [ 1 i+ ] while max 3 ;").fix).toContain("( ..a -- ..a bool )");
  expect(err(": f ( -- i32 )  0 [ true ] [ 1.0 ] while max 3 ;").fix).toContain("( ..a -- ..a )");
  expect(err(": f ( -- i32 )  0 3 [ 1 ] times ;").fix).toContain("must leave ..a");
  expect(err(": f ( -- i32 )  0 1.0 [ drop ] times ;").error).toBe("K101 stack-mismatch");
});

test("kiln mutate runs on loops", async () => {
  const r = await mutate(SRC.replace(/test spin.*\n/, ""));
  expect(r.generated).toBeGreaterThan(10);
  expect(r.killed).toBeGreaterThan(5);
});
