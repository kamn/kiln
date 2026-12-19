// kiln run --trace (src/trace.ts): one line per word call with its inputs and outputs.
import { test, expect } from "bun:test";
import { trace } from "../src/trace";
import { compile } from "../src/compile";

const SRC = `
error Neg
: sq ( x:N -- N ) N:num  x x n* ;
: sq-sum ( a:N b:N -- N ) N:num  a sq b sq n+ ;
: mid ( a:v2 b:v2 -- v2 )  a b v2.add 0.5 v2.scale ;
: pos? ( x:f32 -- bool )  x 0.0 f> ;
: checked ( x:f32 -- f32 ) !Neg  x pos? [ x ] [ Neg fail ] if ;
: safe ( x:f32 -- f32 )  [ x checked ] Neg [ 0.0 ] catch ;
component P v2
system drift ( p:P -- P )  p 1.0 0.0 v2 v2.add ;
: tick ( World -- World )  [ drift ] each ;
export tick
test ss { 3 4 } [ sq-sum ] => { 25 } ;
test mid { 0.0 0.0 v2 2.0 4.0 v2 } [ mid ] => { 1.0 2.0 v2 } ;
test safe { -1.0 } [ safe ] => { 0.0 } ;
`;

test("a test's word calls, nested, with typed values", async () => {
  const r = await trace(SRC, { test: "ss" }) as any;
  expect(r.frames).toEqual([
    { depth: -1, word: "test:ss", in: [] },
    { depth: 0, word: "sq-sum<i32>", in: [3, 4], out: [25] },
    { depth: 1, word: "sq<i32>", in: [3], out: [9] },
    { depth: 1, word: "sq<i32>", in: [4], out: [16] },
  ]);
  expect(((await trace(SRC, { test: "mid" })) as any).frames[1]).toEqual({ depth: 0, word: "mid", in: [[0, 0], [2, 4]], out: [[1, 2]] });
  const safe = ((await trace(SRC, { test: "safe" })) as any).frames;
  expect(safe.map((f: any) => [f.word, f.out ?? (f.failed ? "failed" : null)])).toEqual([["test:safe", null], ["safe", [0]], ["checked", "failed"], ["pos?", [false]]]);
});

test("export calls: systems per entity", async () => {
  const r = await trace(SRC, { exports: ["tick"], n: 2 }) as any;
  expect(r.frames.map((f: any) => f.word)).toEqual(["tick", "tick", "drift", "drift"]);
  expect(r.frames[1].in).toEqual(["World"]);
});

test("errors: unknown test or export; and a normal build has no trace imports", async () => {
  expect(((await trace(SRC, { test: "nope" })) as any).errors[0].fix).toContain("no test nope");
  expect(((await trace(SRC, { exports: ["nope"] })) as any).errors[0].fix).toContain("no export nope");
  expect(WebAssembly.Module.imports(new WebAssembly.Module(compile(SRC).bytes!))).toEqual([]);
});
