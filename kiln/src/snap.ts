// Snapshots: everything a tick reads from the last tick lives in memory, at addresses the compiler
// records in a `kiln.snapshot` custom section. The host (src/host.ts) copies those ranges out and
// back in; the module's exports and ABI are unchanged.
//
// What is state:
//   - the state block: n (entity count after the last export call), the current and next scene,
//     and every Kiln handler state variable (Rng seeds). Handler state used to be wasm globals,
//     which the host cannot see; it now lives here. A global holds the block's address, which is
//     only known once the UI string table is placed.
//   - the UI frame counter and last tick's boxes (button hit tests read them)
//   - component columns, entries 0..n only
//   - pending events (src/events.ts): what was emitted this tick for the next one to read
// Not state: the input record, the viewport, the draw list, this tick's box tree, per-call globals.
import { op, type Module, type Slot } from "./wasm";
import type { EventSnap } from "./events";

export const FORMAT = 1;

export const fnv = (s: string) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
};

export type SnapLayout = {
  format: number;
  hash: number;            // fnv of { columns, slots, ui bytes }: addresses and capacity are left out on purpose
  max: number;             // entities per column; column k starts at k * max * 4
  columns: string[];
  state: { at: number; bytes: number; slots: string[] }; // slot 0 is n
  ui?: [number, number];   // [start, end) of the UI frame counter and last tick's boxes
  life?: [number, number]; // [start, end) of the lifecycle header, masks and free list (sized by max, so same-capacity only)
  events?: EventSnap;      // pending events: range [start, end) and the queues in it (src/events.ts); absent without events
};

export function makeSnap(m: Module) {
  const base = m.globals.push("i32") - 1;
  const slots: { name: string; slot: Slot; value: number }[] = [];
  const alloc = (name: string, slot: Slot, value = 0) => (slots.push({ name, slot, value }) - 1) * 4;
  const N = alloc("n", "i32");
  const load = (at: number, slot: Slot) => [...op.gget(base), ...op.load(slot, at)];
  // value: code that pushes the value to store
  const store = (at: number, slot: Slot, value: number[]) => [...op.gget(base), ...value, ...op.store(slot, at)];
  return {
    alloc, load, store, base, // base: the global holding the block's address
    // the end of every export: remember n, so a snapshot knows how many entries each column holds
    exportEnd: () => store(N, "i32", op.gget(0)),
    // place the block at `at` (16-aligned, after everything else), write the section; returns the end
    place(at: number, max: number, columns: string[], ui?: [number, number], life?: [number, number], events?: EventSnap) {
      m.ginit[base] = at;
      const d = new DataView(new ArrayBuffer(slots.length * 4));
      slots.forEach((s, i) => s.slot === "i32" ? d.setInt32(i * 4, s.value | 0, true) : d.setFloat32(i * 4, s.value, true));
      m.data.push([at, new Uint8Array(d.buffer)]);
      const names = slots.map(s => `${s.name}:${s.slot}`);
      const layout: SnapLayout = {
        format: FORMAT, hash: fnv(JSON.stringify({ columns, slots: names, ui: ui ? ui[1] - ui[0] : 0, life: !!life, ...(events && { events: events.queues }) })),
        max, columns, state: { at, bytes: slots.length * 4, slots: names }, ui, life, ...(events && { events }),
      };
      m.custom.push(["kiln.snapshot", new TextEncoder().encode(JSON.stringify(layout))]);
      return { end: at + slots.length * 4, layout };
    },
  };
}
export type Snap = ReturnType<typeof makeSnap>;
