// Resource values are trees with fixed storage sizes. The browser stores the
// tree as JSON. The native profile stores the same leaves by path and type.
import { baseType, slotKinds, type Meta } from "./meta";

export type ValueShape = {
  type: string; size: number; readonly?: boolean; variants?: string[];
  fields?: { name: string; shape: ValueShape }[];
  array?: { cap: number; elem: ValueShape };
};
export function valueShape(m: Meta, name: string): ValueShape {
  const type = baseType(m, name);
  if (type === "EntityRef") return { type, size: 3, readonly: true };
  const arr = /^(.+)\[(\d+)\]$/.exec(type);
  if (arr) {
    const elem = valueShape(m, arr[1]), cap = +arr[2];
    return { type, size: 1 + cap * elem.size, array: { elem, cap }, readonly: elem.readonly };
  }
  const d = m.types?.[type];
  const fs = type === "v2" || type === "v3" ? [...(type === "v2" ? "xy" : "xyz")].map(name => ({ name, type: "f32" })) : d?.fields;
  if (fs) {
    const fields = fs.map(f => ({ name: f.name, shape: valueShape(m, f.type) }));
    return { type, size: fields.reduce((n, f) => n + f.shape.size, 0), fields, readonly: fields.some(f => f.shape.readonly) };
  }
  if (d?.variants?.some(v => v.fields.length)) return { type, size: slotKinds(m.types, type).length, readonly: true };
  return { type, size: 1, variants: d?.variants?.map(v => v.name) };
}

type Row = Record<string, unknown>;
export const isRow = (x: unknown): x is Row => x !== null && typeof x === "object" && !Array.isArray(x);
type Upgrade = { initial: unknown; trimmed: boolean; caps?: Row }; // caps: each array's capacity when it was saved, by path

// A host assignment supplies a complete value. Only profile upgrades may
// inherit new fields from reset, or keep a prefix after a capacity decrease.
export function checked(s: ValueShape, x: unknown, path: string, upgrade?: Upgrade): unknown {
  const invalid = (): never => { throw Error(`invalid ${path} (expected ${s.type})`); };
  if (s.readonly) return invalid();
  const child = (shape: ValueShape, value: unknown, key: string, initial: unknown) => {
    const next = upgrade && { initial, trimmed: false, caps: upgrade.caps };
    const v = checked(shape, value, path + "." + key, next);
    if (upgrade && next?.trimmed) upgrade.trimmed = true;
    return v;
  };
  if (s.array) {
    if (!Array.isArray(x) || x.length > (upgrade ? 4096 : s.array.cap)) return invalid();
    const { elem, cap } = s.array, init = upgrade?.initial, out = [];
    for (let i = 0; i < x.length; i++) {
      const v = child(elem, x[i], String(i), Array.isArray(init) ? init[i] : undefined);
      if (i < cap) out.push(v);
    }
    if (upgrade && x.length > cap) upgrade.trimmed = true;
    // Full then and full at reset now: a table, not a list, so its new slots take their reset values.
    if (upgrade?.caps?.[path] === x.length && Array.isArray(init) && init.length === cap) out.push(...init.slice(x.length));
    return out;
  }
  if (s.fields) {
    if (!isRow(x) || !s.fields.some(f => Object.hasOwn(x, f.name))) return invalid();
    const init = upgrade?.initial;
    return Object.fromEntries(s.fields.map(({ name, shape }) => {
      const fallback = isRow(init) ? init[name] : undefined;
      if (upgrade && s.type !== "v2" && s.type !== "v3" && !Object.hasOwn(x, name)) return [name, fallback ?? zero(shape)];
      if (!Object.hasOwn(x, name)) return invalid();
      return [name, child(shape, x[name], name, fallback)];
    }));
  }
  if (s.variants) return typeof x === "string" && s.variants.includes(x) ? x : invalid();
  if (s.type === "bool") return typeof x === "boolean" ? x : invalid();
  if (typeof x !== "number") return invalid();
  if (s.type === "f32") return Number.isFinite(Math.fround(x)) ? Math.fround(x) : invalid();
  const fits = s.type === "u32" ? x >= 0 && x <= 0xffffffff : x >= -0x80000000 && x < 0x80000000;
  return Number.isInteger(x) && fits ? x : invalid();
}

function zero(s: ValueShape): unknown {
  if (s.array) return [];
  if (s.fields) return Object.fromEntries(s.fields.map(f => [f.name, zero(f.shape)]));
  return s.variants?.[0] ?? (s.type === "bool" ? false : 0);
}

// Stage the entire write so a bad element never leaves a half-written record.
// Unused slots are zeroed, including nested array lengths.
export function encodeValue(s: ValueShape, value: unknown, name: string) {
  const words = new Uint32Array(s.size), floats = new Float32Array(words.buffer);
  let i = 0;
  function put(s: ValueShape, v: any) {
    if (s.array) {
      words[i++] = v.length;
      for (const x of v) put(s.array.elem, x);
      i += (s.array.cap - v.length) * s.array.elem.size;
    } else if (s.fields) {
      for (const f of s.fields) put(f.shape, v[f.name]);
    } else if (s.type === "f32") floats[i++] = v;
    else words[i++] = s.variants ? s.variants.indexOf(v) : Number(v);
  }
  put(s, checked(s, value, name));
  return words;
}
