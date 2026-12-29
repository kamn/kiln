// State migration for hot reload: turn a snapshot taken from one build into a snapshot for another
// build of the same game, after its source changed. Browser-safe (the dev page bundles it).
//
// Rules:
//   - columns match by name. A new column is zero; a removed one is dropped. A column whose type
//     changed (f32 <-> i32/u32/bool, an enum gaining, losing or reordering variants) is converted value
//     by value; if every live value converts exactly it is kept, otherwise the column is zeroed and
//     the report says so.
//   - state slots (n, handler state, the scene) match by name. A new slot takes the new build's initial
//     value (from `fresh`, a snapshot of a new instance), or 0 without one. A changed slot type converts
//     as a column does.
//   - the scene slots map by scene name; a scene that no longer exists falls back to the first scene.
//   - the UI frame counter and focus are kept; last tick's boxes are kept only if the UI declarations are unchanged
//     (Meta.ui), otherwise dropped: a button finds no box for one tick, so clicks recover after a tick.
//   - n is kept, cut to the new capacity if it no longer fits.
//   - an array's length column is typed "len:N" (src/lang.ts); when N changes, the element columns match by
//     name (a prefix is kept) and the length is cut to the new capacity, reported as a converted column.
//   - pending events (src/events.ts) match by event name: kept when field names, types and slots are unchanged (records past
//     a smaller cap are dropped and added to its dropped count), otherwise the queue starts empty and the report says so.
import type { SnapLayout } from "./snap";
import { checkSnapshot, fail, frame } from "./snapshot";

// Metadata for one build. The compiler records logical types, including variants, in the layout.
export type Meta = {
  layout: SnapLayout;
  types: string[];  // per column: "f32" | "i32" | "u32" | "bool" | "enum:A|B|C" (an enum's tag column)
  scenes: string[]; // scene names in declaration order (the scene slot holds an index)
  ui: number;       // hash of the UI declarations (ui words, fonts, themes); 0 without UI
};

export type Converted = { name: string; from: string; to: string; lossless: boolean; detail?: string };
export type Report = {
  kept: string[]; added: string[]; removed: string[]; converted: Converted[]; warnings: string[];
  slots: { kept: string[]; added: string[]; removed: string[] };
  scene?: { from: string; to: string };
  ui: "kept" | "dropped" | "none";
  n: number;
  identical: boolean; // same layout and types: the snapshot passes through unchanged
  events?: { kept: string[]; reset: string[] }; // only when either build declares events
};

// one 4-byte value as a number, by type
const read = (d: DataView, at: number, t: string) => t === "f32" ? d.getFloat32(at, true) : t === "i32" || t === "Entity" || t === "bool" ? d.getInt32(at, true) : d.getUint32(at, true);
const write = (d: DataView, at: number, t: string, v: number) => t === "f32" ? d.setFloat32(at, v, true) : t === "i32" || t === "bool" ? d.setInt32(at, v, true) : d.setUint32(at, v, true);
const variants = (t: string) => t.startsWith("enum:") ? t.slice(5).split("|") : null;
const fits = (v: number, t: string) =>
  t === "f32" ? Number.isNaN(v) || Math.fround(v) === v
  : !Number.isInteger(v) ? false
  : t === "bool" ? v === 0 || v === 1
  : t === "i32" || t === "Entity" ? v >= -0x80000000 && v <= 0x7fffffff
  : v >= 0 && v <= 0xffffffff; // u32, enum tags

// convert `count` values from src to dst; false if any value would change (dst is then left zero)
function convert(src: DataView, s: number, dst: DataView, d: number, count: number, from: string, to: string): { ok: boolean; detail?: string } {
  if (from.startsWith("ref:") || to.startsWith("ref:"))
    fail("K203 snapshot-mismatch", "a checked entity reference cannot be converted to or from a numeric field");
  const ev = variants(from), nv = variants(to);
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    let v = read(src, s + i * 4, from);
    if (ev && nv) { // an enum tag: map by variant name
      const k = nv.indexOf(ev[v]);
      if (k < 0) return { ok: false, detail: `entity ${i} holds ${ev[v] ?? `tag ${v}`}, which ${to} no longer has` };
      v = k;
    } else if (nv && !(v >= 0 && v < nv.length)) return { ok: false, detail: `entity ${i} holds ${v}, not a tag of ${to}` };
    if (!fits(v, nv ? "u32" : to)) return { ok: false, detail: `entity ${i} holds ${v}, which is not exact as ${to}` };
    out.push(v);
  }
  out.forEach((v, i) => write(dst, d + i * 4, nv ? "u32" : to, v));
  return { ok: true };
}

// `old` is a snapshot for `from.layout`; `fresh`, if given, a snapshot of a new instance of `to` (its
// initial state block and UI region). Returns a snapshot that restores into `to`, and the report.
export function migrate(old: Uint8Array, from: Meta, to: Meta, fresh?: Uint8Array): { snapshot: Uint8Array; report: Report } {
  const F = from.layout, T = to.layout;
  const { h: src, n: sourceCount, kiln, world } = checkSnapshot(old, F);
  if (fresh) checkSnapshot(fresh, T);
  if (F.physics !== T.physics) fail("K203 snapshot-mismatch", "the Box3D binding changed; restart the simulation");
  const identical = sourceCount <= T.max && F.hash === T.hash && JSON.stringify(from.types) === JSON.stringify(to.types) && JSON.stringify(from.scenes) === JSON.stringify(to.scenes) && from.ui === to.ui;
  const report: Report = { kept: [], added: [], removed: [], converted: [], warnings: [], slots: { kept: [], added: [], removed: [] }, ui: T.ui ? "kept" : "none", n: 0, identical };

  let n = sourceCount;
  if (n > T.max) { report.warnings.push(`${n} entities do not fit the new capacity ${T.max}; entities ${T.max}.. were dropped`); n = T.max; }
  report.n = n;
  // No remapping is needed. Preserve unused storage and every bit even in
  // older builds whose generated names weren't unique. Copy Buffer slices too.
  if (identical) {
    report.kept = [...T.columns];
    report.slots.kept = [...T.state.slots];
    if (T.events) report.events = { kept: T.events.queues.map(q => q.name), reset: [] };
    const i = T.state.slots.indexOf("scene:i32");
    if (i >= 0 && to.scenes.length) {
      const scene = to.scenes[src.getUint32(16 + i * 4, true)];
      report.scene = { from: scene, to: scene };
    }
    return { snapshot: new Uint8Array(old), report };
  }
  const fUi = F.ui ? F.ui[1] - F.ui[0] : 0, tUi = T.ui ? T.ui[1] - T.ui[0] : 0;
  const fLife = F.life ? F.life[1] - F.life[0] : 0, tLife = T.life ? T.life[1] - T.life[0] : 0;
  const fEv = F.events ? F.events.range[1] - F.events.range[0] : 0, tEv = T.events ? T.events.range[1] - T.events.range[0] : 0;
  const fCols = 16 + F.state.bytes + fUi + fLife + fEv, tCols = 16 + T.state.bytes + tUi + tLife + tEv;
  const out = frame(T.hash, T.state.bytes + tUi + tLife + tEv + T.columns.length * n * 4 + world), dst = new DataView(out.buffer);
  if (world) out.set(old.subarray(16 + kiln), out.length - world);
  if (fresh) out.set(fresh.subarray(16, 16 + T.state.bytes + tUi + tLife), 16); // new slots, an empty UI and an empty lifecycle start from the new build

  // ---- state slots, by name ("seeded@Game.s:i32" matches "seeded@Game.s:f32" with a conversion) ----
  const base = (s: string) => s.slice(0, s.lastIndexOf(":")), type = (s: string) => s.slice(s.lastIndexOf(":") + 1);
  const scene = (k: number, names: string[]) => names[k] ?? `#${k}`;
  // Slot zero is the implicit entity count, separate from a resource named n.
  const srcSlots = new Map(F.state.slots.slice(1).map((s, i) => [base(s), i + 1]));
  const dstSlots = new Set(T.state.slots.slice(1).map(base));
  const srcColumns = new Map(F.columns.map((s, i) => [s, i]));
  const dstColumns = new Set(T.columns);
  if (srcSlots.size !== F.state.slots.length - 1 || dstSlots.size !== T.state.slots.length - 1 ||
      srcColumns.size !== F.columns.length || dstColumns.size !== T.columns.length)
    fail("K203 snapshot-mismatch", "duplicate field names make this migration ambiguous. Use the original build.");
  T.state.slots.forEach((slot, j) => {
    const at = 16 + j * 4;
    if (j === 0) { dst.setUint32(at, n, true); report.slots.kept.push(slot); return; } // n
    const i = srcSlots.get(base(slot));
    if (i === undefined) { report.slots.added.push(slot); return; }
    const was = 16 + i * 4, a = F.state.types?.[i] ?? type(F.state.slots[i]), b = T.state.types?.[j] ?? type(slot);
    if (base(slot) === "scene" || base(slot) === "scene.next") { // an index into the scene list: map by name
      const name = scene(src.getInt32(was, true), from.scenes), k = to.scenes.indexOf(name);
      dst.setInt32(at, Math.max(k, 0), true);
      const w = `scene ${name} no longer exists; falling back to the first scene, ${to.scenes[0]}`;
      if (k < 0 && !report.warnings.includes(w)) report.warnings.push(w);
      if (base(slot) === "scene") report.scene = { from: name, to: to.scenes[Math.max(k, 0)] };
    } else if (a === b) {
      dst.setUint32(at, src.getUint32(was, true), true);
    } else if (a.startsWith("len:") && b.startsWith("len:")) {
      const length = src.getUint32(was, true), cap = Number(b.slice(4));
      dst.setUint32(at, Math.min(length, cap), true);
      if (length > cap) {
        report.converted.push({ name: slot, from: a, to: b, lossless: false, detail: `held ${length} elements` });
        report.warnings.push(`${base(slot).slice(0, -4)} shrank to ${cap} elements; it kept its first ${cap}`);
      }
    } else {
      const r = convert(src, was, dst, at, 1, a, b);
      if ((variants(a) || variants(b)) && (!r.ok || !variants(a) || !variants(b)))
        fail("K203 snapshot-mismatch", `cannot map saved variant of ${base(slot)} to ${b}`, { detail: r.detail });
      report.converted.push({ name: slot, from: a, to: b, lossless: r.ok, ...(r.detail && { detail: r.detail }) });
      if (!r.ok) report.warnings.push(`state ${base(slot)} could not be converted exactly and starts from its initial value`);
    }
    report.slots.kept.push(slot);
  });
  report.slots.removed = F.state.slots.slice(1).filter(s => !dstSlots.has(base(s)));

  // ---- UI: the frame counter, focus and press state (24 bytes) always; last tick's boxes only if the UI is unchanged ----
  if (fUi && tUi) {
    const sameUi = fUi === tUi && from.ui === to.ui;
    out.set(old.subarray(16 + F.state.bytes, 16 + F.state.bytes + (sameUi ? fUi : Math.min(24, fUi, tUi))), 16 + T.state.bytes);
    if (!sameUi) report.ui = "dropped"; // the boxes stay as fresh left them: empty
  } else if (tUi) report.ui = "dropped";

  // ---- lifecycle (src/life.ts): header, then one mask per slot, then the free list ----
  // mask bit 0 = alive, bit k+1 = has component k in declaration order, so bits are remapped by component
  // name. A component the new build adds is absent on existing entities; a removed one just loses its bit.
  if (fLife && tLife) {
    // Presence bits belong to declarations, including markers with no columns.
    if (!F.components || !T.components) fail("K203 snapshot-mismatch", "the snapshot metadata lacks the component bit order");
    const map = F.components!.map(c => T.components!.indexOf(c));
    const fo = 16 + F.state.bytes + fUi, to = 16 + T.state.bytes + tUi;
    const max = Math.min(F.max, T.max), count = src.getUint32(fo, true);
    out.set(old.subarray(fo, fo + 16), to); // high water, free count, commands, live
    for (let i = 0; i < max; i++) {
      const m = src.getUint32(fo + 16 + i * 4, true);
      let v = m & 1;
      map.forEach((j, k) => { if (j >= 0 && (m >>> (k + 1)) & 1) v |= 1 << (j + 1); });
      dst.setUint32(to + 16 + i * 4, v >>> 0, true);
    }
    const ff = fo + 16 + F.max * 4, tf = to + 16 + T.max * 4;
    if (T.generations) {
      const fs = ff + F.max * 4, ts = tf + T.max * 4;
      if (F.generations) {
        // Keep the sequence as well as each generation. Shrinking and later
        // growing a pool must never issue a previously used identity.
        out.set(old.subarray(fs, fs + 8 + max * 8), ts);
      } else {
        // First use of EntityRef in a running game. Existing live slots
        // acquire distinct generations, new reference fields start empty.
        dst.setUint32(ts, count, true);
        for (let i = 0; i < Math.min(max, count); i++) if (src.getUint32(fo + 16 + i * 4, true))
          dst.setUint32(ts + 8 + 8 * i, i + 1, true);
      }
    }
    if (count <= T.max) out.set(old.subarray(ff, ff + max * 4), tf);
    else {
      // Trim dead slots only, preserving free-list order and every entity ID.
      const free = src.getUint32(fo + 4, true), live = src.getUint32(fo + 12, true);
      let kept = 0;
      for (let i = 0; i < free; i++) {
        const id = src.getUint32(ff + i * 4, true);
        if (id < T.max) dst.setUint32(tf + kept++ * 4, id, true);
      }
      if (kept + live !== T.max) fail("K203 snapshot-mismatch", "the smaller entity pool would discard live entities");
      dst.setUint32(to, T.max, true);
      dst.setUint32(to + 4, kept, true);
    }
  } else if (fLife !== tLife) report.warnings.push(fLife ? "the new build has no world handler; entity lifecycle dropped" : "the new build adds a world handler; the entity lifecycle starts empty");

  // ---- pending events, by event name: u32 count, u32 dropped, cap records per queue (src/events.ts) ----
  if (F.events || T.events) {
    report.events = { kept: [], reset: [] };
    const offs = (q: NonNullable<SnapLayout["events"]>["queues"]) => { let o = 0; return q.map(x => { const at = o; o += 8 + x.cap * x.slots.length * 4; return at; }); };
    const fq = F.events?.queues ?? [], tq = T.events?.queues ?? [], fo = offs(fq), to = offs(tq);
    const fb = 16 + F.state.bytes + fUi + fLife, tb = 16 + T.state.bytes + tUi + tLife;
    tq.forEach((q, k) => {
      const i = fq.findIndex(x => x.name === q.name);
      if (i < 0) return;
      const was = fb + fo[i], at = tb + to[k], count = src.getUint32(was, true);
      if (fq[i].slots.join() !== q.slots.join() || JSON.stringify(fq[i].fields) !== JSON.stringify(q.fields)
          || JSON.stringify(fq[i].types) !== JSON.stringify(q.types)) {
        report.events!.reset.push(q.name);
        if (count) report.warnings.push(`event ${q.name} changed its fields; its ${count} pending event(s) were dropped`);
        return;
      }
      const keep = Math.min(count, q.cap), stride = q.slots.length * 4;
      dst.setUint32(at, keep, true);
      dst.setUint32(at + 4, src.getUint32(was + 4, true) + count - keep, true);
      // Keep the exact bytes (including unused records) for an unchanged queue.
      const rows = fq[i].cap === q.cap ? q.cap : keep;
      out.set(old.subarray(was + 8, was + 8 + rows * stride), at + 8);
      report.events!.kept.push(q.name);
    });
    for (const q of fq) if (!tq.some(x => x.name === q.name)) report.events.reset.push(q.name);
  }

  // ---- columns, by name ----
  T.columns.forEach((name, k) => {
    const i = srcColumns.get(name), d = tCols + k * n * 4;
    if (i === undefined) { report.added.push(name); return; }
    const s = fCols + i * sourceCount * 4, a = from.types[i], b = to.types[k];
    if (!a || !b) fail("K203 snapshot-mismatch", `missing column type for ${name}; use the original build's metadata`);
    if (a === b) { out.set(old.subarray(s, s + n * 4), d); report.kept.push(name); return; }
    if (a.startsWith("len:") && b.startsWith("len:")) { // an array's capacity changed: keep the first cap elements
      const cap = +b.slice(4);
      let cut = 0;
      for (let i = 0; i < n; i++) { const v = src.getInt32(s + i * 4, true); if (v > cap) cut++; dst.setInt32(d + i * 4, Math.min(v, cap), true); }
      report.converted.push({ name, from: a, to: b, lossless: !cut, ...(cut && { detail: `${cut} entities held more than ${cap} elements` }) });
      if (cut) report.warnings.push(`${name.slice(0, -4)} shrank from ${a.slice(4)} to ${cap} elements; ${cut} entities kept their first ${cap}`);
      return;
    }
    const r = convert(src, s, dst, d, n, a, b);
    report.converted.push({ name, from: a, to: b, lossless: r.ok, ...(r.detail && { detail: r.detail }) });
    if (!r.ok) { out.fill(0, d, d + n * 4); report.warnings.push(`column ${name} changed from ${a} to ${b} and could not be converted exactly (${r.detail}); it is zeroed`); }
  });
  report.removed = F.columns.filter(c => !dstColumns.has(c));
  return { snapshot: out, report };
}

// "kept 12 columns, +1 added, -1 removed, 1 converted" for a toast or a log line
export function summary(r: Report) {
  if (r.identical) return `no layout change, ${r.kept.length} columns kept`;
  const parts = [`kept ${r.kept.length} column${r.kept.length === 1 ? "" : "s"}`];
  if (r.added.length) parts.push(`+${r.added.length} added`);
  if (r.removed.length) parts.push(`-${r.removed.length} removed`);
  if (r.converted.length) parts.push(`${r.converted.length} converted${r.converted.some(c => !c.lossless) ? " (some zeroed)" : ""}`);
  if (r.slots.added.length || r.slots.removed.length) parts.push(`state +${r.slots.added.length} -${r.slots.removed.length}`);
  if (r.ui === "dropped") parts.push("UI boxes reset");
  if (r.warnings.length) parts.push(`${r.warnings.length} warning${r.warnings.length === 1 ? "" : "s"}`);
  return parts.join(", ");
}
