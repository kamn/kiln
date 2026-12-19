// std.sort / std.array / shuffle, and the generic array type T[*] they are written with (src/generics.ts).
// Random cases are generated from a fixed seed, so every run checks the same programs.
import { test, expect } from "bun:test";
import { compile } from "../src/compile";
import { runTests } from "../src/cli";

const root = new URL("../", import.meta.url).pathname;
let seed = 0x2545f491;
const rnd = (n: number) => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) % n; };
const run = async (src: string) => {
  const c = compile(src, { tests: true, dir: root });
  expect(c.errors).toEqual([]);
  const r = await runTests(c);
  expect(r.filter(x => x.status !== "pass")).toEqual([]);
  return r.length;
};

test("sort-by is stable and sort-by-desc keeps ties in input order, against JS's stable sort", async () => {
  const rows = (a: [number, number][]) => a.map(([id, s]) => `${id} ${s} Row`).join("  ");
  let src = "use std.sort\nrecord Row { id:i32 score:i32 }\n";
  for (let t = 0; t < 60; t++) {
    const n = rnd(17), a = Array.from({ length: n }, (_, i): [number, number] => [i, rnd(5) - 2]); // many equal keys
    const up = [...a].sort((x, y) => x[1] - y[1]), down = [...a].sort((x, y) => y[1] - x[1]);
    src += `test up${t} { [ ${rows(a)} ] Row[16] } [ [ .score ] sort-by ] => { [ ${rows(up)} ] Row[16] } ;\n`;
    src += `test down${t} { [ ${rows(a)} ] Row[16] } [ [ .score ] sort-by-desc ] => { [ ${rows(down)} ] Row[16] } ;\n`;
    const k = rnd(5);
    src += `test top${t} { [ ${rows(a)} ] Row[16] } [ [ .score ] ${k} top-k-by ] => { [ ${rows(down.slice(0, k))} ] Row[16] } ;\n`;
  }
  expect(await run(src)).toBe(180);
});

test("binary search and insert-sorted-by agree with a linear scan", async () => {
  let src = "use std.sort\n";
  for (let t = 0; t < 40; t++) {
    const a = Array.from({ length: rnd(12) }, () => rnd(10)).sort((x, y) => x - y), x = rnd(12);
    const lb = a.findIndex(v => v >= x), ub = a.findIndex(v => v > x), at = (i: number) => i < 0 ? a.length : i;
    const ins = [...a.slice(0, at(ub)), x, ...a.slice(at(ub))];
    src += `test s${t} { [ ${a.join(" ")} ] i32[16] } [ :> xs  xs ${x} lower-bound  xs [ ] ${x} upper-bound-by  xs ${x} bsearch ] => { ${at(lb)} ${at(ub)} ${a.includes(x) ? at(lb) : -1} } ;\n`;
    src += `test i${t} { [ ${a.join(" ")} ] i32[16] } [ [ [ ] ${x} insert-sorted-by ] Full [ ] catch ] => { [ ${ins.join(" ")} ] i32[16] } ;\n`;
  }
  expect(await run(src)).toBe(80);
});

test("the map iterates in insertion order, like a JS Map, through puts, overwrites and removes", async () => {
  let src = "use std.array\n";
  for (let t = 0; t < 30; t++) {
    const js = new Map<number, number>(), ops: string[] = [];
    for (let k = 0; k < 14; k++) {
      const key = rnd(9), v = rnd(100);
      if (rnd(4) === 0) { js.delete(key); ops.push(`${key} map-remove`); }
      else if (js.has(key) || js.size < 8) { js.set(key, v); ops.push(`[ ${key} ${v} map-put ] Full [ ] catch`); }
    }
    src += `test m${t} { i32[8] i32[8] } [ ${ops.join("  ")} ] => { [ ${[...js.keys()].join(" ")} ] i32[8]  [ ${[...js.values()].join(" ")} ] i32[8] } ;\n`;
  }
  expect(await run(src)).toBe(30);
});

test("T[*] binds element and capacity; component aliases and data tables bind too", async () => {
  expect(await run(`
component Bag i32[4]
data primes i32[] { 2 3 5 7 }
: first-of ( xs:T[*] -- T ) T:any  xs 0 at ;
: count-of ( xs:T[*] -- i32 ) T:any  xs len ;
test bag { [ 9 8 ] i32[4] Bag } [ first-of ] => { 9 } ;
test table { primes } [ count-of ] => { 4 } ;`)).toBe(2);
  expect(await run(`use std.sort
data depth f32[] { 1.0 2.0 2.0 5.0 }
test search { depth 2.0 } [ bsearch ] => { 1 } ;
test deepest { depth } [ [ ] max-by ] => { 3 } ;`)).toBe(2);
  const mix = compile(`use std.array\n: bad ( -- i32[4] f32[8] ) i32[4] f32[8] 1 1.0 [ map-put ] Full [ ] catch ;`, { dir: root });
  expect(mix.errors[0]).toMatchObject({ error: "K125 type-constraint" });
  expect(mix.errors[0].fix).toContain("same capacity");
  const notArr = compile(`: f ( xs:T[*] -- i32 ) T:any  xs len ;  : g ( -- i32 ) 5 f ;`);
  expect(notArr.errors[0]).toMatchObject({ error: "K125 type-constraint" });
});

test("std modules' own tests pass", async () => {
  for (const m of ["array", "sort", "text", "random"]) {
    const c = compile(await Bun.file(`${root}std/${m}.kiln`).text(), { tests: true, dir: root + "std/" });
    expect(c.errors).toEqual([]);
    expect((await runTests(c)).filter(r => r.status !== "pass")).toEqual([]);
  }
});
