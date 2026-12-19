// Wasm-level optimizer: runs on the finished Module, after every word is compiled and before m.bytes().
// Working on wasm instead of Kiln keeps it exact: it moves code, it never changes what an instruction does.
// opts.opt false (compile) only strips the loop markers. In order:
//
// 1. Stores (markers from src/life.ts). An each/each-pair loop stores a result slot back only if the body can
//    change it: a slot that is, on every path, the param loaded from that same column of the same entity, in a
//    body that can't write a column, is not stored.
// 2. Fusion and dead loads, for [ s ] each loops whose system is pure: see fuse() below for the exact rule.
// 3. Inlining. A call is replaced by the callee's body when the callee is
//   - hot: a system/pairs/query/event-reader body called from a loop ([ s ] each and friends), up to HOT_MAX
//     instructions, or
//   - small: at most SMALL instructions, or
//   - called from exactly one place in the module,
// and the caller is not recursive (in a call cycle: recursion stays a call and keeps its frame size), and the
// caller stays under LOCALS locals. The inlined body gets fresh locals (the callee's; those a read could reach
// before a write are zeroed, as a function entry would), its params are popped from the stack into them, and it
// runs in a block typed like the callee, where `return` becomes a branch to that block's end. Callees are done
// before callers, so a body arrives already inlined.
// Every side effect a body has (fault globals and site ids, ERR, trace hooks, draw records) is code, so it moves
// with the body: K201/K204/K207/K208 fault records, NoEntity and `kiln run --trace` (inlining stays on in trace
// builds: the trace.* calls inline with their word, so the frames are the same) see what an uninlined build does.
// 4. Hoisting, in a loop that fusion rebuilt (step 2; after inlining, so the body is one piece of code): a load from a
//    constant address at or past columnsEnd (`i32.const C; T.load offset=K`: the input record, resources, UI
//    state...) and a global.get the loop doesn't set are read once, before the loop, into a local. Allowed when
//    every store in the loop is one of fusion's column stores (address < columnsEnd) and nothing in it calls out,
//    calls anything impure, grows memory or runs a bulk op, so nothing in the loop can change what was read. The
//    address is checked against the module's memory, so the load (now run even when the loop runs 0 times)
//    can't trap.
// Functions nothing reaches any more (not exported, not called) are emptied to `unreachable`.
import { u, type Func, type Module, type Slot } from "./wasm";

const SMALL = 40, HOT_MAX = 4000, LOCALS = 20000;
type Ins = { o: number; x?: number; y?: number; imm: number[]; hoist?: true; col?: true }; // hoist: a fused loop's `loop`; col: one of its column stores // o: opcode (0xfc00 | sub for the 0xfc prefix); x: a local, function or depth

// Markers: pseudo-instructions 0xfc 0x70.. that src/life.ts puts in the code it emits for a loop, so the loop's
// parts can be found after the code has been concatenated into its word. Every function goes through optimize(),
// which always removes them (also with opts.opt false). STORE site r precedes `local.get o; local.get v; T.store`.
export const LOOP = 0x70, BODY = 0x71, BODY_END = 0x72, LOOP_END = 0x73, STORE = 0x74;
export const mark = (kind: number, site: number, r = 0) => [0xfc, kind, ...u(site), ...u(r)];
// A [ s ] each loop is LOOP site, the loop head, BODY site, the per-entity body, BODY_END site, the loop tail,
// LOOP_END site, and its Site says what the body does: o is the local holding the entity's byte offset, ok that
// the system has no fails and needs only arg/input devices, filter the presence test (`if`, empty without a world
// handler) for mask, entity the code that marks the entity being visited, loads/stores the column (byte offset;
// -1: the Entity id) and slot type of each param/result.
type Col = { col: number; slot: Slot };
export type Site = { fn: number; pass: number[]; loop?: { o: number; ok: boolean; filter: number[]; mask: string; entity: number[]; loads: Col[]; stores: Col[] } };
const isMark = (o: number) => o >= 0xfc70 && o <= 0xfc74;

export function decode(code: number[]): Ins[] {
  const out: Ins[] = [];
  let p = 0;
  const U = () => { let r = 0, sh = 0, b; do { b = code[p++]; r += (b & 0x7f) * 2 ** sh; sh += 7; } while (b & 0x80); return r; };
  const leb = () => { while (code[p++] & 0x80); };
  while (p < code.length) {
    let o = code[p++], x: number | undefined;
    const at = () => p;
    let s = at();
    if (o === 0x20 || o === 0x21 || o === 0x22 || o === 0x10 || o === 0x0c || o === 0x0d) { x = U(); s = p; }
    else if (o === 0x02 || o === 0x03 || o === 0x04) { const b = code[p]; if (b === 0x40 || (b >= 0x6f && b <= 0x7f)) p++; else leb(); }
    else if (o === 0x0e) { const n = U(); for (let k = 0; k <= n; k++) leb(); }
    else if (o === 0x11) { U(); U(); }
    else if (o === 0x1c) { const n = U(); p += n; }
    else if (o === 0x23 || o === 0x24) U();
    else if (o >= 0x28 && o <= 0x3e) { U(); U(); }
    else if (o === 0x3f || o === 0x40) p++;
    else if (o === 0x41 || o === 0x42) leb();
    else if (o === 0x43) p += 4;
    else if (o === 0x44) p += 8;
    else if (o === 0xfc) {
      const sub = U(); o = 0xfc00 | sub; s = p;
      if (sub === 8) { U(); p++; } else if (sub === 9) U(); else if (sub === 10) p += 2; else if (sub === 11) p++;
      else if (sub >= 0x70 && sub <= 0x74) { out.push({ o, x: U(), y: U(), imm: [] }); continue; }
      else if (sub > 11) throw new Error(`opt: unknown 0xfc ${sub}`);
    }
    else if (!(o <= 0x01 || o === 0x05 || o === 0x0b || o === 0x0f || o === 0x1a || o === 0x1b || (o >= 0x45 && o <= 0xc4))) throw new Error(`opt: unknown opcode 0x${o.toString(16)}`);
    out.push({ o, x, imm: code.slice(x === undefined ? s : p, p) });
  }
  return out;
}

const encode = (ins: Ins[]) => ins.flatMap(i => [...(i.o >= 0xfc00 ? [0xfc, ...u(i.o & 0xff)] : [i.o]), ...(i.x !== undefined ? u(i.x) : []), ...i.imm]);
const opens = (o: number) => o === 0x02 || o === 0x03 || o === 0x04;
// [pops, pushes] of an instruction with no block or call involved
const arity = (o: number): [number, number] =>
  o === 0x1a || o === 0x24 ? [1, 0] : o === 0x1b || o === 0x1c ? [3, 1] : o === 0x23 || (o >= 0x41 && o <= 0x44) || o === 0x3f ? [0, 1]
  : o === 0x40 || (o >= 0x28 && o <= 0x35) ? [1, 1] : o >= 0x36 && o <= 0x3e ? [2, 0] : o === 0x01 ? [0, 0]
  : o === 0x45 || o === 0x50 || (o >= 0x67 && o <= 0x69) || (o >= 0x79 && o <= 0x7b) || (o >= 0x8b && o <= 0x91) || (o >= 0x99 && o <= 0x9f) || (o >= 0xa7 && o <= 0xc4) ? [1, 1]
  : o >= 0x46 && o <= 0xa6 ? [2, 1] : o >= 0xfc00 && o <= 0xfc07 ? [1, 1] : o === 0xfc08 || o === 0xfc0a || o === 0xfc0b ? [3, 0] : o === 0xfc09 ? [0, 0] : [-1, -1];
const offset = (i: Ins) => { let r = 0, sh = 0, p = 0; while (i.imm[p++] & 0x80); for (;;) { const b = i.imm[p++]; r += (b & 0x7f) * 2 ** sh; sh += 7; if (!(b & 0x80)) return r; } };
const zero = (t: Slot): Ins => t === "i32" ? { o: 0x41, imm: [0] } : t === "i64" ? { o: 0x42, imm: [0] } : t === "f32" ? { o: 0x43, imm: [0, 0, 0, 0] } : { o: 0x44, imm: [0, 0, 0, 0, 0, 0, 0, 0] };

// o.on false: only remove the markers. o.columnsEnd: the component columns are bytes 0..columnsEnd.
export function optimize(m: Module, o: { hot: Set<number>; sites: Site[]; columnsEnd: number; on: boolean }) {
  const fs = m.funcs, code = new Map<number, Ins[]>();
  fs.forEach((f, k) => { if (!f.import) code.set(k, decode(f.code)); });
  const sig = (f: Func): [Slot[], Slot[]] => JSON.parse(m.types[f.type]);
  const calls = (k: number) => code.get(k)!.filter(i => i.o === 0x10).map(i => i.x!);
  const blockArity = (i: Ins): [number, number] => i.imm[0] === 0x40 ? [0, 0] : i.imm.length === 1 && i.imm[0] >= 0x6f ? [0, 1]
    : (([p, r]) => [p.length, r.length])(JSON.parse(m.types[i.imm.reduceRight((a, b) => a * 128 + (b & 0x7f), 0)])); // a type index (s33, never negative)

  // may function k (or anything it calls) write a component column? Stores at or past columnsEnd can't
  // (columns are addressed as entity*4 + column offset); a store below it, a bulk memory op or a call
  // out of the module might. In a cycle: yes.
  const writes = new Map<number, boolean>();
  const writesColumns = (k: number): boolean => {
    if (!code.has(k)) return true;
    if (writes.has(k)) return writes.get(k)!;
    writes.set(k, true);
    const w = code.get(k)!.some(i => (i.o >= 0x36 && i.o <= 0x3e && offset(i) < o.columnsEnd) || i.o === 0x11 || (i.o >= 0xfc08 && i.o <= 0xfc0b) || (i.o === 0x10 && writesColumns(i.x!)));
    writes.set(k, w);
    return w;
  };
  // which results of function k are always its param p, untouched: a symbolic run of its top-level code,
  // where any nested block is opaque (its results unknown, the locals it sets unknown after it) and any
  // branch, return or trap at top level gives up. -1: not known to be a param.
  // Also which params the body reads for anything but passing them on (seen): a param that is only passed
  // through needs no load when its result isn't stored.
  const through = new Map<number, { res: number[]; seen: Set<number> }>();
  const analyze = (k: number) => {
    if (through.has(k)) return through.get(k)!;
    const f = fs[k], [, rs] = sig(f), none = rs.map(() => -1), seen = new Set<number>();
    const local = f.locals.map((_, j) => j < f.nparams ? j : -1), st: number[] = [], ins = code.get(k)!;
    const pop = (n: number) => { if (st.length < n) throw none; for (let j = 0; j < n; j++) { const v = st.pop()!; if (v >= 0) seen.add(v); } };
    const unknown = (n: number) => { for (let j = 0; j < n; j++) st.push(-1); };
    let r = { res: none, seen: new Set(Array.from({ length: f.nparams }, (_, j) => j)) };
    try {
      for (let p = 0; p < ins.length; p++) {
        const i = ins[p];
        if (isMark(i.o)) continue;
        if (opens(i.o)) {
          const [np, nr] = blockArity(i);
          pop(np + (i.o === 0x04 ? 1 : 0));
          for (let d = 1; d;) {
            const b = ins[++p];
            if (opens(b.o)) d++; else if (b.o === 0x0b) d--;
            else if (b.o === 0x20 && local[b.x!] >= 0) seen.add(local[b.x!]);
            else if (b.o === 0x21 || b.o === 0x22) local[b.x!] = -1;
          }
          unknown(nr);
        } else if (i.o === 0x20) st.push(local[i.x!]);
        else if (i.o === 0x21) { if (!st.length) throw none; local[i.x!] = st.pop()!; }
        else if (i.o === 0x22) { if (!st.length) throw none; local[i.x!] = st.at(-1)!; }
        else if (i.o === 0x10) { const [cp, cr] = sig(fs[i.x!]); pop(cp.length); unknown(cr.length); }
        else { const [a, b] = arity(i.o); if (a < 0) throw none; pop(a); unknown(b); }
      }
      if (st.length === rs.length) r = { res: st, seen };
    } catch (e) { if (e !== none) throw e; }
    through.set(k, r);
    return r;
  };
  const passthrough = (k: number) => analyze(k).res;

  // a body that only computes: no store, global.set, trap (unreachable, integer division), bulk memory op,
  // memory.grow or call out of the module (trace hooks are such calls, so trace builds never fuse)
  const pures = new Map<number, boolean>();
  const pure = (k: number): boolean => {
    if (!code.has(k)) return false;
    if (pures.has(k)) return pures.get(k)!;
    pures.set(k, false);
    const r = code.get(k)!.every(i => !((i.o >= 0x36 && i.o <= 0x3e) || i.o === 0x24 || i.o === 0x00 || i.o === 0x40 || i.o === 0x11
      || (i.o >= 0x6d && i.o <= 0x70) || (i.o >= 0x7f && i.o <= 0x82) || (i.o >= 0xfc08 && i.o <= 0xfc0b)) && (i.o !== 0x10 || pure(i.x!)));
    pures.set(k, r);
    return r;
  };
  const is = (i: Ins | undefined, kind: number, s?: number) => !!i && i.o === (0xfc00 | kind) && (s === undefined || i.x === s);
  // a store can go when the body passes that slot through (result r is the param loaded from the same column of
  // the same entity, untouched) and can't write a column itself, so the column still holds that value
  const unchanged = (s: Site, r: number) => s.pass[r] >= 0 && !writesColumns(s.fn) && passthrough(s.fn)[r] === s.pass[r];
  const ins = (op: number, x?: number, imm: number[] = []): Ins => ({ o: op, x, imm });

  // Fusion: a run of back-to-back [ s ] each loops whose systems are pure (above), have no fails, need only
  // arg/input devices and have the same presence filter becomes one loop. Its body tests the filter once, loads
  // every column some system reads before any of them wrote it, runs the systems in order with each column's
  // current value in a local (a later system reads what an earlier one computed for this entity), and stores
  // each column some system changed, once, at the end. Per entity that is what the separate passes did: no body
  // sees any entity but its own or anything another body could change, none traps or calls out, and presence
  // (masks, slot count) can't change inside an export. Draw, sound, fx, event, Cmd and +World systems are never
  // pure, so their record order and the command buffer are untouched.
  const fuse = (k: number, run: Site[]): Ins[] => {
    const f = fs[k], A = run[0].loop!.o, local = (t: Slot) => f.locals.push(t) - 1;
    const remap = (code: number[], from: number) => decode(code).map(i => (i.o === 0x20 || i.o === 0x21 || i.o === 0x22) && i.x === from ? { ...i, x: A } : i);
    const cur = new Map<number, number>(), slotOf = new Map<number, Slot>(), dirty = new Set<number>(), first: Ins[] = [], body: Ins[] = [];
    for (const s of run) {
      const L = s.loop!;
      body.push(...remap(L.entity, L.o));
      // a param the body never reads, whose results (if any) aren't stored, needs no load: its value can't matter
      const { res, seen } = analyze(s.fn), needed = (k: number) => seen.has(k) || res.some((p, r) => p === k && !unchanged(s, r));
      for (const [k, c] of L.loads.entries()) {
        if (c.col < 0) { body.push(ins(0x20, A), ins(0x41, undefined, [2]), ins(0x76)); continue; }
        if (!needed(k) && !cur.has(c.col)) { body.push(zero(c.slot)); continue; }
        if (!cur.has(c.col)) { const l = local(c.slot); cur.set(c.col, l); slotOf.set(c.col, c.slot); first.push(ins(0x20, A), { o: c.slot === "i32" ? 0x28 : 0x2a, imm: [2, ...u(c.col)] }, ins(0x21, l)); }
        body.push(ins(0x20, cur.get(c.col)));
      }
      body.push(ins(0x10, s.fn));
      const rs = L.stores.map(c => local(c.slot));
      for (let r = rs.length - 1; r >= 0; r--) body.push(ins(0x21, rs[r]));
      L.stores.forEach((c, r) => { if (unchanged(s, r)) return; cur.set(c.col, rs[r]); slotOf.set(c.col, c.slot); dirty.add(c.col); });
    }
    const stores = [...dirty].flatMap(c => [ins(0x20, A), ins(0x20, cur.get(c)), { o: slotOf.get(c) === "i32" ? 0x36 : 0x38, imm: [2, ...u(c)], col: true as const }]);
    const test = remap(run[0].loop!.filter, run[0].loop!.o);
    return [...test, ...first, ...body, ...stores, ...(test.length ? [ins(0x0b)] : [])];
  };

  for (const [k, ins0] of code) {
    if (!ins0.some(i => isMark(i.o))) continue;
    const out: Ins[] = [];
    for (let p = 0; p < ins0.length; p++) {
      const i = ins0[p];
      if (is(i, STORE)) {
        if (o.on && unchanged(o.sites[i.x!], i.y!)) {
          if (ins0[p + 1].o !== 0x20 || ins0[p + 2].o !== 0x20 || !(ins0[p + 3].o >= 0x36 && ins0[p + 3].o <= 0x3e)) throw new Error("opt: unexpected store shape");
          p += 3;
        }
        continue;
      }
      // a fusable loop: collect the run of loops right after it that can join it
      const s0 = is(i, LOOP) ? o.sites[i.x!] : undefined, ok = (s: Site) => !!s.loop?.ok && pure(s.fn) && s.loop.mask === s0!.loop!.mask;
      if (o.on && s0 && ok(s0)) {
        const run = [s0];
        let end = p; while (!is(ins0[end], LOOP_END, i.x)) end++;
        while (is(ins0[end + 1], LOOP) && ok(o.sites[ins0[end + 1].x!])) { const x = ins0[end + 1].x!; run.push(o.sites[x]); end++; while (!is(ins0[end], LOOP_END, x)) end++; }
        if (run.length) { // one loop is rebuilt the same way: it loses its dead loads
          let b = p; while (!is(ins0[b], BODY, i.x)) b++;
          let t = b; while (!is(ins0[t], BODY_END, i.x)) t++;
          let e = t; while (!is(ins0[e], LOOP_END, i.x)) e++;
          const head = ins0.slice(p + 1, b).map(h => h.o === 0x03 ? { ...h, hoist: true as const } : h);
          out.push(...head, ...fuse(k, run), ...ins0.slice(t + 1, e)); // head, fused body, tail of the first loop
          p = end;
          continue;
        }
      }
      if (!isMark(i.o)) out.push(i);
    }
    code.set(k, out);
  }
  if (!o.on) { for (const [k, ins] of code) fs[k].code = encode(ins); return; }
  const sites = new Map<number, number>();
  for (const k of code.keys()) for (const c of calls(k)) sites.set(c, (sites.get(c) ?? 0) + 1);

  // Tarjan: SCCs come out callees first, which is the order to inline in
  const scc = new Map<number, number>(), order: number[] = [], idx = new Map<number, number>(), low = new Map<number, number>(), stack: number[] = [], on = new Set<number>();
  let n = 0;
  const visit = (v: number) => {
    idx.set(v, n); low.set(v, n++); stack.push(v); on.add(v);
    for (const w of calls(v)) if (code.has(w)) {
      if (!idx.has(w)) { visit(w); low.set(v, Math.min(low.get(v)!, low.get(w)!)); }
      else if (on.has(w)) low.set(v, Math.min(low.get(v)!, idx.get(w)!));
    }
    if (low.get(v) === idx.get(v)) { let w; do { w = stack.pop()!; on.delete(w); scc.set(w, v); order.push(w); } while (w !== v); }
  };
  for (const k of code.keys()) if (!idx.has(k)) visit(k);

  // a recursive word keeps its frame size: inlining into it would grow every frame of a deep recursion
  const recursive = new Set([...code.keys()].filter(k => calls(k).some(c => scc.get(c) === scc.get(k))));
  for (const g of order) {
    if (recursive.has(g)) continue;
    const caller = fs[g], out: Ins[] = [];
    for (const i of code.get(g)!) {
      const c = i.o === 0x10 ? i.x! : -1, body = code.get(c), f = fs[c];
      const take = body && scc.get(c) !== scc.get(g) && caller.locals.length + f.locals.length <= LOCALS
        && (sites.get(c) === 1 || body.length <= SMALL || (o.hot.has(c) && body.length <= HOT_MAX));
      if (!take) { out.push(i); continue; }
      const [ps, rs] = sig(f), base = caller.locals.length;
      caller.locals.push(...f.locals);
      for (let k = ps.length - 1; k >= 0; k--) out.push({ o: 0x21, x: base + k, imm: [] });
      // a local needs its zero only if a read can come before a write. Regions: the body, each block/loop body
      // and each arm of an if. When a local's first use is a set in the innermost region holding all its uses,
      // and directly in it (not in a nested region), every path to a read goes through that set first.
      const first = new Map<number, { set: boolean; path: number[] }>(), common = new Map<number, number[]>();
      for (let p = 0, path: number[] = [0], next = 1; p < body.length; p++) {
        const b = body[p];
        if (b.o === 0x0b || b.o === 0x05) path = path.slice(0, -1);
        if (b.o === 0x20 || b.o === 0x21 || b.o === 0x22) {
          if (!first.has(b.x!)) { first.set(b.x!, { set: b.o !== 0x20, path }); common.set(b.x!, path); }
          else { const c = common.get(b.x!)!; let n = 0; while (n < c.length && c[n] === path[n]) n++; common.set(b.x!, c.slice(0, n)); }
        }
        if (opens(b.o) || b.o === 0x05) path = [...path, next++];
      }
      const zeroed = (k: number) => { const u = first.get(k); return !!u && !(u.set && u.path.length === common.get(k)!.length); };
      for (let k = ps.length; k < f.locals.length; k++) if (zeroed(k)) out.push(zero(f.locals[k]), { o: 0x21, x: base + k, imm: [] });
      out.push({ o: 0x02, imm: m.blockType([], rs) });
      let depth = 0;
      for (const b of body) {
        if (b.o === 0x20 || b.o === 0x21 || b.o === 0x22) out.push({ ...b, x: b.x! + base });
        else if (b.o === 0x0f) out.push({ o: 0x0c, x: depth, imm: [] });
        else out.push(b);
        if (opens(b.o)) depth++; else if (b.o === 0x0b) depth--;
      }
      out.push({ o: 0x0b, imm: [] });
    }
    code.set(g, out);
  }

  // hoisting (4 above)
  const leb = (b: number[], signed: boolean) => { let r = 0, sh = 0, p = 0, x; do { x = b[p++]; r += (x & 0x7f) * 2 ** sh; sh += 7; } while (x & 0x80); return signed && x & 0x40 ? r - 2 ** sh : r; };
  const loadType = (op: number): [Slot, number] | undefined => op === 0x28 ? ["i32", 4] : op === 0x29 ? ["i64", 8] : op === 0x2a ? ["f32", 4] : op === 0x2b ? ["f64", 8]
    : op >= 0x2c && op <= 0x2f ? ["i32", op < 0x2e ? 1 : 2] : op >= 0x30 && op <= 0x35 ? ["i64", op < 0x32 ? 1 : op < 0x34 ? 2 : 4] : undefined;
  const memEnd = m.pages * 65536;
  // the result type of a numeric instruction that can't trap (undefined: not one)
  const pureType = (op: number): Slot | undefined => op >= 0x45 && op <= 0x78 ? (op === 0x6d || op === 0x6e || op === 0x6f || op === 0x70 ? undefined : "i32")
    : op >= 0x79 && op <= 0x8a ? (op >= 0x7f && op <= 0x82 ? undefined : "i64") : op >= 0x8b && op <= 0x98 ? "f32" : op >= 0x99 && op <= 0xa6 ? "f64"
    : op === 0xa7 || op === 0xbc || op === 0xc0 || op === 0xc1 ? "i32" : op === 0xac || op === 0xad || op === 0xbd || op >= 0xc2 && op <= 0xc4 ? "i64"
    : op >= 0xb2 && op <= 0xb6 || op === 0xbe ? "f32" : op >= 0xb7 && op <= 0xbb || op === 0xbf ? "f64" : op >= 0xfc00 && op <= 0xfc07 ? (op < 0xfc04 ? "i32" : "i64") : undefined;
  // pure expressions inside the loop whose leaves are constants and locals the loop never sets: a symbolic stack of
  // straight-line code (reset at every block boundary, branch and call), where each value is invariant or not and
  // covers the contiguous instructions that computed it. An invariant value consumed by anything that isn't
  // (a store, a local.set, a branch condition, a variant operand) moves to the preheader; equal code shares a local.
  const hoistExprs = (k: number, r: Ins[], pre: Ins[]): Ins[] => {
    const f = fs[k], setInLoop = new Set(r.filter(i => i.o === 0x21 || i.o === 0x22).map(i => i.x!));
    type V = { inv: boolean; s: number; e: number; t?: Slot; trivial: boolean };
    let st: V[] = [];
    const take: V[] = [], v0: V = { inv: false, s: 0, e: 0, trivial: true };
    const flush = (vs: V[]) => { for (const v of vs) if (v.inv && !v.trivial) take.push(v); };
    for (let j = 0; j < r.length; j++) {
      const i = r[j], leaf = i.o >= 0x41 && i.o <= 0x44 ? (["i32", "i64", "f32", "f64"] as Slot[])[i.o - 0x41] : i.o === 0x20 && !setInLoop.has(i.x!) ? f.locals[i.x!] : undefined;
      if (leaf) { st.push({ inv: true, s: j, e: j + 1, t: leaf, trivial: true }); continue; }
      const t = pureType(i.o) ?? (i.o === 0x1b ? "sel" : undefined), [a] = arity(i.o);
      if (t && a >= 0) {
        const ops = st.splice(Math.max(0, st.length - a)), pad = a - ops.length;
        const all = !pad && ops.every((v, n) => v.inv && v.e === (n + 1 < ops.length ? ops[n + 1].s : j));
        if (all) { st.push({ inv: true, s: ops[0].s, e: j + 1, t: t === "sel" ? ops[0].t : t, trivial: false }); continue; }
        flush(ops); st.push({ ...v0, s: j, e: j + 1 }); continue;
      }
      if (a >= 0 && !opens(i.o) && i.o !== 0x0b && i.o !== 0x05 && !(i.o >= 0x0c && i.o <= 0x0f)) { // local.set, store, drop...: consumes, may push
        flush(st.splice(Math.max(0, st.length - a)));
        for (let n = 0; n < arity(i.o)[1]; n++) st.push({ ...v0, s: j, e: j + 1 });
        continue;
      }
      if (i.o === 0x20 || i.o === 0x23) { st.push({ ...v0, s: j, e: j + 1 }); continue; }
      flush(st); st = []; // control, local.tee, call: a fresh, unknown stack
    }
    if (!take.length) return r;
    const at = new Map<number, number>(), key = new Map<string, number>();
    for (const v of take) {
      const code = r.slice(v.s, v.e), kk = JSON.stringify(encode(code));
      if (!key.has(kk)) { const l = f.locals.push(v.t!) - 1; key.set(kk, l); pre.push(...code, ins(0x21, l)); }
      at.set(v.s, v.e);
    }
    const out: Ins[] = [];
    for (let j = 0; j < r.length; j++) {
      if (at.has(j)) { out.push(ins(0x20, key.get(JSON.stringify(encode(r.slice(j, at.get(j)))))!)); j = at.get(j)! - 1; } else out.push(r[j]);
    }
    return out;
  };
  for (const [k, body] of code) {
    if (!body.some(i => i.hoist)) continue;
    const out = [...body];
    for (let L = 0; L < out.length; L++) {
      if (!out[L].hoist) continue;
      let E = L;
      for (let d = 0; ; E++) { if (opens(out[E].o)) d++; else if (out[E].o === 0x0b && !--d) break; }
      const r = out.slice(L, E + 1);
      if (!r.every(i => i.o < 0x36 || i.o > 0x3e || i.col) || r.some(i => i.o === 0x11 || i.o === 0x40 || (i.o >= 0xfc08 && i.o <= 0xfc0b) || (i.o === 0x10 && !pure(i.x!)))) continue;
      const set = new Set(r.filter(i => i.o === 0x24).map(i => i.imm.join())), held = new Map<string, number>(), pre: Ins[] = [], body2: Ins[] = [];
      const hold = (key: string, t: Slot, read: Ins[]) => { if (!held.has(key)) { const l = fs[k].locals.push(t) - 1; held.set(key, l); pre.push(...read, ins(0x21, l)); } body2.push(ins(0x20, held.get(key))); };
      for (let j = 0; j < r.length; j++) {
        const i = r[j], n = r[j + 1], lt = n && loadType(n.o);
        if (i.o === 0x41 && lt) {
          const a = leb(i.imm, true) + offset(n);
          if (a >= o.columnsEnd && a + lt[1] <= memEnd) { hold(`${n.o}@${a}`, lt[0], [i, n]); j++; continue; }
        }
        if (i.o === 0x23 && !set.has(i.imm.join())) { hold(`g${i.imm.join()}`, m.globals[leb(i.imm, false)], [i]); continue; }
        body2.push(j === 0 ? { ...i, hoist: undefined } : i);
      }
      const body3 = hoistExprs(k, body2, pre);
      out.splice(L, E + 1 - L, ...pre, ...body3);
      L += pre.length;
    }
    code.set(k, out);
  }

  // what exports still reach; the rest become `unreachable` (no tables, so calls are the only references)
  const live = new Set<number>(), todo = m.exports.filter(e => e[1] === 0).map(e => e[2]);
  while (todo.length) { const k = todo.pop()!; if (live.has(k) || !code.has(k)) continue; live.add(k); todo.push(...calls(k)); }
  for (const [k, ins] of code) {
    const f = fs[k];
    if (live.has(k)) f.code = encode(ins);
    else { f.code = [0x00]; f.locals = f.locals.slice(0, f.nparams); }
  }
}
