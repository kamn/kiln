// Kiln.bind(sim, meta): a running program's memory as typed values, so host code never decodes an offset.
// src/bindings.ts (kiln bindings game.kiln -o game.bindings.ts) generates the TypeScript types of the same
// object for one program; this file is the one implementation both use.
//
//   const k = Kiln.bind(session.sim, LAYOUT);
//   k.call.price(3); k.buffers.ints(2, points.length).set(points);  // expose and buffers
//   k.exports.draw({ "View.width": 640 });                 // n and the arg ports filled in (args: k.args, then 1/60 or 1)
//   k.draw.each({ "Canvas.rect"(pos, size, color) { ... } }, { alpha });   // records in submission order, decoded
//   k.input.write({ left: true, aim: [3, 4] });            // the input record, by action name
//   k.resources["Run.wave"]; k.resources["Run.wave"] = 2;  // resource fields, read and write
//   k.columns["Pos.x"][i];                                 // a column: a Float32Array or Int32Array over its entities
//   k.assets.survivor; k.audio(); k.fx(); k.events.Cue();  // asset handles, the audio and fx lists, pending events
//   k.host();                                              // the host commands queued since the last take, then empties it
//
// Values: f32/i32/Entity → number, u32/Asset → number (unsigned), bool → boolean, Str and Text → string, v2/v3 → {x,y[,z]},
// records → objects by field name, a field-less enum → its variant name, an enum with payloads → { tag, ...fields },
// T[N] → T[] (its length), T[] (a data table) → its handle. An interpolated field is blended by alpha (default 1:
// the current value); its integer slots are never blended.
import { baseType, slotKinds, type Meta } from "./meta";
import { encodeValue, valueShape } from "./values";
import type { Sim } from "./load";
import { readAudio } from "./audio";
import { readFx } from "./kinds/particles";
import { writeInput } from "./session";

type Kind = "f" | "i" | "u";
type Read = (j: number, k: Kind) => number;
export type Shape = { n: number; ts: string; get(r: Read, o: number): unknown };

const prim = (k: Kind, ts = "number"): Shape => ({ n: 1, ts, get: (r, o) => r(o, k) });
const vec = (names: string[]): Shape => ({ n: names.length, ts: names.length === 2 ? "V2" : "V3",
  get: (r, o) => names.length === 2 ? { x: r(o, "f"), y: r(o + 1, "f") } : { x: r(o, "f"), y: r(o + 1, "f"), z: r(o + 2, "f") } });

// the decoder (and TS type) of a Kiln type, from meta.types; memoised per program
// mem: the module's bytes, to read a Text (pointer, length); without it a Text reads as ""
export function shapes(m: Meta, mem?: () => Uint8Array) {
  const decoder = new TextDecoder();
  const memo = new Map<string, Shape>(), strings = m.strings ?? [];
  const record = (fs: { name: string; type: string }[]): Shape => {
    const parts = fs.map(f => ({ name: f.name, s: shape(f.type) })), offs = parts.map((_, k) => parts.slice(0, k).reduce((n, p) => n + p.s.n, 0));
    return { n: parts.reduce((n, p) => n + p.s.n, 0), ts: `{ ${parts.map(p => `${JSON.stringify(p.name)}: ${p.s.ts}`).join("; ")} }`,
      get(r, o) { return Object.fromEntries(parts.map((p, k) => [p.name, p.s.get(r, o + offs[k])])); } };
  };
  function shape(t: string): Shape {
    let s = memo.get(t);
    if (s) return s;
    const arr = /^(.+)\[(\d*)\]$/.exec(t), d = m.types?.[t];
    if (t === "f32") s = prim("f");
    else if (t === "i32" || t === "Entity") s = prim("i");
    else if (t === "EntityRef") s = { n: 3, ts: "{ readonly id: number; readonly generationLo: number; readonly generationHi: number }",
      get: (r, o) => ({ id: r(o, "i"), generationLo: r(o + 1, "u"), generationHi: r(o + 2, "u") }) };
    else if (t === "u32" || t === "Asset") s = prim("u");
    else if (t === "bool") s = { n: 1, ts: "boolean", get: (r, o) => r(o, "i") !== 0 };
    else if (t === "Str") s = { n: 1, ts: "string", get: (r, o) => strings[r(o, "u") - 1] ?? "" };
    else if (t === "Text") s = { n: 2, ts: "string", get: (r, o) => mem ? decoder.decode(mem().subarray(r(o, "u"), r(o, "u") + r(o + 1, "u"))) : "" };
    else if (t === "v2") s = vec(["x", "y"]);
    else if (t === "v3") s = vec(["x", "y", "z"]);
    else if (arr && !arr[2]) s = prim("i");                                 // T[]: a data table's handle
    else if (arr) {                                                         // T[N]: the length, then N elements
      const e = shape(arr[1]), cap = +arr[2];
      s = { n: 1 + cap * e.n, ts: `${e.ts.includes(" ") ? `(${e.ts})` : e.ts}[]`,
        get: (r, o) => Array.from({ length: Math.max(0, Math.min(r(o, "i"), cap)) }, (_, k) => e.get(r, o + 1 + k * e.n)) };
    }
    else if (d?.alias) s = shape(d.alias);
    else if (d?.fields) s = record(d.fields);
    else if (d?.variants) {
      // slot 0 the tag, then the union: i32 slots first, then f32 (src/lang.ts); a variant's k-th i32 slot is union i32 slot k
      const vs = d.variants.map(v => ({ name: v.name, rec: record(v.fields), ks: v.fields.flatMap(f => slotKinds(m.types, f.type)) }));
      const nI = Math.max(0, ...vs.map(v => v.ks.filter(k => k !== "f32").length)), nF = Math.max(0, ...vs.map(v => v.ks.filter(k => k === "f32").length));
      const maps = vs.map(v => { let ci = 0, cf = 0; return v.ks.map(k => k === "f32" ? 1 + nI + cf++ : 1 + ci++); });
      const plain = vs.every(v => !v.ks.length);
      s = { n: 1 + nI + nF, ts: plain ? vs.map(v => JSON.stringify(v.name)).join(" | ") : vs.map(v => `({ tag: ${JSON.stringify(v.name)} } & ${v.rec.ts})`).join(" | "),
        get(r, o) {
          const tag = r(o, "i"), v = vs[tag];
          if (!v) return plain ? String(tag) : { tag };
          return plain ? v.name : { tag: v.name, ...(v.rec.get((j, k) => r(o + maps[tag][j], k), 0) as object) };
        } };
    }
    else throw new Error(`Kiln.bind: no layout for type ${t}; rebuild the meta with this runtime (runtime/meta.ts)`);
    memo.set(t, s);
    return s;
  }
  return Object.assign(shape, { record });
}

// a draw-list port's parameter names: the signature's ( pos:v2 -- ), else the type's (Pos → pos, f32 → f32_2)
export function paramNames(fields: { type: string; name?: string }[]) {
  const seen = new Set<string>();
  return fields.map((f, k) => {
    let n = f.name ?? (/^[A-Z]/.test(f.type) && !f.type.includes("[") ? f.type[0].toLowerCase() + f.type.slice(1).replace(/-(\w)/g, (_, c) => c.toUpperCase()) : `${f.type.replace("[]", "s").replace(/\[(\d+)\]/, "x$1")}_${k}`);
    n = n.replace(/-(\w)/g, (_, c) => c.toUpperCase()).replace(/[^\w$]/g, "_");
    while (seen.has(n)) n += "_" + k;
    seen.add(n);
    return n;
  });
}

export type DrawOpts = { alpha?: number; end?: number; count?: number; start?: number };
export type DrawRecord = { port: string; args: unknown[] };
export type Bindings = ReturnType<typeof bind>;

export function bind(sim: Sim, m: Meta) {
  const { f32, i32, u32 } = sim, shape = shapes(m, () => new Uint8Array(sim.memory.buffer)), cap = sim.layout.max, nAt = sim.layout.state.at >> 2;
  // the record being decoded: its field's current and previous words, and the blend
  let w = 0, pw = 0, a = 1;
  const cur: Read = (j, k) => k === "f" ? f32[w + j] : k === "u" ? u32[w + j] : i32[w + j];
  const blend: Read = (j, k) => k === "f" ? f32[pw + j] + (f32[w + j] - f32[pw + j]) * a : cur(j, k);
  const ports = (m.records ?? []).map(l => ({ key: `${l.device}.${l.port}`, bytes: l.bytes,
    fields: l.fields.map(f => ({ s: shape(f.type), at: f.at >> 2, prev: f.prev === undefined ? -1 : f.prev >> 2 })) }));
  const decode = (p: (typeof ports)[number], word: number) => p.fields.map(f => {
    w = word + f.at;
    if (f.prev < 0 || a === 1) return f.s.get(cur, 0);
    pw = word + f.prev; return f.s.get(blend, 0);
  });
  const tagged = ports.length > 1;
  // every record in [draw, end), in the order the program submitted them
  // An untagged list (one draw-list port) exports no draw_end: pass o.count (records) or o.end (a byte address)
  function walk(visit: (p: (typeof ports)[number], word: number) => void, o: DrawOpts) {
    const end = o.end ?? (o.count !== undefined ? m.draw + o.count * (ports[0]?.bytes ?? 0) : sim.exports.draw_end?.value);
    if (end === undefined) throw new Error("Kiln.bind: an untagged draw list (one draw-list port) has no draw_end export: pass { count } (records written) or { end }");
    if (o.start === undefined && end > m.input) throw new Error("Kiln.bind: draw list overflow");
    a = o.alpha ?? 1;
    let count = 0;
    for (let at = o.start ?? m.draw; at < end; count++) {
      const p = tagged ? ports[u32[at >> 2] - 1] : ports[0];
      if (!p) throw new Error(`Kiln.bind: bad draw record tag ${u32[at >> 2]} at byte ${at}`);
      if (!p.bytes || at + p.bytes > end) throw new Error("Kiln.bind: incomplete draw record");
      visit(p, at >> 2);   // field offsets count the tag word
      at += p.bytes;
    }
    return count;
  }
  const draw = {
    ports: ports.map(p => p.key),
    // on: a handler per port (others are skipped undecoded); returns how many records the list holds
    each(on: Record<string, ((...args: any[]) => void) | undefined>, o: DrawOpts = {}) {
      return walk((p, word) => { const h = on[p.key]; if (h) h(...decode(p, word)); }, o);
    },
    // Decode before dispatching a callback that may draw its own list.
    take(): DrawRecord[] {
      const cursor = sim.exports.draw_end;
      if (!cursor) throw new Error("Kiln.bind: draw.take needs a draw cursor");
      const list = draw.list();
      cursor.value = m.draw;
      return list;
    },
    list(o: DrawOpts = {}) {
      const out: DrawRecord[] = [];
      walk((p, word) => out.push({ port: p.key, args: decode(p, word) }), o);
      return out;
    },
  };

  const actions = m.inputs.flatMap(i => i.actions);
  const input = {
    actions: actions.map(x => ({ name: x.name, kind: x.kind })),
    write(rec: Record<string, unknown>, edges = true) {
      for (const k in rec) if (!actions.some(x => x.name === k || x.name === k.replaceAll("_", "-"))) throw new Error(`unknown input action "${k}"; this program has: ${actions.map(x => `${x.name}:${x.kind}`).join(" ") || "(no input)"}`);
      writeInput(sim, m, actions, rec, edges);
    },
  };

  function enumeration(type: string) {
    const d = m.types?.[type];
    const vs = d?.variants;
    if (!vs?.every(v => v.fields.length === 0)) return;
    const tags = new Map(vs.map((v, i) => [v.name, i]));
    return (value: unknown) => {
      const tag = typeof value === "string" ? tags.get(value)
        : typeof value === "number" && Number.isInteger(value) && value >= 0 && value < vs.length ? value : undefined;
      if (tag === undefined) throw new Error("Kiln.bind: expected a " + type + " variant, got " + String(value));
      return tag;
    };
  }

  // Resource reads are copies. A write replaces the entire value, even for
  // one-field records (one physical word does not imply a scalar).
  const resources: Record<string, any> = {};
  for (const [key, r] of Object.entries(m.resources ?? {})) {
    const s = shape(r.type), word = r.at >> 2, layout = valueShape(m, r.type);
    const base = baseType(m, r.type), encode = enumeration(base);
    const kind: Kind = base === "f32" ? "f" : base === "u32" || base === "Asset" ? "u" : "i";
    Object.defineProperty(resources, key, { enumerable: true,
      get: () => { w = word; return s.get(cur, 0); },
      set: layout.readonly ? undefined : layout.fields || layout.array
        ? (v: unknown) => u32.set(encodeValue(layout, v, key), word)
        : (v: number | boolean | string) => { (kind === "f" ? f32 : kind === "u" ? u32 : i32)[word] = encode ? encode(v) : Number(v); } });
  }
  // Unprefixed live fields, useful for a settings panel or a save slot.
  function group(name: string): Record<string, any> {
    const g = {}, prefix = name + ".";
    for (const key of Object.keys(resources)) if (key.startsWith(prefix))
      Object.defineProperty(g, key.slice(prefix.length), Object.getOwnPropertyDescriptor(resources, key)!);
    if (!Object.keys(g).length) throw new Error("Kiln.bind: no resource " + name);
    return g;
  }
  const columns: Record<string, Float32Array | Int32Array> = {};
  m.columns.forEach((c, k) => { columns[c] = (m.kinds[k] === "f32" ? f32 : i32).subarray(k * cap, (k + 1) * cap); });

  const args: Record<string, number> = {};
  const exports: Record<string, (a?: Record<string, number>) => unknown> = {};
  for (const [name, e] of Object.entries(m.exports))
    exports[name] = (x = {}) => sim.exports[name](u32[nAt], ...e.args.map(p => x[p.port] ?? args[p.port] ?? (p.slot === "f32" ? 1 / 60 : 1)));

  // Decode multi-value Wasm returns with the same shapes as draw records.
  const textInput = sim.exports.call_text && new Uint8Array(sim.memory.buffer,
    sim.exports.call_text.value, sim.exports.call_text_capacity.value);
  const encoder = textInput && new TextEncoder();
  const call: Record<string, (...args: (number | boolean | string)[]) => any> = Object.create(null);
  for (const [name, { inputs, results }] of Object.entries(m.calls ?? {})) {
    const fn = sim.exports["call:" + name];
    if (typeof fn !== "function") throw new Error("Kiln.bind: missing exposed word " + name);
    const fields = results.map(shape);
    const encoders = inputs.map(p => enumeration(p.type));
    const n = fields.reduce((sum, s) => sum + s.n, 0);
    call[name] = (...args) => {
      if (args.length !== inputs.length) throw new Error(name + ": expected " + inputs.length + " arguments, got " + args.length);
      let cursor = 0;
      for (let i = 0; i < encoders.length; i++) {
        if (encoders[i]) args[i] = encoders[i]!(args[i]);
        else if (inputs[i].type === "Text") {
          const value = args[i];
          if (typeof value !== "string") throw new TypeError(name + ": expected a string for " + inputs[i].name);
          const { read, written } = encoder!.encodeInto(value, textInput!.subarray(cursor));
          if (read !== value.length) throw new RangeError(name + ": text arguments exceed " + textInput!.length + " UTF-8 bytes");
          cursor += written;
          args[i] = written;
        }
      }
      const ret = fn(...args);
      if (!fields.length) return;
      const read: Read = (j, kind) => {
        const value = n === 1 ? ret : ret[j];
        return kind === "u" ? value >>> 0 : value;
      };
      if (fields.length === 1) return fields[0].get(read, 0);
      let at = 0;
      return fields.map(s => { const value = s.get(read, at); at += s.n; return value; });
    };
  }

  // Match a record of platform facts to the named parameters of an exposed
  // word. The word chooses which facts to read (including lazy DOM measures).
  function invoke(word: string, facts: Record<string, number | boolean | string>) {
    const fn = call[word];
    if (!fn) throw new Error("Kiln.bind: no exposed word " + word);
    const args = m.calls![word].inputs.map(({ name }) => {
      const value = name ? facts[name] : undefined;
      if (value === undefined) throw new Error(word + ": missing named argument " + (name ?? "(unnamed)"));
      return value;
    });
    return fn(...args);
  }

  // Supplying a count allocates and zeroes the slot, just like Buf.alloc. Views
  // are borrowed until the next allocation of that slot. No snapshot state.
  function view<T extends Uint8Array | Int32Array | Float32Array>(
    ArrayType: { new(memory: ArrayBuffer, at: number, n: number): T; BYTES_PER_ELEMENT: number }, slot: number, count?: number
  ): T {
    const { buffers, buffers_alloc } = sim.exports;
    if (!buffers) throw new Error("this program has no buffers device");
    if (!Number.isInteger(slot) || slot < 0 || slot >= 64) throw new RangeError("bad buffer slot");
    const bytes = ArrayType.BYTES_PER_ELEMENT;
    if (count !== undefined) {
      if (!Number.isInteger(count) || count < 0 || count > sim.memory.buffer.byteLength / bytes) throw new RangeError("bad buffer length");
      buffers_alloc(slot, count, bytes);
    }
    const at = (buffers.value >>> 2) + slot * 4;
    if (u32[at + 2] !== bytes) throw new Error("buffer " + slot + " is unallocated or has the wrong element size");
    return new ArrayType(sim.memory.buffer, u32[at], u32[at + 1]);
  }
  const buffers = {
    bytes: (slot: number, count?: number) => view(Uint8Array, slot, count),
    ints: (slot: number, count?: number) => view(Int32Array, slot, count),
    floats: (slot: number, count?: number) => view(Float32Array, slot, count),
  };

  const events: Record<string, () => Record<string, unknown>[]> = {};
  for (const q of m.events?.queues ?? []) {
    const rec = shape.record(q.fields);
    events[q.name] = () => Array.from({ length: u32[q.count >> 2] }, (_, i) => { w = (q.pending + i * q.stride) >> 2; return rec.get(cur, 0) as Record<string, unknown>; });
  }

  return {
    draw, input, resources, group, columns, exports, args, events, call, invoke, buffers,
    assets: Object.fromEntries((m.assets ?? []).map(x => [x.name, x.handle])) as Record<string, number>,
    get n() { return u32[nAt]; },
    audio: () => { if (!m.audio) throw new Error("this program has no audio-list device"); return readAudio(sim.memory, m.audio); },
    fx: () => { if (!m.fx) throw new Error("this program has no fx-list device"); return readFx(sim.memory, m.fx); },
    // the host commands (src/platform.ts) queued since the last call, decoded; the queue is emptied
    host(): DrawRecord[] {
      const g = sim.exports.host_end as WebAssembly.Global | undefined;
      if (!m.host || !g) return [];
      const out: DrawRecord[] = [];
      walk((p, word) => out.push({ port: p.key, args: decode(p, word) }), { start: m.host.at, end: g.value });
      g.value = m.host.at;
      return out;
    },
  };
}
