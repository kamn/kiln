// Generic words: type variables N:num / N:int / T:any, monomorphized per binding, and the generic number words
// n+ n- n* n/ nmin nmax nneg nabs n= n< n> n<= n>= (src/generics.ts, src/combinators.ts).
import { test, expect } from "bun:test";
import { compile } from "../src/compile";
import { runTests } from "../src/cli";
import { mutate } from "../src/mutate";

const SRC = `
component Hp i32
: clamp ( x:N lo:N hi:N -- N ) N:num  x lo nmax hi nmin ;
: sq ( x:N -- N ) N:num  x x n* ;
: half ( x:N -- N ) N:num  x 2 N n/ ;
: abs-diff ( a:N b:N -- N ) N:num  a b n- nabs ;
: choose ( a:T b:T c:bool -- T ) T:any  c [ a ] [ b ] if ;
: sq-sum ( a:N b:N -- N ) N:num  a sq b sq n+ ;
: apply2 ( x:N q:[ N -- N ] -- N ) N:num  x q call q call ;
test cf { 5.0 0.0 2.0 } [ clamp ] => { 2.0 } ;
test ci { -5 0 10 } [ clamp ] => { 0 } ;
test cu { 7u 1u 3u } [ clamp ] => { 3u } ;
test ch { 50 Hp 0 10 } [ clamp ] => { 10 } ;
test hf { 3.0 } [ half ] => { 1.5 } ;
test hi { 7 } [ half ] => { 3 } ;
test ad { 3 8 } [ abs-diff ] => { 5 } ;
test adf { 3.0 8.0 } [ abs-diff ] => { 5.0 } ;
test pk { 1.0 2.0 v2 3.0 4.0 v2 false } [ choose ] => { 3.0 4.0 v2 } ;
test ss { 3 4 } [ sq-sum ] => { 25 } ;
test ssf { 3.0 4.0 } [ sq-sum ] => { 25.0 } ;
test ap { 3.0 } [ [ 2.0 n* ] apply2 ] => { 12.0 } ;
test un { 3u 5u } [ n< ] => { true } ;
test un2 { 0 u32 1 u32 n- 2u n< } [ ] => { false } ;
`;
const err = (s: string) => compile(s).errors[0];
const C = ": clamp ( x:N lo:N hi:N -- N ) N:num  x lo nmax hi nmin ;\n";

test("generic words run for every binding", async () => {
  const c = compile(SRC, { tests: true });
  expect(c.errors).toEqual([]);
  const r = await runTests(c);
  expect(r.filter(t => t.status !== "pass")).toEqual([]);
  expect(r.length).toBe(14);
});

test("one function per binding, compiled on first use; an unused generic word costs nothing", () => {
  const used = (body: string) => compile(C + `: u ( -- ) ${body} ;`).bytes!.length;
  const none = used(""), one = used("1.0 0.0 2.0 clamp drop"), twice = used("1.0 0.0 2.0 clamp drop  3.0 0.0 2.0 clamp drop"), two = used("1.0 0.0 2.0 clamp drop  1 0 2 clamp drop");
  expect(one).toBeGreaterThan(none);
  expect(twice - one).toBeLessThan(two - one); // a second f32 call reuses clamp<f32>; an i32 call adds clamp<i32>
});

test("unsatisfied constraints are K125, misuse of a variable is K101/K100", () => {
  expect(err(C + ": u ( -- bool )  true false true clamp ;").error).toBe("K125 type-constraint");
  expect(err(C + ": u ( -- f32 )  1.0 0 2 clamp ;")).toMatchObject({ error: "K125 type-constraint", variable: "N", bound: "f32", found: "i32" });
  expect(err(": sq ( x:N -- N ) N:int  x ;\n: u ( -- f32 )  1.0 sq ;")).toMatchObject({ error: "K125 type-constraint", kind: "int" });
  expect(err(": sq ( x:N -- N ) N:num  x x f* ;").fix).toContain("generic number words");
  expect(err(": sq ( x:i32 -- N ) N:num  1 N ;").error).toBe("K100 syntax");
  expect(err(": sq ( x:N -- N ) N:real  x ;").error).toBe("K100 syntax");
  expect(err("component N f32\n: sq ( x:N -- N ) N:num  x ;").error).toBe("K100 syntax");
  expect(err("system s ( x:N -- ) N:num ;").error).toBe("K101 stack-mismatch");
  expect(err(": u ( -- f32 )  1 2.0 n+ ;").error).toBe("K101 stack-mismatch");
  expect(err(": sq ( x:T -- T ) T:any  x 1 T ;").fix).toContain("num or int variable");
  expect(err(": sq ( x:T -- T ) T:any  x x n+ ;").error).toBe("K101 stack-mismatch");
});

test("kiln mutate mutates generic number words", async () => {
  const r = await mutate(SRC);
  expect(r.generated).toBeGreaterThan(10);
  expect(r.killed).toBeGreaterThan(8);
});

test("signed words refuse a u32 (K101); the unsigned forms they name are right from 2^31 up", async () => {
  for (const [op, out] of [["i<", "bool"], ["i>", "bool"], ["i<=", "bool"], ["i>=", "bool"], ["i/", "u32"], ["imod", "u32"]])
    for (const ins of ["a:u32 b:u32", "a:i32 b:u32", "a:Seed b:i32"])
      expect(compile(`component Seed u32\n: f ( ${ins} -- ${out} )  a b ${op} ;`).errors[0]?.fix).toContain("is signed");
  expect(compile(": f ( a:u32 -- f32 )  a i>f ;").errors[0]?.fix).toContain("u>f");
  const c = compile(`: rem ( a:u32 b:u32 -- u32 )  a  a b n/ b n*  n- ;
test lt  { 4000000000u 1u } [ n< ] => { false } ;
test div { 4000000000u 2u } [ n/ ] => { 2000000000u } ;
test mod { 4000000001u 10u } [ rem ] => { 1u } ;
test f   { 4000000000u } [ u>f ] => { 4000000000.0 } ;
test eq  { 4000000000u 4000000000u } [ i= ] => { true } ;`, { tests: true });
  expect(c.errors).toEqual([]);
  expect((await runTests(c)).filter(r => r.status !== "pass")).toEqual([]);
});
