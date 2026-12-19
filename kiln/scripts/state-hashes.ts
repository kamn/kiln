// State identity check between two compilers: build every example, std module, eval reference, test/arrays fixture and skill
// block with a baseline compiler and with this one, run both builds in lockstep and compare the WHOLE linear
// memory after every tick (state, draw list, audio/fx/event lists, input, scratch; Box3D's heap too when linked).
//   git archive main kiln | tar -x -C /tmp/base
//   bun run scripts/state-hashes.ts /tmp/base/kiln [--ticks 1000] [--only substring]
// Per program: a release build and a debug build (--contracts on) run `ticks` ticks each with the same seeded
// random input (runtime/session.ts randomInput), from the session's default init; a trap must happen on the same
// tick with the same fault record. The tests build runs every test and prop (fixed seed) and must give the same
// results. With --trace, `kiln run --trace` of each program's exports must print the same frames.
// Prints one JSON line per program and a summary; exit 1 when anything differs.
import { readdirSync, statSync } from "node:fs";
import { meta } from "../runtime/meta";
import { program } from "../src/modules";
import { Session, randomInput } from "../runtime/session";
import { load } from "../src/host";
import { runTests } from "../src/cli";
import { runProps } from "../src/prop";
import { clearFault, fault } from "../src/contracts";

const here = new URL("..", import.meta.url).pathname;
const args = process.argv.slice(2), flag = (f: string) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const baseDir = args[0].replace(/\/?$/, "/"), TICKS = +(flag("--ticks") ?? 1000), only = flag("--only"), withTrace = args.includes("--trace");
const base = await import(baseDir + "src/compile.ts"), mine = await import(here + "src/compile.ts");
const traceBase = await import(baseDir + "src/trace.ts"), traceMine = await import(here + "src/trace.ts");

const files = (d: string): string[] => readdirSync(d).flatMap(f => statSync(d + f).isDirectory() ? files(d + f + "/") : f.endsWith(".kiln") ? [d + f] : []);
const progs: { key: string; src: string; dir: string }[] = [];
for (const d of ["examples/", "std/", "../eval/reference/", "test/arrays/"]) for (const f of files(here + d)) progs.push({ key: f.slice(here.length), src: await Bun.file(f).text(), dir: f.replace(/[^/]+$/, "") });
const { skillBlocks } = await import(here + "scripts/skill-docs.ts");
for (const b of skillBlocks()) if (!b.expect) progs.push({ key: `${b.file}:${b.line}`, src: b.src, dir: here });

const rng = (seed: number) => () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
// meta() can't size Entity- or array-typed component fields; the runs only need kinds for nothing, so fall back
const metaOf = (src: string, dir: string, c: any) => {
  const prog = program(src, dir);
  try { return meta(prog, c); } catch {
    const m = meta({ ...prog, components: [] }, { ...c, memory: { ...c.memory, columns: [] } });
    return { ...m, columns: c.memory.columns, kinds: c.memory.columns.map(() => "i32") };
  }
};
const json = (x: unknown) => JSON.stringify(x, (_, v) => typeof v === "number" && Number.isNaN(v) ? "NaN" : v);

// lockstep: same input both sides; whole memory compared after each tick. Returns ticks run (or throws a diff)
async function lockstep(a: Uint8Array, b: Uint8Array, c: any, p: { src: string; dir: string }, ticks: number, contracts: any) {
  const m = metaOf(p.src, p.dir, c);
  if (!Object.keys(m.exports).length) return { ticks: 0 };
  const open = async (bytes: Uint8Array) => new Session(await load(bytes), m, { seed: 7 });
  let sa: Session, sb: Session;
  const err = (e: unknown) => e instanceof WebAssembly.RuntimeError || (e instanceof Error && /RuntimeError|unreachable|out of bounds/.test(String(e))) ? String((e as Error).message) : (() => { throw e; })();
  try { sa = await open(a); } catch (e) { const ea = err(e); try { await open(b); } catch (f) { if (err(f) === ea) return { ticks: 0, trap: ea }; } throw new Error(`init: base traps (${ea}), mine does not`); }
  sb = await open(b);
  const r = rng(11), actions = [...sa.actions.values()];
  const cmp = (t: number) => {
    const x = sa.sim.u8, y = sb.sim.u8;
    if (x.length !== y.length) throw new Error(`tick ${t}: memory sizes ${x.length} vs ${y.length}`);
    if (!Buffer.from(x.buffer, x.byteOffset, x.length).equals(Buffer.from(y.buffer, y.byteOffset, y.length))) {
      let k = 0; while (x[k] === y[k]) k++;
      throw new Error(`tick ${t}: memory differs first at byte ${k}`);
    }
  };
  cmp(0);
  for (let t = 1; t <= ticks; t++) {
    const rec = randomInput(actions, r);
    let ta: string | null = null, tb: string | null = null;
    clearFault(sa.sim.exports as any); clearFault(sb.sim.exports as any);
    try { sa.step(rec); } catch (e) { ta = err(e); }
    try { sb.step(rec); } catch (e) { tb = err(e); }
    if (ta !== tb) throw new Error(`tick ${t}: trap ${ta} vs ${tb}`);
    if (ta) {
      const fa = json(fault(sa.sim.exports as any, contracts ?? [])), fb = json(fault(sb.sim.exports as any, contracts ?? []));
      if (fa !== fb) throw new Error(`tick ${t}: fault ${fa} vs ${fb}`);
      cmp(t);
      return { ticks: t, trap: ta, fault: JSON.parse(fa) };
    }
    cmp(t);
  }
  return { ticks, hash: (Bun.hash(sb.sim.u8) & 0xffffffffn).toString(16) };
}

let bad = 0, ran = 0, ticked = 0;
for (const p of progs) {
  if (only && !p.key.includes(only)) continue;
  const out: Record<string, unknown> = { program: p.key };
  try {
    for (const [name, o, ticks] of [["release", {}, TICKS], ["contracts", { contracts: true }, Math.min(TICKS, 300)]] as const) {
      const ca = base.compile(p.src, { dir: p.dir, ...o }), cb = mine.compile(p.src, { dir: p.dir, ...o });
      if (json(ca.errors) !== json(cb.errors)) throw new Error(`${name}: errors differ ${json(ca.errors[0])} vs ${json(cb.errors[0])}`);
      if (ca.errors.length) { out[name] = "compile errors (same)"; continue; }
      if (json(ca.memory) !== json(cb.memory)) throw new Error(`${name}: memory layout differs`);
      const r = await lockstep(ca.bytes, cb.bytes, cb, p, ticks, cb.contracts);
      out[name] = r; ticked += r.ticks;
    }
    const ta = base.compile(p.src, { dir: p.dir, tests: true }), tb = mine.compile(p.src, { dir: p.dir, tests: true });
    if (!ta.errors.length && tb.bytes) {
      const [ra, rb] = [await runTests(ta), await runTests(tb)];
      if (json(ra) !== json(rb)) throw new Error(`tests differ: ${json(ra)} vs ${json(rb)}`);
      const [pa, pb] = [await runProps(ta, { seed: 5, runs: 50 }), await runProps(tb, { seed: 5, runs: 50 })];
      if (json(pa) !== json(pb)) throw new Error(`props differ: ${json(pa)} vs ${json(pb)}`);
      out.tests = ra.length; out.props = pa.length;
    }
    if (withTrace && !ta.errors.length) {
      const m = metaOf(p.src, p.dir, ta), exports = Object.keys(m.exports);
      if (exports.length) {
        const [xa, xb] = [await traceBase.trace(p.src, { dir: p.dir, exports, n: 3 }), await traceMine.trace(p.src, { dir: p.dir, exports, n: 3 })];
        if (json(xa) !== json(xb)) throw new Error(`trace differs`);
        out.trace = xa.frames?.length ?? xa.errors?.[0]?.error;
      }
    }
    out.same = true;
  } catch (e) { out.same = false; out.error = String((e as Error).message ?? e).slice(0, 400); bad++; }
  ran++;
  console.log(JSON.stringify(out));
}
console.log(JSON.stringify({ programs: ran, differ: bad, ticks: ticked }));
process.exit(bad ? 1 : 0);
