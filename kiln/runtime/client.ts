// An opt-in host for a presentation module. Only the explicitly supplied
// extern ports are linked. It owns its memory, has no simulation tick, and
// is never used by load(), Session or replay. The simulation stays isolated.
import { bind, shapes, type Bindings } from "./bind";
import { layoutOf, views, type Sim } from "./load";
import type { Meta } from "./meta";

export type Port = (...args: any[]) => any;
export type Ports = Record<string, Port>;
export type Client = { sim: Sim; binding: Bindings; meta: Meta };

// A host may return values, never an address into the Kiln heap. The
// compiler has already flattened the result tuple into these numeric slots.
function output(m: Meta, type: string, name: string): (value: any, slots: number[]) => void {
  if (["i32", "f32", "u32", "Asset", "Entity", "bool"].includes(type))
    return (v, a) => {
      if (typeof v !== "number" && typeof v !== "boolean") throw new TypeError(name + ": expected " + type);
      a.push(Number(v));
    };
  const d = m.types?.[type];
  if (d?.alias) return output(m, d.alias, name);
  const vector = type === "v2" ? ["x", "y"] : type === "v3" ? ["x", "y", "z"] : undefined;
  const fields = d?.fields ?? vector?.map(name => ({ name, type: "f32" }));
  if (fields) {
    const parts = fields.map(f => ({ key: f.name, write: output(m, f.type, name + "." + f.name) }));
    return (v, a) => { for (const p of parts) p.write(v[p.key], a); };
  }
  if (d?.variants?.every(v => v.fields.length === 0)) {
    const names = d.variants.map(v => v.name);
    return (v, a) => {
      const tag = names.indexOf(v);
      if (tag < 0) throw new TypeError(name + ": expected " + type);
      a.push(tag);
    };
  }
  throw new TypeError(name + ": unsupported extern result " + type);
}

export async function linkClient(src: Uint8Array | ArrayBuffer | WebAssembly.Module, m: Meta, supply: Ports | ((client: Client) => Ports)): Promise<Client> {
  const mod = src instanceof WebAssembly.Module ? src : await WebAssembly.compile(src as BufferSource);
  const layout = layoutOf(mod), spec = m.extern;
  if (!spec) throw new Error("Kiln client: no extern devices in this module");
  const memory = new WebAssembly.Memory({ initial: spec.pages, maximum: spec.pages });
  const bytes = new Uint8Array(memory.buffer), shape = shapes(m, () => bytes);
  const connect: ((ports: Ports) => void)[] = [];
  const linked: Record<string, Record<string, WebAssembly.ImportValue>> = Object.create(null);
  linked.env = { memory };
  for (const { module, name, kind } of WebAssembly.Module.imports(mod)) {
    if (kind === "memory" && module === "env" && name === "memory") continue;
    const key = module + "." + name, sig = spec.ports[key];
    if (kind !== "function" || !sig)
      throw new Error("Kiln client: missing extern port " + key);
    let i = 0;
    const inputs = sig.inputs.map(t => {
      const s = shape(t), at = i;
      i += s.n;
      return { s, at };
    });
    const outputs = sig.results.map(t => output(m, t, key));
    // Most calls on frame boundaries pass only handles and scalar numbers.
    const scalar = sig.inputs.every(t => t === "i32" || t === "f32");
    let host!: Port;
    connect.push(ports => {
      if (!Object.hasOwn(ports, key) || typeof ports[key] !== "function")
        throw new Error("Kiln client: missing extern port " + key);
      host = ports[key];
    });
    const fn: Port = scalar ? (...args) => host(...args) : (...slots: number[]) => {
      const read = (j: number, k: string) => k === "u" ? slots[j] >>> 0 : slots[j];
      return host(...inputs.map(p => p.s.get(read, p.at)));
    };
    (linked[module] ??= Object.create(null))[name] = !outputs.length ? fn : (...args: number[]) => {
      const value = fn(...args), result: number[] = [];
      if (outputs.length === 1) outputs[0](value, result);
      else for (let j = 0; j < outputs.length; j++) outputs[j](value[j], result);
      return result.length === 1 ? result[0] : result;
    };
  }
  const sim = views(await WebAssembly.instantiate(mod, linked), memory, layout);
  const client = { sim, meta: m, binding: bind(sim, m) };
  const ports = typeof supply === "function" ? supply(client) : supply;
  for (const link of connect) link(ports);
  return client;
}
