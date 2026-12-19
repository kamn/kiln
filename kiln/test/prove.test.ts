// kiln prove: invariants, the bounded explorer (src/explore.ts) and soft-locks.
import { test, expect } from "bun:test";
import { compile } from "../src/compile";
import { game, runScenario } from "../src/scenario";
import { explore, alphabet } from "../src/explore";
import { guard } from "../src/guard";

const g = (src: string) => { const c = compile(src, { contracts: true }); if (c.errors.length) throw new Error(JSON.stringify(c.errors)); return game(src, ".", c); };

// hp drops by one per hit; heal adds a point; a lock button freezes the game for good
const GAME = `const MAX-ENTITIES 2
component Hp i32
resource Score { points:i32 locked:bool }
input Pad { hit:pressed  heal:pressed  lock:pressed }
system fill ( -- Hp )  2 Hp ;
system hurt ( h:Hp -- Hp ) +Pad  h  Pad.hit-pressed? [ 1 i- ] when ;
system low? ( h:Hp -- bool )  h 0 i< ;
: reset ( World -- World ) +Score  Score.reset  [ fill ] each ;
: play ( World -- World ) +Pad +Score
  [ hurt ] each  Pad.heal-pressed? [ Score.points 1 i+ 3 imin Score.set-points ] when
  Pad.lock-pressed? [ true Score.set-locked ] when ;
: tick ( World -- World ) +Pad +Score  Score.locked [ ] [ play ] if ;
export reset tick
invariant hp-ok [ [ low? ] count 0 i= ]
invariant points-capped [ Score.points 3 i<= ]
`.replace("3 imin", "dup 3 i> [ drop 3 ] when");

test("invariant: compiles to an invariant:<name> export; K113 for a write", () => {
  const c = compile(GAME);
  expect(c.errors).toEqual([]);
  const bad = compile(`resource S { p:i32 }\n: bump ( -- ) +S  S.p 1 i+ S.set-p ;\ninvariant w [ bump true ]\n`);
  expect(bad.errors.map(e => [e.error, e.word, (e.at as any).token])).toEqual([["K113 impure-contract", "invariant w", "S.set-p"]]);
  expect(compile(`device D { x ( -- i32 ) }\nlayer H D arg ;\ninvariant d [ D.x 0 i= ]\n`).errors[0].error).toBe("K113 impure-contract");
  expect(compile(`invariant q [ 1 ]\n`).errors[0].error).toBe("K101 stack-mismatch");
});

test("explore: a shortest failing input script, as a scenario that replays it", async () => {
  const gm = g(GAME), r = await explore(gm, { depth: 6, entities: 1 });
  const hp = r.invariants.find(v => v.name === "hp-ok")!;
  expect(hp.status).toBe("fails");
  expect(hp.depth).toBe(3); // three hits from 2
  expect(hp.scenario!.script).toEqual([1, 2, 3].map(() => ({ ticks: 1, input: { hit: true } })));
  expect(r.invariants.find(v => v.name === "points-capped")!.status).toBe("holds");
  const res = await runScenario(gm, hp.scenario!);
  expect(res.filter(x => !x.ok).map(x => x.label).sort()).toEqual(["holds", "invariant:hp-ok"]);
  // the lock is a certain soft-lock (every input leads back to the same state)
  expect(r.softlocks[0]).toMatchObject({ certain: true, depth: 1 });
  expect(r.softlocks[0].scenario.script).toEqual([{ ticks: 1, input: { lock: true } }]);
});

test("explore: complete when the reachable states run out; hold; ignore", async () => {
  const fixed = GAME.replace("h  Pad.hit-pressed? [ 1 i- ] when", "h  Pad.hit-pressed? h 0 i> and [ 1 i- ] when");
  const r = await explore(g(fixed), { depth: 50, entities: 1 });
  expect(r.complete).toBe(true);
  expect(r.invariants.map(v => v.status)).toEqual(["holds", "holds"]);
  expect(r.states).toBe(3 * 4 * 2); // hp 0..2 x points 0..3 x locked
  const h = await explore(g(GAME), { depth: 3, hold: 2, entities: 1 });
  expect(h.invariants[0].status).toBe("fails"); // hits only edge on a segment's first tick: 3 segments
  expect(h.invariants[0].ticks).toBe(6);
  expect(explore(g(GAME), { ignore: ["Nope.x"] })).rejects.toThrow("no resource field or column Nope.x");
  const ig = await explore(g(fixed), { depth: 50, entities: 1, ignore: ["Score.points"] });
  expect(ig.states).toBe(3 + 3);
});

test("alphabet: every combination, or a few actions at a time", () => {
  const a = (name: string, kind: string) => ({ name, kind, at: 0 });
  expect(alphabet([a("x", "pressed"), a("y", "axis")]).length).toBe(2 * 3);
  const big = alphabet([a("aim", "point"), a("p", "pressed"), a("q", "pressed"), a("r", "pressed")]);
  expect(big.length).toBe(1 + 15 + 12 * 3 + 3); // at most two actions at once: aim + click
  expect(big).toContainEqual({ aim: [120, 90], p: true });
});

test("scenarios check every invariant after every tick", async () => {
  const res = await runScenario(g(GAME), { script: [{ ticks: 1, input: { hit: true } }, { ticks: 1, input: { hit: true } }, { ticks: 1, input: { hit: true } }], expect: [] }, { entities: 1 });
  expect(res).toEqual([
    { label: "invariant:hp-ok", ok: false, detail: { tick: 3, error: "K214 invariant-failed", invariant: "hp-ok" } },
    { label: "invariant:points-capped", ok: true },
  ]);
});

test("the guard protects invariants", () => {
  const r = guard(GAME, GAME.replace("invariant points-capped [ Score.points 3 i<= ]", "invariant points-capped [ Score.points 9 i<= ]"));
  expect(r.ok).toBe(false);
  expect(r.reasons[0]).toMatchObject({ kind: "invariant-removed", item: "invariant points-capped" });
  expect(guard(GAME, GAME + "invariant more [ true ]\n").ok).toBe(true);
});
