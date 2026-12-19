// each-pair broad phase: the grid (src/grid.ts) against the N^2 loop, at 1k, 5k and 20k entities.
// Constant density (one entity per 16x16 on average, on a wrapped square field), near 8.0, a pair body that
// folds every pair into the columns. Prints one JSON line per size, and checks both give the same columns.
//   bun run scripts/bench-pairs.ts
import { compile } from "../src/compile";

const src = (side: number) => `
const MAX-ENTITIES 20000
component Pos v2
component Acc i32
device Cmd { kill ( Entity -- ) }
layer Host Cmd world ;
pairs mix ( a:Entity p:Pos x:Acc & b:Entity q:Pos -- Acc )  near 8.0 wrap ${side.toFixed(1)} ${side.toFixed(1)}  x 31 i* b i+ Acc ;
: tick ( World -- World )  [ mix ] each-pair ;
export tick`;

async function inst(n: number, side: number, gridMin: number) {
  const c = compile(src(side), { gridMin });
  if (c.errors.length) throw new Error(JSON.stringify(c.errors[0]));
  const { instance } = await WebAssembly.instantiate(c.bytes!);
  const ex = instance.exports as any, i32 = new Int32Array(ex.memory.buffer), f32 = new Float32Array(ex.memory.buffer);
  const L = c.memory!.life!, max = c.memory!.max, col = (s: string) => c.memory!.columns.indexOf(s) * max;
  let s = 12345;
  const r = () => ((s = (Math.imul(s, 48271) + 11) >>> 0) / 4294967296);
  for (let i = 0; i < n; i++) { i32[L.mask / 4 + i] = 1 | L.bits.Pos | L.bits.Acc; f32[col("Pos.x") + i] = r() * side; f32[col("Pos.y") + i] = r() * side; }
  i32[L.count / 4] = n; i32[L.live / 4] = n;
  return { tick: () => ex.tick(n), acc: () => [...i32.subarray(col("Acc"), col("Acc") + n)] };
}

const time = (f: () => void, reps: number) => {
  const ms: number[] = [];
  for (let k = 0; k < reps; k++) { const t = performance.now(); f(); ms.push(performance.now() - t); }
  return ms.sort((a, b) => a - b)[Math.floor(reps / 2)];
};

for (const n of [1000, 5000, 20000]) {
  const side = Math.sqrt(n) * 16;
  const g = await inst(n, side, 0), q = await inst(n, side, Infinity);
  g.tick(); q.tick(); // one tick each from the same world: the columns must match
  const a = g.acc(), b = q.acc(), same = a.every((v, i) => v === b[i]);
  const gridMs = time(g.tick, n > 5000 ? 5 : 15), loopMs = time(q.tick, n > 5000 ? 1 : 5);
  console.log(JSON.stringify({ entities: n, field: +side.toFixed(1), near: 8, gridMs: +gridMs.toFixed(2), loopMs: +loopMs.toFixed(2), speedup: +(loopMs / gridMs).toFixed(1), identical: same }));
}
