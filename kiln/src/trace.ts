// kiln run --trace: a per-word trace of one test or a few export calls, as JSON lines.
//   kiln run f.kiln --trace --test name
//   kiln run f.kiln --trace --export reset,tick [--n 4] [--args 0.016]
// The file is compiled with opts.trace: every word (a :, system, pairs, handler port, generic instance) calls
// trace.i32/f32 with each input slot and trace.enter(id) on entry, then each output slot and trace.exit(id) on
// return (exit(-1 - id) when it fails). Inline words and quotations are inlined, so they show up as the words
// they call. One line per call, in call order: {"depth","word","in","out"} with values grouped by type (a
// v2 is [x, y], a bool true/false), or "failed": true. Built-ins (f+, fsin, ...) are not traced.
import { compile, type Compiled, type TraceWord } from "./compile";

type Frame = { depth: number; word: string; in: unknown[]; out?: unknown[]; failed?: true };
const group = (vals: number[], slots: string[][], types: string[]) => {
  let k = 0;
  return slots.map((ss, j) => {
    const v = vals.slice(k, (k += ss.length)).map((x, i) => ss[i] === "f32" ? Math.fround(x) : x);
    return types[j] === "bool" ? v[0] !== 0 : ss.length === 0 ? types[j] : ss.length === 1 ? v[0] : v;
  });
};

export async function trace(src: string, o: { dir?: string; test?: string; exports?: string[]; n?: number; args?: number[]; max?: number }) {
  const c: Compiled = compile(src, { dir: o.dir, tests: !!o.test, trace: true });
  if (c.errors.length) return { errors: c.errors };
  const words: TraceWord[] = c.trace!, frames: Frame[] = [], open: Frame[] = [];
  let vals: number[] = [];
  const max = o.max ?? 10000;
  const imports = { trace: {
    i32: (x: number) => { vals.push(x); }, f32: (x: number) => { vals.push(x); },
    enter: (id: number) => {
      const w = words[id], f: Frame = { depth: open.length, word: w.word, in: group(vals, w.inSlots, w.ins) };
      vals = [];
      if (frames.length < max) frames.push(f);
      open.push(f);
    },
    exit: (id: number) => {
      const f = open.pop()!;
      if (id < 0) f.failed = true;
      else f.out = group(vals, words[id].outSlots, words[id].outs);
      vals = [];
    },
  } };
  let inst: WebAssembly.Instance;
  try { inst = (await WebAssembly.instantiate(c.bytes!, imports)).instance; }
  catch (e: any) { return { errors: [{ error: "trace", fix: "kiln run --trace runs programs without extern handlers", message: e.message }] }; }
  const ex = inst.exports as Record<string, any>, calls: string[] = [];
  if (o.test) {
    if (!c.tests.includes(o.test)) return { errors: [{ error: "usage", fix: `no test ${o.test}; tests: ${c.tests.join(" ") || "(none)"}` }] };
    calls.push(`test:${o.test}`);
  } else for (const e of o.exports ?? []) {
    if (typeof ex[e] !== "function") return { errors: [{ error: "usage", fix: `no export ${e}; exports: ${Object.keys(ex).filter(k => typeof ex[k] === "function").join(" ")}` }] };
    calls.push(e);
  }
  let trap: string | undefined;
  for (const f of calls) {
    frames.push({ depth: -1, word: f, in: [] });
    try { ex[f](...(f.startsWith("test:") ? [] : [o.n ?? 1, ...Array.from({ length: ex[f].length - 1 }, (_, k) => o.args?.[k] ?? 1 / 60)])); }
    catch (e: any) { trap = e.message; break; }
  }
  return { frames, truncated: frames.length >= max, ...(trap ? { trap } : {}) };
}
