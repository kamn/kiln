// The snapshot format: copy a Kiln module's state out of wasm memory and back in, and hash it.
// Browser-safe (no node imports, no compiler), so the dev page bundles it with src/migrate.ts;
// src/host.ts re-exports it with load() and save().
//
// Snapshot bytes (little-endian):
//   0  u32 magic "KSNP"    4  u32 format (1)    8  u32 layout hash    12  u32 payload bytes
//   16 payload: state block (n first, then scene, handler state), UI frame + last tick's boxes, lifecycle, pending events, then each
//      column's entries 0..n in declaration order.
//   then, for a program linked to Box3D (src/physics.ts encodeWorld): Box3D's world, the range [kiln_base,
//      heap top) of the shared memory less its dead stack, as its nonzero 256-byte blocks and a bitmap of them
//      (Box3D zeroes what it frees, so those are the blocks in use).
// The layout hash covers column names, state slot names and the UI table size, not addresses or capacity:
// a snapshot restores into any build with the same layout (even one built with a different MAX-ENTITIES,
// as long as n fits), and fails loudly otherwise. Errors are thrown as one-line JSON in Error.message.
import { FORMAT, type SnapLayout } from "./snap";
import { encodeWorld, decodeWorld, physicsRanges, worldBytes, type Physics } from "./physics"; // browser-safe, no imports

// all a snapshot needs from an instance
// physics: a program linked to Box3D (extern handler for Physics); its whole world follows the Kiln state
export type State = { memory: WebAssembly.Memory; layout: SnapLayout; physics?: Physics };

export const MAGIC = 0x504e534b; // "KSNP"
export const fail = (code: string, fix: string, extra: object = {}): never => { throw new Error(JSON.stringify({ error: code, ...extra, fix })); };

const count = (sim: State) => new DataView(sim.memory.buffer).getUint32(sim.layout.state.at, true);

// the state, as views into memory, in snapshot order; world: how Box3D's world goes in (raw views to hash)
function ranges(sim: State, n = count(sim), world: "encode" | "raw" | "none" = "encode") {
  const { state, ui, life, events, max, columns } = sim.layout, buf = sim.memory.buffer;
  const rs = [new Uint8Array(buf, state.at, state.bytes)];
  if (ui) rs.push(new Uint8Array(buf, ui[0], ui[1] - ui[0]));
  if (life) rs.push(new Uint8Array(buf, life[0], life[1] - life[0]));   // lifecycle: header, masks, free list
  if (events) rs.push(new Uint8Array(buf, events.range[0], events.range[1] - events.range[0])); // pending events (src/events.ts)
  columns.forEach((_, k) => rs.push(new Uint8Array(buf, k * max * 4, n * 4)));
  if (sim.physics && world === "encode") rs.push(...encodeWorld(sim.physics));
  if (sim.physics && world === "raw") rs.push(...physicsRanges(sim.physics));
  return rs;
}

// header + payload, for a layout hash
export function frame(hash: number, payload: number) {
  const out = new Uint8Array(16 + payload), h = new DataView(out.buffer);
  h.setUint32(0, MAGIC, true); h.setUint32(4, FORMAT, true); h.setUint32(8, hash, true); h.setUint32(12, payload, true);
  return out;
}

export function snapshot(sim: State): Uint8Array {
  const rs = ranges(sim), out = frame(sim.layout.hash, rs.reduce((s, r) => s + r.length, 0));
  let at = 16;
  for (const r of rs) { out.set(r, at); at += r.length; }
  return out;
}

export function restore(sim: State, bytes: Uint8Array): void {
  const h = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), L = sim.layout;
  if (bytes.length < 16 + L.state.bytes || h.getUint32(0, true) !== MAGIC) fail("K203 snapshot-mismatch", "pass bytes from snapshot() or a string from save()", { found: "not a Kiln snapshot" });
  if (h.getUint32(4, true) !== FORMAT) fail("K203 snapshot-mismatch", "re-save with this host version", { expected: { format: FORMAT }, found: { format: h.getUint32(4, true) } });
  if (h.getUint32(8, true) !== L.hash)
    fail("K203 snapshot-mismatch", "this snapshot is from a build with different components, handler state, scenes or UI; restore it into that build, or migrate it (src/migrate.ts)", { expected: { layout: L.hash }, found: { layout: h.getUint32(8, true) } });
  const n = h.getUint32(16, true), uiBytes = (L.ui ? L.ui[1] - L.ui[0] : 0) + (L.life ? L.life[1] - L.life[0] : 0) + (L.events ? L.events.range[1] - L.events.range[0] : 0);
  if (n > L.max) fail("K203 snapshot-mismatch", `build with const MAX-ENTITIES ${n} or more`, { message: `snapshot holds ${n} entities, this build holds ${L.max}` });
  const kiln = L.state.bytes + uiBytes + L.columns.length * n * 4;
  const world = sim.physics && bytes.length >= 24 + kiln ? worldBytes(h, 16 + kiln) : 0; // Box3D's world follows
  if (h.getUint32(12, true) !== bytes.length - 16 || bytes.length - 16 !== kiln + world || (sim.physics && !world))
    fail("K203 snapshot-mismatch", "the snapshot is truncated or corrupt; take a new one", { expected: kiln + (sim.physics ? " + Box3D world" : ""), found: bytes.length - 16 });
  const was = count(sim);
  let at = 16;
  for (const r of ranges(sim, n, "none")) { r.set(bytes.subarray(at, at + r.length)); at += r.length; }
  if (sim.physics) decodeWorld(sim.physics, bytes.subarray(at, at + world));
  // entities n..was are no longer live: zero them, so a restored world equals one that never had them
  if (was > n) L.columns.forEach((_, k) => new Uint8Array(sim.memory.buffer, (k * L.max + n) * 4, (was - n) * 4).fill(0));
}

// FNV-1a over the state's u32 words, in snapshot order: equal hashes mean equal snapshots
export function hash(sim: State): number {
  let x = 0x811c9dc5;
  for (const r of ranges(sim, count(sim), "raw")) {
    const w = new Uint32Array(r.buffer, r.byteOffset, r.length / 4);
    for (let i = 0; i < w.length; i++) { x ^= w[i]; x = Math.imul(x, 0x01000193); }
  }
  return x >>> 0;
}
