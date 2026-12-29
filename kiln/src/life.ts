// Entity lifecycle, where filters and pairs systems.
//
// A program is in lifecycle mode when one of its layers handles a device with the built-in `world`
// handler (`layer Host ... Cmd world ;`). Each port of that device is a command:
//   ( Entity -- )          despawn that entity
//   ( C1 C2 ... -- )       spawn an entity that has exactly the components C1 C2 ... with these values
//   ( C1 C2 ... -- Entity ) the same, and return the id the entity will have (-1 if the pool is full)
// A port call only appends a record to the command buffer. Every exported word applies the buffer after
// its body, in emission order, so spawns and despawns never show up halfway through a tick.
//
// Representation (all in memory, between the last component column and the draw list, so a snapshot of
// that range is the whole world; programs without a world handler get no region and no new code):
//   header   16 bytes: count (slots ever used: systems visit 0..count), free (free-list length),
//            cmds (commands queued this tick), live (live entities)
//   mask     MAX x i32: bit 0 = alive, bit k+1 = has component k (declaration order; at most 31 components).
//            A dead slot's mask is 0. A system visits a slot when (mask & (want|forbid)) == want.
//   free     MAX x i32: a stack of dead slots. Spawn pops the most recently freed slot (LIFO); when it is
//            empty it takes slot `count` and bumps count. Despawning a dead slot does nothing.
//   commands CMDS x stride: i32 kind (0 despawn, k spawn port k; a spawn's reserved id in bits 8..31), then
//            the payload as raw 32-bit words.
// The export's n is the capacity (tests: MAX-ENTITIES). A spawn reserves its slot when it is called, not
// when it applies: it pops the free stack (LIFO) or takes slot `count` and bumps count. The slot stays dead
// (mask 0) until the command applies, so systems skip it and T@ on it raises NoEntity; a despawn of it in the
// same tick applies after the spawn, so the entity never shows up and its slot goes back on the free stack.
// A slot freed this tick is reused from the next tick on. No free slot and count == n: the spawn is
// dropped and returns -1 (the pool-full sentinel; despawn and T@ treat it as no entity).
// ponytail: commands past CMDS in one tick are dropped (a spawn then returns -1 too).
//
// where: `system s ( ... ) where with A without B` adds presence filters to the components the system
// reads and writes. pairs: `pairs p ( a-ins & b-ins -- a-outs [& b-outs] ) where second with C near 16.0`;
// [ p ] each-pair visits every (i, j), i != j, i over the first group and j over the second, both in
// ascending slot order, and stores the outputs back to i (and j) after each call, so a later pair sees them.
// near R keeps pairs whose Pos components are within R (squared distance <= R*R); near R wrap W H measures
// it on a torus (per axis: d = |a - b| mod W, then min(d, W - d)). With near, and Pos written by neither
// group and no +World, each-pair also emits a uniform-grid broad phase (src/grid.ts) that it runs from
// gridMin used slots on; it visits exactly the N^2 loop's pairs in the same order.
import type { Node, Param, Tok, Word } from "./parse";
import { op, u, type Func, type Module, type Slot } from "./wasm";
import { GRID_MIN, gridRegion, gridPairs } from "./grid";
import { mark, STORE, LOOP, BODY, BODY_END, LOOP_END, type Site } from "./opt";

export type Clauses = { with: Tok[]; without: Tok[]; with2: Tok[]; without2: Tok[]; near?: Tok; wrap?: Tok[]; split?: number; outSplit?: number; alive?: Tok };
const CMDS = 16384, I: Slot = "i32", F: Slot = "f32";

// parse hook: runs right after a system or pairs signature. Removes the & from a pairs signature
// (recording where the second group starts) and reads where/near clauses.
// konst: the value token of a const declared above (near R and wrap W H take literals or such consts).
export function parseClauses(kind: string, sig: { ins: Param[]; outs: Param[] }, peek: () => Tok, next: () => Tok, err: (t: Tok, msg: string, fix: string) => Error, konst: (t: Tok) => Tok | undefined = () => undefined): Clauses {
  const num = (t: Tok) => /^\d+(\.\d+)?$/.test(t.text);
  const c: Clauses = { with: [], without: [], with2: [], without2: [] };
  const amp = (ps: Param[]) => ps.findIndex(p => p.type === "&");
  if (kind === "pairs") {
    const k = amp(sig.ins);
    if (k < 0) throw err(sig.ins[0]?.tok ?? peek(), "a pairs signature needs & between its two groups", "write ( a:Pos & b:Pos -- )");
    c.split = k; sig.ins.splice(k, 1);
    const o = amp(sig.outs);
    c.outSplit = o < 0 ? sig.outs.length : o;
    if (o >= 0) sig.outs.splice(o, 1);
  } else if (amp(sig.ins) >= 0) throw err(sig.ins[amp(sig.ins)].tok, "& only separates the two groups of a pairs signature", "declare it with pairs, or remove the &");
  for (;;) {
    const k = peek().text;
    if (k === "near") {
      const n = next();
      if (kind !== "pairs") throw err(n, "near only applies to pairs", "remove near, or declare a pairs system");
      c.near = next();
      c.near = konst(c.near) ?? c.near;
      if (!num(c.near)) throw err(c.near, `near takes a distance literal or const, found "${c.near.text}"`, "write near 16.0");
    } else if (k === "wrap") {
      const w = next();
      if (!c.near) throw err(w, "wrap measures the near distance on a torus, so it follows near", "write near 16.0 wrap 320.0 180.0");
      c.wrap = [];
      while (num(konst(peek()) ?? peek())) c.wrap.push(konst(peek()) ?? peek()), next();
      if (!c.wrap.length || c.wrap.some(t => !(+t.text > 0))) throw err(w, "wrap takes the field size, one positive literal per Pos axis", "write near 16.0 wrap 320.0 180.0");
    } else if (k === "where") {
      next();
      while (["with", "without", "first", "second", "alive"].includes(peek().text)) {
        let q = next();
        if (q.text === "alive") { c.alive = q; continue; } // skip entities with a despawn queued this export (both groups of a pairs)
        const second = q.text === "second";
        if (q.text === "first" || second) {
          if (kind !== "pairs") throw err(q, `${q.text} only applies to pairs`, "write where with X / where without X");
          q = next();
        }
        if (q.text !== "with" && q.text !== "without") throw err(q, `expected with or without, found "${q.text}"`, "write where with X, where without X, where second with X, or where alive");
        (q.text === "with" ? (second ? c.with2 : c.with) : (second ? c.without2 : c.without)).push(next());
      }
    } else return c;
  }
}

type At = { tok: Tok; stack: string[] };
type WordInfo = { w: Word; fn: number; needs: Set<string>; fails: Set<string> };
type TypeDef = { slots: Slot[]; column?: number; prev?: number }; // prev: address of an interpolated component's previous-tick columns
// closures from inside compile(), bound once they exist
export type LifeApi = {
  take: (ctx: any, ts: string[]) => string[]; push: (ctx: any, ...ts: string[]) => void; emit: (ctx: any, ...bs: number[][]) => void;
  spill: (ctx: any, t: string) => number[]; local: (ctx: any, s: Slot) => number; failCheck: (ctx: any, extra: number) => void;
  entity?: (o: number[]) => number[]; noEntity?: () => number[]; // contracts: which entity a K201 happened on
  effect: (ctx: any, map: Map<string, At>, name: string) => void; kerr: (code: string, ctx: any, fix: string, extra?: object) => unknown;
  words: Map<string, WordInfo>; fn: (ctx: any, wi: WordInfo) => number;
  site: (s: Site) => number; readOnly: (needs: Set<string>) => boolean; // readOnly: only arg-handled and input devices // a loop's stores, for src/opt.ts: pass[r] = the param loaded from result r's column, or -1
};
type Program = { components: { name: string }[]; words: Word[]; devices: { name: string; ports: { name: string; tok: Tok; sig: Word["sig"] }[] }[]; layers: { entries: { device: Tok; handler: Tok }[] }[] };

// doom: the program uses `where alive` or `despawning?` (pending despawns, below); without it nothing here changes
export function makeLife(prog: Program, m: Module, types: Map<string, TypeDef>, max: number, fail: (code: string, tok: Tok, fix: string, word?: string) => unknown, gridMin = GRID_MIN, doom = false, refs = false) {
  const worldDevices = new Set(prog.layers.flatMap(l => l.entries.filter(e => e.handler.text === "world").map(e => e.device.text)));
  const on = worldDevices.size > 0;
  // Only worlds that use checked references pay for generations. The counter
  // survives empty-world and pool resizing. Zero is never a valid generation.
  const generations = on && refs;
  let SEQ = 0, GEN = 0;
  const bit = new Map(prog.components.map((c, k) => [c.name, 1 << (k + 1)]));
  let api!: LifeApi;
  let A = 0, HW = 0, FREE = 0, CMD = 0, LIVE = 0, MASK = 0, FL = 0, CB = 0, stride = 4, applyFn = -1, clearFn = -1, reserveFn = -1;
  let grid: ReturnType<typeof gridRegion> | undefined, gridAdd = -1;
  const CAP = on ? m.globals.push(I) - 1 : -1; // spawn capacity: the export's n, MAX-ENTITIES in tests
  // Pending despawns (only in a program that asks, `doom`): DOOM is MAX x i32 after the command buffer, scratch, not
  // state. A despawn command stores the current export's serial number at its slot; the slot is "despawning" while
  // DOOM[slot] == SERIAL. SERIAL goes up at the start of every export and test side (and at empty-world), so the
  // marks of earlier exports never need clearing, and a snapshot restore can't bring a stale one back.
  // ponytail: SERIAL is an i32 that wraps after 2^32 exports (about 200 days at 4 exports a tick, 60 ticks a second).
  const SERIAL = on && doom ? m.globals.push(I) - 1 : -1;
  let DOOM = 0;
  const bump = SERIAL < 0 ? [] : [...op.gget(SERIAL), 0x41, 1, 0x6a, ...op.gset(SERIAL)];
  type Cmd = { kind: number; comps: string[]; key: string; tok: Tok; ret: boolean };
  const cmds = new Map<string, Cmd>();
  const ld = (addr: number) => [...op.i32(0), ...op.load(I, addr)];
  const st = (addr: number, v: number[]) => [...op.i32(0), ...v, ...op.store(I, addr)];
  const col = (t: string, j: number) => (types.get(t)!.column! + j) * max * 4;

  // lays out the region at byte `at` (right after the columns); returns where the draw list starts
  const place = (at: number, ncols: number): number => {
    // grid scratch (not state) after everything else here, so programs that can't use it keep their layout
    const scratch = (end: number) => {
      if (gridMin === Infinity || !prog.words.some(w => w.kind === "pairs" && w.life?.near && !w.sig.outs.some(p => p.type === "Pos") && !w.sig.needs.some(t => t.text === "World"))) return end;
      grid = gridRegion(end, max);
      return grid.end;
    };
    if (!on) return scratch(at);
    if (prog.components.length > 31) throw fail("K100", { text: prog.components[31].name, line: 0, col: 0 }, "a program with a world handler can declare at most 31 components (one presence bit each)");
    // classify every world port; the command stride fits the largest payload
    for (const d of prog.devices) if (worldDevices.has(d.name)) d.ports.forEach(p => {
      const ins = p.sig.ins.map(x => x.type), key = `${d.name}.${p.name}`;
      const despawn = ins.length === 1 && ins[0] === "Entity";
      const comps = ins.every(t => types.get(t)?.column !== undefined) && new Set(ins).size === ins.length;
      const outs = p.sig.outs.map(x => x.type).join(" "), ret = outs === "Entity" && !despawn;
      if ((outs && !ret) || !(despawn || comps))
        throw fail("K100", p.tok, `the world handler takes three port shapes: ( Entity -- ) despawns, ( C1 C2 ... -- ) spawns with distinct components, ( C1 C2 ... -- Entity ) also returns the new id; ${key} is none of them`);
      const kind = despawn ? 0 : [...cmds.values()].filter(c => c.kind > 0).length + 1;
      if (kind > 255) throw fail("K100", p.tok, "a world device can have at most 255 spawn ports");
      cmds.set(key, { kind, comps: despawn ? [] : ins, key, tok: p.tok, ret });
      stride = Math.max(stride, 4 + 4 * ins.reduce((n, t) => n + types.get(t)!.slots.length, 0));
    });
    A = at; HW = A; FREE = A + 4; CMD = A + 8; LIVE = A + 12; MASK = A + 16; FL = MASK + max * 4; CB = FL + max * 4;
    if (generations) { SEQ = CB; GEN = SEQ + 8; CB = GEN + 8 * max; }
    applyFn = m.funcs.push({ type: m.type([], []), nparams: 0, locals: [I, I, I, I, ...(linked() ? [I, I] : [])], code: apply() }) - 1;
    reserveFn = m.funcs.push({ type: m.type([], [I]), nparams: 0, locals: [], code: reserve() }) - 1;
    clearFn = m.funcs.push({ type: m.type([], []), nparams: 0, locals: [], code: clear(ncols) }) - 1;
    DOOM = CB + CMDS * stride;
    return scratch(DOOM + (SERIAL < 0 ? 0 : max * 4));
  };

  // apply the command buffer in order. Locals: 0 k, 1 base (k*stride), 2 kind, 3 id
  const apply = (): number[] => {
    const [k, base, kind, id] = [0, 1, 2, 3], g = op.get, s = op.set;
    const despawn = [
      ...g(base), ...op.load(I, CB + 4), ...s(id),
      ...g(id), ...ld(HW), 0x49, 0x04, 0x40, // id <u count, then mask[id] != 0: a dead or bad id is ignored
      ...g(id), 0x41, 2, 0x74, ...op.load(I, MASK), 0x04, 0x40,
      ...g(id), 0x41, 2, 0x74, ...op.i32(0), ...op.store(I, MASK),
      ...(generations ? setGeneration(id, op.i32(0), op.i32(0)) : []),
      ...ld(FREE), 0x41, 2, 0x74, ...g(id), ...op.store(I, FL),
      ...st(FREE, [...ld(FREE), 0x41, 1, 0x6a]), ...st(LIVE, [...ld(LIVE), 0x41, 1, 0x6b]),
      ...cascade(id),
      0x0b, 0x0b,
    ];
    const spawn = (c: Cmd) => {
      let w = 0;
      const mask = c.comps.reduce((a, t) => a | bit.get(t)!, 1);
      // an interpolated component (src/assets.ts) also gets its previous-tick column, so a spawn doesn't blend from a stale value
      const copy = c.comps.flatMap(t => { const d = types.get(t)!; return d.slots.flatMap((_, j) => {
        const k = w++, to = [col(t, j), ...(d.prev === undefined ? [] : [d.prev + j * max * 4])];
        return to.flatMap(at => [...g(id), 0x41, 2, 0x74, ...g(base), ...op.load(I, CB + 4 + 4 * k), ...op.store(I, at)]);
      }); });
      return [
        ...g(kind), ...op.i32(c.kind), 0x46, 0x04, 0x40,
          ...g(base), ...op.load(I, CB), 0x41, 8, 0x76, ...s(id), // reserved by the port call (always a valid slot)
          ...g(id), 0x41, 2, 0x74, ...op.i32(mask), ...op.store(I, MASK),
          ...st(LIVE, [...ld(LIVE), 0x41, 1, 0x6a]),
          ...copy,
        0x0b,
      ];
    };
    return [
      ...op.i32(0), ...s(k),
      0x02, 0x40, 0x03, 0x40,
      ...g(k), ...ld(CMD), 0x4f, 0x0d, 1,
      ...g(k), ...op.i32(stride), 0x6c, ...s(base),
      ...g(base), ...op.load(I, CB), ...op.i32(255), 0x71, ...s(kind),
      ...g(kind), 0x45, 0x04, 0x40, ...despawn, 0x0b,
      ...[...cmds.values()].filter(c => c.kind > 0).flatMap(spawn),
      ...g(k), 0x41, 1, 0x6a, ...s(k), 0x0c, 0,
      0x0b, 0x0b,
      ...st(CMD, op.i32(0)),
    ];
  };

  // component Parent Entity (src/hierarchy.ts): despawning an entity queues a despawn of every live entity whose
  // Parent is it, at the end of this tick's command buffer, so grandchildren follow in the same apply
  const linked = () => types.get("Parent")?.column !== undefined && (types.get("Parent") as { under?: string }).under === "Entity";
  const cascade = (id: number): number[] => {
    if (!linked()) return [];
    const [sl, b] = [4, 5], g = op.get, s = op.set, pb = 1 | bit.get("Parent")!;
    return [
      ...op.i32(0), ...s(sl), 0x02, 0x40, 0x03, 0x40,
      ...g(sl), ...ld(HW), 0x4f, 0x0d, 1,
      ...g(sl), 0x41, 2, 0x74, ...op.load(I, MASK), ...op.i32(pb), 0x71, ...op.i32(pb), 0x46,
      ...g(sl), 0x41, 2, 0x74, ...op.load(I, col("Parent", 0)), ...g(id), 0x46, 0x71,
      ...ld(CMD), ...op.i32(CMDS), 0x48, 0x71, 0x04, 0x40,
        ...ld(CMD), ...op.i32(stride), 0x6c, ...s(b),
        ...g(b), ...op.i32(0), ...op.store(I, CB), ...g(b), ...g(sl), ...op.store(I, CB + 4),
        ...st(CMD, [...ld(CMD), 0x41, 1, 0x6a]),
      0x0b,
      ...g(sl), 0x41, 1, 0x6a, ...s(sl), 0x0c, 0, 0x0b, 0x0b,
    ];
  };

  const genAt = (id: number) => [...op.get(id), 0x41, 3, 0x74]; // two 32-bit words per slot
  const setGeneration = (id: number, lo: number[], hi: number[]) => [
    ...genAt(id), ...lo, ...op.store(I, GEN), ...genAt(id), ...hi, ...op.store(I, GEN + 4),
  ];
  const nextGeneration = (id: number) => [
    ...st(SEQ, [...ld(SEQ), ...op.i32(1), 0x6a]),
    ...st(SEQ + 4, [...ld(SEQ + 4), ...ld(SEQ), 0x45, 0x6a]), // carry
    ...setGeneration(id, ld(SEQ), ld(SEQ + 4)),
  ];
  // Reserve a slot for a spawn: pop the free stack, else take slot count if count < cap and count < MAX, else -1.
  // Refuse to wrap the last generation back to an identity an old reference could have held.
  const reserve = (): number[] => [
    ...(generations ? [...ld(SEQ), ...ld(SEQ + 4), 0x71, ...op.i32(-1), 0x46, 0x04, 0x40, ...op.i32(-1), 0x0f, 0x0b] : []),
    ...ld(FREE), 0x04, 0x7f,
      ...st(FREE, [...ld(FREE), 0x41, 1, 0x6b]), ...ld(FREE), 0x41, 2, 0x74, ...op.load(I, FL),
    0x05,
      ...ld(HW), ...op.gget(CAP), 0x48, ...ld(HW), ...op.i32(max), 0x48, 0x71, 0x04, 0x7f,
      ...ld(HW), ...st(HW, [...ld(HW), 0x41, 1, 0x6a]), 0x05, ...op.i32(-1), 0x0b,
    0x0b,
  ];

  // empty-world: zero every column and the mask over 0..count, then reset the header
  const clear = (ncols: number): number[] => {
    const fill = (addr: number) => [...op.i32(addr), ...op.i32(0), ...ld(HW), 0x41, 2, 0x74, 0xfc, 11, 0];
    const invalidate = generations ? [...op.i32(GEN), ...op.i32(0), ...ld(HW), 0x41, 3, 0x74, 0xfc, 11, 0] : [];
    return [...Array.from({ length: ncols }, (_, c) => fill(c * max * 4)).flat(), ...fill(MASK), ...invalidate, ...[HW, FREE, CMD, LIVE].flatMap(a => st(a, op.i32(0))), ...bump];
  };

  // world handler port: append one command record (kind, for a spawn the reserved id, then the payload words)
  // raises: the port declares !PoolFull, so it returns the id (-1: full) for compile.ts to check, whatever it declares
  const port = (key: string, ins: Slot[], raises = false): number[] => {
    const c = cmds.get(key), n = ins.length, base = n, id = n + 1;
    if (!c) return [0x00]; // place() already reported this port
    const ret = c.ret || (raises && c.kind > 0);
    const record = [
      ...ld(CMD), ...op.i32(stride), 0x6c, ...op.set(base),
      ...op.get(base), ...op.i32(c.kind), ...(c.kind ? [...op.get(id), 0x41, 8, 0x74, 0x72] : []), ...op.store(I, CB),
      ...ins.flatMap((s, j) => [...op.get(base), ...op.get(j), ...op.store(s, CB + 4 + 4 * j)]),
      ...st(CMD, [...ld(CMD), 0x41, 1, 0x6a]),
    ];
    const mark = SERIAL < 0 ? [] : [...op.get(0), ...ld(HW), 0x49, 0x04, 0x40, ...op.get(0), 0x41, 2, 0x74, ...op.gget(SERIAL), ...op.store(I, DOOM), 0x0b]; // id <u count: DOOM[id] = SERIAL
    const code = c.kind === 0 ? [...ld(CMD), ...op.i32(CMDS), 0x48, 0x04, 0x40, ...record, ...mark, 0x0b] : [
      ...op.i32(-1), ...op.set(id),
      ...ld(CMD), ...op.i32(CMDS), 0x48, 0x04, 0x40,
        ...op.call(reserveFn), ...op.set(id),
        ...op.get(id), ...op.i32(-1), 0x47, 0x04, 0x40, ...(generations ? nextGeneration(id) : []), ...record, 0x0b,
      0x0b,
      ...(ret ? op.get(id) : []),
    ];
    return op.call(m.funcs.push({ type: m.type(ins, ret ? [I] : []), nparams: n, locals: [...ins, I, I], code }) - 1);
  };

  // declaration check: where names are components; a lifecycle-free program can't filter
  const decl = (w: Word) => {
    const c = w.life;
    if (!c) return;
    if (c.alive && !on) throw fail("K100", c.alive, "where alive skips entities with a despawn queued: add a device with the world handler to a layer (Cmd world)", w.name);
    for (const t of [...c.with, ...c.without, ...c.with2, ...c.without2]) {
      if (types.get(t.text)?.column === undefined) throw fail("K110", t, `where names components; ${t.text} is not one`, w.name);
      if (!on) throw fail("K100", t, "where filters need entity presence: add a device with the world handler to a layer (Cmd world)", w.name);
    }
  };

  // filter mask for one group of a system: the components it reads and writes, plus with/without
  // alive (where alive): also skip a slot with a despawn queued this export
  const masks = (ps: Param[], withs: Tok[], withouts: Tok[], alive?: Tok) => {
    const want = [...ps.map(p => p.type).filter(t => t !== "Entity"), ...withs.map(t => t.text)].reduce((a, t) => a | bit.get(t)!, 1);
    const forbid = withouts.reduce((a, t) => a | bit.get(t.text)!, 0);
    return { want, forbid, alive: !!alive };
  };
  const notDoomed = (o: number) => [...op.get(o), ...op.load(I, DOOM), ...op.gget(SERIAL), 0x47]; // o: the slot's byte offset
  const filter = (o: number, f: { want: number; forbid: number; alive?: boolean }) =>
    on ? [...op.get(o), ...op.load(I, MASK), ...op.i32(f.want | f.forbid), 0x71, ...op.i32(f.want), 0x46, ...(f.alive ? [...notDoomed(o), 0x71] : [])] : op.i32(1);
  const loads = (ps: Param[], o: number) => ps.flatMap(p => p.type === "Entity" ? [...op.get(o), 0x41, 2, 0x76]
    : types.get(p.type)!.slots.flatMap((s, j) => [...op.get(o), ...op.load(s, col(p.type, j))]));
  // stores the outputs back to entity o. Each store is preceded by a marker (src/opt.ts) naming the loop site and
  // the result index r, so the optimizer can drop the store when the body passes that slot through unchanged.
  const stores = (ctx: any, ps: Param[], o: number, site: number, r0: number) => {
    const outs = [...ps].reverse().map(p => ({ p, ls: api.spill(ctx, p.type) })).reverse();
    let r = r0;
    for (const x of outs) types.get(x.p.type)!.slots.forEach((s, j) => api.emit(ctx, mark(STORE, site, r++), op.get(o), op.get(x.ls[j]), op.store(s, col(x.p.type, j))));
  };
  // pass[r]: the flat param index holding the value loaded from the column output slot r is stored to (same
  // group, so the same entity), else -1
  const pass = (groups: [Param[], Param[]][]) => {
    const out: number[] = [];
    let k0 = 0;
    for (const [ins, outs] of groups) {
      const at = new Map<string, number>();
      let k = k0;
      for (const p of ins) { if (!at.has(p.type) && p.type !== "Entity") at.set(p.type, k); k += types.get(p.type)!.slots.length; }
      for (const p of outs) types.get(p.type)!.slots.forEach((_, j) => out.push(at.has(p.type) ? at.get(p.type)! + j : -1));
      k0 = k;
    }
    return out;
  };
  const bound = (end: number) => [...(on ? ld(HW) : op.gget(0)), 0x41, 2, 0x74, ...op.set(end)];

  // [ sys ] each and [ p ] each-pair
  const each = (ctx: any, q: Extract<Node, { kind: "quot" }>, comb: string) => {
    const pairs = comb === "each-pair";
    const wi = q.body.length === 1 && q.body[0].kind === "word" ? api.words.get(q.body[0].tok.text) : undefined;
    if (wi?.w.kind !== (pairs ? "pairs" : "system"))
      throw api.kerr("K101", ctx, pairs ? "each-pair takes a quotation holding exactly one pairs name, e.g. [ collide ] each-pair" : "each takes a quotation holding exactly one system name, e.g. [ fall ] each");
    if (!pairs && wi.w.sig.outs.some(p => types.get(p.type)?.column === undefined)) // a query system (src/query.ts)
      throw api.kerr("K101", ctx, `${wi.w.name} returns ${wi.w.sig.outs.map(p => p.type).join(" ")}, not components: it is a query; use it with count sum min max argmin argmax any all first nearest, e.g. [ ${wi.w.name} ] count`);
    api.take(ctx, ["World"]);
    api.push(ctx, "World");
    ctx.at = { tok: q.body[0].tok, stack: [...ctx.stack.items] };
    for (const n of wi.needs) api.effect(ctx, ctx.needs, n);
    for (const e of wi.fails) api.effect(ctx, ctx.fails, e);
    const { w } = wi, c = w.life ?? { with: [], without: [], with2: [], without2: [] };
    const emit = (...bs: number[][]) => api.emit(ctx, ...bs);
    if (!pairs) {
      const o = api.local(ctx, I), end = api.local(ctx, I), fn = api.fn(ctx, wi);
      // loop markers: src/opt.ts fuses this loop with the next one when both bodies only read their entity
      const mk = masks([...w.sig.ins, ...w.sig.outs], c.with, c.without, c.alive), test = on ? [...filter(o, mk), 0x04, 0x40] : [], ent = api.entity?.(op.get(o)) ?? [];
      const slots = (ps: Param[]) => ps.flatMap(p => p.type === "Entity" ? [{ col: -1, slot: I }] : types.get(p.type)!.slots.map((s, j) => ({ col: col(p.type, j), slot: s })));
      const site = api.site({ fn, pass: pass([[w.sig.ins, w.sig.outs]]),
        loop: { o, ok: !wi.fails.size && api.readOnly(wi.needs), filter: test, mask: on ? `${mk.want} ${mk.forbid}${mk.alive ? " alive" : ""}` : "", entity: ent, loads: slots(w.sig.ins), stores: slots(w.sig.outs) } });
      emit(mark(LOOP, site), bound(end), op.i32(0), op.set(o), [0x02, 0x40, 0x03, 0x40], op.get(o), op.get(end), [0x4f, 0x0d, 1], mark(BODY, site), test);
      emit(loads(w.sig.ins, o), ent, op.call(fn));
      if (wi.fails.size) api.failCheck(ctx, on ? 3 : 2);
      stores(ctx, w.sig.outs, o, site, 0);
      if (on) emit([0x0b]);
      emit(mark(BODY_END, site), op.get(o), op.i32(4), [0x6a], op.set(o), [0x0c, 0, 0x0b, 0x0b], api.noEntity?.() ?? [], mark(LOOP_END, site));
      return;
    }
    // O(|A| x |B|) over the filtered slots, about 1M pair tests per tick at 1,000 x 1,000; with near, the
    // grid (src/grid.ts) takes over from gridMin used slots on, when it is sure to visit the same pairs.
    const k = c.split!, ko = c.outSplit!, A = w.sig.ins.slice(0, k), B = w.sig.ins.slice(k);
    const oA = w.sig.outs.slice(0, ko), oB = w.sig.outs.slice(ko);
    const i = api.local(ctx, I), j = api.local(ctx, I), end = api.local(ctx, I);
    let near: number[] = [], useGrid = false;
    const P = types.get("Pos");
    if (c.near) {
      const pos = (g: Param[]) => g.find(p => p.type === "Pos");
      const pa = pos(A), pb = pos(B);
      if (!pa || !pb || P!.slots.some(s => s !== F))
        throw api.kerr("K101", ctx, `near measures the Pos component of both groups; add p:Pos to ${pa ? "the second" : "the first"} group of ${w.name}`);
      if (c.wrap && c.wrap.length !== P!.slots.length)
        throw api.kerr("K101", ctx, `wrap takes one field size per Pos axis; Pos has ${P!.slots.length}, ${w.name} gives ${c.wrap.length}`);
      const r = +c.near.text, t = api.local(ctx, F), W = c.wrap?.map(x => +x.text);
      // per axis: d = a - b; wrapped: d = |d| mod W, then min(d, W - d)
      const axis = (s: number) => W ? [0x8b, 0x22, ...u(t), ...op.get(t), ...op.f32(W[s]), 0x95, 0x8e, ...op.f32(W[s]), 0x94, 0x93,
        0x22, ...u(t), ...op.f32(W[s]), ...op.get(t), 0x93, 0x96] : [];
      near = [...P!.slots.flatMap((_, s) =>
        [...op.get(i), ...op.load(F, col("Pos", s)), ...op.get(j), ...op.load(F, col("Pos", s)), 0x93, ...axis(s), 0x22, ...u(t), ...op.get(t), 0x94, ...(s ? [0x92] : [])]),
        ...op.f32(r * r), 0x5f, 0x71];
      useGrid = gridMin !== Infinity && !!grid && ![...oA, ...oB].some(p => p.type === "Pos") && !wi.needs.has("World");
    }
    // where alive: both groups' filters skip despawning slots, and since the body can despawn either side, every pair
    // checks both again (the A filter runs once per i, and the grid filters B once, before the pairs)
    if (c.alive) near = [...near, ...notDoomed(i), 0x71, ...notDoomed(j), 0x71];
    const fn = api.fn(ctx, wi), site = api.site({ fn, pass: pass([[A, oA], [B, oB]]) }), nA = oA.reduce((n, p) => n + types.get(p.type)!.slots.length, 0);
    const body = (depth: number) => {
      emit(loads(A, i), loads(B, j), api.entity?.(op.get(i)) ?? [], op.call(fn));
      if (wi.fails.size) api.failCheck(ctx, depth);
      stores(ctx, oB, j, site, nA); // the outputs are on the stack as ( a-outs b-outs ): b's are on top
      stores(ctx, oA, i, site, 0);
    };
    const d = useGrid ? 1 : 0; // inside the grid-or-loop if
    emit(bound(end));
    if (useGrid) {
      gridAdd = gridAdd >= 0 ? gridAdd : m.funcs.push({ type: m.type([I], []), nparams: 1, locals: [I, I, I], code: grid!.add() }) - 1;
      emit(op.get(end), op.i32(gridMin * 4), [0x4f, 0x04, 0x40]);
      gridPairs({ grid: grid!, add: gridAdd, i, j, end, local: () => api.local(ctx, I), emit,
        filterA: filter(i, masks([...A, ...oA], c.with, c.without, c.alive)), filterB: filter(j, masks([...B, ...oB], c.with2, c.without2, c.alive)),
        near, posCols: P!.slots.map((_, s) => col("Pos", s)), size: +c.near!.text * 1.01, wrap: c.wrap?.map(x => +x.text),
        body: () => body(6 + d) });
      emit([0x05]);
    }
    emit(op.i32(0), op.set(i), [0x02, 0x40, 0x03, 0x40], op.get(i), op.get(end), [0x4f, 0x0d, 1],
      filter(i, masks([...A, ...oA], c.with, c.without, c.alive)), [0x04, 0x40],
      op.i32(0), op.set(j), [0x02, 0x40, 0x03, 0x40], op.get(j), op.get(end), [0x4f, 0x0d, 1],
      op.get(i), op.get(j), [0x47], filter(j, masks([...B, ...oB], c.with2, c.without2, c.alive)), [0x71], near, [0x04, 0x40]);
    body(6 + d);
    emit([0x0b], op.get(j), op.i32(4), [0x6a], op.set(j), [0x0c, 0, 0x0b, 0x0b],
      [0x0b], op.get(i), op.i32(4), [0x6a], op.set(i), [0x0c, 0, 0x0b, 0x0b]);
    if (useGrid) emit([0x0b]);
    emit(api.noEntity?.() ?? []);
  };

  // i32 bool: the entity index in local l exists (below the slot count; with a world handler, alive and has comp)
  const valid = (l: number, comp: string): number[] => on
    ? [...op.get(l), ...ld(HW), 0x49, 0x04, 0x7f, ...op.get(l), 0x41, 2, 0x74, ...op.load(I, MASK), ...op.i32(1 | bit.get(comp)!), 0x71, ...op.i32(1 | bit.get(comp)!), 0x46, 0x05, ...op.i32(0), 0x0b]
    : [...op.get(l), ...op.gget(0), 0x49];

  // Capture may see a reserved spawn. Resolving also requires the live mask,
  // exactly as T@ does. Guard the loads with an unsigned bounds check first.
  const reference = (id: number, lo?: number, hi?: number) => {
    if (!generations) return;
    const low = [...genAt(id), ...op.load(I, GEN)], high = [...genAt(id), ...op.load(I, GEN + 4)];
    const test = lo === undefined
      ? [...low, ...high, 0x72, 0x45, 0x45]
      : [...op.get(id), 0x41, 2, 0x74, ...op.load(I, MASK), ...op.i32(1), 0x71,
         ...low, ...op.get(lo), 0x46, 0x71, ...high, ...op.get(hi!), 0x46, 0x71];
    return { check: [...op.get(id), ...ld(HW), 0x49, 0x04, 0x7f, ...test, 0x05, ...op.i32(0), 0x0b], generation: [...low, ...high] };
  };

  // built-in words: empty-world ( -- World ), despawning? ( Entity -- bool ) +World: a despawn of it is queued this export
  const word = (ctx: any, x: string): boolean => {
    if (x === "despawning?") {
      if (!on) throw api.kerr("K100", ctx, "despawning? needs a device with the world handler in a layer (Cmd world)");
      api.take(ctx, ["Entity"]);
      api.effect(ctx, ctx.needs, "World");
      const l = api.spill(ctx, "Entity")[0];
      api.emit(ctx, [...op.get(l), ...ld(HW), 0x49, 0x04, 0x7f, ...op.get(l), 0x41, 2, 0x74, ...op.load(I, DOOM), ...op.gget(SERIAL), 0x46, 0x05, ...op.i32(0), 0x0b]);
      api.push(ctx, "bool");
      return true;
    }
    if (x !== "empty-world") return false;
    if (!on) throw api.kerr("K100", ctx, "empty-world needs a device with the world handler in a layer (Cmd world)");
    api.emit(ctx, op.call(clearFn));
    api.push(ctx, "World");
    return true;
  };

  return {
    on, place, valid, reference, generations, port: (key: string, ins: Slot[], raises?: boolean) => port(key, ins, raises), isSpawn: (key: string) => (cmds.get(key)?.kind ?? 0) > 0, decl, each, word,
    // start of every export (fromParams) and test side: the spawn capacity
    setup: (fromParams: boolean): number[] => on ? [...(fromParams ? op.get(0) : op.i32(max)), ...op.gset(CAP), ...bump] : [],
    scan: { on, bound, filter, masks, loads, col }, // the each loop's parts, for aggregation queries (src/query.ts)
    after: (): number[] => (on ? op.call(applyFn) : []), // every export applies the commands its body queued
    isWorld: (h: string) => h === "world",
    layout: () => on ? { at: A, count: HW, free: FREE, cmds: CMD, live: LIVE, mask: MASK, freeList: FL, ...(generations && { sequence: SEQ, generations: GEN }), commands: CB, stride, bits: Object.fromEntries(bit) } : undefined,
    // lifecycle state for snapshots: header, masks and free list. The command buffer is per-tick scratch, not state.
    stateRange: (): [number, number] | undefined => on ? [A, CB] : undefined,
    set api(a: LifeApi) { api = a; },
  };
}
