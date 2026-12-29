// Strict mode is opt-in. Exercise the command, API and real solver together.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prove, provedSites, type ProveOpts } from "../src/prove";
import { compile } from "../src/compile";
import { game, runScenario, type Scenario } from "../src/scenario";

const dir = mkdtempSync(join(tmpdir(), "kiln-strict-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
function file(src: string, name = "main") {
  const path = join(dir, name + ".kiln");
  writeFileSync(path, src);
  return path;
}
const words = (path: string, ...names: string[]) => prove(path, { strict: true, modes: ["words"], ...(names.length && { words: names }) });
const cli = (...args: string[]) => {
  const p = Bun.spawnSync([process.execPath, "src/cli.ts", "prove", ...args], { cwd: join(import.meta.dir, "..") });
  expect(p.stderr.toString()).toBe("");
  return { code: p.exitCode, lines: p.stdout.toString().trim().split("\n").map(l => JSON.parse(l)) };
};

const SIMPLE = `: good ( x:i32 -- r:i32 ) requires [ 0 i>= ] ensures [ r 0 i>= ] x ;
: empty ( -- i32 ) 0 ;
: trust ( x:i32 -- i32 ) ensures [ 0 i>= ] [ x 0 i>= ] assume x ;
: folded ( -- i32 ) ensures [ 0 i>= ] [ true ] assume 1 ;
: lie ( -- i32 ) ensures [ 0 i>= ] admit -1 ;`;

test("strict CLI accepts a scoped proof, rejects trust, distinguishes bad usage and leaves normal runs alone", () => {
  const path = file(SIMPLE);
  const normal = cli(path, "--words", "--word", "trust");
  expect(normal.code).toBe(0);
  expect(normal.lines.at(-1)).toEqual({ summary: true, obligations: { proved: 1, counterexample: 0, unknown: 0 } });
  const good = cli("--strict", path, "--words", "--word", "good");
  expect(good.code).toBe(0);
  expect(good.lines[0].requires).toEqual(["[ 0 i>= ]"]);
  expect(good.lines.at(-1)).toMatchObject({ strict: true, failed: false, obligations: { proved: 1 }, coverage: { words: 1, assumptions: 0 } });
  const bad = cli(path, "--strict", "--words");
  expect(bad.code).toBe(1);
  expect(bad.lines.filter(l => l.error === "K225 assume-used" && l.status === "fails").map(l => l.word).sort()).toEqual(["folded", "lie", "trust"]);
  expect(bad.lines.at(-1)).toMatchObject({ failed: true, obligations: { proved: 1, conditional: 3 }, coverage: { assumptions: 3 } });
  for (const flags of [["--word"], ["--word", "good,"], ["--explore", "--word", "good"], ["--ignore", "Run.time"],
    ["--depth", "-1"], ["--states", "0"], ["--hold", "1.5"], ["--wrods"], ["--word", "good", "--word", "lie"]]) {
    const r = cli(path, "--strict", ...flags);
    expect(r.code).toBe(2);
    expect(r.lines[0].error).toBe("usage");
  }
}, 60000);

test("strict selection closes over aliased imports, including after a normal cached run", async () => {
  const helper = (n: number) => file(`: award ( -- i32 ) ensures [ 0 i>= ] ${n} ;`, "coins");
  helper(-1);
  const path = file(`use "coins.kiln" as Coins
: via ( -- i32 ) Coins.award ;
: payout ( -- i32 ) ensures [ 0 i>= ] via ;
: unrelated ( -- ) admit ;`);
  expect((await prove(path, { modes: ["words"], words: ["payout"] })).failed).toBe(false);
  const bad = await words(path, "payout");
  expect(bad.failed).toBe(true);
  expect(bad.lines.find(l => l.word === "Coins.award")).toMatchObject({ status: "counterexample", error: "K216 contract-refuted", file: expect.stringContaining("coins.kiln") });
  expect(bad.lines.find(l => l.word === "payout")).toMatchObject({ status: "conditional", dependencies: expect.arrayContaining(["Coins.award"]) });
  expect(bad.lines.at(-1)).toMatchObject({ obligations: { proved: 0, conditional: 1, counterexample: 1 }, coverage: { words: 3, assumptions: 0 } });
  helper(1);
  const ok = await words(path, "payout");
  expect(ok.failed).toBe(false);
  expect(ok.lines.find(l => l.word === "payout")?.dependencies).toEqual(expect.arrayContaining(["via", "Coins.award"]));
  expect(ok.lines.at(-1)).toMatchObject({ obligations: { proved: 2 }, coverage: { withoutChecks: ["via"] } });
}, 60000);

test("strict proofs include checks nested in contract and refinement predicates", async () => {
  const r = await words(file(`refine Good i32 [ [ false ] assume 0 i>= ]
: output ( -- i32 ) ensures [ [ false ] assume 0 i>= ] -1 ;
: input ( x:i32 -- i32 ) requires [ [ false ] assume 0 i>= ] ensures [ 0 i< ] x ;
: refined ( -- Good ) -1 ;
: broken ( -- i32 ) ensures [ [ false ] assert 0 i>= ] -1 ;
: div ( -- i32 ) ensures [ 0 i/ 0 i>= ] -1 ;`));
  expect(r.failed).toBe(true);
  expect(r.lines.filter(l => l.error === "K225 assume-used").map(l => l.word).sort()).toEqual(["input", "output", "refined"]);
  expect(r.lines.filter(l => l.status === "counterexample").map(l => l.word).sort()).toEqual(["broken", "div"]);
  expect(r.lines.at(-1)).toMatchObject({ obligations: { proved: 0, conditional: 5, counterexample: 2 } });
});

test("an implicit pattern lemma must itself be proved", async () => {
  const r = await words(file(`ghost : g ( n:int -- int ) n ;
lemma ax ( n:int -- ) ensures [ n g n int= ] pattern [ n g ] admit ;
lemma example ( n:int -- ) ensures [ n g n int= ] ;`), "example");
  expect(r.failed).toBe(true);
  expect(r.lines.find(l => l.word === "example")).toMatchObject({ status: "conditional", dependencies: ["ax"] });
  expect(r.lines.at(-1)).toMatchObject({ spec: { proved: 0, not_proved: 3 } });
}, 60000);

test("a skipped word, empty request or missing proof cannot silently pass", async () => {
  const path = file(SIMPLE);
  for (const name of ["typo", "empty"]) {
    const r = await words(path, "good", name);
    expect(r.failed).toBe(true);
    expect(r.lines.find(l => l.word === name)).toMatchObject({ status: "unknown", error: name === "typo" ? "K224 not-proved" : "K227 incomplete-proof" });
  }
  const skipped = await words(file(": greet ( s:Text -- ) s drop ;"));
  expect(skipped.lines.at(-1)).toMatchObject({ failed: true, coverage: { skipped: ["greet"] } });
  const invalid = await words(file(": broken ( -- ) missing-name ;"));
  expect(invalid.lines[0].error).toMatch(/^K1/);
  expect(invalid.lines.at(-1)).toEqual({ summary: true, strict: true, failed: true, incomplete: true });
  for (const modes of [["words"], ["explore"], ["induct"]] as const) {
    const r = await prove(file(": empty ( -- ) ;"), { strict: true, modes: [...modes] });
    expect(r.failed).toBe(true);
    expect(r.lines[0]).toMatchObject({ error: "K227 incomplete-proof" });
  }
}, 60000);

test("a non-spec unknown fails strict mode even when no witness replays", async () => {
  const path = file("resource Score i32\n: read ( -- i32 ) +Score ensures [ 0 i>= ] Score.get ;");
  expect((await prove(path, { modes: ["words"] })).failed).toBe(false);
  const r = await words(path);
  expect(r.failed).toBe(true);
  expect(r.lines[0]).toMatchObject({ word: "read", status: "unknown", error: "K224 not-proved" });
  expect(r.lines.at(-1)).toMatchObject({ obligations: { unknown: 1 } });
}, 60000);

const COUNTER = `resource Run { score:i32 }
: reset ( World -- World ) +Run Run.reset ;
: tick ( World -- World ) +Run Run.score 2 i< [ Run.score 1 i+ Run.set-score ] when ;
export reset tick`;

test("strict exploration covers each tick and continues past the first broken invariant", async () => {
  const src = COUNTER + "\ninvariant zero [ Run.score 0 i= ]\ninvariant below-two [ Run.score 2 i< ]";
  for (const hold of [1, 3]) {
    const r = await prove(file(src), { strict: true, modes: ["explore"], hold });
    expect(r.failed).toBe(true);
    const bad = r.lines.filter(l => l.error === "K214 invariant-failed");
    expect(bad.map(l => [l.invariant, l.ticks])).toEqual([["zero", 1], ["below-two", 2]]);
    for (const l of bad) {
      const scenario = l.scenario as Scenario;
      expect(scenario.script.reduce((t, s) => t + s.ticks, 0)).toBe(l.ticks as number);
      const results = await runScenario(game(src, dir, compile(src)), scenario);
      expect(results.some(x => x.label === "holds" && !x.ok)).toBe(true);
    }
  }
});

test("strict exploration requires closure for the chosen alphabet and reports the exhausted budget", async () => {
  const path = file(COUNTER + "\ninvariant safe [ Run.score 2 i<= ]");
  const run = (o: ProveOpts) => prove(path, { strict: true, modes: ["explore"], ...o });
  const ok = await run({ states: 3 });
  expect(ok.failed).toBe(false);
  expect(ok.lines.at(-1)).toMatchObject({ explored: { complete: true, states: 3 }, limits: { explore: { states: 3 } } });
  for (const o of [{ depth: 1 }, { states: 1 }, { ms: 0 }]) {
    const r = await run(o);
    expect(r.failed).toBe(true);
    expect(r.lines.find(l => l.error === "K227 incomplete-proof")).toMatchObject({ limit: Object.keys(o)[0] });
    expect(r.lines.at(-1)).toMatchObject({ explored: { complete: false } });
  }
  const held = await run({ hold: 1000000, ms: 5 });
  expect(held.lines.at(-1)).toMatchObject({ failed: true, explored: { truncated: "ms" } });
});

test("the default strict run includes all three modes and keeps soft-locks advisory", async () => {
  const r = await prove(file(`input Pad { fire:pressed }
: tick ( World -- World ) +Pad Pad.fire-pressed? drop ;
invariant safe [ true ]
export tick`), { strict: true });
  expect(r.failed).toBe(false);
  expect(r.lines.find(l => l.error === "K215 soft-lock")).toMatchObject({ status: "warning" });
  expect(r.lines.at(-1)).toMatchObject({ strict: true, modes: ["words", "explore", "induct"], explored: { complete: true },
    coverage: { invariants: 1, induction: { inductive: 1 } } });
});

test("strict induction needs reset, an inductive step, and no silently discarded trap paths", async () => {
  const run = (body: string, condition = "Run.score 0 i>=") => prove(file(`resource Run { score:i32 }
: tick ( World -- World ) +Run ${body} ;
invariant ok [ ${condition} ]
export tick`), { strict: true, modes: ["induct"] });
  expect((await run("0 Run.set-score")).failed).toBe(false);
  const base = await run("1 Run.set-score", "Run.score 1 i=");
  expect(base.failed).toBe(true);
  expect(base.lines[0]).toMatchObject({ status: "fails", error: "K214 invariant-failed" });
  const cti = await run("Run.score 1 i= [ -1 Run.set-score ] when");
  expect(cti.failed).toBe(true);
  expect(cti.lines[0]).toMatchObject({ induction: "not-inductive", reachable: false, error: "K217 not-inductive" });
  const trap = await run("1 Run.score i/ Run.set-score", "true");
  expect(trap.failed).toBe(true);
  expect(trap.lines[0]).toMatchObject({ induction: "unknown", error: "K224 not-proved" });
  expect(trap.lines.at(-1)).toMatchObject({ coverage: { induction: { unknown: 1 } } });
  const crash = await prove(file("resource Run { score:i32 }\ninvariant ok [ 1 Run.score i/ 0 i= ]"), { strict: true, modes: ["explore"] });
  expect(crash.lines[0]).toMatchObject({ status: "fails", error: "K227 incomplete-proof" });
  expect(crash.failed).toBe(true);
}, 60000);

test("strict induction uses the requested tick schedule and argument values", async () => {
  const path = file(`resource Run { score:i32 }
device Time { seed ( -- i32 ) }
layer Host Time arg ;
: tick ( World -- World ) +Run +Time Time.seed Run.set-score ;
: clear ( World -- World ) +Run 0 Run.set-score ;
export tick clear
invariant safe [ Run.score 0 i>= ]`);
  const run = (per_tick: string[], seed: number) => prove(path, { strict: true, modes: ["induct"], per_tick, args: { "Time.seed": seed } });
  expect((await run(["tick", "clear"], -1)).failed).toBe(false);
  expect((await run(["tick"], 1)).failed).toBe(false);
  const bad = await run(["tick"], -1);
  expect(bad.failed).toBe(true);
  expect(bad.lines[0]).toMatchObject({ induction: "not-inductive", error: "K217 not-inductive", reachable: true,
    scenario: { per_tick: ["tick"], args: { "Time.seed": -1 }, script: [{ ticks: 1 }] } });
  const unobserved = await prove(path, { strict: true, modes: ["induct"], per_tick: ["tick"], args: { "Time.seed": -1 }, depth: 0 });
  expect(unobserved.lines[0]).toMatchObject({ induction: "not-inductive", reachable: false, up_to: "depth 0" });
});

test("a resource refinement is available only after reset and induction both establish it", async () => {
  const src = `refine Good i32 [ 0 i>= ]
resource Score { p:Good }
: read ( -- i32 ) +Score ensures [ 0 i>= ] Score.p ;
: tick ( World -- World ) +Score 1 Score.set-p ;
export tick`;
  const check = (src: string) => prove(file(src), { strict: true, modes: ["words", "induct"] });
  expect((await words(file(src), "read")).failed).toBe(true);
  const good = await check(src);
  expect(good.failed).toBe(false);
  expect(good.lines[0]).toMatchObject({ word: "read", status: "proved" });
  for (const bad of [src.replace("p:Good", "p:Good -1"), src.replace("1 Score.set-p", "-1 Score.set-p")]) {
    const r = await check(bad);
    expect(r.failed).toBe(true);
    expect(r.lines.some(l => l.word === "read" && l.status === "proved")).toBe(false);
  }
}, 60000);

test("an unrelated proof cannot hide a missing array refinement check", async () => {
  const src = `refine Health i32 [ 0 i>= ]
record Unit { hp:Health }
resource Party { members:Unit[2] }
: bad ( -- Unit[2] ) [ -1 Unit ] Unit[2] ;
: good ( -- i32 ) ensures [ 0 i>= ] 0 ;
invariant unrelated [ true ]`;
  const path = file(src);
  expect((await words(path, "good")).failed).toBe(false);
  const out = await words(path, "bad");
  expect(out.failed).toBe(true);
  expect(out.lines[0]).toMatchObject({ status: "unknown", check: expect.stringContaining("[].hp") });
  const r = await prove(path, { strict: true, modes: ["explore"] });
  expect(r.failed).toBe(true);
  expect(r.lines.find(l => l.error === "K227 incomplete-proof")).toMatchObject({ field: "Party.members[].hp", refine: "Health" });
});

test("a bounds proof resting on assume cannot authorize --elide-proved", async () => {
  const src = `: guess ( xs:i32[4] i:i32 -- i32 ) [ i 0 i>= i xs len i< and ] assume xs i at ;
: nth ( xs:i32[4] i:i32 -- i32 ) requires [ drop drop i 0 i>= i xs len i< and ] xs i at ;
: untrusted ( xs:i32[4] i:i32 -- i32 ) [ i 0 i>= i xs len i< and ] assume xs i nth ;
: trust ( x:i32 -- i32 ) [ x 0 i>= ] assume x ;
: indirect ( xs:i32[4] i:i32 -- i32 ) i trust :> j j xs len i< [ xs j at ] [ 0 ] if ;
: guarded ( xs:i32[4] i:i32 -- i32 ) i 0 i>= i xs len i< and [ xs i at ] [ 0 ] if ;`;
  expect(compile(src).errors).toEqual([]);
  expect([...(await provedSites(src, dir))]).toEqual([expect.stringMatching(/^guarded:.*:at$/)]);
}, 60000);
