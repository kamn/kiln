// std.math: fsin fcos fatan2 fmod, plus v2.add v2.sub v2.len v2.dist (and the v3 forms).
// WebAssembly has no sin/cos/atan/fmod instruction, and Math.sin differs between JS engines, so each
// function here is built only from IEEE add/sub/mul/div/min/max/floor/trunc/nearest/copysign on f64.
// Those are exactly specified, so every host returns the same bits. The f32 argument is widened to f64,
// reduced, run through a Taylor polynomial that is far more precise than f32 needs, and rounded once
// back to f32. Measured max error (test/life.test.ts, against Math.* in f64):
//   fsin/fcos: <= 1 f32 ulp for |x| <= 1e5 (Cody-Waite reduction with a 33+53-bit pi/2; past |x| ~ 1.6e6
//              the reduction loses bits: results stay in [-1, 1] and deterministic, but not accurate)
//   fatan2:    <= 1 f32 ulp; atan2(±0, ±0) and the infinities follow C/JS (atan2(0, -0) = pi)
//   fmod:      exact (equal to JS %) while |x/m| < 2^29; past that the quotient is not exact
// NaN in gives NaN out. WebAssembly leaves NaN bit patterns open, so a NaN can hash differently per host.
import { op, type Func, type Module } from "./wasm";

const d = (x: number) => [0x44, ...new Uint8Array(new Float64Array([x]).buffer)]; // f64.const
const [ADD, SUB, MUL, DIV, MIN, MAX, ABS, NEG, FLOOR, TRUNC, NEAREST, COPYSIGN] = [0xa0, 0xa1, 0xa2, 0xa3, 0xa4, 0xa5, 0x99, 0x9a, 0x9c, 0x9d, 0x9e, 0xa6];
const [EQ, LT, GT] = [0x61, 0x63, 0x64];
const PROMOTE = 0xbb, DEMOTE = 0xb6, SELECT = 0x1b;
const g = op.get, s = op.set;

// Horner: c[0] + z*(c[1] + z*(c[2] + ...)), z in local zl
const poly = (zl: number, c: number[]): number[] =>
  c.length === 1 ? d(c[0]) : [...d(c[0]), ...g(zl), ...poly(zl, c.slice(1)), MUL, ADD];
const fact = (n: number): number => (n <= 1 ? 1 : n * fact(n - 1));
// sin r = r + r*z*(S), cos r = 1 + z*(C), z = r*r, |r| <= pi/4: next term < 1e-11
const SIN = [3, 5, 7, 9, 11, 13].map((k, j) => (j % 2 ? 1 : -1) / fact(k));
const COS = [1, 2, 4, 6, 8, 10, 12, 14].map((k, j) => (j === 0 ? 1 : (j % 2 ? -1 : 1) / fact(k)));
// atan t = t + t*z*(A), |t| <= tan(pi/12): next term < 1e-12
const ATAN = [3, 5, 7, 9, 11, 13, 15, 17].map((k, j) => (j % 2 ? 1 : -1) / k);
const PIO2_1 = 1.57079632673412561417, PIO2_1T = 6.07710050650619224932e-11; // fdlibm: pi/2 = PIO2_1 + PIO2_1T

// sin (cos = false) or cos of local 0 (f32). Locals: 1 x, 2 k, 3 r, 4 z, 5 sin r, 6 cos r, 7 quadrant
function trig(cos: boolean): Func {
  const code = [
    ...g(0), PROMOTE, ...s(1),
    ...g(1), ...d(2 / Math.PI), MUL, NEAREST, ...s(2),
    ...g(1), ...g(2), ...d(PIO2_1), MUL, SUB, ...g(2), ...d(PIO2_1T), MUL, SUB, ...s(3),
    ...g(3), ...g(3), MUL, ...s(4),
    ...g(3), ...g(3), ...g(4), MUL, ...poly(4, SIN), MUL, ADD, ...s(5),
    ...poly(4, COS), ...s(6),
    ...g(2), ...g(2), ...d(0.25), MUL, FLOOR, ...d(4), MUL, SUB, ...s(7), // k mod 4, in f64 so huge k can't trap
  ];
  // quadrant q: sin -> s, c, -s, -c; cos -> c, -s, -c, s. Selects, no branches.
  const v = (sinr: boolean, neg: boolean) => [...g(sinr ? 5 : 6), ...(neg ? [NEG] : [])];
  const pick = cos ? [v(false, false), v(true, true), v(false, true), v(true, false)] : [v(true, false), v(false, false), v(true, true), v(false, true)];
  const q = (n: number) => [...g(7), ...d(n), EQ];
  code.push(...pick[0], ...pick[1], ...pick[2], ...pick[3], ...q(2), SELECT, ...q(1), SELECT, ...q(0), SELECT, ...s(5));
  if (cos) code.push(...g(5));
  else code.push(...g(1), ...g(5), ...g(1), ...d(0), EQ, SELECT); // sin(-0) is -0
  code.push(DEMOTE);
  return { type: 0, nparams: 1, locals: ["f32", "f64", "f64", "f64", "f64", "f64", "f64", "f64"], code };
}

// atan2(y, x). Locals: 0 y, 1 x (f32); 2 ay, 3 ax, 4 t, 5 big (t > tan pi/12), 6 z, 7 a
function atan2(): Func {
  const T12 = 0.2679491924311227, S3 = Math.sqrt(3);
  const code = [
    ...g(0), PROMOTE, ABS, ...s(2), ...g(1), PROMOTE, ABS, ...s(3),
    // t = max == 0 ? 0 : min == max ? 1 : min / max (so atan2(inf, inf) is pi/4, not NaN)
    ...d(0), ...d(1), ...g(2), ...g(3), MIN, ...g(2), ...g(3), MAX, DIV,
    ...g(2), ...g(3), MIN, ...g(2), ...g(3), MAX, EQ, SELECT,
    ...g(2), ...g(3), MAX, ...d(0), EQ, SELECT, ...s(4),
    // t > tan(pi/12): atan t = pi/6 + atan((t*sqrt3 - 1) / (t + sqrt3))
    ...g(4), ...d(T12), GT, ...s(5),
    ...g(4), ...d(S3), MUL, ...d(1), SUB, ...g(4), ...d(S3), ADD, DIV, ...g(4), ...g(5), SELECT, ...s(4),
    ...g(4), ...g(4), MUL, ...s(6),
    ...g(4), ...g(4), ...g(6), MUL, ...poly(6, ATAN), MUL, ADD,
    ...d(Math.PI / 6), ...d(0), ...g(5), SELECT, ADD, ...s(7),
    // |y| > |x|: pi/2 - a; x negative (sign bit, so -0 counts): pi - a; then the sign of y
    ...d(Math.PI / 2), ...g(7), SUB, ...g(7), ...g(2), ...g(3), GT, SELECT, ...s(7),
    ...d(Math.PI), ...g(7), SUB, ...g(7), ...d(1), ...g(1), PROMOTE, COPYSIGN, ...d(0), LT, SELECT,
    ...g(0), PROMOTE, COPYSIGN, DEMOTE,
  ];
  return { type: 0, nparams: 2, locals: ["f32", "f32", "f64", "f64", "f64", "i32", "f64", "f64"], code };
}

// fmod(x, m) = x - trunc(x/m)*m, sign of x, like C fmod and JS %. Locals: 0 x, 1 m (f32); 2 dx, 3 dm, 4 r
function fmod(): Func {
  const code = [
    ...g(0), PROMOTE, ...s(2), ...g(1), PROMOTE, ...s(3),
    ...g(2), ...g(2), ...g(3), DIV, TRUNC, ...g(3), MUL, SUB, ...s(4),
    // x/m rounded up to the next integer: r overshot past 0, so add |m| back toward x
    ...g(4), ...g(3), ABS, ...g(2), COPYSIGN, ADD, ...g(4), ...g(4), ...g(2), MUL, ...d(0), LT, SELECT,
    ...g(2), COPYSIGN, ...s(4), // a zero result keeps the sign of x
    // m infinite and x finite: x (trunc(x/inf)*inf would be NaN)
    ...g(2), ...g(4), ...g(3), ABS, ...d(Infinity), EQ, ...g(2), ABS, ...d(Infinity), LT, 0x71, SELECT,
    DEMOTE,
  ];
  return { type: 0, nparams: 2, locals: ["f32", "f32", "f64", "f64", "f64"], code };
}

type Hook = {
  take: (wants: string[]) => string[];
  push: (t: string) => void;
  emit: (code: number[]) => void;
  spill: (t: string) => number[];
};

export function makeMath(m: Module) {
  const fns = new Map<string, number>();
  const fn = (name: string, make: () => Func, nparams: number) => {
    if (!fns.has(name)) {
      const f = make();
      f.type = m.type(Array(nparams).fill("f32"), ["f32"]);
      fns.set(name, m.funcs.push(f) - 1);
    }
    return op.call(fns.get(name)!);
  };
  // returns true when x is a std.math word, after checking and emitting it
  return (x: string, h: Hook): boolean => {
    const F = "f32";
    if (x === "fsin" || x === "fcos") { h.take([F]); h.emit(fn(x, () => trig(x === "fcos"), 1)); h.push(F); return true; }
    if (x === "fatan2") { h.take([F, F]); h.emit(fn(x, atan2, 2)); h.push(F); return true; }
    if (x === "fmod") { const [t] = h.take([F, F]); h.emit(fn(x, fmod, 2)); h.push(t); return true; } // keeps x's type, like f-
    const vm = /^(v[23])\.(add|sub|len|dist)$/.exec(x);
    if (!vm) return false;
    const [, v, w] = vm;
    if (w === "len") { // ( V -- f32 )
      h.take([v]);
      const a = h.spill(v);
      h.emit([...a.flatMap((l, j) => [...g(l), ...g(l), 0x94, ...(j ? [0x92] : [])]), 0x91]);
      h.push(F);
      return true;
    }
    const [t] = h.take([v, v]), b = h.spill(v), a = h.spill(v);
    if (w === "dist") { // ( V V -- f32 ): sqrt of the summed squared differences
      h.emit([...a.flatMap((l, j) => [...g(l), ...g(b[j]), 0x93, ...g(l), ...g(b[j]), 0x93, 0x94, ...(j ? [0x92] : [])]), 0x91]);
      h.push(F);
    } else { // add / sub: ( V V -- V ), keeps the first input's type (Pos stays Pos)
      h.emit(a.flatMap((l, j) => [...g(l), ...g(b[j]), w === "add" ? 0x92 : 0x93]));
      h.push(t);
    }
    return true;
  };
}
