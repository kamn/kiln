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
// The layout hash covers names, types, scenes, presence bits, queues and UI size. Without a lifecycle,
// snapshots can move across capacities when n fits. Errors are one-line JSON in Error.message.
import { FORMAT, type SnapLayout } from "./snap";
import { encodeWorld, decodeWorld, physicsRanges, worldBytes, type Physics } from "./physics"; // browser-safe, no imports

// all a snapshot needs from an instance
// physics: a program linked to Box3D (extern handler for Physics); its whole world follows the Kiln state
export type State = { memory: WebAssembly.Memory; layout: SnapLayout; physics?: Physics };

export const MAGIC = 0x504e534b; // "KSNP"
export class SnapshotError extends Error {
  constructor(readonly issue: { error: string; fix: string }) { super(JSON.stringify(issue)); }
}
export const fail = (code: string, fix: string, extra: object = {}): never => { throw new SnapshotError({ error: code, ...extra, fix }); };

const count = (sim: State) => new DataView(sim.memory.buffer).getUint32(sim.layout.state.at, true);

// the state, as views into memory, in snapshot order; world: how Box3D's world goes in (raw views to hash)
function ranges(sim: State, n = count(sim), world: "encode" | "raw" | "none" = "encode") {
  const { state, ui, life, events, max, columns } = sim.layout, buf = sim.memory.buffer;
  const rs: Uint8Array[] = [new Uint8Array(buf, state.at, state.bytes)];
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

// Byte count before the optional external world. Use the source capacity and n
// here, even when the destination of a migration has a smaller entity pool.
export function payloadBytes(L: SnapLayout, n: number) {
  const size = (range?: [number, number]) => range ? range[1] - range[0] : 0;
  return L.state.bytes + size(L.ui) + size(L.life) + size(L.events?.range) + L.columns.length * n * 4;
}

// Validate before either restore or migration touches the destination. A short
// Uint8Array.subarray silently yields fewer bytes, which would zero-fill a save.
export function checkSnapshot(bytes: Uint8Array, L: SnapLayout, withWorld = !!L.physics) {
  const h = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 16 + L.state.bytes || h.getUint32(0, true) !== MAGIC) fail("K203 snapshot-mismatch", "pass bytes from snapshot() or a string from save()", { found: "not a Kiln snapshot" });
  if (h.getUint32(4, true) !== FORMAT) fail("K203 snapshot-mismatch", "re-save with this host version", { expected: { format: FORMAT }, found: { format: h.getUint32(4, true) } });
  if (h.getUint32(8, true) !== L.hash)
    fail("K203 snapshot-mismatch", "this snapshot is from a build with different components, handler state, scenes or UI; restore it into that build, or migrate it (src/migrate.ts)", { expected: { layout: L.hash }, found: { layout: h.getUint32(8, true) } });
  const n = h.getUint32(16, true);
  if (n > L.max) fail("K203 snapshot-mismatch", `build with const MAX-ENTITIES ${n} or more`, { message: `snapshot holds ${n} entities, this build holds ${L.max}` });
  const kiln = payloadBytes(L, n);
  const world = withWorld && bytes.length >= 24 + kiln ? worldBytes(h, 16 + kiln) : 0;
  if (h.getUint32(12, true) !== bytes.length - 16 || bytes.length - 16 !== kiln + world || (withWorld && !world))
    fail("K203 snapshot-mismatch", "the snapshot is truncated or corrupt; take a new one", { expected: kiln + (withWorld ? " + Box3D world" : ""), found: bytes.length - 16 });
  // Lengths and tags control indexing. Check their declared limits wherever
  // they occur, including inside a pending event or a column of arrays.
  let at = 16 + L.state.bytes + (L.ui ? L.ui[1] - L.ui[0] : 0);
  const seq = at + 16 + 8 * L.max;
  const sequence = L.generations ? h.getBigUint64(seq, true) : 0n;
  function bounded(name: string, type: string, offset: number, rows = 1, stride = 4) {
    if (type === "ref:id") {
      // Columns are stored one column at a time, event and resource
      // records one row at a time. Stale references are valid saved values.
      const step = stride === 4 && rows > 1 ? rows * 4 : 4;
      for (let i = 0; i < rows; i++) {
        const pos = offset + i * stride;
        const generation = BigInt(h.getUint32(pos + step, true)) | (BigInt(h.getUint32(pos + 2 * step, true)) << 32n);
        if (generation > sequence || (!generation && h.getUint32(pos, true)))
          fail("K203 snapshot-mismatch", `invalid entity reference ${name} in snapshot`);
      }
      return;
    }
    const max = type === "bool" ? 1 : type.startsWith("len:") ? Number(type.slice(4))
      : type.startsWith("enum:") ? type.split("|").length - 1 : undefined;
    if (max === undefined) return;
    for (let i = 0; i < rows; i++) if (h.getUint32(offset + i * stride, true) > max)
      fail("K203 snapshot-mismatch", `invalid ${name} in snapshot`, { type, row: i });
  }
  L.state.types?.forEach((type, i) => bounded(L.state.slots[i], type, 16 + i * 4));
  if (L.scenes) L.state.slots.forEach((slot, i) => {
    if ((slot === "scene:i32" || slot === "scene.next:i32") && h.getUint32(16 + i * 4, true) >= L.scenes!.length)
      fail("K203 snapshot-mismatch", "invalid scene in snapshot");
  });
  if (L.life) {
    const count = h.getUint32(at, true), free = h.getUint32(at + 4, true), live = h.getUint32(at + 12, true);
    if (count > L.max || free + live !== count || h.getUint32(at + 8, true) !== 0)
      fail("K203 snapshot-mismatch", "invalid entity pool counts in snapshot");
    const mask = (i: number) => h.getUint32(at + 16 + i * 4, true);
    const allowed = L.components ? 2 ** (1 + L.components.length) - 1 : 0xffffffff;
    let found = 0;
    for (let i = 0; i < count; i++) {
      const m = mask(i);
      if (m > allowed || (m && !(m & 1))) fail("K203 snapshot-mismatch", "invalid entity mask in snapshot");
      if (L.generations) {
        const generation = h.getBigUint64(seq + 8 + 8 * i, true);
        if (generation > sequence || !!generation !== !!m)
          fail("K203 snapshot-mismatch", "invalid entity generation in snapshot");
      }
      found += m & 1;
    }
    if (live !== found) fail("K203 snapshot-mismatch", "invalid live entity count in snapshot");
    const seen = new Set<number>();
    for (let i = 0; i < free; i++) {
      const slot = h.getUint32(at + 16 + (L.max + i) * 4, true);
      if (slot >= count || mask(slot) || seen.has(slot)) fail("K203 snapshot-mismatch", "invalid free list in snapshot");
      seen.add(slot);
    }
    at += L.life[1] - L.life[0];
  }
  for (const q of L.events?.queues ?? []) {
    const count = h.getUint32(at, true);
    if (count > q.cap) fail("K203 snapshot-mismatch", `invalid pending count for ${q.name}`);
    q.types?.forEach((type, i) => bounded(q.fields[i], type, at + 8 + i * 4, count, q.slots.length * 4));
    at += 8 + q.cap * q.slots.length * 4;
  }
  L.columnTypes?.forEach((type, i) => bounded(L.columns[i], type, at + i * n * 4, n));
  return { h, n, kiln, world };
}

export function restore(sim: State, bytes: Uint8Array): void {
  const L = sim.layout, { n, kiln } = checkSnapshot(bytes, L, !!sim.physics);
  const was = count(sim);
  if (sim.physics && !decodeWorld(sim.physics, bytes.subarray(16 + kiln)))
    fail("K203 snapshot-mismatch", "invalid Box3D world in snapshot");
  let at = 16;
  for (const r of ranges(sim, n, "none")) { r.set(bytes.subarray(at, at + r.length)); at += r.length; }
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
