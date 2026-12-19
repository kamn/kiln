// Uniform-grid broad phase for `pairs p ... near R [wrap W H]` (src/life.ts decides when it applies).
//
// It must visit exactly the pairs of the N^2 loop, in the same order, so hashes don't depend on which
// one ran. The N^2 loop visits, for each i of group A in ascending slot order, each j of group B in
// ascending slot order with i != j and near(i, j). The grid keeps that order:
//   build   every B slot (filtered by its mask, which can't change during each-pair) goes into the bucket
//           of its cell; a counting sort over slots in descending order leaves each bucket's list ascending.
//   visit   for each A slot i ascending, the distinct buckets of the 3^D cells around i's cell are merged
//           (k-way, smallest slot first), so j comes out ascending; then the same i != j and near test.
// Pos is read when the grid is built, so life.ts only uses the grid when neither group writes Pos and the
// word can't reach other entities (+World). Masks are fixed for the whole call (commands are deferred).
//
// Cells are 1.01 R wide (the margin keeps f32 rounding from putting two points within R two cells
// apart). Cell coordinates are hashed into a power-of-two bucket count, the next one >= the used slots,
// so any position works without a bounding box; a collision only adds candidates. With wrap, an axis has
// floor(W / 1.01 R) cells (at least 1) and neighbour coordinates wrap around.
//
// Memory: a scratch region after the lifecycle region, sized from MAX-ENTITIES (not in snapshots):
//   CNT (nb+1) i32 bucket counts, then bucket starts; BK max i32 bucket per slot (-1: not in B);
//   IDS max i32 slots (byte offsets) by bucket; NBB/CUR/END 27 i32 each, the merge's buckets and cursors; NBN.
import { op, type Slot } from "./wasm";

export const GRID_MIN = 256; // used slots below this run the N^2 loop (measured break-even: scripts/bench-pairs.ts)
const MULS = [0x9e3779b1 | 0, 0x85ebca77 | 0, 0xc2b2ae3d | 0];
const I: Slot = "i32", F: Slot = "f32";

export function gridRegion(at: number, max: number) {
  let nb = 1;
  while (nb < max) nb *= 2;
  const CNT = at, BK = CNT + (nb + 1) * 4, IDS = BK + max * 4, NBB = IDS + max * 4, CUR = NBB + 27 * 4, END = CUR + 27 * 4, NBN = END + 27 * 4;
  const g = (l: number) => op.get(l), x4 = [0x41, 2, 0x74]; // i32.const 2, i32.shl
  return {
    CNT, BK, IDS, NBB, CUR, END, NBN, end: NBN + 4,
    // add(b): append bucket b to the merge list unless it is already there. Locals: 0 b, 1 u, 2 n
    add: (): number[] => [
      ...op.i32(0), ...op.load(I, NBN), ...op.set(2),
      ...op.i32(0), ...op.set(1),
      0x02, 0x40, 0x03, 0x40,
        ...g(1), ...g(2), 0x46, 0x0d, 1,
        ...g(1), ...x4, ...op.load(I, NBB), ...g(0), 0x46, 0x04, 0x40, 0x0f, 0x0b,
        ...g(1), 0x41, 1, 0x6a, ...op.set(1), 0x0c, 0,
      0x0b, 0x0b,
      ...g(2), ...x4, ...g(0), ...op.store(I, NBB),
      ...g(2), ...x4, ...g(0), ...x4, ...op.load(I, CNT), ...op.store(I, CUR),
      ...g(2), ...x4, ...g(0), ...x4, ...op.load(I, CNT + 4), ...op.store(I, END),
      ...op.i32(0), ...g(2), 0x41, 1, 0x6a, ...op.store(I, NBN),
    ],
  };
}

type Opts = {
  grid: ReturnType<typeof gridRegion>; add: number; // the add(b) function index
  i: number; j: number; end: number;               // locals: slot byte offsets, and count * 4
  local: () => number; emit: (...bs: number[][]) => void;
  filterA: number[]; filterB: number[]; near: number[]; // i32 bools, as in the N^2 loop (near ends with and)
  posCols: number[]; size: number; wrap?: number[];  // Pos column byte offsets, cell size, field size per axis
  body: () => void;                                  // loads, call, stores: runs at depth 6 inside this code
};

export function gridPairs(o: Opts) {
  const { grid: G, i, j, end, emit } = o, g = op.get, set = op.set, x4 = [0x41, 2, 0x74];
  const msk = o.local(), b = o.local(), u = o.local(), v = o.local(), best = o.local(), bu = o.local();
  const D = o.posCols.length, cx = o.posCols.map(() => o.local());
  const cols = o.wrap?.map(W => Math.max(1, Math.floor(W / o.size)));
  const cw = o.wrap?.map((W, s) => Math.fround(W / cols![s]));
  // cell coordinate of the slot at byte offset local l, axis s
  const coord = (l: number, s: number) => [...g(l), ...op.load(F, o.posCols[s]), ...op.f32(cw ? cw[s] : o.size), 0x95, 0x8e, 0xfc, 0x00,
    ...(cols ? [...op.i32(cols[s]), 0x6f, ...op.i32(cols[s]), 0x6a, ...op.i32(cols[s]), 0x6f] : [])];
  const hash = (cs: number[][]) => [...cs.flatMap((c, s) => [...c, ...op.i32(MULS[s]), 0x6c, ...(s ? [0x73] : [])]),
    0x22, ...op.get(v).slice(1), ...g(v), 0x41, 15, 0x76, 0x73, ...g(msk), 0x71];

  // bucket count: the next power of two >= count (1 << (32 - clz(count - 1)); count 0 or 1 gives 1)
  emit(op.i32(1), op.i32(32), g(end), [0x41, 2, 0x76, 0x41, 1, 0x6b, 0x67, 0x6b, 0x74, 0x41, 1, 0x6b], set(msk));
  emit(op.i32(G.CNT), op.i32(0), g(msk), [0x41, 2, 0x6a], x4, [0xfc, 11, 0]);
  // build: count B slots per bucket
  emit(op.i32(0), set(j), [0x02, 0x40, 0x03, 0x40], g(j), g(end), [0x4f, 0x0d, 1],
    o.filterB, [0x04, 0x40],
      g(j), hash(o.posCols.map((_, s) => coord(j, s))), [0x22, ...op.get(b).slice(1)], op.store(I, G.BK),
      g(b), x4, [0x22, ...op.get(v).slice(1)], g(v), op.load(I, G.CNT), [0x41, 1, 0x6a], op.store(I, G.CNT),
    [0x05], g(j), op.i32(-1), op.store(I, G.BK), [0x0b],
    g(j), op.i32(4), [0x6a], set(j), [0x0c, 0, 0x0b, 0x0b]);
  // inclusive prefix sums: CNT[b] = end of bucket b; then CNT[nb] = the total
  emit(op.i32(4), set(b), [0x02, 0x40, 0x03, 0x40], g(b), g(msk), x4, [0x4b, 0x0d, 1],
    g(b), g(b), op.load(I, G.CNT), g(b), op.load(I, G.CNT - 4), [0x6a], op.store(I, G.CNT),
    g(b), op.i32(4), [0x6a], set(b), [0x0c, 0, 0x0b, 0x0b],
    g(b), g(b), op.load(I, G.CNT - 4), op.store(I, G.CNT));
  // place slots from the last down: each bucket's list ends up ascending, and CNT[b] its start
  emit(g(end), set(j), [0x02, 0x40, 0x03, 0x40], g(j), [0x45, 0x0d, 1],
    g(j), op.i32(4), [0x6b], set(j),
    g(j), op.load(I, G.BK), [0x22, ...op.get(b).slice(1)], op.i32(0), [0x4e, 0x04, 0x40],
      g(b), x4, [0x22, ...op.get(v).slice(1)], g(v), op.load(I, G.CNT), [0x41, 1, 0x6b], [0x22, ...op.get(u).slice(1)], op.store(I, G.CNT),
      g(u), x4, g(j), op.store(I, G.IDS),
    [0x0b, 0x0c, 0, 0x0b, 0x0b]);
  // visit: i ascending over A; the 3^D neighbour buckets, merged by slot
  emit(op.i32(0), set(i), [0x02, 0x40, 0x03, 0x40], g(i), g(end), [0x4f, 0x0d, 1],   // depth 2
    o.filterA, [0x04, 0x40],                                                          // 3
    op.i32(0), op.i32(0), op.store(I, G.NBN),
    ...cx.map((l, s) => [...coord(i, s), ...set(l)]));
  for (let k = 0; k < 3 ** D; k++) {
    const off = cx.map((_, s) => Math.floor(k / 3 ** s) % 3 - 1);
    emit(hash(cx.map((l, s) => cols ? [...g(l), ...op.i32(off[s] + cols[s]), 0x6a, ...op.i32(cols[s]), 0x6f] : [...g(l), ...op.i32(off[s]), 0x6a])), op.call(o.add));
  }
  emit([0x02, 0x40, 0x03, 0x40],                                                     // 5
    op.i32(-1), set(bu), op.i32(0x7fffffff), set(best), op.i32(0), set(u),
    [0x02, 0x40, 0x03, 0x40], g(u), op.i32(0), op.load(I, G.NBN), [0x4e, 0x0d, 1],
      g(u), x4, [0x22, ...op.get(v).slice(1)], op.load(I, G.CUR), g(v), op.load(I, G.END), [0x48, 0x04, 0x40],
        g(v), op.load(I, G.CUR), x4, op.load(I, G.IDS), [0x22, ...op.get(b).slice(1)], g(best), [0x48, 0x04, 0x40],
          g(b), set(best), g(u), set(bu),
        [0x0b],
      [0x0b],
      g(u), [0x41, 1, 0x6a], set(u), [0x0c, 0, 0x0b, 0x0b],
    g(bu), op.i32(0), [0x48, 0x0d, 1],
    g(bu), x4, [0x22, ...op.get(v).slice(1)], g(v), op.load(I, G.CUR), [0x41, 1, 0x6a], op.store(I, G.CUR),
    g(best), set(j),
    g(i), g(j), [0x47], o.near, [0x04, 0x40]);                                      // 6
  o.body();
  emit([0x0b, 0x0c, 0, 0x0b, 0x0b],   // end if near; next candidate
    [0x0b],                           // end if filterA
    g(i), op.i32(4), [0x6a], set(i), [0x0c, 0, 0x0b, 0x0b]);
}
