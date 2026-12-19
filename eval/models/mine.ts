// bun eval/models/mine.ts <task> <mutant> [--seeds N]: find a short random script on which the mutated model's
// columns differ from the model's, to turn into a held-out scenario. Prints the script (cut just after the
// last differing tick it reports) and, per tick, the keys that differ with both values.
import { rng } from "../../kiln/runner/cubes";
const [task, mut] = process.argv.slice(2), si = process.argv.indexOf("--seeds"), seeds = si < 0 ? 300 : +process.argv[si + 1];
const M = await import(`./${task}.ts`);
const run = (script: { ticks: number; input?: object }[], on: boolean) => {
  for (const k of Object.keys(M.MUT)) delete M.MUT[k];
  if (on) M.MUT[mut] = true;
  const s = M.reset(), out: Record<string, unknown>[] = [];
  for (const seg of script) for (let k = 0; k < seg.ticks; k++) { M.step(s, M.tickInput(seg.input ?? {}, k)); out.push(structuredClone(M.columns(s))); }
  return out;
};
let best: { seed: number; first: number; script: { ticks: number; input?: object }[]; diffs: string[] } | null = null;
for (let seed = 1; seed <= seeds; seed++) {
  const r = rng(seed * 7919); for (let k = 0; k < 20; k++) r();
  const script = (M.mineScript ?? M.randomScript)(r), a = run(script, false), b = run(script, true);
  const first = a.findIndex((c, i) => JSON.stringify(c) !== JSON.stringify(b[i]));
  if (first < 0 || (best && first >= best.first)) continue;
  const diffs: string[] = [];
  for (let i = first; i < Math.min(a.length, first + 40) && diffs.length < 12; i++) for (const k of Object.keys(a[i])) if (JSON.stringify(a[i][k]) !== JSON.stringify(b[i][k])) diffs.push(`t${i + 1} ${k} ${JSON.stringify(a[i][k])} vs ${JSON.stringify(b[i][k])}`);
  let t = 0; const cut = []; for (const seg of script) { if (t > first + 40) break; cut.push(seg); t += seg.ticks; }
  best = { seed, first: first + 1, script: cut, diffs };
}
const code = (i?: Record<string, boolean>) => !i ? "." : Object.keys(i).length !== 1 ? null : ({ up: "U", right: "R", down: "D", left: "L", drink: "P" } as Record<string, string>)[Object.keys(i)[0]] ?? null;
const compact = best?.script.map(seg => { const c = code(seg.input as any); return c === null ? null : c === "." ? `${seg.ticks}.` : seg.ticks === 1 ? c : null; });
console.log(compact && !compact.includes(null) ? compact.join("") : JSON.stringify(best?.script)); console.log(best ? `seed ${best.seed}, first difference at t${best.first}\n${best.diffs.join("\n")}` : "no difference found");
