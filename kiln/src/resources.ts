// Global resources: one instance per program, in the snapshot state block (src/snap.ts), so they are in
// snapshots, hashes, rollback and saves, and hot reload carries them by name (src/migrate.ts matches
// state slots by name).
//
//   resource Score { points:i32 deaths:i32 lives:i32 3 }   # an optional literal initializes a scalar
//   resource Aim v2                                        # vectors and records are values, initially zero
//   resource Clock f32 0.0                                 # a single value
//
// Access is a built-in device with the resource's name, so it shows in signatures as +Score and is checked
// like any device (K102 missing, K104 unused); it needs no layer entry:
//   Score.points ( -- i32 )   Score.set-points ( i32 -- )   Score.reset ( -- )  back to the initial values
//   Clock.get ( -- f32 )      Clock.set ( f32 -- )          Clock.reset ( -- )
//
//   resource Options persist { volume:i32 7 }              # live players keep it between visits (runtime/persist.ts)
// persist changes nothing in the program: the resource is state like any other. The host loads the saved fields
// over the initial values before the first frame (the same moment a host sets arg ports) and saves them when they
// change. The browser uses namespaced JSON, the SDL player a profile.
// Contract predicates may read a resource without +Score (contracts can't declare needs), but a write in
// one is K113. Tests and prop cases start from the initial values: the per-test reset restores the state block.
import type { Tok } from "./parse";
import type { TypeDef } from "./compile";
import { op, type Slot } from "./wasm";
import { litValue } from "./lang";
import type { Snap } from "./snap";
import { memberDot } from "./names";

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

type Field = { at: number[]; type: string; slot: Slot[]; value: number; array: boolean };
type Storage = {
  ensure: (t: string, tok: Tok) => unknown; names: (prefix: string, t: string) => string[]; slotTypes: (t: string) => string[];
  payloadFields: (t: string) => string[]; words: Set<string>;
};
type Dev = { name: string; tok: Tok; ports: { name: string; tok: Tok; sig: { ins: { type: string; tok: Tok }[]; outs: { type: string; tok: Tok }[]; needs: Tok[]; fails: Tok[] } }[] };
export type ResApi = {
  take: (ctx: any, ts: string[]) => string[]; push: (ctx: any, ...ts: string[]) => void; emit: (ctx: any, ...bs: number[][]) => void;
  spill: (ctx: any, t: string) => number[]; effect: (ctx: any, map: Map<string, unknown>, name: string) => void;
  kerr: (code: string, ctx: any, fix: string, extra?: object) => unknown;
  pushLazy: (ctx: any, t: string, lz: { base: number[]; off: number; res?: string }) => void; // src/compile.ts LRec
  local: (ctx: any, s: Slot) => number; fieldRead: (ctx: any, field: string) => void;
};

export function makeResources(decls: ResourceDecl[], types: Map<string, TypeDef>, devices: Map<string, Dev>, snap: Snap, fail: (code: string, tok: Tok, fix: string) => unknown, storage: Storage) {
  let api!: ResApi;
  const res = new Map<string, { decl: ResourceDecl; fields: Map<string, Field> }>();
  for (const r of decls) {
    if (types.has(r.name) || devices.has(r.name) || res.has(r.name)) throw fail("K100", r.tok, `${r.name} is already a type, device or resource; rename the resource`);
    const fields = new Map<string, Field>(), ports: Dev["ports"] = [];
    const sig = (ins: string[], outs: string[]) => ({ ins: ins.map(type => ({ type, tok: r.tok })), outs: outs.map(type => ({ type, tok: r.tok })), needs: [], fails: [] });
    for (const f of r.fields) {
      const name = r.scalar ? r.name : `${r.name}.${f.name}`;
      if (fields.has(f.name) || f.name === "reset" || f.name.startsWith("set-") || f.name.includes("."))
        throw fail("K100", f.tok, `${name} is duplicated or conflicts with a generated port. Choose a distinct field without dots, reset or the set- prefix`);
      storage.ensure(f.type, f.tok);
      // Existing non-persistent arrays can also hold component values and
      // tagged unions. Their payloads still have to be valid snapshot data.
      const legacyArray = !!types.get(f.type)?.array && !r.persist;
      // Reject non-values even when they hide inside a record or fixed array. The
      // state block only holds 32-bit leaves with an unambiguous name and type.
      const check = (t: string): TypeDef => {
        const td = types.get(t);
        if (t === "EntityRef" && r.persist)
          throw fail("K101", f.tok, `${name} contains a world-specific EntityRef. Save an application ID in preferences or save the whole world in a slot`);
        if (td?.table || t === "Str" || t === "Asset")
          throw fail("K101", f.tok, `${name} holds a ${t}, which points into this build's data and can't be state. Store an index instead`);
        if (td?.slots.includes("i64")) throw fail("K226", f.tok, `int is for specifications only. Use i32 for ${name}`);
        const payload = td?.under ? [] : storage.payloadFields(t);
        if (!td || td.error || !td.slots.length || (!legacyArray && (td.column !== undefined || payload.length)))
          throw fail("K101", f.tok, `${name} can't store ${t}. Use a scalar, fieldless enum, vector, plain record or fixed array`);
        if (td.column !== undefined && td.under) check(td.under);
        if (td.array) check(td.array.elem);
        for (const type of payload) check(type);
        for (const field of td.fields ?? []) check(field.type);
        return td;
      };
      const d = check(f.type);
      const aggregate = !!(d.fields || d.array || d.slots.length > 1);
      if (aggregate && f.init) throw fail("K101", f.init, `${name} starts ${d.array ? "empty" : "at zero"}. Give it no initial literal and set its value in reset`);
      const v = f.init ? litValue(f.init.text) : { type: f.type, value: 0 };
      if (!v || (v.type !== f.type && v.type !== d.under))
        throw fail("K101", f.init ?? f.tok, `${name} is ${f.type}. Give it a ${f.type} literal (3, 1.5, 7u, true), or nothing for 0`);
      // Preserve the original scalar slot names, including bare enum tags.
      const ns = aggregate ? storage.names(name, f.type) : [name], kinds = storage.slotTypes(f.type);
      const at = d.slots.map((s, j) => snap.alloc(ns[j], s, v.value, kinds[j]));
      fields.set(f.name, { at, type: f.type, slot: d.slots, value: v.value, array: !!d.array });
      const [get, set] = r.scalar ? ["get", "set"] : [f.name, `set-${f.name}`];
      ports.push({ name: get, tok: f.tok, sig: sig([], [f.type]) }, { name: set, tok: f.tok, sig: sig([f.type], []) });
    }
    ports.push({ name: "reset", tok: r.tok, sig: sig([], []) });
    for (const p of ports) if (storage.words.has(r.name + "." + p.name))
      throw fail("K100", p.tok, `${r.name}.${p.name} is a generated resource port. Rename the conflicting word or constant`);
    devices.set(r.name, { name: r.name, tok: r.tok, ports });
    res.set(r.name, { decl: r, fields });
  }

  // Score.points / Score.set-points / Score.reset (Clock.get / Clock.set for a single value)
  const parts = (x: string) => {
    const dot = memberDot(x, name => res.has(name));
    const [port, ...path] = x.slice(dot + 1).split(".");
    return { R: dot > 0 ? res.get(x.slice(0, dot)) : undefined, port, path };
  };
  const word = (ctx: any, x: string): boolean => {
    if (!x.includes(".")) return false;
    const { R, port, path } = parts(x);
    if (!R) return false;
    const pred = /\/(requires|ensures)\/\d+$/.test(ctx.word);
    const write = () => {
      if (pred) throw api.kerr("K113", ctx, `contracts may read ${R.decl.name} but not write it; ${x} changes state, so debug and release builds would differ`);
      api.effect(ctx, ctx.needs, R.decl.name);
    };
    const name = R.decl.scalar ? (port === "get" || port === "set" ? "value" : "") : port.startsWith("set-") ? port.slice(4) : port;
    const f = R.fields.get(name);
    if (path.length && (port === "reset" || port.startsWith("set-") || (R.decl.scalar && port === "set")))
      throw api.kerr("K110", ctx, "only a resource read can be followed by a field path");
    if (port === "reset") {
      write();
      for (const f of R.fields.values()) {
        if (f.array) { // an array field: a loop that zeroes its slots (all 4-byte, contiguous)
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
      if (f.array) api.pushLazy(ctx, f.type, { base: op.gget(snap.base), off: f.at[0], res: R.decl.scalar ? `${R.decl.name}.set` : `${R.decl.name}.set-${name}` });
      else { f.at.forEach((at, j) => api.emit(ctx, snap.load(at, f.slot[j]))); api.push(ctx, f.type); }
      for (const field of path) api.fieldRead(ctx, field);
    }
    return true;
  };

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
