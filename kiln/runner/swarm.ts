// Runs many headless cube instances in parallel, with no browser.
// Each seed gets its own cubes and its own random input stream; cubes.kiln's own contracts are checked as it runs
// (a debug build: the ensures on fall/drift every tick, the invariants export every --every ticks),
// and every seed is run twice on different workers to prove the run is reproducible.
//
//   bun run runner/swarm.ts --seeds 200 --n 2000 --ticks 600 [--every 10] [--wild] [--workers 10] [--wasm debug.wasm|file.kiln]   (default: examples/cubes.kiln, compiled with contracts on)
import { parseArgs } from "util";
import { cpus } from "os";

const { values: a } = parseArgs({ args: Bun.argv.slice(2), options: {
  seeds: { type: "string", default: "100" }, n: { type: "string", default: "2000" },
  ticks: { type: "string", default: "600" }, every: { type: "string", default: "10" },
  workers: { type: "string", default: String(cpus().length) }, seed: { type: "string" },
  wild: { type: "boolean", default: false }, wasm: { type: "string" },
} });
const n = +a.n!, ticks = +a.ticks!, every = +a.every!, wild = a.wild!;
const seeds = a.seed ? [+a.seed] : Array.from({ length: +a.seeds! }, (_, i) => i + 1);
const jobs = seeds.flatMap(seed => [seed, seed]).map(seed => ({ seed, n, ticks, every, wild, wasm: a.wasm }));   // each seed twice

const t0 = performance.now();
const results: any[] = [];
const workers = Array.from({ length: Math.min(+a.workers!, jobs.length) }, () => new Worker(new URL("./worker.ts", import.meta.url)));
await Promise.all(workers.map(w => new Promise<void>(done => {
  const next = () => { const job = jobs.shift(); if (!job) { w.terminate(); return done(); } w.postMessage(job); };
  w.onmessage = e => { results.push(e.data); next(); };
  next();
})));
const wall = (performance.now() - t0) / 1000;

const bySeed = new Map<number, any[]>();
for (const r of results) bySeed.set(r.seed, [...(bySeed.get(r.seed) ?? []), r]);
const failures = [...bySeed.values()].filter(([x]) => x.fail).map(([x]) => ({ seed: x.seed, tick: x.fail.tick, problem: x.fail.msg,
  replay: `bun run runner/swarm.ts --seed ${x.seed} --n ${n} --ticks ${x.fail.tick} --every 1${wild ? " --wild" : ""}${a.wasm ? ` --wasm ${a.wasm}` : ""}` }));
const nondeterministic = [...bySeed.values()].filter(([x, y]) => x.hash !== y.hash).map(([x, y]) => ({ seed: x.seed, hashes: [x.hash, y.hash] }));

console.log(JSON.stringify({
  instances: results.length, workers: workers.length, cubesEach: n, ticksEach: ticks, wild,
  wallSeconds: +wall.toFixed(2),
  ticksPerSecond: Math.round(results.length * ticks / wall),
  cubeUpdatesPerSecond: Math.round(results.length * ticks * n / wall),
  failedSeeds: failures.length, nondeterministicSeeds: nondeterministic.length,
  failures: failures.slice(0, 5), nondeterministic: nondeterministic.slice(0, 5),
}, null, 1));
process.exit(failures.length || nondeterministic.length ? 1 : 0);
