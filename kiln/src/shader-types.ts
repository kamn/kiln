// Type rules for the GPU target. Each expression has one known type. Only names from
// the table below or checked program bindings can become identifiers in the output.
import { ParseError, type Tok } from "./parse";

export type Value = { type: string; code: string };
export type Pop = () => Value;
export const gpuTypes = new Map(Object.entries({
  f32: "float", i32: "int", bool: "bool", v2: "vec2", v3: "vec3", v4: "vec4",
  iv2: "ivec2", iv3: "ivec3", iv4: "ivec4", m2: "mat2", m3: "mat3", m4: "mat4",
  texture2: "sampler2D", texture3: "sampler3D",
}));
export class ShaderError extends ParseError {
  constructor(t: Tok, fix: string, public code: "K100" | "K101" | "K110" | "K124") {
    super(t, "invalid shader word " + t.text, fix);
  }
}
export function fail(t: Tok, reason: string, code: ShaderError["code"] = "K101"): never {
  throw new ShaderError(t, reason, code);
}
export function need(t: Tok, v: Value, type: string) {
  if (v.type !== type) fail(t, `${t.text} expected ${type}, found ${v.type}`);
}
const real = (x: string) => x === "f32" || /^v[234]$/.test(x);
const integer = (x: string) => x === "i32" || /^iv[234]$/.test(x);
const matrix = (x: string) => /^m[234]$/.test(x);
const scalar = (x: string) => x === "f32" || x === "i32";
const numeric = (x: string) => real(x) || integer(x);
const width = (x: string) => scalar(x) ? 1 : Number(x.slice(-1));
const base = (x: string) => integer(x) ? "i32" : "f32";
export const array = (x: string) => /^([a-zA-Z_][\w-]*(?:\.[a-zA-Z_][\w-]*)*(?:~[\w-]+)?)\[([1-9]\d*)\]$/.exec(x);

export function literal(x: string): Value | undefined {
  if (x === "true" || x === "false") return { type: "bool", code: x };
  if (/^-?\d+$/.test(x) && +x >= -2147483648 && +x <= 2147483647) return { type: "i32", code: String(+x) };
  if (/^-?(?:\d+\.\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(x) && Number.isFinite(Math.fround(+x)))
    return { type: "f32", code: x };
}

export function swizzle(t: Tok, v: Value, part: string, write: boolean): Value {
  const alphabet = ["xyzw", "rgba", "stpq"].find(a => [...part].every(c => a.slice(0, width(v.type)).includes(c)));
  if (!numeric(v.type) || scalar(v.type) || !alphabet || part.length < 1 || part.length > 4)
    fail(t, `unknown field .${part} on ${v.type}`);
  if (write && new Set(part).size !== part.length) fail(t, "write each component at most once");
  return { type: part.length === 1 ? base(v.type) : (integer(v.type) ? "iv" : "v") + part.length, code: v.code + "." + part };
}

// Vector and matrix arithmetic with checked scalar broadcasts.
export function arithmetic(t: Tok, a: string, b: string, op: string): string {
  if (a === b && (numeric(a) || matrix(a))) return a;
  if (scalar(a) && (numeric(b) || matrix(b)) && base(b) === a) return b;
  if (scalar(b) && (numeric(a) || matrix(a)) && base(a) === b) return a;
  if (op === "*" && matrix(a) && b === "v" + width(a)) return b;
  if (op === "*" && matrix(b) && a === "v" + width(b)) return a;
  return fail(t, `cannot apply ${op} to ${a} and ${b}`);
}

function construct(t: Tok, pop: Pop): Value {
  const x = t.text, args = [pop()], first = args[0].type;
  if (!(matrix(x) && matrix(first))) {
    let remaining = matrix(x) ? width(x) ** 2 : width(x);
    for (;;) {
      const type = args[0].type;
      if (!numeric(type) || (remaining -= width(type)) < 0) fail(t, `wrong components for ${x}`);
      if (!remaining) break;
      args.unshift(pop());
    }
  }
  return { type: x, code: `${gpuTypes.get(x)}(${args.map(v => v.code).join(", ")})` };
}

const builtins = new Map<string, number>();
for (const [n, words] of [
  [1, "abs sign floor ceil round trunc fract sqrt inversesqrt sin cos tan asin acos atan exp exp2 log log2 normalize length dFdx dFdy fwidth"],
  [2, "dot distance cross min max pow mod step atan2 reflect sample textureSize"],
  [3, "mix clamp smoothstep sampleLod sampleBias"],
  [4, "sampleGrad"],
] as const) for (const word of words.split(" ")) builtins.set(word, n);
const fnNames = new Map(Object.entries({ atan2: "atan", sample: "texture", sampleLod: "textureLod", sampleBias: "texture", sampleGrad: "textureGrad" }));

export function intrinsic(t: Tok, pop: Pop, vertex: boolean): Value | undefined {
  const x = t.text;
  if (/^(?:i?v|m)[234]$/.test(x)) return construct(t, pop);
  if (/^splat[234]$/.test(x)) {
    const v = pop();
    need(t, v, "f32");
    return { type: "v" + x[5], code: "vec" + x[5] + "(" + v.code + ")" };
  }
  if (x === "f>i" || x === "i>f" || x === "bool>f") {
    const v = pop(), type = x === "f>i" ? "i32" : "f32";
    need(t, v, x === "f>i" ? "f32" : x === "i>f" ? "i32" : "bool");
    return { type, code: `${gpuTypes.get(type)}(${v.code})` };
  }
  if (x === "at") {
    const i = pop(), v = pop(), a = array(v.type);
    need(t, i, "i32");
    if (!a && !matrix(v.type) && (!numeric(v.type) || scalar(v.type))) fail(t, "at requires an array, vector or matrix");
    const size = a ? +a[2] : width(v.type);
    if (+i.code < 0 || +i.code >= size) fail(t, `index outside ${v.type}`);
    return { type: a ? a[1] : matrix(v.type) ? "v" + size : base(v.type), code: v.code + "[" + i.code + "]" };
  }
  if (x === "nneg" || x === "not") {
    const v = pop();
    if (x === "not") need(t, v, "bool");
    else if (!numeric(v.type) && !matrix(v.type)) fail(t, "nneg requires a number, vector or matrix");
    return { type: v.type, code: `(${x === "not" ? "!" : "-"}${v.code})` };
  }
  if (/^n[+*/-]$/.test(x)) {
    const b = pop(), a = pop();
    return { type: arithmetic(t, a.type, b.type, x[1]), code: `(${a.code} ${x[1]} ${b.code})` };
  }
  if (/^n(?:[<>]=?|!?=)$/.test(x) || x === "and" || x === "or") {
    const b = pop(), a = pop();
    need(t, a, b.type);
    if (x === "and" || x === "or") need(t, a, "bool");
    else if (!scalar(a.type) && !(a.type === "bool" && (x === "n=" || x === "n!="))) fail(t, "compare scalar values");
    const op = x === "and" ? "&&" : x === "or" ? "||" : x === "n=" ? "==" : x.slice(1);
    return { type: "bool", code: `(${a.code} ${op} ${b.code})` };
  }
  const n = builtins.get(x);
  if (!n) return;
  const args = Array.from({ length: n }, pop).reverse();
  const [a, b, c, d] = args.map(v => v.type);
  const bad = (): never => fail(t, `no ${x} overload for ( ${args.map(v => v.type).join(" ")} )`);
  if (vertex && ["dFdx", "dFdy", "fwidth", "sampleBias"].includes(x)) fail(t, x + " requires a fragment shader");
  let type = a;
  if (x.startsWith("sample") || x === "textureSize") {
    if (a !== "texture2" && a !== "texture3") bad();
    const uv = "v" + a.slice(-1);
    if (b !== (x === "textureSize" ? "i32" : uv)) bad();
    if (x === "sampleGrad" ? c !== uv || d !== uv : c && c !== "f32") bad();
    type = x === "textureSize" ? "i" + uv : "v4";
  } else if (x === "abs" || x === "sign") {
    if (!numeric(a)) bad();
  } else if (x === "max" || x === "min" || x === "clamp" || x === "mod") {
    if (!numeric(a) || (x === "mod" && !real(a)) || (b !== a && b !== base(a)) || (c && c !== b)) bad();
  } else if (x === "step" || x === "smoothstep") {
    type = c ?? b;
    if (!real(type) || (a !== "f32" && a !== type) || (c && b !== a)) bad();
  } else {
    if (!real(a) || (b && b !== a) || (c && c !== a && c !== "f32")) bad();
    if (x === "cross" && a !== "v3") bad();
    if (x === "dot" || x === "distance" || x === "length") type = "f32";
  }
  return { type, code: `${fnNames.get(x) ?? x}(${args.map(v => v.code).join(", ")})` };
}
