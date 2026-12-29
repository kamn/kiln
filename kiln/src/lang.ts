// Records, enums + match, u32, Kiln-written handlers, named layers and provide.
// compile.ts calls in at a handful of hook points; everything else lives here.
import type { Handler, Node, Program, Tok, Word } from "./parse";
import { op, type Func, type Module, type Slot } from "./wasm";
import type { KilnError, TypeDef } from "./compile";
import type { Snap } from "./snap";

const F = "f32", I = "i32", U = "u32";

// u32 is an i32 slot that is assignable to i32 (so i+ i* i= keep working and keep the u32 type).
export const U32_OPS: Record<string, [string[], string, number[]]> = {
  xor: [[U, U], U, [0x73]], shl: [[U, I], U, [0x74]], shr: [[U, I], U, [0x76]], // shr is logical
  "u>f": [[U], F, [0xb3]],
  "u32>unit": [[U], F, [0x41, 8, 0x76, 0xb3, ...op.f32(2 ** -24), 0x94]], // top 24 bits / 2^24, in [0, 1)
};

// compile-time value of a literal token (layer arguments, state initial values)
export const litValue = (x: string): { type: string; value: number } | undefined => {
  let r;
  if ((r = /^(\d+)u$/.exec(x))) return { type: U, value: +r[1] };
  if ((r = /^0x([0-9a-fA-F]+)u?$/.exec(x))) return { type: U, value: parseInt(r[1], 16) };
  if (/^-?\d+$/.test(x)) return { type: I, value: +x };
  if (/^-?\d+\.\d+$/.test(x)) return { type: F, value: +x };
  if ((r = /^(-?\d+(?:\.\d+)?)\/(-?\d+(?:\.\d+)?)$/.exec(x))) return { type: F, value: +r[1] / +r[2] };
  if (x === "true" || x === "false") return { type: "bool", value: x === "true" ? 1 : 0 };
};

type Field = { name: string; type: string; at: number };
type Variant = { name: string; tag: number; fields: Field[]; map: number[] }; // map: payload slot j -> enum slot
type EnumInfo = { name: string; variants: Variant[] };
export type Inst = { id: string; layer: string; state: Map<string, { at: number; type: string; slot: Slot; value: number }>; args: Map<string, Tok>; words: Map<string, string> };
export type Env = Map<string, Inst>; // device -> Kiln handler instance
type LayerInfo = { name: string; devices: Set<string>; env: Env };
type At = { tok: Tok; stack: string[] };
type WordInfo = { w: Word; fn: number; needs: Set<string>; fails: Set<string> };
type Stack = { items: string[]; min: number; diverged: boolean };
type Ctx = { word: string; scope: Map<string, { type: string; locals: number[] }>; needs: Map<string, At>; env: Env; stack: Stack; at: At };
type Tools = {
  record: (fs: { name: string; type: string }[], tok: Tok) => TypeDef;
  def: (t: string, tok: Tok) => TypeDef;
  guard: (f: () => void) => void;
  mk: (code: string, word: string | null, at: At, fix: string, extra?: object) => KilnError;
  KErr: new (e: KilnError) => unknown;
  errors: KilnError[];
  snap: Snap; // handler state lives in the snapshot state block (src/snap.ts)
};
// closures from inside compile(), bound once they exist
export type Api = {
  take: (ctx: any, ts: string[]) => string[]; push: (ctx: any, ...ts: string[]) => void; emit: (ctx: any, ...bs: number[][]) => void;
  spill: (ctx: any, t: string) => number[]; slots: (ts: string[]) => Slot[]; literal: (ctx: any, x: string) => boolean;
  branch: (ctx: any, body: Node[], depth: number) => { code: number[]; st: Stack }; nodes: (ctx: any, ns: Node[]) => void;
  finish: (ctx: any, items: string[] | undefined, low: number) => void; kerr: (code: string, ctx: any, fix: string, extra?: object) => unknown;
  words: Map<string, WordInfo>; portCode: Map<string, number[]>; compileWord: (wi: WordInfo, f: Func, env: Env) => void;
};

export function makeLang(prog: Program, m: Module, types: Map<string, TypeDef>, t: Tools) {
  let api!: Api;
  const fail = (code: string, tok: Tok, fix: string, word: string | null = null) => new t.KErr(t.mk(code, word, { tok, stack: [] }, fix));
  const enums = new Map<string, EnumInfo>();
  const variants = new Map<string, { en: EnumInfo; v: Variant }>();
  const slotNames = new Map<TypeDef, string[]>();
  slotNames.set(types.get("EntityRef")!, ["id", "generationLo", "generationHi"]);
  const taken = (name: string, tok: Tok) => {
    if (types.has(name) || variants.has(name)) throw fail("K100", tok, `${name} is already defined; rename one`);
  };

  // ---- types: u32, records, enums (in source order, so a type must be declared before it is used) ----
  types.set(U, { slots: [I], under: I });
  for (const d of prog.typedefs) t.guard(() => {
    taken(d.name, d.tok);
    if (d.kind === "record") { types.set(d.name, t.record(d.fields, d.tok)); return; }
    // enum: slot 0 is the tag (variant index); payloads share a union of slots, i32 slots first, then f32.
    // A variant's k-th i32 slot is union i32 slot k, its k-th f32 slot is union f32 slot k. Unused slots are 0.
    const flat = d.variants.map(v => v.fields.flatMap(f => t.def(f.type, v.tok).slots));
    const nI = Math.max(0, ...flat.map(s => s.filter(x => x === I).length)), nF = Math.max(0, ...flat.map(s => s.filter(x => x === F).length));
    const en: EnumInfo = { name: d.name, variants: [] };
    d.variants.forEach((v, tag) => {
      taken(v.name, v.tok);
      let ci = 0, cf = 0, at = 0;
      const fields = v.fields.map(f => ({ ...f, at: (at += types.get(f.type)!.slots.length) - types.get(f.type)!.slots.length }));
      const vi: Variant = { name: v.name, tag, fields, map: flat[tag].map(s => (s === I ? 1 + ci++ : 1 + nI + cf++)) };
      en.variants.push(vi);
      variants.set(v.name, { en, v: vi });
    });
    const td: TypeDef = { slots: [I, ...Array(nI).fill(I), ...Array(nF).fill(F)] };
    slotNames.set(td, ["tag", ...Array.from({ length: nI }, (_, k) => `i${k}`), ...Array.from({ length: nF }, (_, k) => `f${k}`)]);
    types.set(d.name, td);
    enums.set(d.name, en);
  });
  const enumOf = (ty: string): EnumInfo | undefined => enums.get(ty) ?? (types.get(ty)?.under ? enumOf(types.get(ty)!.under!) : undefined);

  // column names for a component: Pos.x, Spin.axis.x, Hit.a, Ship.tag, Ship.i0 ...
  const columnNames = (p: string, d: TypeDef): string[] =>
    d.fields ? d.fields.flatMap(f => columnNames(`${p}.${f.name}`, types.get(f.type)!))
    : d.array ? [`${p}.len`, ...Array.from({ length: d.array.cap }, (_, k) => columnNames(`${p}.${k}`, types.get(d.array!.elem)!)).flat()] // src/arrays.ts
    : d.under ? columnNames(p, types.get(d.under)!)
    : slotNames.get(d)?.map(s => `${p}.${s}`) ?? (d.slots.length === 1 ? [p] : d.slots.map((_, j) => `${p}.${j}`));

  // Save the meaning of each word alongside its physical i32/f32 storage. Use the
  // compiler's resolved types for both components and resources, including aliases.
  const slotTypes = (name: string): string[] => {
    if (name === "EntityRef") return ["ref:id", "ref:lo", "ref:hi"];
    if ([I, U, F, "bool", "Entity", "Asset"].includes(name)) return [name];
    const d = types.get(name)!;
    if (d.under) return slotTypes(d.under);
    if (d.fields) return d.fields.flatMap(f => slotTypes(f.type));
    if (d.array) {
      const { elem, cap } = d.array, el = slotTypes(elem);
      return ["len:" + cap, ...Array(cap).fill(el).flat()];
    }
    const en = enums.get(name);
    return en ? ["enum:" + en.variants.map(v => v.name).join("|"), ...d.slots.slice(1)] : d.slots;
  };

  // ---- handlers and layers ----
  const layers = new Map<string, LayerInfo>();
  const instByWord = new Map<string, Inst>();
  const kilnDevices = new Set<string>();
  const handlerDefs = new Map<string, Handler>(prog.handlers.map(h => [h.name, h]));
  let defaultEnv: Env = new Map();
  const sigText = (w: { sig: Word["sig"] }) => `( ${w.sig.ins.map(p => p.type).join(" ")} -- ${w.sig.outs.map(p => p.type).join(" ")} )`;

  // one instance per layer entry: its own state globals and its own copy of each handler word
  const handlers = (devices: Map<string, { name: string; ports: { name: string; tok: Tok; sig: Word["sig"] }[] }>) => {
    for (const l of prog.layers) {
      if (layers.has(l.name)) { t.errors.push(t.mk("K100", null, { tok: l.tok, stack: [] }, `layer ${l.name} is declared twice; rename one`)); continue; }
      const L: LayerInfo = { name: l.name, devices: new Set(), env: new Map() };
      layers.set(l.name, L);
      for (const e of l.entries) t.guard(() => {
        L.devices.add(e.device.text);
        const h = handlerDefs.get(e.handler.text), d = devices.get(e.device.text);
        if (!h || !d) return; // built-in handler (arg, draw-list) or unknown device: compile.ts reports those
        if (h.device.text !== d.name) throw fail("K101", e.handler, `handler ${h.name} is for ${h.device.text}, not ${d.name}`);
        if (e.args.length !== h.params.length)
          throw fail("K101", e.handler, `handler ${h.name} takes ( ${h.params.map(p => p.tok.text).join(" ")} ); write ${d.name} ${h.params.map(p => `<${p.type}>`).join(" ")} ${h.name}`);
        const args = new Map<string, Tok>();
        h.params.forEach((p, j) => {
          const v = litValue(e.args[j].text);
          if (v?.type !== p.type) throw fail("K101", e.args[j], `${h.name} parameter ${p.name} is ${p.type}; pass a ${p.type} literal (42u, 7, 1.5, 1/60, true)`);
          args.set(p.name ?? p.type, e.args[j]);
        });
        const inst: Inst = { id: `${h.name}@${l.name}`, layer: l.name, state: new Map(), args, words: new Map() };
        for (const s of h.state) {
          const ty = t.def(s.type, s.tok), init = args.get(s.init.text) ?? s.init, v = litValue(init.text);
          if (ty.slots.length !== 1) throw fail("K101", s.tok, `handler state must be a scalar (i32 u32 f32 bool); ${s.name} is ${s.type}`);
          if (v?.type !== s.type) throw fail("K101", s.init, `state ${s.name} is ${s.type}; initialise it with a ${s.type} literal or a ${s.type} parameter`);
          const at = t.snap.alloc(`${inst.id}.${s.name}`, ty.slots[0], v.value, s.type);
          inst.state.set(s.name, { at, type: s.type, slot: ty.slots[0], value: v.value });
        }
        for (const w of h.words) if (!d.ports.some(p => p.name === w.name))
          throw fail("K110", w.tok, `${d.name} has no port ${w.name}; a handler defines only its device's ports: ${d.ports.map(p => p.name).join(" ")}`);
        for (const p of d.ports) {
          const w = h.words.find(w => w.name === p.name);
          if (!w) throw fail("K110", h.tok, `handler ${h.name} must define every port of ${d.name}; add : ${p.name} ${sigText(p)} ... ;`);
          if (sigText(w) !== sigText(p)) throw fail("K101", w.tok, `${d.name}.${p.name} is ${sigText(p)}; make ${h.name}'s ${p.name} match`);
          if (w.sig.needs.length || w.sig.fails.length) throw fail("K100", w.tok, `handler words cannot declare needs or fails; remove them from ${w.name}`);
          const name = `${h.name}.${p.name}@${l.name}`;
          prog.words.push({ ...w, name });
          instByWord.set(name, inst);
          inst.words.set(p.name, name);
        }
        L.env.set(d.name, inst);
        kilnDevices.add(d.name);
      });
    }
    defaultEnv = layers.get(prog.layers[0]?.name)?.env ?? new Map();
  };
  const reset = (ctx: Ctx, L: LayerInfo) => { // provide starts the layer's handlers from their initial state
    for (const inst of L.env.values())
      for (const s of inst.state.values()) api.emit(ctx, t.snap.store(s.at, s.slot, s.slot === I ? op.i32(s.value | 0) : op.f32(s.value)));
  };

  // code for a port call: a direct call to the Kiln handler in scope, else the host layer's built-in code
  const portCode = (ctx: Ctx, dev: string, name: string) => {
    const inst = ctx.env.get(dev);
    if (inst) return op.call(api.words.get(inst.words.get(name)!)!.fn);
    // a Kiln-handled device outside its layer: unreachable; exports, tests and provide check coverage
    return api.portCode.get(`${dev}.${name}`) ?? (kilnDevices.has(dev) ? [0x00] : undefined);
  };

  // words that need a Kiln-handled device are compiled once per handler choice
  const specialized = new Map<string, number>();
  const pending: { wi: WordInfo; f: number; env: Env }[] = [];
  const fn = (env: Env, wi: WordInfo) => {
    const ds = [...wi.needs].sort(), key = (e: Env) => ds.map(d => e.get(d)?.id ?? "").join(",");
    if (key(env) === key(defaultEnv)) return wi.fn;
    const k = `${wi.w.name}|${key(env)}`;
    if (!specialized.has(k)) {
      const base = m.funcs[wi.fn], e2: Env = new Map(defaultEnv);
      for (const d of ds) env.get(d) ? e2.set(d, env.get(d)!) : e2.delete(d);
      specialized.set(k, m.funcs.push({ type: base.type, nparams: base.nparams, locals: base.locals.slice(0, base.nparams), code: [] }) - 1);
      pending.push({ wi, f: specialized.get(k)!, env: e2 });
    }
    return specialized.get(k)!;
  };
  const flush = () => {
    while (pending.length) {
      const p = pending.shift()!, n = t.errors.length;
      t.guard(() => api.compileWord(p.wi, m.funcs[p.f], p.env));
      t.errors.length = n; // the default instance already reported any error in this body
    }
  };

  // needs a boundary (export, test) leaves for its layer to handle; returns K102 errors for the ones it can't
  const uncovered = (needs: Map<string, At>, layer: string | undefined, word: string) => {
    const L = layers.get(layer ?? prog.layers[0]?.name);
    // input devices, resources, event devices and the built-in Ui, Scene and World devices (src/ui.ts, src/scene.ts, src/entity.ts, src/resources.ts, src/events.ts) need no layer entry
    return [...needs].filter(([n]) => n !== "Ui" && n !== "Scene" && n !== "World" && !prog.inputs.some(i => i.name === n) && !prog.resources.some(r => r.name === n) && !prog.events.some(e => e.name === n) && !L?.devices.has(n)).map(([n, at]) =>
      t.mk("K102", word, at, L ? `layer ${L.name} has no handler for ${n}; add "${n} <handler>" to it, ${word.startsWith("test ") ? "" : `export ${word} with a layer that has one, `}or wrap the call in [ ... ] Layer provide`
        : `declare a layer with a handler for ${n}`, { message: `${word} needs ${n}` }));
  };

  // ---- word hook: variant constructors, handler state (s, set-s) and handler parameters ----
  const word = (ctx: Ctx, tok: Tok): boolean => {
    const x = tok.text, inst = instByWord.get(ctx.word);
    if (inst) {
      const s = inst.state.get(x), set = x.startsWith("set-") ? inst.state.get(x.slice(4)) : undefined, a = inst.args.get(x);
      if (s) { api.emit(ctx, t.snap.load(s.at, s.slot)); api.push(ctx, s.type); return true; }
      if (set) { api.take(ctx, [set.type]); const l = api.spill(ctx, set.type); api.emit(ctx, t.snap.store(set.at, set.slot, op.get(l[0]))); return true; }
      if (a) return api.literal(ctx, a.text);
    }
    const vr = variants.get(x);
    if (!vr) return false;
    const { en, v } = vr, fts = v.fields.map(f => f.type);
    api.take(ctx, fts);
    const ls = [...fts].reverse().map(ft => api.spill(ctx, ft)).reverse().flat();
    api.emit(ctx, op.i32(v.tag), ...types.get(en.name)!.slots.slice(1).map((s, k) => (v.map.indexOf(k + 1) >= 0 ? op.get(ls[v.map.indexOf(k + 1)]) : op.zero(s))));
    api.push(ctx, en.name);
    return true;
  };

  // ---- e { A [ ... ] B [ ... ] } match: an if/else chain on the tag; each arm gets its variant's fields ----
  const match = (ctx: Ctx, ns: Node[], i: number): number => {
    const n = ns[i] as Extract<Node, { kind: "arms" }>, nx = ns[i + 1];
    if (nx?.kind !== "word" || nx.tok.text !== "match") throw api.kerr("K100", ctx, "a { Variant [ ... ] } block must be followed by match");
    ctx.at = { tok: nx.tok, stack: [...ctx.stack.items] };
    const [ty] = api.take(ctx, ["*"]), en = enumOf(ty);
    if (!en) throw api.kerr("K101", ctx, `match takes an enum value; found ${ty}`, { expected: ["enum"], found: [ty] });
    const seen = new Set<string>();
    for (const a of n.arms) {
      if (!en.variants.some(v => v.name === a.tok.text)) {
        ctx.at = { tok: a.tok, stack: ctx.at.stack };
        throw api.kerr("K110", ctx, `${a.tok.text} is not a variant of ${en.name}; its variants are: ${en.variants.map(v => v.name).join(" ")}`);
      }
      if (seen.has(a.tok.text)) throw api.kerr("K100", ctx, `${a.tok.text} has two arms; remove one`);
      seen.add(a.tok.text);
    }
    const missing = en.variants.filter(v => !seen.has(v.name)).map(v => v.name);
    if (missing.length) throw api.kerr("K108", ctx, `add an arm for each missing variant: ${missing.map(v => `${v} [ ... ]`).join(" ")}`, { missing });
    const ls = api.spill(ctx, ty), h = ctx.stack.items.length, last = n.arms.length - 1;
    const arms = n.arms.map((a, k) => {
      const v = en.variants.find(v => v.name === a.tok.text)!, saved = ctx.scope;
      // the fields are pushed by hidden names (Dead.timer) bound to the enum's union slots
      const hidden = v.fields.map((f, fi) => {
        const name = `${v.name}.${f.name || fi}`, len = types.get(f.type)!.slots.length;
        ctx.scope = ctx.scope === saved ? new Map(saved) : ctx.scope;
        ctx.scope.set(name, { type: f.type, locals: Array.from({ length: len }, (_, j) => ls[v.map[f.at + j]]) });
        return { kind: "word" as const, tok: { ...a.tok, text: name } };
      });
      try { return { tag: v.tag, ...api.branch(ctx, [...hidden, ...a.body], k < last ? k + 1 : last) }; } finally { ctx.scope = saved; }
    });
    const live = arms.filter(r => !r.st.diverged);
    for (const r of live.slice(1)) if (r.st.items.join() !== live[0].st.items.join())
      throw api.kerr("K101", ctx, "every match arm must leave the same stack types; make the arms agree", { arms: Object.fromEntries(n.arms.map((a, k) => [a.tok.text, arms[k].st.items])) });
    const items = live[0]?.st.items, kk = h - Math.min(...arms.map(r => r.st.min)); // kk values below are consumed
    const bt = m.blockType(api.slots(ctx.stack.items.slice(h - kk)), api.slots(items?.slice(h - kk) ?? []));
    const chain = (j: number): number[] => j === last ? arms[j].code
      : [...op.get(ls[0]), ...op.i32(arms[j].tag), 0x46, 0x04, ...bt, ...arms[j].code, 0x05, ...chain(j + 1), 0x0b];
    api.emit(ctx, chain(0));
    api.finish(ctx, items, h - kk);
    return i + 1;
  };

  // ---- [ q ] Layer provide: q runs with the layer's Kiln handlers; their needs disappear ----
  const combinator = (ctx: Ctx, ns: Node[], i: number): number | undefined => {
    const q = ns[i] as Extract<Node, { kind: "quot" }>, a = ns[i + 1], b = ns[i + 2];
    if (a?.kind !== "word" || b?.kind !== "word" || b.tok.text !== "provide") return undefined;
    ctx.at = { tok: a.tok, stack: [...ctx.stack.items] };
    const L = layers.get(a.tok.text);
    if (!L) throw api.kerr("K110", ctx, `unknown layer ${a.tok.text}; declared layers: ${[...layers.keys()].join(" ") || "(none)"}`);
    reset(ctx, L);
    const outer = { needs: ctx.needs, env: ctx.env, scope: ctx.scope };
    ctx.needs = new Map();
    ctx.env = new Map([...outer.env, ...L.env]);
    ctx.scope = new Map(outer.scope);
    let inner = ctx.needs;
    try { api.nodes(ctx, q.body); } finally { inner = ctx.needs; Object.assign(ctx, outer); }
    for (const [d, at] of inner) if (!L.env.has(d) && !ctx.needs.has(d)) ctx.needs.set(d, at);
    return i + 2;
  };

  return {
    columnNames, slotTypes, handlers, portCode, fn, flush, uncovered, word, match, combinator, enumOf,
    isKiln: (h: string) => handlerDefs.has(h),
    get defaultEnv() { return defaultEnv; },
    exportEnv: (layer: string | undefined) => layers.get(layer ?? prog.layers[0]?.name)?.env ?? new Map<string, Inst>(),
    set api(a: Api) { api = a; },
  };
}
