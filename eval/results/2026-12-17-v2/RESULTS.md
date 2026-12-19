# Kiln authoring eval, run 2 (2026-12-17)

Same protocol as run 1, after the fixes from run 1's findings: `SKILL.md` gaps fixed, tests and props start from a
clean state, K105 reported at the definition, and the edit hook ignores files outside the project. So this time every
piece of compile feedback went through the logged wrapper. A fourth, open-ended task (garden) was added: its spec fixes
only input actions, exports and three columns, and the hidden suite tests behaviour only.

| Run | Verdict | Hidden checks | Wrapper calls | Errors logged |
|---|---|---|---|---|
| bouncer-1 | pass | 20/20 | 2 | none |
| bouncer-2 | pass | 20/20 | 2 | none |
| paddle-1 | pass | 20/20 | 2 | none |
| paddle-2 | pass | 20/20 | 1 | none |
| swarm-1 | pass | 20/20 + 2/2 contracts | 5* | K101 ×1 |
| swarm-2 | pass | 20/20 + 2/2 contracts | 4* | K101 ×1 |
| garden-1 | pass | 28/28 | 2 | none |
| garden-2 | pass | 28/28 | 2 | none (rerun; see below) |

\* Includes calls that crashed on a merge-conflict marker in `kiln/src/cli.ts`: a merge on `main` was in progress while
these solvers ran against `main`'s compiler. swarm-1 lost 2 calls to it and swarm-2 lost 1; the logged K101s are real
solver mistakes (a wrong test expectation, enum/component conversion). The first garden-2 run hit the broken compiler on
every call and was rerun from scratch; that run is kept in `../garden-2-broken-compiler` in the scratchpad only.
**Lesson:** point eval solvers at a frozen copy of the compiler, not the working tree.

## Compared with run 1

- Run 1: 6/6 passed; one K105 (`over` as a word name) and unlogged hook feedback on every solver.
- Run 2: 8/8 passed, including the open-ended garden task. 5 of 8 solvers passed their own tests on their first
  compile. None hit the `over` trap or the float-exactness trap.

## What solvers still asked about (no failures came from these)

- Pointer `point` input: what the "no pointer" value is; `f>i` traps vs saturates; whether `and` short-circuits.
- Bool fields in components and inline-record constructors (`true false 0 … Plot`); chained `>>x >>y` writes.
- `Entity` compared with `i=`; enum payload column names (`Player.i0`).
- Whether an input action can share a name with a word (`move`); how input reaches a system (read `Pad` inside one).
- What input ports return inside `test` blocks (0 / not pressed); `Scene.go` called by several entities in one tick.
- `MAX-ENTITIES` default of 262,144 is wasteful for a 4-entity game; `SKILL.md` doesn't suggest lowering it.
- K003 (16-token bodies) is described but not enforced, and `SKILL.md`'s own examples exceed it.
