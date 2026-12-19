// One headless instance per worker, reused across jobs. No browser, no GPU.
declare var self: Worker;

import { MAX, rng, spawn as spawnInto } from "./cubes";
import { compile } from "../src/compile";
import { contractTable, clearFault, fault, type ContractInfo } from "../src/contracts";
import { load as loadSim } from "../runtime/load";
import { columnsHash } from "../runtime/hash";

const DRAW = 12 * MAX * 4, INPUT = DRAW + MAX * 32;
let ex: any, f32: Float32Array, u32: Uint32Array, table: ContractInfo[], loaded = "";
const cubesKiln = new URL("../examples/cubes.kiln", import.meta.url).pathname;
// a .wasm must be a debug build (kiln build --contracts on); without a path, cubes.kiln is compiled in debug mode
async function load(path: string) {
  if (loaded === path) return;
  const bytes = path.endsWith(".kiln") ? compile(await Bun.file(path).text(), { contracts: true, dir: path.replace(/[^/]*$/, "") || "." }).bytes! : await Bun.file(path).arrayBuffer();
  const module = await WebAssembly.compile(bytes as BufferSource), sim = await loadSim(module);
  ex = sim.exports; f32 = sim.f32; u32 = sim.u32; loaded = path;
  table = contractTable(module);
  if (!ex.invariants || !ex["fault.code"]) throw new Error(`${path} has no invariants export or was built with contracts off; build it with --contracts on`);
}
const spawn = (n: number, r: () => number) => spawnInto(f32, n, r);

// runs one export; the invariants are cubes.kiln's own contracts (the ensures on fall/drift, and the
// requires on cube-ok, which the invariants export runs over every cube). A broken one traps with a K201.
function step(call: () => void): string | null {
  clearFault(ex);
  try { call(); return null; } catch (e) {
    if (!(e instanceof WebAssembly.RuntimeError)) throw e;
    const f = fault(ex, table);
    if (!f) return `trap: ${e.message}`;
    const i = f.entity ?? 0, col = (k: number) => f32[k * MAX + i];
    return `cube ${f.entity}: ${f.word} ${f.clause} ${f.contract} failed (K201) at Pos ${col(0)} ${col(1)} ${col(2)} Vel ${col(3)} ${col(4)} ${col(5)}`;
  }
}

const hash = (n: number) => columnsHash(u32, MAX, 8, n);

// one random Pad record per tick; "wild" adds the values a broken gamepad or host bug could send
function writeInput(r: () => number, wild: boolean) {
  const i = INPUT / 4;
  u32[i] = r() < 0.2 ? 1 : 0; u32[i + 1] = r() < 0.02 ? 1 : 0;
  const axis = () => { const x = r(); return wild && x < 0.001 ? [NaN, Infinity, -1e30][Math.floor(r() * 3)] : x * 2 - 1; };
  f32[i + 2] = axis(); f32[i + 3] = axis();
}

self.onmessage = async (e: MessageEvent) => {
  const { seed, n, ticks, every, wild, wasm } = e.data;
  await load(wasm ?? cubesKiln);
  const t0 = performance.now();
  spawn(n, rng(seed));
  const input = rng(seed ^ 0x9e3779b9);
  let fail: { tick: number; msg: string } | null = null;
  for (let t = 1; t <= ticks && !fail; t++) {
    writeInput(input, wild);
    const msg = step(() => { ex.steer(n, 1 / 60); ex.tick(n, 1 / 60); })
      ?? (t % every === 0 || t === ticks ? step(() => ex.invariants(n)) : null);
    if (msg) fail = { tick: t, msg };
  }
  self.postMessage({ seed, hash: hash(n), fail, ms: performance.now() - t0 });
};
