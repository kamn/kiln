// Sim-only benchmark: examples/cubes.kiln's steer + tick (no rendering) at 1k/10k/100k cubes, against the same
// logic on Float32Array columns in JS (Math.fround on every op: bit-identical, checked by hash).
//   bun run scripts/bench-sim.ts [--no-opt] [--base /path/to/other/kiln]   # --no-opt: compile without src/opt.ts
// One JSON line per run: ms per tick (median of 5 batches after a warmup batch) and the column hash.
import { readFileSync } from "node:fs";
import { meta } from "../runtime/meta";
import { program } from "../src/modules";
import { Session } from "../runtime/session";
import { columnsHash } from "../runtime/hash";
import { rng, spawn, MAX } from "../runner/cubes";

const args = process.argv.slice(2), base = args.includes("--base") ? args[args.indexOf("--base") + 1].replace(/\/?$/, "/") : new URL("../", import.meta.url).pathname;
const { compile } = await import(base + "src/compile.ts");
const dir = new URL("../examples/", import.meta.url).pathname, src = readFileSync(dir + "cubes.kiln", "utf8");
let t = performance.now();
const c = compile(src, { dir, opt: !args.includes("--no-opt") });
const compileMs = performance.now() - t;
if (c.errors.length) throw new Error(JSON.stringify(c.errors[0]));
const m = meta(program(src, dir), c), DT = 1 / 60, SEED = 7;

function time(step: () => void, n: number) {
  const ticks = Math.max(100, Math.round(2e6 / n)), batch = () => { const t0 = performance.now(); for (let k = 0; k < ticks; k++) step(); return (performance.now() - t0) / ticks; };
  batch();
  const ms = Array.from({ length: 5 }, batch).sort((a, b) => a - b);
  return +ms[2].toFixed(4);
}

for (const n of [1000, 10000, 100000]) {
  const s = await Session.open(c.bytes, m, { entities: n, seed: SEED, init: "cubes", per_tick: ["steer", "tick"], dt: DT });
  s.write({});
  const kiln = time(() => s.run(), n), kh = columnsHash(s.sim.u32, MAX, 8, n);
  // the same ticks on typed arrays, then the same number of ticks again for the hash
  const init = new Float32Array(12 * MAX); spawn(init, n, rng(SEED));
  const [px, py, pz, vx, vy, vz, ang, rate] = [0, 1, 2, 3, 4, 5, 6, 7].map(k => init.slice(k * MAX, k * MAX + n));
  // a fresh function per n (new Function), so JSC's profile of the 1k run doesn't shape the 100k one
  const step = new Function("px", "py", "pz", "vx", "vy", "vz", "ang", "rate", "n", `
    const f = Math.fround, dt = f(${DT}), gdt = f(30 * dt), B = 40, VMAX = 30;
    return () => {
      for (let i = 0; i < n; i++) { vx[i] = Math.min(VMAX, Math.max(-VMAX, f(vx[i] + 0))); vz[i] = Math.min(VMAX, Math.max(-VMAX, f(vz[i] + 0))); }
      for (let i = 0; i < n; i++) {
        let v = f(vy[i] - gdt), y = f(py[i] + f(v * dt));
        if (y < 0) { y = 0; v = Math.abs(v); }
        py[i] = y; vy[i] = v;
        let x = f(px[i] + f(vx[i] * dt)); if (Math.abs(x) > B) { x = Math.sign(x) * B; vx[i] = -vx[i]; } px[i] = x;
        let z = f(pz[i] + f(vz[i] * dt)); if (Math.abs(z) > B) { z = Math.sign(z) * B; vz[i] = -vz[i]; } pz[i] = z;
        ang[i] = f(ang[i] + f(rate[i] * dt));
      }
    };`)(px, py, pz, vx, vy, vz, ang, rate, n);
  const typed = time(step, n);
  const cols = new Uint32Array(8 * MAX);
  [px, py, pz, vx, vy, vz, ang, rate].forEach((a, k) => cols.set(new Uint32Array(a.buffer), k * MAX));
  const th = columnsHash(cols, MAX, 8, n);
  console.log(JSON.stringify({ n, kilnMs: kiln, typedArrayMs: typed, ticks: s.tick, kilnHash: kh.toString(16), typedHash: th.toString(16), compileMs: +compileMs.toFixed(1), opt: !args.includes("--no-opt"), bytes: c.bytes.length }));
}
