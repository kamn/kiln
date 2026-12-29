// Events: typed messages between systems, double-buffered per tick.
//
//   event Hit { rock:Entity at:v2 } cap 64      # cap is optional (default 256)
//
// declares a record type Hit (the event's fields) and a built-in device Hit (no layer entry):
//   Hit.emit ( rock:Entity at:v2 -- )   queue one event for the NEXT frame; needs +Hit
//   [ on-hit ] each-event                ( World -- World ) +Hit: call on-hit ( h:Hit -- ) once per event
//                                        delivered this frame, in emission order
//
// Timing (double buffer). A frame is one call of an export whose word needs +Hit. At its start the pending
// queue becomes the read queue (memory.copy) and pending is emptied. So an event emitted during frame k is
// read during frame k+1, wherever the emitter and the reader sit in the tick: system order inside a tick
// never decides whether a reader sees an event, a reader that emits the same event can't loop, and at a
// tick boundary the whole event state is one pending queue per type, which is what a snapshot needs.
// Overflow: an emit past cap is dropped and counted (a u32 `dropped` per type, in the state). No !Full:
// every emitter would have to declare and catch it, and a dropped message is visible to the host.
//
// Memory (layout in compile output memory.events), relative to a base global, little-endian:
//   state part, per type in declaration order: u32 count, u32 dropped, cap * stride pending records
//   read part, per type: u32 count, cap * stride records (scratch: rebuilt at every frame start, not state)
// Records are the fields' slots, 4 bytes each. Pending records past count are always zero, so equal
// histories give equal bytes (and hashes). The state part is in the snapshot, the hash and migration.
// empty-world zeroes the whole region, as a fresh instance has it. Programs without events get none of this.
import type { Param, Program, Tok, Word } from "./parse";
import { op, type Module, type Slot } from "./wasm";
import { litValue } from "./lang";

export const EVENT_CAP = 256;
export type EventDecl = { name: string; tok: Tok; fields: { name: string; type: string }[]; cap?: Tok };
export type EventSnap = { range: [number, number]; queues: { name: string; cap: number; slots: Slot[]; fields: string[]; types: string[] }[] };
export type EventLayout = { at: number; queues: { name: string; cap: number; stride: number; fields: { name: string; type: string }[]; slots: Slot[]; count: number; dropped: number; pending: number; read: number }[] };
export type EventExpect = { event: string; slots: Slot[]; records: (number | null)[][] };

export function parseEvent(next: () => Tok, peek: () => Tok, fields: () => { name: string; type: string }[], err: (t: Tok, msg: string, fix: string) => Error): EventDecl {
  const n = next();
  if (peek().text !== "{") throw err(peek(), `event ${n.text} needs its fields in braces`, `write event ${n.text} { a:Entity b:f32 } (or { } for none)`);
  const d: EventDecl = { name: n.text, tok: n, fields: fields() };
  if (peek().text === "cap") {
    next(); d.cap = next();
    if (!/^\d+$/.test(d.cap.text) || +d.cap.text < 1) throw err(d.cap, `cap takes a positive integer, found "${d.cap.text}"`, `write event ${n.text} { ... } cap 64`);
  }
  return d;
}

type Q = { name: string; tok: Tok; cap: number; slots: Slot[]; stride: number; at: number; read: number; fields: { name: string; type: string }[] };
type TypeDef = { slots: Slot[]; fields?: unknown[] };

export function makeEvents(prog: Program, m: Module, types: Map<string, TypeDef>, record: (fs: { name: string; type: string }[], tok: Tok) => TypeDef, fail: (code: string, tok: Tok, fix: string) => Error) {
  const qs: Q[] = [];
  for (const e of prog.events) {
    if (types.has(e.name) || prog.devices.some(d => d.name === e.name)) throw fail("K100", e.tok, `${e.name} is already a type or device; rename the event`);
    const d = record(e.fields, e.tok);
    types.set(e.name, d);
    qs.push({ name: e.name, tok: e.tok, cap: e.cap ? +e.cap.text : EVENT_CAP, slots: d.slots, stride: 4 * d.slots.length, at: 0, read: 0, fields: e.fields });
    const ins: Param[] = e.fields.map(f => ({ name: f.name, type: f.type, tok: e.tok }));
    prog.devices.push({ name: e.name, tok: e.tok, ports: [{ name: "emit", tok: e.tok, sig: { ins, outs: [], needs: [], fails: [] } }] });
  }
  // offsets: the state parts first (one contiguous snapshot range), then the read parts
  let off = 0;
  for (const q of qs) { q.at = off; off += 8 + q.cap * q.stride; }
  const stateBytes = off;
  for (const q of qs) { q.read = off; off += 4 + q.cap * q.stride; }
  const total = off;
  const base = qs.length ? m.globals.push("i32") - 1 : -1;
  const byName = new Map(qs.map(q => [q.name, q]));
  let at = -1, api: any;
  const I: Slot = "i32", B = () => op.gget(base);
  const ld = (o: number) => [...B(), ...op.load(I, o)];

  // Hit.emit: append a record, or count a drop. Locals: params, then n (count), a (record address)
  const port = (q: Q): number[] => {
    const np = q.slots.length, n = np, a = np + 1;
    const code = [
      ...ld(q.at), ...op.set(n),
      ...op.get(n), ...op.i32(q.cap), 0x4f, 0x04, 0x40,                          // full: dropped + 1, return
        ...B(), ...ld(q.at + 4), ...op.i32(1), 0x6a, ...op.store(I, q.at + 4), 0x0f,
      0x0b,
      ...B(), ...op.get(n), ...op.i32(q.stride), 0x6c, 0x6a, ...op.set(a),
      ...q.slots.flatMap((s, j) => [...op.get(a), ...op.get(j), ...op.store(s, q.at + 8 + 4 * j)]),
      ...B(), ...op.get(n), ...op.i32(1), 0x6a, ...op.store(I, q.at),
    ];
    return op.call(m.funcs.push({ type: m.type(q.slots, []), nparams: np, locals: [...q.slots, I, I], code }) - 1);
  };
  const bytes = (q: Q) => [...ld(q.at), ...op.i32(q.stride), 0x6c];
  // frame start: pending -> read, then empty pending (zeroed, so stale records never reach the state)
  const swap = (q: Q) => [
    ...B(), ...op.i32(q.read + 4), 0x6a, ...B(), ...op.i32(q.at + 8), 0x6a, ...bytes(q), 0xfc, 10, 0, 0,
    ...B(), ...ld(q.at), ...op.store(I, q.read),
    ...B(), ...op.i32(q.at + 8), 0x6a, ...op.i32(0), ...bytes(q), 0xfc, 11, 0,
    ...B(), ...op.i32(0), ...op.store(I, q.at),
  ];

  // [ reader ] each-event: the reader is one word ( h:Event -- )
  const each = (ctx: any, quot: { body: { kind: string; tok: Tok }[] }) => {
    const wi = quot.body.length === 1 && quot.body[0].kind === "word" ? api.words.get(quot.body[0].tok.text) : undefined;
    const w: Word | undefined = wi?.w, q = w && w.sig.ins.length === 1 ? byName.get(w.sig.ins[0].type) : undefined;
    if (!wi || !q || w!.sig.outs.length)
      throw api.kerr("K101", ctx, `each-event takes a quotation holding exactly one reader word ( h:Event -- ), e.g. [ on-hit ] each-event with : on-hit ( h:Hit -- ) ... ;${qs.length ? ` Events: ${qs.map(q => q.name).join(" ")}` : " Declare one with event Name { fields }"}`);
    api.take(ctx, ["World"]);
    api.push(ctx, "World");
    ctx.at = { tok: quot.body[0].tok, stack: [...ctx.stack.items] };
    api.effect(ctx, ctx.needs, q.name);
    for (const n of wi.needs) api.effect(ctx, ctx.needs, n);
    for (const e of wi.fails) api.effect(ctx, ctx.fails, e);
    const i = api.local(ctx, I), a = api.local(ctx, I);
    api.emit(ctx, op.i32(0), op.set(i), [0x02, 0x40, 0x03, 0x40], op.get(i), ld(q.read), [0x4f, 0x0d, 1],
      B(), op.get(i), op.i32(q.stride), [0x6c, 0x6a], op.set(a),
      q.slots.flatMap((s, j) => [...op.get(a), ...op.load(s, q.read + 4 + 4 * j)]), op.call(api.fn(ctx, wi)));
    if (wi.fails.size) api.failCheck(ctx, 2);
    api.emit(ctx, op.get(i), op.i32(1), [0x6a], op.set(i), [0x0c, 0, 0x0b, 0x0b]);
  };

  return {
    has: (name: string) => byName.has(name),
    // every event device's port code, keyed Device.port as compile.ts's portCode map is
    ports: () => qs.map(q => [`${q.name}.emit`, port(q)] as const),
    // start of an export: one frame for each event type its word needs
    frame: (needs: Set<string>) => qs.filter(q => needs.has(q.name)).flatMap(swap),
    clear: () => qs.length ? [...B(), ...op.i32(0), ...op.i32(total), 0xfc, 11, 0] : [], // empty-world
    each,
    place(start: number) {
      if (!qs.length) return start;
      at = Math.ceil(start / 16) * 16;
      m.ginit[base] = at;
      return at + total;
    },
    snap: (schema: (name: string) => { fields: string[]; types: string[] }): EventSnap | undefined => qs.length
      ? { range: [at, at + stateBytes], queues: qs.map(q => ({ name: q.name, cap: q.cap, slots: q.slots, ...schema(q.name) })) }
      : undefined,
    layout: (): EventLayout | undefined => qs.length ? { at, queues: qs.map(q => ({ name: q.name, cap: q.cap, stride: q.stride, fields: q.fields, slots: q.slots,
      count: at + q.at, dropped: at + q.at + 4, pending: at + q.at + 8, read: at + q.read })) } : undefined,
    // a test's `emits Hit { Hit 3 1.0 2.0  Hit 4 _ _ }`: the pending records after the test's quotation, in
    // emission order; each record starts with the event name, then one value per slot; _ matches any value
    emits(t: { emits?: { device: Tok; toks: Tok[] } }, consts: Program["consts"], assets: Map<string, number>): EventExpect {
      const e = t.emits!, q = byName.get(e.device.text)!, records: (number | null)[][] = [];
      const shape = `${q.name} ${q.slots.map((_, k) => `v${k + 1}`).join(" ")}`.trim();
      const close = () => { if (records.length && records.at(-1)!.length !== q.slots.length)
        throw fail("K101", e.device, `each record is ${shape}: ${q.slots.length} value(s) for ${q.fields.map(f => `${f.name}:${f.type}`).join(" ") || "no fields"}; found ${records.at(-1)!.length}. Use _ for any value`); };
      for (const tok of e.toks) {
        if (tok.text === q.name) { close(); records.push([]); continue; }
        if (!records.length) throw fail("K100", tok, `start each emitted record with the event name, e.g. emits ${q.name} { ${shape} }`);
        if (tok.text === "_") { records.at(-1)!.push(null); continue; }
        const v = assets.has(tok.text) ? assets.get(tok.text)! : litValue(consts.get(tok.text)?.value.text ?? tok.text)?.value;
        if (v === undefined) throw fail("K110", tok, `unknown value ${tok.text} in emits; use a number, true/false, a const, an asset name or _`);
        records.at(-1)!.push(v);
      }
      close();
      return { event: q.name, slots: q.slots, records };
    },
    set api(a: unknown) { api = a; },
  };
}

// the pending records of one event type (runtime side, used by kiln test and host code)
export function readEvents(memory: WebAssembly.Memory, L: EventLayout, name: string) {
  const q = L.queues.find(q => q.name === name)!, d = new DataView(memory.buffer);
  const count = d.getUint32(q.count, true);
  const records = Array.from({ length: count }, (_, i) => q.slots.map((s, j) => { const p = q.pending + i * q.stride + 4 * j; return s === "f32" ? d.getFloat32(p, true) : d.getInt32(p, true); }));
  return { count, dropped: d.getUint32(q.dropped, true), records };
}

// compare a test's expectation to the records it emitted; null = match
export function matchEvents(want: EventExpect, got: number[][]): string | null {
  const show = (rs: (number | null)[][]) => `{ ${rs.map(r => [want.event, ...r.map(v => v === null ? "_" : +v.toPrecision(7))].join(" ")).join("  ")} }`;
  const same = (v: number | null, g: number, s: Slot) => v === null || (s === "f32" ? Math.fround(v) === g || (Number.isNaN(v) && Number.isNaN(g)) : (v | 0) === (g | 0));
  const ok = want.records.length === got.length && want.records.every((r, i) => r.every((v, j) => same(v, got[i][j], want.slots[j])));
  return ok ? null : `expected ${want.event} ${show(want.records)} but the test emitted ${want.event} ${show(got)}`;
}
