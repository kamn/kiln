// WebAssembly binary encoding: the same byte-level helpers as the reference emitter in docs/kiln-cubes.html.

export type Slot = "i32" | "f32" | "f64" | "i64"; // f64 only as a local inside std.math helpers (src/math.ts), i64 inside the text helpers (src/text.ts)
export type Func = { type: number; nparams: number; locals: Slot[]; code: number[]; import?: [string, string] }; // import: [module, field] (src/extern.ts)

export const u = (n: number) => { const o: number[] = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; o.push(b); } while (n); return o; };
export const s = (n: number) => { const o: number[] = []; for (;;) { const b = n & 0x7f; n >>= 7; if ((n === 0 && !(b & 0x40)) || (n === -1 && (b & 0x40))) { o.push(b); return o; } o.push(b | 0x80); } };
export const f32 = (x: number) => [...new Uint8Array(new Float32Array([x]).buffer)];
const str = (t: string) => [...u(t.length), ...new TextEncoder().encode(t)];
const vec = (items: number[][]) => [...u(items.length), ...items.flat()];
const section = (id: number, bytes: number[]) => [id, ...u(bytes.length), ...bytes];
export const val = (t: Slot) => (t === "i32" ? 0x7f : t === "f64" ? 0x7c : t === "i64" ? 0x7e : 0x7d);

export const op = {
  get: (i: number) => [0x20, ...u(i)],
  set: (i: number) => [0x21, ...u(i)],
  gget: (i: number) => [0x23, ...u(i)],
  gset: (i: number) => [0x24, ...u(i)],
  i32: (n: number) => [0x41, ...s(n)],
  f32: (x: number) => [0x43, ...f32(x)],
  zero: (t: Slot) => (t === "i32" ? [0x41, 0] : [0x43, 0, 0, 0, 0]),
  load: (t: Slot, off: number) => [t === "i32" ? 0x28 : 0x2a, 2, ...u(off)],
  store: (t: Slot, off: number) => [t === "i32" ? 0x36 : 0x38, 2, ...u(off)],
  call: (i: number) => [0x10, ...u(i)],
};

export class Module {
  types: string[] = [];
  funcs: Func[] = [];
  globals: Slot[] = [];
  ginit: number[] = []; // initial value per global (default 0); Kiln handler state
  exports: [string, number, number][] = []; // name, kind (0 func, 2 memory), index
  pages = 1;
  memImport = false; // import the memory as env.memory (no maximum) instead of defining it: src/extern.ts
  data: [number, Uint8Array][] = []; // active data segments: byte offset, bytes
  custom: [string, Uint8Array][] = []; // custom sections (name, bytes), e.g. kiln.snapshot (src/snap.ts)

  type(params: Slot[], results: Slot[]) {
    const k = JSON.stringify([params, results]);
    const i = this.types.indexOf(k);
    return i >= 0 ? i : this.types.push(k) - 1;
  }
  // block type: empty, a single result, or a type index for multi-value / params
  blockType(params: Slot[], results: Slot[]) {
    if (!params.length && !results.length) return [0x40];
    if (!params.length && results.length === 1) return [val(results[0])];
    return s(this.type(params, results));
  }

  bytes() {
    const body = (f: Func) => {
      const runs: number[][] = [];
      for (const l of f.locals.slice(f.nparams)) {
        const last = runs.at(-1);
        if (last && last[1] === val(l)) last[0]++; else runs.push([1, val(l)]);
      }
      const b = [...vec(runs.map(([n, t]) => [...u(n), t])), ...f.code, 0x0b];
      return [...u(b.length), ...b];
    };
    // imported functions own the first indices, so they must come first in funcs
    const imported = this.funcs.filter(f => f.import), defined = this.funcs.slice(imported.length);
    if (defined.some(f => f.import)) throw new Error("imported functions must be added before any other function");
    const imports = [
      ...(this.memImport ? [[...str("env"), ...str("memory"), 0x02, 0x00, ...u(this.pages)]] : []),
      ...imported.map(f => [...str(f.import![0]), ...str(f.import![1]), 0x00, ...u(f.type)]),
    ];
    return new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
      ...section(1, vec(this.types.map(k => { const [p, r] = JSON.parse(k); return [0x60, ...vec(p.map((t: Slot) => [val(t)])), ...vec(r.map((t: Slot) => [val(t)]))]; }))),
      ...(imports.length ? section(2, vec(imports)) : []),
      ...section(3, vec(defined.map(f => u(f.type)))),
      ...(this.memImport ? [] : section(5, vec([[0x01, ...u(this.pages), ...u(this.pages)]]))),
      ...section(6, vec(this.globals.map((t, i) => [val(t), 1, ...(this.ginit[i] ? (t === "i32" ? op.i32(this.ginit[i] | 0) : op.f32(this.ginit[i])) : op.zero(t)), 0x0b]))),
      ...section(7, vec(this.exports.map(([n, k, i]) => [...str(n), k, ...u(i)]))),
      ...section(10, vec(defined.map(body))),
      ...(this.data.length ? section(11, vec(this.data.map(([at, b]) => [0, ...op.i32(at), 0x0b, ...u(b.length), ...b]))) : []),
      ...this.custom.flatMap(([n, b]) => section(0, [...str(n), ...b])),
    ]);
  }
}
