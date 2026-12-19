// extern handler <name> for <Device>: the device's ports are implemented outside Kiln, by another wasm
// module that the host links in (for Physics, Box3D: src/physics.ts). Each port compiles to a wasm import,
// module = device name, field = port name, and a port call is a plain `call` of it. Once the host passes the
// other module's exports as these imports, a port call goes wasm to wasm with no JavaScript in between.
//
// A program that uses an extern handler also imports its memory, env.memory with no maximum, instead of
// defining it, so the other module can share it. The Kiln layout still starts at address 0; the other
// module must keep everything it owns above the Kiln layout's end (the host checks this when linking).
//
// Kiln tests never call extern ports for real: stubImports gives a test run a fresh memory and ports that trap.
import type { Program, Tok } from "./parse";
import { op, type Module, type Slot } from "./wasm";
import type { SnapLayout } from "./snap";
import { restore, snapshot } from "./snapshot";

export function makeExtern(prog: Program, m: Module, fail: (tok: Tok, code: string, fix: string) => never) {
  const byName = new Map(prog.externs.map(x => [x.name, x]));
  const fns = new Map<string, number>(); // "Device.port" -> import function index
  for (const x of prog.externs) {
    if (!prog.devices.some(d => d.name === x.device.text)) fail(x.device, "K110", `unknown device ${x.device.text}; declare it with device ${x.device.text} { ... }`);
    if (x.params.length) fail(x.params[0].tok, "K100", `extern handler ${x.name} takes no parameters; pass values through a port instead`);
  }
  // imported functions take the first function indices, so they are reserved before anything else is added;
  // their types are filled in by port() once the component types exist
  for (const e of prog.layers.flatMap(l => l.entries)) {
    const x = byName.get(e.handler.text), d = prog.devices.find(d => d.name === e.device.text);
    if (!x || !d) continue;
    if (x.device.text !== d.name) fail(e.handler, "K101", `handler ${x.name} is for ${x.device.text}, not ${d.name}`);
    for (const p of d.ports) {
      const k = `${d.name}.${p.name}`;
      if (!fns.has(k)) fns.set(k, m.funcs.push({ type: 0, nparams: 0, locals: [], code: [], import: [d.name, p.name] }) - 1);
    }
  }
  if (fns.size) m.memImport = true;
  return {
    has: (handler: string) => byName.has(handler),
    // code for a port call: call the import, typed with the port's slots
    port(device: string, port: string, ins: Slot[], outs: Slot[]) {
      const i = fns.get(`${device}.${port}`)!, f = m.funcs[i];
      f.type = m.type(ins, outs);
      f.nparams = ins.length;
      return op.call(i);
    },
  };
}

// imports for running a module's Kiln tests without its extern modules: a fresh memory, and ports that trap
export function stubImports(module: WebAssembly.Module, pages: number): WebAssembly.Imports {
  const out: Record<string, Record<string, unknown>> = {};
  for (const { module: mod, name, kind } of WebAssembly.Module.imports(module)) {
    (out[mod] ??= {})[name] = kind === "memory" ? new WebAssembly.Memory({ initial: pages })
      : () => { throw new Error(JSON.stringify({ error: "K210 extern-in-test", port: `${mod}.${name}`, fix: "Kiln tests run without extern modules; test the words around the port, or play the game in a scenario file, game.<name>.scenario.json (skill/testing.md), which links Box3D" })); };
  }
  return out as WebAssembly.Imports;
}

// an instance for Kiln tests and props, and reset(): puts the state (src/snap.ts: n, scene, Kiln handler state
// such as an Rng seed, UI, lifecycle, columns) back to what instantiation gave, so every test and prop case
// starts from the module's initial state and none depends on the ones before it
export async function testInstance(bytes: Uint8Array, mem: { pages: number; snapshot?: SnapLayout } = { pages: 1 }) {
  const mod = await WebAssembly.compile(bytes as BufferSource), imports = stubImports(mod, mem.pages);
  const ex = (await WebAssembly.instantiate(mod, imports)).exports as Record<string, any>;
  const memory = ex.memory ?? Object.values(imports).flatMap(Object.values).find(v => v instanceof WebAssembly.Memory);
  const sim = mem.snapshot && { memory, layout: mem.snapshot }, initial = sim && snapshot(sim);
  return { ex, reset: () => { if (sim) restore(sim, initial!); } };
}
