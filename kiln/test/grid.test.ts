// pairs: wrap-aware near, and the uniform-grid broad phase (src/grid.ts) against the N^2 loop.
import { test, expect } from "bun:test";
import { compile } from "../src/compile";
import { runTests } from "../src/cli";

const f = Math.fround;
// a pairs system whose outputs fold in the pair stream in order: Acc(i) = Acc(i) * 31 + j, Bcc(j) = Bcc(j) * 17 + i,
// so any missing, extra or reordered pair changes the columns
const world = (pos: string, clause: string) => `
const MAX-ENTITIES 4096
component Pos ${pos}
component Acc i32
component Bcc i32
component T { }
device Cmd { kill ( Entity -- ) }
layer Host Cmd world ;
pairs mix ( a:Entity p:Pos x:Acc & b:Entity q:Pos y:Bcc -- Acc & Bcc )  ${clause}
  x 31 i* b i+ Acc  y 17 i* a i+ Bcc ;
: tick ( World -- World )  [ mix ] each-pair ;
export tick`;

type W = { pos: string; near: number; wrap?: number[]; where?: boolean };
const src = (w: W) => world(w.pos, `near ${w.near.toFixed(1)}${w.wrap ? " wrap " + w.wrap.map(x => x.toFixed(1)).join(" ") : ""}${w.where ? "  where without T second with T" : ""}`);

// one random world: some dead slots, some entities missing Bcc or holding T; positions mostly in the field
function randomWorld(n: number, dims: number, size: number[], seed: number) {
  let s = seed;
  const r = () => ((s = (Math.imul(s, 48271) + 11) >>> 0) / 4294967296);
  return Array.from({ length: n }, () => ({
    alive: r() < 0.9, bcc: r() < 0.85, t: r() < 0.5,
    p: Array.from({ length: dims }, (_, k) => f(r() < 0.05 ? (r() * 3 - 1) * size[k] : r() * size[k])), // a few outside [0, size)
  }));
}

async function run(source: string, gridMin: number, ents: ReturnType<typeof randomWorld>) {
  const c = compile(source, { gridMin });
  expect(c.errors).toEqual([]);
  const { instance } = await WebAssembly.instantiate(c.bytes!);
  const ex = instance.exports as any, i32 = new Int32Array(ex.memory.buffer), f32 = new Float32Array(ex.memory.buffer);
  const L = c.memory!.life!, max = c.memory!.max, col = (n: string) => c.memory!.columns.indexOf(n) * max;
  ents.forEach((e, i) => {
    i32[L.mask / 4 + i] = e.alive ? 1 | L.bits.Pos | L.bits.Acc | (e.bcc ? L.bits.Bcc : 0) | (e.t ? L.bits.T : 0) : 0;
    e.p.forEach((v, k) => { f32[col(e.p.length === 1 ? "Pos" : "Pos." + "xyz"[k]) + i] = v; });
  });
  i32[L.count / 4] = ents.length;
  i32[L.live / 4] = ents.filter(e => e.alive).length;
  ex.tick(ents.length);
  return { acc: [...i32.subarray(col("Acc"), col("Acc") + ents.length)], bcc: [...i32.subarray(col("Bcc"), col("Bcc") + ents.length)] };
}

// the N^2 loop in JS, with the same f32 operations
function reference(w: W, ents: ReturnType<typeof randomWorld>) {
  const n = ents.length, acc = new Array(n).fill(0), bcc = new Array(n).fill(0), R2 = f(w.near * w.near);
  const inA = (e: (typeof ents)[0]) => e.alive && (!w.where || !e.t), inB = (e: (typeof ents)[0]) => e.alive && e.bcc && (!w.where || e.t);
  let pairs = 0;
  for (let i = 0; i < n; i++) if (inA(ents[i])) for (let j = 0; j < n; j++) {
    if (i === j || !inB(ents[j])) continue;
    let d2 = 0;
    ents[i].p.forEach((a, k) => {
      let d = f(a - ents[j].p[k]);
      if (w.wrap) { const W = f(w.wrap[k]); let t = Math.abs(d); t = f(t - f(Math.floor(f(t / W)) * W)); d = Math.min(t, f(W - t)); }
      d2 = k ? f(d2 + f(d * d)) : f(d * d);
    });
    if (d2 > R2) continue;
    acc[i] = (Math.imul(acc[i], 31) + j) | 0;
    bcc[j] = (Math.imul(bcc[j], 17) + i) | 0;
    pairs++;
  }
  return { acc, bcc, pairs };
}

const CASES: (W & { size: number[] })[] = [
  { pos: "v2", near: 10, size: [200, 100] },
  { pos: "v2", near: 10, wrap: [200, 100], size: [200, 100] },
  { pos: "v2", near: 7.5, wrap: [320, 180], size: [320, 180], where: true },
  { pos: "v2", near: 40, wrap: [100, 70], size: [100, 70] },   // 2 x 1 cells: neighbour buckets repeat
  { pos: "v3", near: 12, size: [120, 120, 60] },               // 27 neighbour cells
  { pos: "f32", near: 3, wrap: [500], size: [500] },
];

test("grid and N^2 visit the same pairs in the same order, on random worlds (and both match a JS N^2)", async () => {
  let total = 0;
  for (const [k, w] of CASES.entries()) for (const n of [1, 2, 70, 400, 1500]) {
    const ents = randomWorld(n, w.size.length, w.size, 1000 * k + n);
    const want = reference(w, ents);
    const grid = await run(src(w), 0, ents), loop = await run(src(w), Infinity, ents), auto = await run(src(w), 256, ents);
    expect(grid).toEqual(loop);
    expect(auto).toEqual(loop);
    expect(loop).toEqual({ acc: want.acc, bcc: want.bcc });
    total += want.pairs;
  }
  expect(total).toBeGreaterThan(50000);
}, 60000);

test("the grid only runs when it can't change the result: not when Pos is written, or with +World", () => {
  const big = (c: ReturnType<typeof compile>) => c.bytes!.length;
  const plain = `component Pos v2  component H i32  device Cmd { k ( Entity -- ) }  layer Host Cmd world ;`;
  const reads = compile(plain + ` pairs p ( a:Pos h:H & b:Pos -- H ) near 4.0  h 1 i+ H ;  : t ( World -- World ) [ p ] each-pair ;  export t`);
  const writes = compile(plain + ` pairs p ( a:Pos h:H & b:Pos -- Pos ) near 4.0  a ;  : t ( World -- World ) [ p ] each-pair ;  export t`);
  const off = compile(plain + ` pairs p ( a:Pos h:H & b:Pos -- H ) near 4.0  h 1 i+ H ;  : t ( World -- World ) [ p ] each-pair ;  export t`, { gridMin: Infinity });
  expect([reads.errors, writes.errors, off.errors]).toEqual([[], [], []]);
  expect(big(reads)).toBeGreaterThan(big(off) + 300);  // grid code emitted
  expect(big(writes)).toBeLessThan(big(reads) - 300);  // Pos is an output: N^2 only
  // a program whose pairs can't use the grid keeps its memory layout (no scratch region)
  expect(writes.memory!.draw).toBe(off.memory!.draw);
  expect(reads.memory!.draw).toBeGreaterThan(off.memory!.draw);
});

test("wrap: syntax, errors, and the Kiln-level torus distance", async () => {
  const e = (s: string) => compile(s).errors[0];
  expect(e(`component Pos v2  pairs p ( a:Pos & b:Pos -- ) wrap 10.0 10.0 ;`)).toMatchObject({ error: "K100 syntax", at: { token: "wrap" } });
  expect(e(`component Pos v2  pairs p ( a:Pos & b:Pos -- ) near 4.0 wrap ;`)).toMatchObject({ error: "K100 syntax" });
  expect(e(`component Pos v2  pairs p ( a:Pos & b:Pos -- ) near 4.0 wrap 10.0 ;  : t ( World -- World ) [ p ] each-pair ;`))
    .toMatchObject({ error: "K101 stack-mismatch", fix: expect.stringContaining("one field size per Pos axis") });
  // across the right edge: (1, 50) and (319, 50) are 2 apart on a 320-wide torus, 318 apart on the plane
  const near = async (wrap: string) => {
    const c = compile(`component Pos v2  component N i32
pairs count ( n:N p:Pos & q:Pos -- N )  near 4.0 ${wrap}  n 1 i+ N ;
: tick ( World -- World )  [ count ] each-pair ;  export tick`);
    expect(c.errors).toEqual([]);
    const { instance } = await WebAssembly.instantiate(c.bytes!);
    const ex = instance.exports as any, f32 = new Float32Array(ex.memory.buffer), i32 = new Int32Array(ex.memory.buffer), max = c.memory!.max;
    [[1, 50], [319, 50], [160, 178], [160, 2]].forEach(([x, y], i) => { f32[i] = x; f32[max + i] = y; }); // columns Pos.x, Pos.y, N
    ex.tick(4);
    return [...i32.subarray(2 * max, 2 * max + 4)];
  };
  expect(await near("")).toEqual([0, 0, 0, 0]);
  expect(await near("wrap 320.0 180.0")).toEqual([1, 1, 1, 1]);
});
