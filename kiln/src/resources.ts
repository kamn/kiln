// Global resources: one instance per program, in the snapshot state block (src/snap.ts), so they are in
// snapshots, hashes, rollback and saves, and hot reload carries them by name (src/migrate.ts matches
// state slots by name).
//
//   resource Score { points:i32 deaths:i32 lives:i32 3 }   # fields are scalars; a literal after one is its initial value
//   resource Clock f32 0.0                                 # a single value
//
// Access is a built-in device with the resource's name, so it shows in signatures as +Score and is checked
// like any device (K102 missing, K104 unused); it needs no layer entry:
//   Score.points ( -- i32 )   Score.set-points ( i32 -- )   Score.reset ( -- )  back to the initial values
//   Clock.get ( -- f32 )      Clock.set ( f32 -- )          Clock.reset ( -- )
//
//   resource Options persist { volume:i32 7 }              # the page keeps it between visits (runtime/platform.ts)
// persist changes nothing in the program: the resource is state like any other. The host loads the saved fields
// over the initial values before the first frame (the same moment a host sets arg ports) and saves them when they
// change, as JSON under a key made from the game's name. So only scalar fields, and no arrays (K101).
// Contract predicates may read a resource without +Score (contracts can't declare needs), but a write in
// one is K113. Tests and prop cases start from the initial values: the per-test reset restores the state block.
import type { Tok } from "./parse";
import { op, type Module, type Slot } from "./wasm";
import { litValue } from "./lang";
import type { Snap } from "./snap";

export type ResourceDecl = { name: string; tok: Tok; scalar: boolean; persist?: Tok; fields: { name: string; type: string; tok: Tok; init?: Tok }[] };

const LIT = /^(-?\d|0x|true$|false$)/;
export function parseResource(next: () => Tok, peek: () => Tok, err: (t: Tok, msg: string, fix: string) => Error): ResourceDecl {
  const n = next(), persist = peek().text === "persist" ? next() : undefined;
  const r: ResourceDecl = { name: n.text, tok: n, scalar: peek().text !== "{", fields: [], ...(persist && { persist }) };
  const init = () => (LIT.test(peek().text) ? next() : undefined);
  if (r.scalar) { const t = next(); r.fields.push({ name: "value", type: t.text, tok: t, init: init() }); return r; }
  next();
  while (peek().text !== "}") {
    const f = next(), c = f.text.indexOf(":");
    if (c <= 0) throw err(f, `resource fields are name:type, found "${f.text}"`, `write resource ${r.name} { points:i32 lives:i32 3 }`);
    r.fields.push({ name: f.text.slice(0, c), type: f.text.slice(c + 1), tok: f, init: init() });
  }
  next();
  return r;
}

type TypeDef = { slots: Slot[]; under?: string; fields?: unknown; column?: number; error?: number };
type Field = { at: number[]; type: string; slot: Slot[]; value: number }; // an array field (src/arrays.ts) has one state slot per value
// arrays: T[N] fields, named like columns (Bag.items.len, Bag.items.0, ...); tables and Str can't be state
export type ResArrays = { ensure: (t: string, tok: Tok) => unknown; unstorable: (t: string) => string | undefined; names: (prefix: string, t: string) => string[] };
type Dev = { name: string; tok: Tok; ports: { name: string; tok: Tok; sig: { ins: { type: string; tok: Tok }[]; outs: { type: string; tok: Tok }[]; needs: Tok[]; fails: Tok[] } }[] };
export type ResApi = {
  take: (ctx: any, ts: string[]) => string[]; push: (ctx: any, ...ts: string[]) => void; emit: (ctx: any, ...bs: number[][]) => void;
  spill: (ctx: any, t: string) => number[]; effect: (ctx: any, map: Map<string, unknown>, name: string) => void;
  kerr: (code: string, ctx: any, fix: string, extra?: object) => unknown;
  pushLazy: (ctx: any, t: string, lz: { base: number[]; off: number; res?: string }) => void; // src/compile.ts LRec
  local: (ctx: any, s: Slot) => number;
};

export function makeResources(decls: ResourceDecl[], types: Map<string, TypeDef>, devices: Map<string, Dev>, snap: Snap, fail: (code: string, tok: Tok, fix: string) => unknown, arrays?: ResArrays) {
  let api!: ResApi;
  const res = new Map<string, { decl: ResourceDecl; fields: Map<string, Field> }>();
  for (const r of decls) {
    if (types.has(r.name) || devices.has(r.name) || res.has(r.name)) throw fail("K100", r.tok, `${r.name} is already a type, device or resource; rename the resource`);
    const fields = new Map<string, Field>(), ports: Dev["ports"] = [];
    const sig = (ins: string[], outs: string[]) => ({ ins: ins.map(type => ({ type, tok: r.tok })), outs: outs.map(type => ({ type, tok: r.tok })), needs: [], fails: [] });
    for (const f of r.fields) {
      const name = r.scalar ? r.name : `${r.name}.${f.name}`;
      if (r.persist && /\[\d+\]$/.test(f.type)) throw fail("K101", f.tok, `${r.name} persist is saved field by field as numbers; ${name} is an array. Keep it in a resource without persist`);
      if (arrays && /\[\d+\]$/.test(f.type)) { // T[N]: zeros (empty), no initial literal
        const d = types.get(f.type) ?? (arrays.ensure(f.type, f.tok), types.get(f.type)!), bad = arrays.unstorable(f.type);
        if (bad || f.init) throw fail("K101", f.init ?? f.tok, bad ? `${name} holds a ${bad}, which points into this build's data and can't be state; store a row index` : `${name} is an array; it starts empty, so give it no initial value`);
        const ns = arrays.names(name, f.type);
        fields.set(f.name, { at: d.slots.map((s, j) => snap.alloc(ns[j], s, 0)), type: f.type, slot: d.slots, value: 0 });
        const [get, set] = r.scalar ? ["get", "set"] : [f.name, `set-${f.name}`];
        ports.push({ name: get, tok: f.tok, sig: sig([], [f.type]) }, { name: set, tok: f.tok, sig: sig([f.type], []) });
        continue;
      }
      const d = types.get(f.type);
      if (arrays?.unstorable(f.type)) throw fail("K101", f.tok, `${name} is a ${f.type}, which points into this build's data and can't be state; store a row index`);
      if (!d || d.slots.length !== 1 || d.fields || d.column !== undefined || d.error)
        throw fail("K101", f.tok, `a resource field is a scalar (i32 u32 f32 bool Entity); ${r.scalar ? r.name : f.name} is ${f.type}`);
      const v = f.init ? litValue(f.init.text) : { type: f.type, value: 0 };
      if (!v || (v.type !== f.type && v.type !== d.under))
        throw fail("K101", f.init ?? f.tok, `${r.scalar ? r.name : `${r.name}.${f.name}`} is ${f.type}; give it a ${f.type} literal (3, 1.5, 7u, true), or nothing for 0`);
      fields.set(f.name, { at: [snap.alloc(name, d.slots[0], v.value)], type: f.type, slot: [d.slots[0]], value: v.value });
      const [get, set] = r.scalar ? ["get", "set"] : [f.name, `set-${f.name}`];
      ports.push({ name: get, tok: f.tok, sig: sig([], [f.type]) }, { name: set, tok: f.tok, sig: sig([f.type], []) });
    }
    ports.push({ name: "reset", tok: r.tok, sig: sig([], []) });
    devices.set(r.name, { name: r.name, tok: r.tok, ports });
    res.set(r.name, { decl: r, fields });
  }

  // Score.points / Score.set-points / Score.reset (Clock.get / Clock.set for a single value)
  const word = (ctx: any, x: string): boolean => {
    const dot = x.indexOf("."), R = dot > 0 ? res.get(x.slice(0, dot)) : undefined;
    if (!R) return false;
    const port = x.slice(dot + 1), pred = /\/(requires|ensures)\/\d+$/.test(ctx.word);
    const write = () => {
      if (pred) throw api.kerr("K113", ctx, `contracts may read ${R.decl.name} but not write it; ${x} changes state, so debug and release builds would differ`);
      api.effect(ctx, ctx.needs, R.decl.name);
    };
    const name = R.decl.scalar ? (port === "get" || port === "set" ? "value" : "") : port.startsWith("set-") ? port.slice(4) : port;
    const f = R.fields.get(name);
    if (port === "reset") {
      write();
      for (const f of R.fields.values()) {
        if (f.at.length > 1) { // an array field: a loop that zeroes its slots (all 4-byte, contiguous)
          const i = api.local(ctx, "i32");
          api.emit(ctx, op.i32(0), op.set(i), [0x03, 0x40], op.gget(snap.base), op.get(i), [0x6a], op.i32(0), op.store("i32", f.at[0]),
            op.get(i), op.i32(4), [0x6a], op.set(i), op.get(i), op.i32(4 * f.at.length), [0x48, 0x0d, 0, 0x0b]);
          continue;
        }
        f.at.forEach((at, j) => api.emit(ctx, snap.store(at, f.slot[j], f.slot[j] === "i32" ? op.i32(f.value | 0) : op.f32(f.value))));
      }
    } else if (!f) throw api.kerr("K110", ctx, `${R.decl.name} has no port ${port}; its ports are: ${devices.get(R.decl.name)!.ports.map(p => p.name).join(" ")}`);
    else if (R.decl.scalar ? port === "set" : port.startsWith("set-")) {
      api.take(ctx, [f.type]);
      write();
      const l = api.spill(ctx, f.type);
      f.at.forEach((at, j) => api.emit(ctx, snap.store(at, f.slot[j], op.get(l[j]))));
    } else {
      if (!pred) api.effect(ctx, ctx.needs, R.decl.name);
      // an array field is a view of the state block ([len, elements...] at its first slot): at, len, each-in ... read
      // it in place (src/arrays.ts); anything else loads it whole, at this point in the code
      if (f.at.length > 1) api.pushLazy(ctx, f.type, { base: op.gget(snap.base), off: f.at[0], res: R.decl.scalar ? `${R.decl.name}.set` : `${R.decl.name}.set-${name}` });
      else { f.at.forEach((at, j) => api.emit(ctx, snap.load(at, f.slot[j]))); api.push(ctx, f.type); }
    }
    return true;
  };
  const parts = (x: string) => { const dot = x.indexOf("."), R = dot > 0 ? res.get(x.slice(0, dot)) : undefined; return { R, port: x.slice(dot + 1) }; };

  return {
    word,
    has: (n: string) => res.has(n),
    // a port that only reads: Score.points, Log.seen
    reads: (x: string) => { const { R, port } = parts(x); return !!R && port !== "reset" && !(R.decl.scalar ? port === "set" : port.startsWith("set-")) && devices.get(R.decl.name)!.ports.some(p => p.name === port); },
    // what the setter x does before it stores (K113 in a contract, +R): src/arrays.ts writes one element itself
    claim(ctx: any, x: string) {
      const { R } = parts(x);
      if (/\/(requires|ensures)\/\d+$/.test(ctx.word)) throw api.kerr("K113", ctx, `contracts may read ${R!.decl.name} but not write it; ${x} changes state, so debug and release builds would differ`);
      api.effect(ctx, ctx.needs, R!.decl.name);
    },
    // absolute addresses for hosts: { "Score.points": { at, type } }, once the state block is placed
    persisted: () => [...res.values()].filter(r => r.decl.persist).map(r => r.decl.name),
    layout: (base: number) => Object.fromEntries([...res.values()].flatMap(r => [...r.fields].map(([n, f]) => [r.decl.scalar ? r.decl.name : `${r.decl.name}.${n}`, { at: base + f.at[0], type: f.type }]))),
    set api(a: ResApi) { api = a; },
  };
}
