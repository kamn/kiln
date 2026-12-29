// kiln prove --explore: bounded model checking of a game, headless and without a solver.
//
// From the exported reset, breadth-first over input choices: each step writes one input record from a finite
// alphabet derived from the declared actions (each pressed/held action off or on, axes -1/0/1, points from a small
// grid or none), holds it `hold` ticks (edges on the first, as a scenario segment does), and keeps the new state
// if its snapshot is new (the UI frame counters and any `ignore`d resource fields or columns are masked out of the
// key). Every new state is checked against every `invariant` (compile.ts: the invariant:<name> exports), and a
// trap (K201/K204/K207/K208) on the way is a finding too. Breadth-first means the first failure found is a
// shortest one; it comes back as a scenario (src/scenario.ts format) that replays it, ready to save as
// <game>.<name>.scenario.json so it stays a regression test.
//
// Soft-locks (liveness-lite): a state is input-blind when every input of the alphabet leads to the same next
// state. A reachable input-blind state whose successors stay input-blind for `lookahead` more steps, or loop back
// (then it is certain: no input can ever change anything again, within the alphabet), is reported. This is a
// principled version of kiln grade's frozen-state heuristic (src/grade.ts critic), which stays as it is.
//
// Budgets: depth (steps), states, ms. `complete: true` means the frontier ran out first: every state reachable
// with this alphabet and hold was checked, so an invariant that held holds in all of them.
import { fault, clearFault } from "./contracts";
import { Play, invariantNames, type Game, type Run, type Scenario, type Segment } from "./scenario";
import type { Action } from "../runtime/meta";

export type Rec = Record<string, unknown>;
export type ExploreOpts = Run & {
  strict?: boolean;             // check intermediate ticks and keep exploring after an invariant fails
  depth?: number; states?: number; ms?: number; hold?: number; lookahead?: number;
  points?: [number, number][];   // pointer positions to try (default: a 4x3 grid over the 960x540 viewport)
  product?: number;              // use every combination of action values when there are at most this many (default 64), else one action at a time
  ignore?: string[];             // resource fields ("Store.time") and columns ("Shop.time") left out of the state key: an abstraction you choose
  match?: (p: Play) => boolean;   // also look for a state like this one (kiln prove: is a counterexample to induction reachable?)
};
export type Finding = { depth: number; ticks: number; scenario: Scenario };
export type InvariantResult = { name: string; status: "holds" | "fails"; checked: number } & Partial<Finding>;
export type ExploreResult = {
  depth: number; hold: number; alphabet: number; states: number; expanded: number; complete: boolean; truncated: "states" | "ms" | null; ms: number;
  invariants: InvariantResult[]; faults: (Finding & { fault: unknown })[]; softlocks: (Finding & { certain: boolean })[]; matched?: Finding;
};

const grid = (): [number, number][] => [0, 1, 2].flatMap(j => [0, 1, 2, 3].map(i => [(i + 0.5) * 240, (j + 0.5) * 180] as [number, number]));

// the input alphabet: records with only their non-default entries (unlisted actions are off / 0 / no pointer).
// Every combination of action values when there are at most `product` (default 64); else every record with at
// most k actions away from their default, for the largest k that stays under it (k >= 1: aim + click needs 2)
export function alphabet(actions: Action[], o: ExploreOpts = {}): Rec[] {
  const points = o.points ?? grid(), cap = o.product ?? 64;
  const values = actions.map(a => a.kind === "axis" ? [-1, 1] : a.kind === "i32" || a.kind === "f32" ? [-1, 1] : a.kind === "point" ? points : [true]); // non-default values
  const upTo = (k: number) => {
    let recs: [Rec, number][] = [[{}, 0]];
    for (const [i, a] of actions.entries()) {
      recs = recs.flatMap(([r, c]) => [[r, c] as [Rec, number], ...(c < k ? values[i].map(v => [{ ...r, [a.name]: v }, c + 1] as [Rec, number]) : [])]);
      // Counts can only grow. Avoid building an exponential product
      // just to discard it and retry with fewer simultaneous actions.
      if (k > 1 && recs.length > cap) break;
    }
    return recs.map(([r]) => r);
  };
  for (let k = actions.length; k > 1; k--) { const recs = upTo(k); if (recs.length <= cap) return recs; }
  return upTo(1);
}

export const exploreLimits = (o: ExploreOpts) => ({ depth: o.depth ?? 20, states: o.states ?? 20000, ms: o.ms ?? 30000 });
export async function explore(g: Game, o: ExploreOpts = {}): Promise<ExploreResult> {
  const t0 = performance.now(), { depth: D, states: cap, ms } = exploreLimits(o), hold = o.hold ?? 1, look = o.lookahead ?? 8;
  const entities = o.entities ?? Math.min(100, g.meta.max), run: Run = { entities, init: o.init, args: o.args, per_tick: o.per_tick };
  const p = await Play.start(g, run), sim = p.s.sim, ex = sim.exports as Record<string, any>;
  const names = invariantNames(ex), A = alphabet(g.meta.inputs.flatMap(i => i.actions), o);
  const L = sim.layout, n = p.n;

  // the state key: the snapshot, less the UI frame counter and last-press frame, and the ignored slots/columns
  const mask: [number, number][] = [];
  const uiAt = 16 + L.state.bytes;
  if (L.ui) mask.push([uiAt, 4], [uiAt + 20, 4]);
  const regions = uiAt + (L.ui ? L.ui[1] - L.ui[0] : 0) + (L.life ? L.life[1] - L.life[0] : 0) + (L.events ? L.events.range[1] - L.events.range[0] : 0);
  for (const name of o.ignore ?? []) {
    const k = L.state.slots.findIndex(s => s.slice(0, s.lastIndexOf(":")) === name), c = L.columns.indexOf(name);
    if (k > 0) mask.push([16 + 4 * k, 4]);
    else if (c >= 0) mask.push([regions + c * n * 4, n * 4]);
    else throw new Error(`ignore: no resource field or column ${name}; state: ${L.state.slots.slice(1).map(s => s.split(":")[0]).join(" ")} columns: ${L.columns.join(" ")}`);
  }
  const key = (snap: Uint8Array) => { const b = snap.slice(); for (const [a, len] of mask) b.fill(0, a, a + len); return Bun.hash(b); };

  // states: parent links for the shortest input script to each
  type St = { parent: number; input: number; depth: number };
  const st: St[] = [{ parent: -1, input: -1, depth: 0 }], seen = new Map<bigint | number, number>();
  const script = (id: number) => { const ins: number[] = []; for (let s = id; st[s].parent >= 0; s = st[s].parent) ins.push(st[s].input); return ins.reverse(); };
  const scenario = (id: number, extra: number | null, name: string, expect: Scenario["expect"], partial = hold): Finding => {
    const ins = extra === null ? script(id) : [...script(id), extra];
    const segs: Segment[] = ins.map(i => ({ ticks: hold, input: A[i] }));
    if (extra !== null) segs.at(-1)!.ticks = partial;
    return { depth: ins.length, ticks: st[id].depth * hold + (extra === null ? 0 : partial), scenario: { name, entities, ...(o.init && { init: o.init }), ...(o.args && { args: o.args }), ...(o.per_tick && { per_tick: o.per_tick }),
      script: segs.length ? segs : [{ ticks: 0 }], expect } };
  };
  const inv: InvariantResult[] = names.map(name => ({ name, status: "holds", checked: 0 }));
  const faults: ExploreResult["faults"] = [];
  let matched: Finding | undefined;
  const check = (id: number, extra: number | null = null, partial = 0) => {
    if (o.match && !matched && o.match(p)) matched = scenario(id, extra, "matched state", [], partial);
    let ok = true;
    for (const r of inv) {
      if (r.status === "fails") continue;
      r.checked++;
      if (ex[`invariant:${r.name}`](n)) continue;
      ok = false;
      Object.assign(r, { status: "fails" }, scenario(id, extra, `invariant ${r.name} fails`, [{ label: "holds", at: st[id].depth * hold + partial, invariant: r.name }], partial));
    }
    // Pruning the first violation can hide failures of other invariants.
    return ok || !!o.strict;
  };

  clearFault(ex);
  const root = p.snapshot();
  seen.set(key(root), 0);
  let frontier: { id: number; snap: Uint8Array }[] = check(0) ? [{ id: 0, snap: root }] : [];
  let expanded = 0, truncated: ExploreResult["truncated"] = null;
  const blind = new Map<number, number>(); // input-blind state -> its one successor (-1: a successor faulted)
  let reached = 0; // every state at depth <= reached was checked
  search: for (let d = 0; d < D && frontier.length && !truncated; d++) {
    reached = d;
    const next: typeof frontier = [];
    for (const s of frontier) {
      if (!o.strict && st.length >= cap) { truncated = "states"; break; }
      if (performance.now() - t0 >= ms) { truncated = "ms"; break; }
      expanded++;
      let only: number | undefined = undefined, same = true;
      for (let i = 0; i < A.length; i++) {
        p.restore(s.snap);
        clearFault(ex);
        let id: number, tick = 0;
        try {
          for (tick = 1; tick <= hold; tick++) {
            if (o.strict && (tick === 1 || tick % 64 === 0) && performance.now() - t0 >= ms) {
              truncated = "ms";
              break search;
            }
            p.step(A[i], tick === 1);
            if (o.strict && tick < hold) check(s.id, i, tick);
          }
        } catch (err) {
          if (!(err instanceof WebAssembly.RuntimeError)) throw err;
          const f = fault(ex, g.c?.contracts ?? [], g.c?.ranges);
          const partial = o.strict ? tick : hold;
          if (faults.length < 5 && !faults.some(x => JSON.stringify(x.fault) === JSON.stringify(f)))
            faults.push({ fault: f ?? { error: String(err.message) }, ...scenario(s.id, i, `fault ${(f as any)?.error ?? "trap"}`, [{ label: "no-fault", at: st[s.id].depth * hold + partial, invariant: "all" }], partial) });
          same = false;
          continue;
        }
        const snap = p.snapshot(), k = key(snap), old = seen.get(k);
        if (old !== undefined) id = old;
        else {
          // At capacity we may still close the graph if the remaining
          // transitions all lead to states we have already seen.
          if (o.strict && st.length >= cap) { truncated = "states"; break search; }
          id = st.push({ parent: s.id, input: i, depth: d + 1 }) - 1;
          seen.set(k, id);
          if (check(id)) next.push({ id, snap });
        }
        if (only === undefined) only = id; else if (only !== id) same = false;
      }
      if (same && only !== undefined) blind.set(s.id, only);
    }
    frontier = next;
  }
  const complete = !frontier.length && !truncated;
  if (!truncated) reached = complete ? reached : D;

  // soft-locks: the shallowest input-blind state whose chain stays blind for `look` steps, or loops
  const softlocks: ExploreResult["softlocks"] = [];
  for (let id = 0; id < st.length && !softlocks.length && A.length > 1; id++) { // one input: nothing to choose, nothing to lock
    if (!blind.has(id)) continue;
    const path = new Set<number>([id]);
    let s = id, ok = true, certain = false;
    for (let k = 0; k < look; k++) {
      const nx = blind.get(s);
      if (nx === undefined) { ok = false; break; }
      if (path.has(nx)) { certain = true; break; }
      path.add(nx); s = nx;
    }
    if (ok) softlocks.push({ certain, ...scenario(id, null, `soft-lock${certain ? "" : " (likely)"}`, []) });
  }
  return { ...(matched && { matched }), depth: reached, hold, alphabet: A.length, states: st.length, expanded, complete, truncated, ms: Math.round(performance.now() - t0), invariants: inv, faults, softlocks };
}
