// The critic: seeded random input on every declared action, each seed run twice, then three spec-agnostic
// checks: non-finite f32 columns, columns + resources frozen for `window` ticks while the input keeps changing,
// and nondeterminism (snapshot hash of the two runs). One implementation for kiln grade (src/grade.ts), the MCP
// kiln_critic and `kiln critic` on the CLI (main below), which also runs a small soft-lock search (src/explore.ts,
// K215) and gives every finding a `kiln play` line that replays it (src/play.ts: --random S is this input stream).
import { dirname, resolve } from "node:path";
import { compile } from "./compile";
import { game, Play, randomInput, type Game, type Run } from "./scenario";
import { explore } from "./explore";
import { rng } from "../runner/cubes";

export type CriticCfg = { seeds?: number; ticks?: number; window?: number; every?: number } & Run;
export type CriticFinding = { kind: string; seed: number; tick: number; detail: unknown };

export async function critic(g: Game, cfg: CriticCfg, base: Run = {}) {
  const seeds = cfg.seeds ?? 3, ticks = cfg.ticks ?? 600, window = cfg.window ?? 120, every = cfg.every ?? 10;
  const run = { ...base, ...cfg, args: { ...base.args, ...cfg.args } };
  const findings: CriticFinding[] = [];
  for (let seed = 1; seed <= seeds; seed++) {
    const once = async () => {
      const p = await Play.start(g, typeof run.init === "object" ? { ...run, init: { ...run.init, seed } } : run);
      const r = rng(seed ^ 0x9e3779b9), hashes: string[] = [];
      let nonFinite, frozen, same = 0, last = -1, changed = false, lastIn = "";
      for (let t = 1; t <= ticks; t++) {
        const rec = randomInput(g, r), key = JSON.stringify(rec);
        if (key !== lastIn) changed = true;
        lastIn = key;
        p.step(rec);
        hashes.push(p.hash());
        const h = p.liveHash();
        if (h === last) same++; else { same = 0; changed = false; }
        last = h;
        if (!frozen && p.n > 0 && same >= window && changed) frozen = { kind: "frozen-state", seed, tick: t, detail: `columns unchanged for ${same} ticks while input kept changing` };
        if (t % every === 0 || t === ticks) { const nf = p.nonFinite(); if (nf) { nonFinite = { kind: "non-finite", seed, tick: t, detail: nf }; break; } }
      }
      return { hashes, nonFinite, frozen };
    };
    const a = await once(), b = await once();
    for (const f of [a.nonFinite, a.frozen]) if (f) findings.push(f);
    const d = a.hashes.findIndex((h, i) => h !== b.hashes[i]);
    if (d >= 0) findings.push({ kind: "nondeterminism", seed, tick: d + 1, detail: `same input, different state: ${a.hashes[d]} vs ${b.hashes[d]}` });
  }
  return { seeds, ticks, window, findings };
}

// the kiln play command that shows a finding: the same random stream up to its tick, printing the last ticks before it
export const replayLine = (file: string, f: { seed: number; tick: number }, entities?: number) =>
  `kiln play ${file} --random ${f.seed} --ticks ${f.tick} --from ${Math.max(0, f.tick - 10)}${entities === undefined ? "" : ` --entities ${entities}`}`;

// kiln critic <file.kiln> [--seeds N] [--ticks N] [--window N] [--entities N] [--explore-ms N]: one JSON line per
// finding (with replay), then a summary. Exit 1 on a grade-critic finding; a K215 soft-lock is a warning.
export async function main(args: string[]) {
  const file = args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--"));
  const num = (f: string) => { const k = args.indexOf(f); return k < 0 ? undefined : Number(args[k + 1]); };
  const out = (o: object) => console.log(JSON.stringify(o));
  if (!file) { out({ error: "usage", fix: "kiln critic <file.kiln> [--seeds 3] [--ticks 600] [--window 120] [--entities N] [--explore-ms 3000]" }); return 2; }
  const src = await Bun.file(file).text(), dir = dirname(resolve(file)), c = compile(src, { dir, contracts: true });
  for (const e of c.errors) out({ file, ...e });
  if (c.errors.length) return 1;
  const g = game(src, dir, c), entities = num("--entities") ?? Math.min(100, c.memory!.max);
  const cr = await critic(g, { seeds: num("--seeds"), ticks: num("--ticks"), window: num("--window"), entities });
  const ent = entities === Math.min(100, c.memory!.max) ? undefined : entities;
  for (const f of cr.findings) out({ finding: f.kind, seed: f.seed, tick: f.tick, detail: f.detail, replay: replayLine(file, f, ent) });
  // soft-locks: a short breadth-first search over the input alphabet (kiln prove --explore does the full one)
  const ms = num("--explore-ms") ?? 3000, soft = [];
  if (ms > 0 && g.meta.inputs.some(i => i.actions.length)) {
    const r = await explore(g, { entities, depth: 12, states: 3000, ms });
    for (const s of r.softlocks.filter(s => s.certain)) { // a likely one is often just the alphabet's coarse pointer grid
      soft.push(s);
      out({ finding: "soft-lock", error: "K215 soft-lock", severity: "warning", ticks: s.ticks,
        replay: `kiln play ${file} --script '${JSON.stringify(s.scenario.script)}' --ticks ${s.ticks + 30}${ent === undefined ? "" : ` --entities ${ent}`}`,
        fix: "from this state no input of the explored alphabet ever changes anything (it loops): add a way out, or ignore it if it is a deliberate end screen" });
    }
  }
  out({ file, seeds: cr.seeds, ticks: cr.ticks, window: cr.window, entities, findings: cr.findings.length, softlocks: soft.length, ok: !cr.findings.length });
  return cr.findings.length ? 1 : 0;
}
