// Indexed array access (src/arrays.ts, the lazy values in src/compile.ts): resource fields read and written in
// place, element views, br_table indexing of values in locals, K204 faults in every storage kind, the 4096-value
// resource arrays, and what stays the same (state, snapshots, memory layout). The fixtures in test/arrays/ also run
// in lockstep against a baseline compiler in scripts/state-hashes.ts.
import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { compile } from "../src/compile";
import { runTests } from "../src/cli";
import { load, snapshot, restore, hash } from "../src/host";
import { fault, clearFault } from "../src/contracts";

const root = new URL("../", import.meta.url).pathname;
const build = (src: string, o: object = {}) => { const c = compile(src, o); if (c.errors.length) throw new Error(JSON.stringify(c.errors[0])); return c; };
// bytes of the code section: what a word's body costs, without names and the snapshot section
const codeBytes = (b: Uint8Array) => {
  let p = 8;
  const U = () => { let r = 0, s = 0, x; do { x = b[p++]; r += (x & 0x7f) * 2 ** s; s += 7; } while (x & 0x80); return r; };
  while (p < b.length) { const id = b[p++], len = U(); if (id === 10) return len; p += len; }
  return 0;
};

for (const f of ["res", "nested", "local", "comp"]) test(`test/arrays/${f}.kiln: its test blocks pass`, async () => {
  const c = build(readFileSync(`${root}test/arrays/${f}.kiln`, "utf8"), { tests: true, dir: `${root}test/arrays/` });
  const rs = await runTests(c);
  expect(rs.filter(r => r.status !== "pass")).toEqual([]);
  expect(rs.length).toBeGreaterThan(3);
});

test("a runtime index into a resource field costs the same at any capacity", () => {
  const word = (n: number) => codeBytes(build(`resource R { a:i32[${n}] }
device In { k ( -- i32 ) v ( -- i32 ) }
layer Host  In arg ;
: go ( World -- World ) +R +In  R.a In.k at drop  R.a In.k In.v set R.set-a  [ R.a In.v push R.set-a ] Full [ ] catch ;
export go`).bytes!);
  const [a, b, c] = [word(16), word(256), word(4096)];
  expect(Math.abs(b - a)).toBeLessThan(16);
  expect(Math.abs(c - a)).toBeLessThan(16);
  expect(a).toBeLessThan(400);
});

test("values in locals: at is a br_table above 8 elements, the same results as the select chain below", async () => {
  const src = (n: number) => `: get ( xs:i32[${n}] k:i32 -- i32 )  xs k at ;
: fill ( n:i32 -- i32[${n}] )  i32[${n}] n [ :> i  [ i 3 i* push ] Full [ ] catch ] times ;
${Array.from({ length: n }, (_, k) => `test at-${k} { ${n} fill ${k} } [ get ] => { ${k * 3} } ;`).join("\n")}`;
  for (const n of [8, 9, 100, 256]) {
    const c = build(src(n), { tests: true });
    expect((await runTests(c)).filter(r => r.status !== "pass")).toEqual([]);
  }
});

// one program with an out-of-range index in every storage kind; the export's k is the index
const FAULTS = `record Row { cells:i32[6] tag:i32 }
resource R { a:i32[200] s:i32[4] m:i32[8][16] rows:Row[4] big:i32[3000] }
component Inv i32[12]
device In { k ( -- i32 ) }
device Cmd { spawn-inv ( Inv -- ) }
layer Host  In arg  Cmd world ;
data tbl i32[] { 1 2 3 }
: two ( -- ) +R  [ R.a 1 push R.set-a  R.a 2 push R.set-a  R.m [ 5 ] i32[8] push R.set-m  R.rows [ 1 2 ] i32[6] 0 Row push R.set-rows ] Full [ ] catch ;
: big-local ( xs:i32[100] k:i32 -- i32 )  xs k at ;
: small-local ( xs:i32[5] k:i32 -- i32 )  xs k at ;
: rec-local ( r:Row k:i32 -- i32 )  r.cells k at ;
system peek ( inv:Inv -- Inv ) +In  inv In.k at drop  inv ;
: res-at ( World -- World ) +R +In  two  R.a In.k at drop ;
: res-set ( World -- World ) +R +In  two  R.a In.k 9 set R.set-a ;
: res-swap ( World -- World ) +R +In  two  R.a In.k swap-remove R.set-a ;
: res-big ( World -- World ) +R +In  R.big In.k 4 set R.set-big ;
: res-nested ( World -- World ) +R +In  two  R.m 0 at In.k at drop ;
: res-row ( World -- World ) +R +In  two  R.rows 0 at .cells In.k at drop ;
: loc-big ( World -- World ) +In  [ 1 2 3 ] i32[100] In.k big-local drop ;
: loc-small ( World -- World ) +In  [ 1 2 3 ] i32[5] In.k small-local drop ;
: loc-rec ( World -- World ) +In  [ 4 ] i32[6] 0 Row In.k rec-local drop ;
: table ( World -- World ) +In  tbl In.k at drop ;
: spawn ( World -- World ) +Cmd  [ 7 ] i32[12] Inv Cmd.spawn-inv ;
: comp ( World -- World ) +In  [ peek ] each ;
export res-at res-set res-swap res-big res-nested res-row loc-big loc-small loc-rec table spawn comp
`;
test("K204: the same fault record (word, op, index, len, place) in every storage kind", async () => {
  const lines = FAULTS.split("\n"), at = (word: string, op: string) => {
    const line = lines.findIndex(l => l.startsWith(`: ${word} `) || l.startsWith(`system ${word} `)) + 1, text = lines[line - 1];
    return { line, col: text.lastIndexOf(` ${op} `) + 2 };
  };
  const cases: [string, string, string, number, number][] = [ // export, word, op, k, len
    ["res-at", "res-at", "at", 2, 2], ["res-set", "res-set", "set", -1, 2], ["res-swap", "res-swap", "swap-remove", 7, 2],
    ["res-big", "res-big", "set", 0, 0], ["res-nested", "res-nested", "at", 1, 1], ["res-row", "res-row", "at", 2, 2],
    ["loc-big", "big-local", "at", 50, 3], ["loc-small", "small-local", "at", 3, 3], ["loc-rec", "rec-local", "at", 1, 1],
    ["table", "table", "at", 3, 3], ["comp", "peek", "at", 1, 1],
  ];
  for (const o of [{}, { contracts: true }, { opt: false }]) {
    const c = build(FAULTS, o);
    for (const [ex, word, op, k, len] of cases) {
      const sim = await load(c.bytes!), e = sim.exports as any;
      clearFault(e);
      if (ex === "comp") e.spawn(1);
      expect(() => e[ex](1, k), ex).toThrow();
      expect({ ex, ...fault(e, c.contracts ?? [], c.ranges) }).toEqual({ ex, error: "K204 out-of-range", word, op, index: k, len, at: at(word, op) });
    }
  }
});

test("a resource field can hold 4096 values, used in place; a copy of it is K100", async () => {
  const src = `resource R { a:i32[4096] n:i32 }
device In { k ( -- i32 ) }
layer Host  In arg ;
: fill ( World -- World ) +R  4096 [ :> i  [ R.a i 2 i* push R.set-a ] Full [ ] catch ] times ;
: churn ( World -- World ) +R +In  R.a In.k 7 set R.set-a  R.a In.k swap-remove R.set-a  R.a :> xs  xs 4094 at  xs len i+  R.a sum i+  R.a [ 8 imod 0 i= ] count i+  R.a 100 index-of i+  R.set-n ;
: wipe ( World -- World ) +R  R.a clear R.set-a ;
export fill churn wipe`;
  const c = build(src), sim = await load(c.bytes!), e = sim.exports as any, i32 = () => new Int32Array(sim.memory.buffer);
  const at = c.memory!.resources!["R.a"].at / 4, n = c.memory!.resources!["R.n"].at / 4;
  e.fill(1);
  expect(i32()[at]).toBe(4096);
  expect(i32()[at + 1 + 4095]).toBe(8190);
  e.churn(1, 10);
  // a[10] = 7, then swap-remove 10: a[10] = 8190 (the last), len 4095; then 8190 + 4095 + sum + count + index-of(100)
  const a = Array.from({ length: 4095 }, (_, k) => (k === 10 ? 8190 : 2 * k));
  expect(i32()[at]).toBe(4095);
  expect(i32()[at + 1 + 4095]).toBe(0);
  expect(i32()[n]).toBe(a[4094] + 4095 + a.reduce((x, y) => x + y, 0) + a.filter(x => x % 8 === 0).length + 50);
  e.wipe(1);
  expect(Array.from(i32().subarray(at, at + 4097)).every(x => x === 0)).toBe(true);
  // anything that copies it
  for (const bad of [": f ( xs:i32[4096] -- ) ;", ": f ( -- ) +R  R.a :> xs  1 R.set-n  xs 0 at drop ;", ": f ( -- ) +R  R.a R.a swap drop drop ;", "component C i32[4096]"]) {
    const r = compile(`resource R { a:i32[4096] n:i32 }\n${bad}`);
    expect(r.errors[0]?.error).toBe("K100 syntax");
    expect(String(r.errors[0]?.fix)).toMatch(/in place|a resource field up to 4096/);
  }
  expect(compile("resource R { a:i32[4097] }").errors[0]?.fix).toContain("up to 4096");
  expect(compile(": f ( xs:i32[257] -- ) ;").errors[0]?.fix).toContain("1 to 256");
});

test("in-place writes are state: snapshots and restore see them; indexing adds no memory (no scratch region)", async () => {
  const src = (extra: string) => `resource R { a:i32[64] }
device In { k ( -- i32 ) }
layer Host  In arg ;
: put ( World -- World ) +R +In  [ R.a In.k push R.set-a ] Full [ ] catch  R.a 0 In.k set R.set-a ;
${extra}
export put`;
  const c = build(src("")), sim = await load(c.bytes!), e = sim.exports as any;
  e.put(1, 5); e.put(1, 6);
  const s = snapshot(sim), h = hash(sim);
  e.put(1, 9);
  expect(hash(sim)).not.toBe(h);
  restore(sim, s);
  expect(hash(sim)).toBe(h);
  expect(Array.from(new Int32Array(sim.memory.buffer, c.memory!.resources!["R.a"].at, 4))).toEqual([2, 6, 6, 0]);
  // a program that indexes big local arrays has the same layout (pages, state, columns) as one that doesn't
  const d = build(src(": g ( xs:i32[200] k:i32 -- i32 )  xs k at  xs [ 3 i> ] count i+ ;\ntest g-it { i32[200] 0 } [ [ g ] call ] => { 0 } ;"));
  expect(d.memory).toEqual(c.memory);
});
