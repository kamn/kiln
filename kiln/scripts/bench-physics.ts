// Headless Box3D tuning bench: same pile, different solver settings. No browser.
//   bun run scripts/bench-physics.ts [cubes=10000]
import { compile } from "../src/compile";
import { load, hash } from "../src/host";
const root = new URL("../../", import.meta.url).pathname;
const html = await Bun.file(root + "docs/kiln-physics.html").text();
const page = new Function(`${html.slice(html.indexOf("// <host>"), html.indexOf("// </host>"))}; return { spawn };`)();
const src = await Bun.file(root + "kiln/examples/physics/cubes-physics.kiln").text();
const c = compile(src, { dir: root + "kiln/examples/physics" });
const N = +(Bun.argv[2] ?? 10000);

async function run(substeps: number, sleep: number) {
  const sim = await load(c.bytes!), P = sim.physics!.exports;
  P.kiln_set_substeps(substeps); P.kiln_set_sleep_threshold(sleep);
  const L = sim.layout, f32 = new Float32Array(sim.memory.buffer), cols = Object.fromEntries(L.columns.map((x, k) => [x, k]));
  let n = 0;
  while (n < N) { const m = Math.min(N, n + 1000); page.spawn(f32, L.max, cols, n, m); n = m; for (let t = 0; t < 30; t++) sim.exports.tick(n); }
  for (let t = 0; t < 120; t++) sim.exports.tick(n);                    // settle
  const t0 = performance.now(); for (let t = 0; t < 60; t++) sim.exports.tick(n); const ms = (performance.now() - t0) / 60;
  const ys = Array.from(f32.subarray(cols["Pos.y"] * L.max, cols["Pos.y"] * L.max + n));
  return { substeps, sleep: sleep < 0 ? "default 0.05" : sleep, tickMs: +ms.toFixed(1), restingPct: Math.round(P.kiln_resting() / n * 100), awake: P.kiln_awake(),
    minY: +Math.min(...ys).toFixed(3), stackedOver1m: ys.filter(y => y > 1).length, hash: hash(sim).toString(16) };
}
for (const [s, z] of [[4, -1], [2, -1], [4, 0.15], [2, 0.15]] as const) {
  const a = await run(s, z), b = await run(s, z);
  console.log(JSON.stringify({ ...a, deterministic: a.hash === b.hash }));
}
