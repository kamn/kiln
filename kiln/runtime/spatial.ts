// Host side of std.raster3d. No per-object logic, projection or collision
// code. Copy one list to the renderer and expose the result as RGBA8.
import { b64, type Sim } from "./load";
import type { Meta } from "./meta";

type Source = string | Uint8Array;
export type ScenePackage = { width: number; height: number; table: ArrayLike<number>; wasm: Source; meshes: Source };
type Exports = {
  buffers: WebAssembly.Global;
  memory: WebAssembly.Memory;
  buffers_alloc(slot: number, count: number, stride: number): void;
  render(n: number, width: number, height: number, tagged: number, words: number, alpha: number): void;
};
export class Spatial {
  readonly pixels: Uint8ClampedArray<ArrayBuffer>;
  private commands: Uint8Array;
  private ex: Exports;
  constructor(
    private m: Meta,
    private cfg: ScenePackage,
  ) {
    const bytes = (src: Source) => (typeof src === "string" ? b64(src) : src);
    const mod = new WebAssembly.Module(bytes(cfg.wasm) as BufferSource);
    const ex = (this.ex = new WebAssembly.Instance(mod).exports as unknown as Exports);
    const mem = ex.memory.buffer,
      slots = new Uint32Array(mem, ex.buffers.value, 64 * 4);
    const alloc = (k: number, count: number) => {
      ex.buffers_alloc(k, count, 4);
      return slots[k * 4];
    };
    const n = cfg.width * cfg.height,
      capacity = m.input - m.draw;
    this.pixels = new Uint8ClampedArray(mem, alloc(0, n), n * 4);
    alloc(1, n);
    this.commands = new Uint8Array(mem, alloc(2, capacity / 4), capacity);
    new Uint32Array(mem, alloc(3, cfg.table.length), cfg.table.length).set(cfg.table);
    alloc(4, 512 * 512);
    const meshes = bytes(cfg.meshes);
    new Uint8Array(mem, alloc(5, meshes.length / 4), meshes.length).set(meshes);
  }
  render(sim: Sim, alpha = 1) {
    const end = sim.exports.draw_end?.value;
    if (!Number.isInteger(end) || end < this.m.draw || end > this.m.input || end % 4)
      throw Error("Invalid 3D draw list");
    this.commands.set(sim.u8.subarray(this.m.draw, end));
    this.ex.render(1, this.cfg.width, this.cfg.height, +!!this.m.tagged, (end - this.m.draw) / 4, alpha);
    return this.pixels;
  }
}
