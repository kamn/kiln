// Generic words: type variables N:num / N:int / T:any in a signature, monomorphized per use.
//
//   : clamp ( x:N lo:N hi:N -- N ) N:num  x lo nmax hi nmin ;
//
// A variable is bound at each call from the types of the inputs declared with it: N:num and N:int bind to the
// number type underneath (Hp, an i32 component, binds i32; u32 stays u32), T:any to the first input's exact type.
// The word's body is checked once with N as an opaque type that only the generic number words accept, and then
// compiled once per binding (clamp<f32>, clamp<i32>) as an ordinary wasm function, on first use. A word that
// also takes a quotation is inlined instead (src/combinators.ts), with its variables bound the same way.
//
// Generic number words, usable anywhere: n+ n- n* n/ nmin nmax nneg nabs n= n< n> n<= n>=. Both operands must
// have the same number type (i32, u32 or f32, or the same variable); u32 divides and compares unsigned. Inside a
// generic word, the variable's name converts a number to it: 0 N, 0.5 N (f32 -> int truncates, saturating).
import { op, type Slot } from "./wasm";

export const KINDS: Record<string, string[]> = { num: ["i32", "u32", "f32"], int: ["i32", "u32"], any: [] };
export const NUM_OPS = ["n+", "n-", "n*", "n/", "nmin", "nmax", "nneg", "nabs", "n=", "n<", "n>", "n<=", "n>="];
type TypeDef = { slots: Slot[]; under?: string; tyvar?: string };
const BIN: Record<string, Record<string, number>> = {
  i32: { "n+": 0x6a, "n-": 0x6b, "n*": 0x6c, "n/": 0x6d, "n=": 0x46, "n<": 0x48, "n>": 0x4a, "n<=": 0x4c, "n>=": 0x4e },
  u32: { "n+": 0x6a, "n-": 0x6b, "n*": 0x6c, "n/": 0x6e, "n=": 0x46, "n<": 0x49, "n>": 0x4b, "n<=": 0x4d, "n>=": 0x4f },
  f32: { "n+": 0x92, "n-": 0x93, "n*": 0x94, "n/": 0x95, "n=": 0x5b, "n<": 0x5d, "n>": 0x5e, "n<=": 0x5f, "n>=": 0x60, nmin: 0x96, nmax: 0x97, nneg: 0x8c, nabs: 0x8b },
};

export function makeGenerics(types: Map<string, TypeDef>) {
  // the number type under t: i32 u32 f32, a type variable's own name, or undefined
  const base = (t: string | undefined): string | undefined => {
    if (t === undefined) return undefined;
    const d = types.get(t);
    if (d?.tyvar) return t;
    if (t === "i32" || t === "u32" || t === "f32") return t;
    return d?.under ? base(d.under) : undefined;
  };
  // the kind a type satisfies: a variable's declared kind, int for i32/u32, num for f32
  const satisfies = (t: string, kind: string): boolean => {
    if (kind === "any") return !t.startsWith("quot@") && t !== "World";
    const b = base(t);
    if (!b) return false;
    const v = types.get(b)?.tyvar;
    return v ? v === kind || (kind === "num" && v === "int") : KINDS[kind].includes(b);
  };
  const isVar = (t: string) => !!types.get(t)?.tyvar;
  const kindText = (k: string) => k === "any" ? "any type" : `${KINDS[k].join(", ")}`;

  // bind the variables of sig against the input types found on the stack; err(message) throws
  const unify = (vars: { name: string; kind: string }[], ins: string[], got: string[], err: (msg: string, extra?: object) => never): Map<string, string> => {
    const b = new Map<string, string>();
    ins.forEach((want, k) => {
      // X[*]: an array of X, any capacity (or an X[] table); binds the capacity, and X when it is a variable
      const arr = /^(\S+)\[\*\]$/.exec(want), v = vars.find(v => v.name === (arr ? arr[1] : want));
      let t = got[k];
      if (arr) {
        const a = arrayOf(got[k]);
        if (!a || (!v && !sameType(a.elem, arr[1]))) err(`${want} is an array of ${arr[1]} (any capacity) but input ${k + 1} is ${got[k]}`, { found: got[k] });
        if (b.has("*") && b.get("*") !== a!.cap) err(`every ${want} input must have the same capacity; input ${k + 1} is ${got[k]}`, { found: got[k] });
        b.set("*", a!.cap);
        t = a!.elem;
      }
      if (!v) return;
      if (!satisfies(t, v.kind)) err(`${v.name} is ${v.name}:${v.kind} (${kindText(v.kind)}) but input ${k + 1} is ${t}`, { variable: v.name, kind: v.kind, found: t });
      const bt = v.kind === "any" ? t : base(t)!, prev = b.get(v.name);
      if (prev === undefined) b.set(v.name, bt);
      else if (prev !== bt) err(`${v.name} is bound to ${prev} by an earlier input, but input ${k + 1} is ${t}; every ${v.name} input must have the same type (convert one first)`, { variable: v.name, bound: prev, found: t });
    });
    return b;
  };
  const one = (t: string, b: Map<string, string>) => { const a = /^(\S+)\[\*\]$/.exec(t); return a && b.has("*") ? `${b.get(a[1]) ?? a[1]}[${b.get("*")}]` : b.get(t) ?? t; };
  const sameType = (t: string, want: string): boolean => t === want || (!!types.get(t)?.under && sameType(types.get(t)!.under!, want));
  const subst = (t: string, b: Map<string, string>) => t.startsWith("[ ") ? t.replace(/\S+/g, x => one(x, b)) : one(t, b);
  // the element type and capacity ("" for a data table) of an array type, through component aliases
  const arrayOf = (t: string): { elem: string; cap: string } | undefined => {
    const d = types.get(t) as TypeDef & { array?: { elem: string; cap: number }; table?: { elem: string } } | undefined;
    if (d?.array) return { elem: d.array.elem, cap: (d as { opaque?: boolean }).opaque ? "*" : String(d.array.cap) }; // X[*] inside a generic body
    if (d?.table) return { elem: d.table.elem, cap: "" };
    return d?.under ? arrayOf(d.under) : undefined;
  };

  // code for a generic number word on operands of base type t (a variable: no code, the body is being checked)
  const code = (x: string, t: string, local: (s: Slot) => number): number[] | undefined => {
    if (isVar(t)) return [];
    const k = BIN[t]?.[x];
    if (k !== undefined) return [k];
    const a = local("i32"), c = local("i32"), g = op.get;
    if (x === "nneg") return [...op.set(a), ...op.i32(0), ...g(a), 0x6b];
    if (x === "nabs") return t === "u32" ? [] : [...op.set(a), ...g(a), ...op.i32(0), ...g(a), 0x6b, ...g(a), ...op.i32(0), 0x4e, 0x1b];
    if (x === "nmin" || x === "nmax") { // select(a, b, a < b) for min, a > b for max
      const cmp = BIN[t][x === "nmin" ? "n<" : "n>"];
      return [...op.set(c), ...op.set(a), ...g(a), ...g(c), ...g(a), ...g(c), cmp, 0x1b];
    }
    return undefined;
  };
  // number conversion from base type s to base type t
  const convert = (s: string, t: string): number[] =>
    s === t || isVar(s) || isVar(t) || (s !== "f32" && t !== "f32") ? []
    : t === "f32" ? [s === "u32" ? 0xb3 : 0xb2]
    : [0xfc, t === "u32" ? 0x01 : 0x00];

  return { base, satisfies, unify, subst, code, convert, isVar };
}
