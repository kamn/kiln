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
//   - an array's length column is typed "len:N" (src/reload.ts); when N changes, the element columns match by
//     name (a prefix is kept) and the length is cut to the new capacity, reported as a converted column.
//   - pending events (src/events.ts) match by event name: kept when the fields' slots are unchanged (records past
//     a smaller cap are dropped and added to its dropped count), otherwise the queue starts empty and the report says so.
import type { SnapLayout } from "./snap";
import { MAGIC, fail, frame } from "./snapshot";

// What migration needs to know about a build. layout is the kiln.snapshot section; the rest comes from
// the source (src/reload.ts describe()), because the section only names columns and slots.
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
const read = (d: DataView, at: number, t: string) => t === "f32" ? d.getFloat32(at, true) : t === "i32" || t === "bool" ? d.getInt32(at, true) : d.getUint32(at, true);
const write = (d: DataView, at: number, t: string, v: number) => t === "f32" ? d.setFloat32(at, v, true) : t === "i32" || t === "bool" ? d.setInt32(at, v, true) : d.setUint32(at, v, true);
const variants = (t: string) => t.startsWith("enum:") ? t.slice(5).split("|") : null;
const fits = (v: number, t: string) =>
  t === "f32" ? Number.isNaN(v) || Math.fround(v) === v
  : !Number.isInteger(v) ? false
  : t === "bool" ? v === 0 || v === 1
  : t === "i32" ? v >= -0x80000000 && v <= 0x7fffffff
  : v >= 0 && v <= 0xffffffff; // u32, enum tags

// convert `count` values from src to dst; false if any value would change (dst is then left zero)
function convert(src: DataView, s: number, dst: DataView, d: number, count: number, from: string, to: string): { ok: boolean; detail?: string } {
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
  const src = new DataView(old.buffer, old.byteOffset, old.byteLength);
  if (old.length < 20 || src.getUint32(0, true) !== MAGIC || src.getUint32(8, true) !== F.hash)
    fail("K203 snapshot-mismatch", "pass a snapshot taken from the build `from` describes", { expected: { layout: F.hash }, found: { layout: old.length >= 12 ? src.getUint32(8, true) : null } });
  const identical = F.hash === T.hash && JSON.stringify(from.types) === JSON.stringify(to.types) && JSON.stringify(from.scenes) === JSON.stringify(to.scenes) && from.ui === to.ui;
  const report: Report = { kept: [], added: [], removed: [], converted: [], warnings: [], slots: { kept: [], added: [], removed: [] }, ui: T.ui ? "kept" : "none", n: 0, identical };

  let n = src.getUint32(16, true);
  if (n > T.max) { report.warnings.push(`${n} entities do not fit the new capacity ${T.max}; entities ${T.max}.. were dropped`); n = T.max; }
  report.n = n;
  const fUi = F.ui ? F.ui[1] - F.ui[0] : 0, tUi = T.ui ? T.ui[1] - T.ui[0] : 0;
  const fLife = F.life ? F.life[1] - F.life[0] : 0, tLife = T.life ? T.life[1] - T.life[0] : 0;
  const fEv = F.events ? F.events.range[1] - F.events.range[0] : 0, tEv = T.events ? T.events.range[1] - T.events.range[0] : 0;
  const fCols = 16 + F.state.bytes + fUi + fLife + fEv, tCols = 16 + T.state.bytes + tUi + tLife + tEv;
  const out = frame(T.hash, T.state.bytes + tUi + tLife + tEv + T.columns.length * n * 4), dst = new DataView(out.buffer);
  if (fresh) out.set(fresh.subarray(16, 16 + T.state.bytes + tUi + tLife), 16); // new slots, an empty UI and an empty lifecycle start from the new build

  // ---- state slots, by name ("seeded@Game.s:i32" matches "seeded@Game.s:f32" with a conversion) ----
  const base = (s: string) => s.slice(0, s.lastIndexOf(":")), type = (s: string) => s.slice(s.lastIndexOf(":") + 1);
  const scene = (k: number, names: string[]) => names[k] ?? `#${k}`;
  T.state.slots.forEach((slot, j) => {
    const at = 16 + j * 4;
    if (j === 0) { dst.setUint32(at, n, true); report.slots.kept.push(slot); return; } // n
    const i = F.state.slots.findIndex(s => base(s) === base(slot));
    if (i < 0) { report.slots.added.push(slot); return; }
    const was = 16 + i * 4;
    if (base(slot) === "scene" || base(slot) === "scene.next") { // an index into the scene list: map by name
      const name = scene(src.getInt32(was, true), from.scenes), k = to.scenes.indexOf(name);
      dst.setInt32(at, Math.max(k, 0), true);
      const w = `scene ${name} no longer exists; falling back to the first scene, ${to.scenes[0]}`;
      if (k < 0 && !report.warnings.includes(w)) report.warnings.push(w);
      if (base(slot) === "scene") report.scene = { from: name, to: to.scenes[Math.max(k, 0)] };
    } else if (type(slot) === type(F.state.slots[i])) {
      dst.setUint32(at, src.getUint32(was, true), true);
      const cap = (ss: string[]) => { // an array in a resource (src/resources.ts): R.f.len then R.f.0 ... R.f.<cap-1>
        const p = base(slot).slice(0, -3), ks = new Set(ss.map(x => new RegExp(`^${p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\d+)(\\.|:)`).exec(x)?.[1]).filter(Boolean));
        return ks.size;
      };
      const was0 = src.getInt32(was, true), c = base(slot).endsWith(".len") ? cap(T.state.slots) : 0;
      if (c && cap(F.state.slots) && was0 > c) { // capacity shrank: keep the first c elements, as for a column
        dst.setInt32(at, c, true);
        report.converted.push({ name: slot, from: `len:${cap(F.state.slots)}`, to: `len:${c}`, lossless: false, detail: `held ${was0} elements` });
        report.warnings.push(`${base(slot).slice(0, -4)} shrank to ${c} elements; it kept its first ${c}`);
      }
    } else {
      const r = convert(src, was, dst, at, 1, type(F.state.slots[i]), type(slot));
      report.converted.push({ name: slot, from: type(F.state.slots[i]), to: type(slot), lossless: r.ok, ...(r.detail && { detail: r.detail }) });
      if (!r.ok) report.warnings.push(`state ${base(slot)} could not be converted exactly and starts from its initial value`);
    }
    report.slots.kept.push(slot);
  });
  report.slots.removed = F.state.slots.filter(s => !T.state.slots.some(t => base(t) === base(s)));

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
    if (F.max !== T.max) report.warnings.push(`capacity changed (${F.max} -> ${T.max}); the entity lifecycle starts empty, so old entities are not alive`);
    else {
      const comps = (cols: string[]) => [...new Set(cols.map(c => c.split(".")[0]))];
      const tc = comps(T.columns), map = comps(F.columns).map(c => tc.indexOf(c));
      const fo = 16 + F.state.bytes + fUi, to = 16 + T.state.bytes + tUi, max = T.max;
      out.set(old.subarray(fo, fo + 16), to);                                 // high water, free count, commands, live
      for (let i = 0; i < max; i++) {
        const m = src.getUint32(fo + 16 + i * 4, true);
        let v = m & 1;
        map.forEach((j, k) => { if (j >= 0 && (m >>> (k + 1)) & 1) v |= 1 << (j + 1); });
        dst.setUint32(to + 16 + i * 4, v >>> 0, true);
      }
      out.set(old.subarray(fo + 16 + max * 4, fo + 16 + max * 8), to + 16 + max * 4); // free list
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
      if (fq[i].slots.join() !== q.slots.join()) {
        report.events!.reset.push(q.name);
        if (count) report.warnings.push(`event ${q.name} changed its fields; its ${count} pending event(s) were dropped`);
        return;
      }
      const keep = Math.min(count, q.cap), stride = q.slots.length * 4;
      dst.setUint32(at, keep, true);
      dst.setUint32(at + 4, src.getUint32(was + 4, true) + count - keep, true);
      out.set(old.subarray(was + 8, was + 8 + keep * stride), at + 8);
      report.events!.kept.push(q.name);
    });
    for (const q of fq) if (!tq.some(x => x.name === q.name)) report.events.reset.push(q.name);
  }

  // ---- columns, by name ----
  T.columns.forEach((name, k) => {
    const i = F.columns.indexOf(name), d = tCols + k * n * 4;
    if (i < 0) { report.added.push(name); return; }
    const s = fCols + i * src.getUint32(16, true) * 4, a = from.types[i], b = to.types[k];
    if (!a || !b || a === b) { out.set(old.subarray(s, s + n * 4), d); report.kept.push(name); return; }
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
  report.removed = F.columns.filter(c => !T.columns.includes(c));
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
