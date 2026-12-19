// What a host needs about a compiled program beyond its kiln.snapshot section: column kinds, the input
// record layout (one entry per action: its bit or byte offset), each export's arg ports, scene names and
// the memory addresses (draw list, input record, UI tables, lifecycle). Computed once at build time from
// parse() + compile() of the same source; the pages get it embedded as JSON, the Node tools compute it.
// Type-only imports of the compiler: this file bundles for the browser without it.
import type { Compiled } from "../src/compile";
import type { Program } from "../src/parse";
import type { UiLayout } from "../src/ui";
import type { AudioLayout } from "./audio";
import type { RecordLayout } from "./records";
import { desugarScenes } from "../src/scene";

export type Kind = "f32" | "i32";
export type Action = { name: string; kind: string; bit?: number; at: number }; // at: byte offset of the record word / float
export type Input = { name: string; base: number; actions: Action[] };
export type Meta = {
  columns: string[]; kinds: Kind[]; scenes: string[];
  inputs: Input[];
  exports: Record<string, { args: { port: string; slot: Kind }[] }>; // arg ports after n, in layer order
  draw: number; input: number; max: number; record: number;           // record: bytes of input per tick (with the UI viewport)
  ui?: UiLayout; life?: NonNullable<Compiled["memory"]>["life"];
  audio?: AudioLayout;                                                  // the audio list (src/audio.ts), outside the state
  host?: { at: number; cap: number };                                   // the host command queue (src/platform.ts), outside the state
  persist?: string[];                                                   // resources the page saves between visits (runtime/platform.ts)
  facts?: string[];                                                     // arg ports the host handler fills ("View.width"), src/platform.ts
  fx?: { at: number; cap: number; record: number };                    // the particle burst list (src/fx.ts), outside the state
  records?: RecordLayout[]; tagged?: boolean;                           // draw-list record layouts (src/assets.ts); tagged: read to draw_end
  prev?: Record<string, number>;                                        // interpolated components: their previous-tick columns, outside the state
  assets?: NonNullable<Compiled["assets"]>;                             // asset handles: { handle, name, path, kind }
  resources?: NonNullable<Compiled["memory"]>["resources"];            // resource fields (src/resources.ts): address and type, in the state block
  // for runtime/bind.ts: the shapes of records, enums and components (field names and types), the Str table, the event queues
  types?: Record<string, TypeShape>; strings?: string[]; events?: NonNullable<Compiled["memory"]>["events"];
};
export type TypeShape = { alias?: string; fields?: { name: string; type: string }[]; variants?: { name: string; fields: { name: string; type: string }[] }[] };

// slot kinds of a type, flattened the way compile.ts/lang.ts lay out columns
function slotKinds(prog: Program, t: string): Kind[] {
  if (t === "f32") return ["f32"];
  if (["i32", "u32", "bool", "Entity"].includes(t)) return ["i32"];
  if (t === "v2") return ["f32", "f32"];
  if (t === "v3") return ["f32", "f32", "f32"];
  const arr = /^(.+)\[(\d+)\]$/.exec(t); // T[N]: the length, then the elements
  if (arr) return ["i32", ...Array.from({ length: +arr[2] }, () => slotKinds(prog, arr[1])).flat()];
  const rf = prog.refines?.find(r => r.name === t); // a refinement type is laid out as its base (src/spec.ts)
  if (rf) return slotKinds(prog, rf.base);
  const td = prog.typedefs.find(d => d.name === t);
  if (td?.kind === "record") return td.fields.flatMap(f => slotKinds(prog, f.type));
  if (td?.kind === "enum") {
    const per = td.variants.map(v => v.fields.flatMap(f => slotKinds(prog, f.type)));
    const ni = Math.max(0, ...per.map(s => s.filter(k => k === "i32").length)), nf = Math.max(0, ...per.map(s => s.filter(k => k === "f32").length));
    return ["i32", ...Array<Kind>(ni).fill("i32"), ...Array<Kind>(nf).fill("f32")];
  }
  const comp = prog.components.find(c => c.name === t);
  if (comp) return comp.fields ? comp.fields.flatMap(f => slotKinds(prog, f.type)) : slotKinds(prog, comp.type!);
  throw new Error(`unknown type ${t}`);
}

// i32/u32/f32 input actions: numbers the page sets (Kiln.game's input.set), held until changed, never clamped
export const isValue = (kind: string) => kind === "i32" || kind === "u32" || kind === "f32";

// prog: parse() of the source c was compiled from (scenes are desugared here, as compile() does)
export function meta(prog: Program, c: Compiled): Meta {
  const mem = c.memory!;
  if (prog.scenes.length && !prog.words.some(w => w.name === "tick")) desugarScenes(prog, () => {});
  const kinds = prog.components.flatMap(comp => slotKinds(prog, comp.name));
  if (kinds.length !== mem.columns.length) throw new Error(`internal: ${kinds.length} column kinds for ${mem.columns.length} columns`);
  // input records, laid out as compile.ts does: u32 held bits, u32 edge bits, f32 per axis, 2 f32 per point, 4 bytes per value
  let at = mem.input;
  const inputs = prog.inputs.map(inp => {
    let held = 0, edge = 0, off = at + 8;
    const actions = inp.actions.map(a =>
      a.kind === "held" ? { name: a.name, kind: a.kind, bit: held++, at }
      : a.kind === "axis" || isValue(a.kind) ? { name: a.name, kind: a.kind, at: (off += 4) - 4 }
      : a.kind === "point" ? { name: a.name, kind: a.kind, at: (off += 8) - 8 }
      : { name: a.name, kind: a.kind, bit: edge++, at: at + 4 });
    const r = { name: inp.name, base: at, actions };
    at = off;
    return r;
  });
  // export parameters: (n, ...arg ports of the devices the word needs, in layer order)
  const argPorts: { device: string; port: string; slot: Kind; host: boolean }[] = [];
  for (const e of prog.layers.flatMap(l => l.entries)) {
    if (e.handler.text !== "arg" && e.handler.text !== "host") continue;
    for (const p of prog.devices.find(d => d.name === e.device.text)?.ports ?? [])
      if (p.sig.outs.length === 1 && !p.sig.ins.length && !argPorts.some(a => a.device === e.device.text && a.port === p.name))
        argPorts.push({ device: e.device.text, port: p.name, slot: slotKinds(prog, p.sig.outs[0].type)[0], host: e.handler.text === "host" });
  }
  const exports: Meta["exports"] = {};
  for (const e of prog.exports) {
    const needs = new Set((prog.words.find(w => w.name === e.text)?.sig.needs ?? []).map(t => t.text));
    exports[e.text] = { args: argPorts.filter(a => needs.has(a.device)).map(a => ({ port: `${a.device}.${a.port}`, slot: a.slot })) };
  }
  const nf = (fs: { name: string; type: string }[]) => fs.map(f => ({ name: f.name, type: f.type }));
  const types: Record<string, TypeShape> = Object.fromEntries([
    ...prog.typedefs.map(d => [d.name, d.kind === "record" ? { fields: nf(d.fields) } : { variants: d.variants.map(v => ({ name: v.name, fields: nf(v.fields) })) }]),
    ...prog.components.map(c => [c.name, c.fields ? { fields: nf(c.fields) } : { alias: c.type! }]),
  ]);
  // a draw-list port's parameter names, when its signature names them ( pos:v2 size:v2 -- )
  const records = mem.records?.map(r => {
    const ins = prog.devices.find(d => d.name === r.device)?.ports.find(p => p.name === r.port)?.sig.ins ?? [];
    return { ...r, fields: r.fields.map((f, k) => ins[k]?.name ? { ...f, name: ins[k].name } : f) };
  });
  return { columns: mem.columns, kinds, scenes: prog.scenes.map(s => s.name), inputs, exports,
    draw: mem.draw, input: mem.input, max: mem.max, record: mem.ui ? mem.ui.record : at - mem.input,
    ...(mem.ui && { ui: mem.ui }), ...(mem.life && { life: mem.life }), ...(mem.audio && { audio: mem.audio }), ...(mem.host && { host: mem.host }), ...(mem.persist?.length && { persist: mem.persist }),
    ...(argPorts.some(a => a.host) && { facts: argPorts.filter(a => a.host).map(a => `${a.device}.${a.port}`) }), ...(mem.fx && { fx: mem.fx }),
    ...(records && { records, tagged: !!mem.tagged }), ...(mem.prev && { prev: mem.prev }), ...(c.assets?.length && { assets: c.assets }), ...(mem.resources && { resources: mem.resources }),
    types, ...(c.strings?.length && { strings: c.strings }), ...(mem.events && { events: mem.events }) };
}
