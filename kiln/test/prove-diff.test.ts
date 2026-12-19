// Soundness of the SMT encoding (src/smt.ts) against wasm: each operation compiled by Kiln is run by the engine on
// random and edge-case inputs, and the same function is executed symbolically on symbolic inputs; Z3, with the
// inputs fixed to those values, must give exactly the engine's result (any NaN where the engine gives a NaN, since
// wasm leaves a NaN's bits open), and no other.
import { test, expect } from "bun:test";
import { compile } from "../src/compile";
import { Exec, Z3, type St, type V } from "../src/smt";

const I = "i32", F = "f32", U = "u32", B = "bool";
const OPS: [string, string[], string, string][] = [ // name, inputs, output, body
  ["add", [I, I], I, "a b i+"], ["sub", [I, I], I, "a b i-"], ["mul", [I, I], I, "a b i*"], ["div", [I, I], I, "a b i/"], ["mod", [I, I], I, "a b imod"],
  ["lt", [I, I], B, "a b i<"], ["ge", [I, I], B, "a b i>="], ["eq", [I, I], B, "a b i="],
  ["shl", [U, I], U, "a b shl"], ["shr", [U, I], U, "a b shr"], ["xor", [U, U], U, "a b xor"],
  ["fadd", [F, F], F, "a b f+"], ["fsub", [F, F], F, "a b f-"], ["fmul", [F, F], F, "a b f*"], ["fdiv", [F, F], F, "a b f/"],
  ["fmin", [F, F], F, "a b fmin"], ["fmax", [F, F], F, "a b fmax"], ["fcopysign", [F, F], F, "a b fcopysign"],
  ["fabs", [F], F, "a fabs"], ["fneg", [F], F, "a fneg"], ["fsqrt", [F], F, "a fsqrt"], ["ffloor", [F], F, "a ffloor"],
  ["feq", [F, F], B, "a b f="], ["flt", [F, F], B, "a b f<"], ["fle", [F, F], B, "a b f<="], ["fgt", [F, F], B, "a b f>"],
  ["itof", [I], F, "a i>f"], ["ftoi", [F], I, "a f>i"], ["utof", [U], F, "a u>f"], ["fclamp", [F, F, F], F, "a b c fclamp"],
];
const names = ["a", "b", "c"];
const src = OPS.map(([n, ins, out, body]) => `: op-${n} ( ${ins.map((t, k) => `${names[k]}:${t}`).join(" ")} -- ${out} )  ${body} ;`).join("\n");

const f32 = new Float32Array(1), i32 = new Int32Array(f32.buffer);
const bitsOf = (x: number) => { f32[0] = x; return i32[0]; };
const isNaNBits = (b: number) => (b & 0x7f800000) === 0x7f800000 && (b & 0x7fffff) !== 0;
const EDGE_I = [0, 1, -1, 2, 31, 32, 33, -2147483648, 2147483647, 7, -7, 1 << 20];
const EDGE_F = [0, -0, 1, -1, 0.5, -0.5, 1.5, -2.5, Infinity, -Infinity, NaN, 3.4028234663852886e38, 1.401298464324817e-45, -1.1754943508222875e-38, 16777217, 2147483648, -2147483904, 1e-10];

test("the SMT encoding of i32 and f32 operations agrees with the engine (random and edge inputs)", async () => {
  const c = compile(src, { opt: false, keep: true });
  expect(c.errors).toEqual([]);
  const m = c.module!;
  for (const [n] of OPS) m.exports.push([n, 0, c.fns![`op-${n}`]]);
  const { instance } = await WebAssembly.instantiate(m.bytes(), {});
  const ex = instance.exports as Record<string, (...a: number[]) => number>;
  const Z = await Z3(), E = new Exec(Z, m, () => {});
  let seed = 7;
  const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  const pick = (t: string, k: number) => t === F ? (k < 3 ? EDGE_F[Math.floor(rnd() * EDGE_F.length)] : Math.fround((rnd() - 0.5) * 10 ** Math.floor(rnd() * 12 - 4)))
    : t === B ? (rnd() < 0.5 ? 1 : 0) : (k < 3 ? EDGE_I[Math.floor(rnd() * EDGE_I.length)] : (rnd() * 2 ** 32) | 0);
  let checked = 0;
  for (const [n, ins, out] of OPS) {
    const solver = new Z.Solver();
    solver.set("timeout", 20000);
    const syms = ins.map((_, k) => Z.BitVec.const(`${n}_${k}`, 32));
    const st: St = { stack: [], locals: [], g: new Map(), mem: E.memory("mem"), pc: [] };
    const traps: unknown[] = [];
    E.policy = (t, s) => traps.push(s.pc); // a division trap: the path that traps
    const [r] = E.call(c.fns![`op-${n}`], syms.map(b => ({ bv: b }) as V), st, 0);
    const res = E.bv(r.res[0]), pc = r.s.pc;
    for (let k = 0; k < 8; k++) {
      const args = ins.map(t => pick(t, k)), bits = args.map((a, j) => ins[j] === F ? bitsOf(a) : a | 0);
      const fix = syms.map((s, j) => s.eq(Z.BitVec.val(BigInt.asUintN(32, BigInt(bits[j])), 32)));
      let got: number;
      try { got = ex[n](...args); } catch (e) { // a trap: the encoding must not let the path through
        expect(String(e)).toMatch(/divide|overflow/i);
        expect(await solver.check(...pc, ...fix)).toBe("unsat");
        continue;
      }
      const want = out === F ? bitsOf(got) : out === B ? +got : got | 0;
      const ok = out === F && isNaNBits(want) ? Z.And(res.and(Z.BitVec.val(0x7f800000, 32)).eq(Z.BitVec.val(0x7f800000, 32)), res.and(Z.BitVec.val(0x7fffff, 32)).neq(Z.BitVec.val(0, 32)))
        : res.eq(Z.BitVec.val(BigInt.asUintN(32, BigInt(want)), 32));
      const verdict = await solver.check(...pc, ...fix, Z.Not(ok)); // no model may give another result
      if (verdict !== "unsat") throw new Error(`${n}(${args.join(", ")}): the encoding allows a result other than the engine's ${want} (${verdict})`);
      expect(await solver.check(...pc, ...fix)).toBe("sat"); // and the path is feasible
      checked++;
    }
  }
  expect(checked).toBeGreaterThan(200);
}, 120000);
