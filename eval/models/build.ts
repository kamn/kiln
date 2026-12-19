// bun eval/models/build.ts <task> [--mutants]: write eval/heldout/<task>/<file>.scenario.json from the SCENARIOS
// in eval/models/<task>.ts, with every expected value computed by the model (scripts and check ticks are chosen
// by hand; the values are not). Prints each check so a reviewer can read the numbers against the spec.
// --mutants: write nothing; for each flag in the model's MUT, count the checks that the mutated model fails (a
// plausible misreading the suite should catch with 2+ checks).
//
// A model's columns(s) maps keys to values: "Base.money" is a column of entity 0 (or sc.entities), "@Hud.hp" a
// resource field, "!Hit" the count of Hit events emitted during the tick, "ui:texts" / "ui:focused" /
// "ui:disabled" the UI box tree (kiln/src/grade.ts documents each check form).
import { writeFileSync } from "node:fs";
import { join } from "node:path";

type Check = [label: string, at: number, key: string, op?: string];
type Sc = { file: string; name: string; script: { ticks: number; input?: Record<string, unknown> }[]; checks: Check[]; entities?: number };
export function expectOf(key: string, value: unknown, op = "==", entities = 0) {
  if (key.startsWith("@")) return { resource: key.slice(1), op, value };
  if (key.startsWith("!")) return { event: key.slice(1), op, value };
  if (key.startsWith("ui:")) return { ui: key.slice(3), value };
  return { column: key, entities, op, value };
}
export function play(M: any, sc: Sc) {
  const s = M.reset(), seen = new Map<number, Record<string, unknown>>([[0, structuredClone(M.columns(s))]]);
  let t = 0;
  for (const seg of sc.script) for (let k = 0; k < seg.ticks; k++) { M.step(s, M.tickInput(seg.input ?? {}, k)); seen.set(++t, structuredClone(M.columns(s))); }
  return { seen, ticks: t };
}
const value = (seen: Map<number, Record<string, unknown>>, sc: Sc, [label, at, key]: Check, ticks: number) => {
  const v = seen.get(at)?.[key];
  if (v === undefined) throw new Error(`${sc.file}/${label}: no ${key} at tick ${at} (script has ${ticks} ticks)`);
  return v;
};

if (import.meta.main) {
  const task = process.argv[2], M = await import(`./${task}.ts`), SC = M.SCENARIOS as Sc[];
  if (process.argv.includes("--mutants")) {
    const base = SC.map(sc => { const { seen, ticks } = play(M, sc); return sc.checks.map(c => JSON.stringify(value(seen, sc, c, ticks))); });
    for (const mut of Object.keys(M.MUTANTS ?? {})) {
      for (const k of Object.keys(M.MUT)) delete M.MUT[k];
      M.MUT[mut] = true;
      const failed: string[] = [];
      SC.forEach((sc, i) => { const { seen, ticks } = play(M, sc); sc.checks.forEach((c, j) => { let v; try { v = JSON.stringify(value(seen, sc, c, ticks)); } catch { v = "?"; } if (v !== base[i][j]) failed.push(`${sc.file}/${c[0]}`); }); });
      console.log(`${mut.padEnd(16)} ${String(failed.length).padStart(3)}  ${M.MUTANTS[mut]}  ${failed.slice(0, 6).join(" ")}${failed.length > 6 ? " ..." : ""}`);
    }
    process.exit(0);
  }
  for (const sc of SC) {
    const { seen, ticks } = play(M, sc);
    const expect = sc.checks.map(c => {
      const [label, at, key, op = "=="] = c, v = value(seen, sc, c, ticks);
      console.log(`${sc.file}/${label}`.padEnd(44), `t${at}`.padEnd(5), key, op, JSON.stringify(v));
      return { label, at, ...expectOf(key, v, op, sc.entities ?? 0) };
    });
    writeFileSync(join(import.meta.dir, "..", "heldout", task, `${sc.file}.scenario.json`), JSON.stringify({ name: sc.name, script: sc.script, expect }, null, 1) + "\n");
  }
}
