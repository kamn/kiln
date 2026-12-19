// The built-in `buffers` handler: byte or 32-bit buffers in the module's own memory, for large scratch data
// (images, meshes, depth buffers) outside game state. A device names any of these ports:
//
//   device Store { read ( slot:i32 i:i32 -- i32 )  write ( slot:i32 i:i32 v:i32 -- )  alloc ( slot:i32 n:i32 bytes:i32 -- )
//                  clear ( slot:i32 -- )  length ( slot:i32 -- i32 )
//                  read-f32 ( i32 i32 -- f32 )  write-f32 ( i32 i32 f32 -- ) }
//   layer Raster  Store 32 buffers ;          # 32 MiB of buffer space, after everything else in memory
//
// alloc gives slot (0..63) n zeroed elements of 1 (u8) or 4 (i32) bytes, reusing the slot's block when it fits,
// else taking a new one from the space; read/write/length/clear act on what the slot holds. An index outside
// 0..length-1, a bad slot or size, or a full space traps. Not state: snapshots and the hash never see it, and
// the memory stays fixed-size (no memory.grow). Tests start with every slot empty.
//
// Host side (runtime/canvas2d.ts Raster): the exported global `buffers` is the slot table's address, 16 bytes a
// slot { addr len size cap }, and the export `buffers_alloc(slot, n, bytes)` allocates, so a host can put bytes
// in (allocate, then write at addr) and read results out without one call per element. A host may save and
// restore table entries to keep several sets of buffers.
import type { Program, Tok } from "./parse";
import { op, type Module, type Slot } from "./wasm";

export const SLOTS = 64;
const I: Slot = "i32";
const MiB = 1 << 20;
const F: Slot = "f32";
const PORTS: Record<string, [Slot[], Slot[]]> = {
  read: [[I, I], [I]], write: [[I, I, I], []], alloc: [[I, I, I], []], clear: [[I], []], length: [[I], [I]],
  "read-f32": [[I, I], [F]], "write-f32": [[I, I, F], []],
};

export function makeBuffers(prog: Program, m: Module, fail: (code: string, tok: Tok, fix: string) => Error) {
  const entries = prog.layers.flatMap(l => l.entries).filter(e => e.handler.text === "buffers");
  let bytes = 0;
  for (const e of entries) {
    const n = e.args.length === 1 && /^\d+$/.test(e.args[0].text) ? +e.args[0].text : 0;
    if (n < 1 || n > 1024) throw fail("K100", e.args[0] ?? e.handler, `buffers takes its space in MiB, 1..1024: ${e.device.text} 16 buffers`);
    bytes = Math.max(bytes, n * MiB);
  }
  const used = entries.length > 0;
  const T = used ? m.globals.push(I) - 1 : -1, TOP = used ? m.globals.push(I) - 1 : -1, END = used ? m.globals.push(I) - 1 : -1;
  const trap = (cond: number[]) => [...cond, 0x04, 0x40, 0x00, 0x0b]; // if cond: unreachable
  // locals: params first, then e (the slot's table entry)
  const entry = (e: number) => [...trap([...op.get(0), ...op.i32(SLOTS), 0x4f]), ...op.gget(T), ...op.get(0), ...op.i32(4), 0x74, 0x6a, ...op.set(e)];
  const inRange = (e: number) => trap([...op.get(1), ...op.get(e), ...op.load(I, 4), 0x4f]);   // i >=u len
  const at = (e: number, wide: number[], narrow: number[]) => [   // the element's address, then wide (i32) or narrow (u8) code
    ...op.get(e), ...op.load(I, 8), ...op.i32(1), 0x46, 0x04, 0x40,
    ...op.get(e), ...op.load(I, 0), ...op.get(1), 0x6a, ...narrow, 0x05,
    ...op.get(e), ...op.load(I, 0), ...op.get(1), ...op.i32(2), 0x74, 0x6a, ...wide, 0x0b];
  const fill = (e: number) => [...op.get(e), ...op.load(I, 0), ...op.i32(0), ...op.get(e), ...op.load(I, 4), ...op.get(e), ...op.load(I, 8), 0x6c, 0xfc, 11, 0];
  // Float access reuses a 4-byte slot's storage. Reject byte slots even
  // at index zero so a float can never straddle an allocation boundary.
  const floatAt = (e: number) => [...entry(e), ...inRange(e),
    ...trap([...op.get(e), ...op.load(I, 8), ...op.i32(4), 0x47]),
    ...op.get(e), ...op.load(I, 0), ...op.get(1), ...op.i32(2), 0x74, 0x6a];
  const code: Record<string, () => { locals: Slot[]; code: number[] }> = {
    "read-f32": () => ({ locals: [I, I, I], code: [...floatAt(2), ...op.load(F, 0)] }),
    "write-f32": () => ({ locals: [I, I, F, I], code: [...floatAt(3), ...op.get(2), ...op.store(F, 0)] }),
    read: () => ({ locals: [I, I, I, I], code: [...entry(2), ...inRange(2),   // v: local 3
      ...at(2, [...op.load(I, 0), ...op.set(3)], [0x2d, 0, 0, ...op.set(3)]), ...op.get(3)] }),
    write: () => ({ locals: [I, I, I, I], code: [...entry(3), ...inRange(3),
      ...at(3, [...op.get(2), ...op.store(I, 0)], [...op.get(2), 0x3a, 0, 0])] }),
    length: () => ({ locals: [I, I], code: [...entry(1), ...op.get(1), ...op.load(I, 4)] }),
    clear: () => ({ locals: [I, I], code: [...entry(1), ...fill(1)] }),
    // n:1 size:2 e:3. A size other than 1 or 4, more than 2^28 elements or a full space traps.
    alloc: () => ({ locals: [I, I, I, I, I], code: [...entry(3),
      ...trap([...op.get(2), ...op.i32(1), 0x47, ...op.get(2), ...op.i32(4), 0x47, 0x71]),
      ...trap([...op.get(1), ...op.i32(1 << 28), 0x4b]),
      ...op.get(1), ...op.get(2), 0x6c, ...op.set(4),                                       // bytes
      ...op.get(4), ...op.get(3), ...op.load(I, 12), 0x4b, 0x04, 0x40,                      // bytes >u cap: a new block
      ...trap([...op.get(4), ...op.gget(END), ...op.gget(TOP), 0x6b, 0x4b]),
      ...op.get(3), ...op.gget(TOP), ...op.store(I, 0),
      ...op.gget(TOP), ...op.get(4), 0x6a, ...op.i32(15), 0x6a, ...op.i32(-16), 0x71, ...op.gset(TOP),
      ...op.get(3), ...op.gget(TOP), ...op.get(3), ...op.load(I, 0), 0x6b, ...op.store(I, 12), 0x0b,
      ...op.get(3), ...op.get(1), ...op.store(I, 4), ...op.get(3), ...op.get(2), ...op.store(I, 8), ...fill(3)] }),
  };
  const fns = new Map<string, number>();
  const fn = (name: string) => {
    if (!fns.has(name)) {
      const [ins, outs] = PORTS[name], c = code[name]();
      fns.set(name, m.funcs.push({ type: m.type(ins, outs), nparams: ins.length, locals: c.locals, code: c.code }) - 1);
    }
    return fns.get(name)!;
  };
  return {
    is: (h: string) => h === "buffers",
    port(dev: string, name: string, ins: Slot[], outs: Slot[], tok: Tok) {
      const p = PORTS[name];
      if (!Object.hasOwn(PORTS, name)) throw fail("K100", tok, `the buffers handler has the ports ${Object.keys(PORTS).join(" ")}; rename ${dev}.${name}`);
      if (ins.join() !== p[0].join() || outs.join() !== p[1].join())
        throw fail("K100", tok, `${dev}.${name} must be shaped ( ${p[0].join(" ")} -- ${p[1].join(" ")} )`);
      return op.call(fn(name));
    },
    // every slot empty and the whole space free, before each test
    testReset: () => !used ? [] : [...op.gget(T), ...op.i32(0), ...op.i32(SLOTS * 16), 0xfc, 11, 0, ...op.gget(T), ...op.i32(SLOTS * 16), 0x6a, ...op.gset(TOP)],
    // the table and the space go after everything else
    place(at: number) {
      if (!used) return at;
      const start = Math.ceil(at / 16) * 16;
      m.ginit[T] = start; m.ginit[TOP] = start + SLOTS * 16; m.ginit[END] = start + SLOTS * 16 + bytes;
      m.exports.push(["buffers", 3, T], ["buffers_alloc", 0, fn("alloc")]);
      return start + SLOTS * 16 + bytes;
    },
  };
}
