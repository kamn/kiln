// Array benchmark: wasm size and compile time of the array-heavy programs, A* on a 16 x 16 maze (std.grid), and
// at/set in a loop on resource and local arrays of N = 8, 64, 256 (more when the build accepts it).
//   bun run scripts/bench-arrays.ts [--base /path/to/other/kiln]
// One JSON line per measurement. Times are medians.
import { readFileSync } from "node:fs";
import { load } from "../src/host";

const args = process.argv.slice(2), base = args.includes("--base") ? args[args.indexOf("--base") + 1].replace(/\/?$/, "/") : new URL("../", import.meta.url).pathname;
const { compile } = await import(base + "src/compile.ts");
const here = new URL("../", import.meta.url).pathname;
const median = (xs: number[]) => xs.sort((a, b) => a - b)[xs.length >> 1];
const out = (x: object) => console.log(JSON.stringify(x));

// ---- size and compile time ----
for (const [file, tests] of [["std/grid.kiln", true], ["examples/grid/chase.kiln", false], ["examples/collections/walker.kiln", false]] as const) {
  const src = readFileSync(here + file, "utf8"), dir = (here + file).replace(/[^/]+$/, "");
  let c: any;
  const ms = median(Array.from({ length: 9 }, () => { const t = performance.now(); c = compile(src, { dir, tests }); return performance.now() - t; }));
  if (c.errors.length) throw new Error(file + ": " + JSON.stringify(c.errors[0]));
  out({ program: file, tests, bytes: c.bytes.length, compileMs: +ms.toFixed(2) });
}

// ---- A*: 16 x 16, corner to corner through a serpentine maze (odd rows 1..13 walled but one gap, alternating ends) ----
const harness = compile(`use std.grid
device Q { start ( -- i32 ) goal ( -- i32 ) cell ( -- i32 ) }
layer Host  Q arg ;
: probe ( World -- World ) +PathGrid +Q  Q.start Q.goal 16 16 grid-path drop ;
: wall ( World -- World ) +PathGrid +Q  Q.cell true grid-set-wall ;
export probe wall
`, { dir: here });
if (harness.errors.length) throw new Error(JSON.stringify(harness.errors[0]));
{
  const sim = await load(harness.bytes), ex = sim.exports as any;
  for (let y = 1; y < 15; y += 2) for (let x = 0; x < 16; x++) if (x !== (y % 4 === 1 ? 15 : 0)) ex.wall(1, 0, 0, y * 16 + x);
  const runs = 20, ms = median(Array.from({ length: 7 }, () => { const t = performance.now(); for (let k = 0; k < runs; k++) ex.probe(1, 0, 255, 0); return (performance.now() - t) / runs; }));
  const at = harness.memory.resources["PathGrid.cells"].at / 4 + 1, v = new Int32Array(sim.memory.buffer)[at + 255];
  out({ bench: "A* 16x16 maze", msPerPath: +ms.toFixed(3), cost: v % 4 ? Math.floor(v / 2048) : -1 });
}

// ---- at/set in a loop: R.a k at ... set R.set-a (a resource field) and the same on a local array threaded through times;
// sum over the field. N > 256 only in a resource (in place), so the local variant is left out there ----
const time = (f: () => void) => median(Array.from({ length: 5 }, () => { const t = performance.now(); f(); return performance.now() - t; }));
for (const n of [8, 64, 256, 1024, 4096]) {
  const res = `resource R { a:i32[${n}] s:i32 }
: fill ( World -- World ) +R  R.a clear R.set-a  ${n} [ drop [ R.a 0 push R.set-a ] Full [ ] catch ] times ;
: res ( World -- World ) +R  100000 [ :> k  R.a  k ${n} imod  R.a  k 7 i* ${n} imod  at 1 i+  set R.set-a ] times ;
: sum-it ( World -- World ) +R  0 1000 [ drop R.a sum i+ ] times  R.set-s ;
`, loc = `: loc ( World -- World ) +R  R.a  100000 [ :> k :> a  a  k ${n} imod  a  k 7 i* ${n} imod  at 1 i+  set ] times  R.set-a ;
`;
  const r: Record<string, unknown> = { bench: "at/set", n };
  for (const [name, src] of [["res", res + "export fill res sum-it"], ["loc", res + loc + "export fill loc"]]) {
    const c = compile(src, {});
    if (c.errors.length) { r[name] = c.errors[0].error; continue; }
    const sim = await load(c.bytes), ex = sim.exports as any;
    ex.fill(1);
    r[name + "Bytes"] = c.bytes.length;
    if (name === "res") { r.resNsPerIter = +(time(() => ex.res(1)) * 1e6 / 100000).toFixed(1); r.sumNsPerElem = +(time(() => ex["sum-it"](1)) * 1e6 / 1000 / n).toFixed(2); }
    else r.localNsPerIter = +(time(() => ex.loc(1)) * 1e6 / 100000).toFixed(1);
  }
  out(r);
}
