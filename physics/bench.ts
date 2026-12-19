// Bun bench. `bun bench.ts [N...]` prints JSON. Each run is a fresh child process, so every run gets a fresh wasm instance.
// Child mode: `bun bench.ts --child <variant> <N>`.
import { VARIANTS, box3d, rapier, run } from "./scene.js";
import { gzipSync } from "bun";

const dir = import.meta.dir;
const WARMUP = 60, STEPS = 600;

async function engine(name: string) {
  const v = (VARIANTS as any)[name];
  if (v.kind === "box3d") return box3d(await Bun.file(`${dir}/${v.wasm}`).arrayBuffer());
  const R = (await import(v.pkg)).default;
  await R.init();
  return rapier(R);
}

const stats = (xs: number[]) => {
  const s = xs.slice(WARMUP).sort((a, b) => a - b);
  const q = (p: number) => +s[Math.min(s.length - 1, Math.floor(p * s.length))].toFixed(3);
  return { median: q(0.5), p95: q(0.95), mean: +(s.reduce((a, b) => a + b, 0) / s.length).toFixed(3) };
};

if (Bun.argv[2] === "--child") {
  const [name, n] = [Bun.argv[3], +Bun.argv[4]];
  const r = run(await engine(name), n, WARMUP + STEPS);
  console.log(JSON.stringify({ hashes: r.hashes, chain600: r.chain600, step: stats(r.stepMs), sync: stats(r.syncMs), resting: r.resting, minY: r.minY }));
  process.exit(0);
}

const Ns = Bun.argv.slice(2).map(Number).filter(Boolean);
const sizes: Record<string, any> = {};
for (const [name, v] of Object.entries(VARIANTS) as any) {
  const path = v.wasm ? `${dir}/${v.wasm}` : `${dir}/node_modules/${v.pkg}/dist/rapier_wasm3d_bg.wasm`;
  const f = Bun.file(path);
  if (!(await f.exists())) { sizes[name] = null; continue; }
  const b = new Uint8Array(await f.arrayBuffer());
  sizes[name] = { raw: b.length, gzip: gzipSync(b, { level: 9 }).length };
}

const child = (name: string, n: number) => {
  const p = Bun.spawnSync(["bun", import.meta.path, "--child", name, String(n)], { stderr: "pipe" });
  if (p.exitCode !== 0) return { error: p.stderr.toString().trim().split("\n").slice(-3).join(" | ") };
  return JSON.parse(p.stdout.toString());
};

const results: any[] = [];
for (const n of Ns.length ? Ns : [1000, 5000, 20000]) {
  for (const name of Object.keys(VARIANTS)) {
    if (!sizes[name]) { results.push({ variant: name, n, error: "wasm not built" }); continue; }
    const a = child(name, n), b = child(name, n);
    const row: any = { variant: name, n, ...a };
    if (!a.error && !b.error) row.deterministicInBun = JSON.stringify([a.hashes, a.chain600]) === JSON.stringify([b.hashes, b.chain600]);
    if (!a.error && b.error) row.error = b.error;
    if (!row.deterministicInBun && !a.error) row.secondRun = { hashes: b.hashes, chain600: b.chain600 };
    results.push(row);
    console.error(`${name} N=${n}: ${a.error ?? `step ${a.step.median} ms, sync ${a.sync.median} ms, det ${row.deterministicInBun}`}`);
  }
}
console.log(JSON.stringify({ bun: Bun.version, platform: `${process.platform}-${process.arch}`, warmup: WARMUP, steps: STEPS, sizes, results }, null, 2));
