// State hashes, all FNV-1a over u32 words. hash() (src/snapshot.ts) covers a whole snapshot; the others
// are the narrower hashes the pages and tools have always shown, kept so their numbers stay comparable:
//   columnsHash   the first `ncols` columns, entries 0..n (cubes: 8 columns; physics, MCP, grade: all)
//   lifeHash      the resources (src/resources.ts), the lifecycle header, presence masks, free list and every
//                 column's used slots (asteroids)
//   bytesHash     any byte range, e.g. Box3D's world
export { hash } from "../src/snapshot";

const OFFSET = 0x811c9dc5, PRIME = 0x01000193;

export function columnsHash(u32: Uint32Array, max: number, ncols: number, n: number) {
  let h = OFFSET;
  for (let k = 0; k < ncols; k++) { const b = k * max; for (let i = 0; i < n; i++) { h ^= u32[b + i]; h = Math.imul(h, PRIME); } }
  return h >>> 0;
}

export type LifeLayout = { at: number; count: number; free: number; mask: number; freeList: number };
export function lifeHash(u32: Uint32Array, life: LifeLayout, ncols: number, max: number, resources: Record<string, { at: number }> = {}) {
  let h = OFFSET;
  const mix = (v: number) => { h ^= v; h = Math.imul(h, PRIME); };
  for (const k in resources) mix(u32[resources[k].at / 4]);
  const count = u32[life.count / 4], free = u32[life.free / 4];
  for (let k = 0; k < 4; k++) mix(u32[life.at / 4 + k]);
  for (let i = 0; i < count; i++) mix(u32[life.mask / 4 + i]);
  for (let i = 0; i < free; i++) mix(u32[life.freeList / 4 + i]);
  for (let k = 0; k < ncols; k++) { const b = k * max; for (let i = 0; i < count; i++) mix(u32[b + i]); }
  return h >>> 0;
}

export function bytesHash(u8: Uint8Array) {
  const w = new Uint32Array(u8.buffer, u8.byteOffset, u8.length >> 2);
  let h = OFFSET;
  for (let i = 0; i < w.length; i++) { h ^= w[i]; h = Math.imul(h, PRIME); }
  return h >>> 0;
}

export const hex = (h: number) => h.toString(16).padStart(8, "0");
