# Kiln authoring eval, 2026-12-17

Six fresh agents (two per task) each got only `kiln/SKILL.md` and a task `spec.md`, in a folder outside the repo, and had to use the logging wrapper `eval/kiln-logged.sh`. Graded with `bun eval/score.ts` against the hidden suites in `eval/heldout/`.

| Run | Verdict | Hidden checks | Wrapper calls | Errors seen (wrapper) |
|---|---|---|---|---|
| bouncer-1 | pass | 20/20 | 4 | K109 ×2 (mutate warnings) |
| bouncer-2 | pass | 20/20 | 2 | K109 ×2 (mutate warnings) |
| paddle-1 | pass | 20/20 | 2 | none logged; K105 `over` caught by the hook |
| paddle-2 | pass | 20/20 | 3 | K105 ×1 (`over` as a word name) |
| swarm-1 | pass | 20/20 + 2/2 contracts | 4 | none |
| swarm-2 | pass | 20/20 + 2/2 contracts | 3 | none |

All six reached a full hidden-suite score in 2–4 wrapper calls; each run took about 40–90 seconds.

## Caveats

- **Unlogged feedback:** the project's PostToolUse hook (`.claude/settings.json`) also ran `check`/`test` on every solver's first write, outside the wrapper. Every solver reported at least one hook run, so the call counts undercount compile feedback by roughly one each.
- **Specs pinned the hard decisions:** names, signatures, constants and the order of steps in a tick were all given. This measures "can an agent write correct Kiln to a precise spec", not "can it design a game".
- **Same model family:** the solvers are the same kind of model that wrote `SKILL.md` and the compiler.
- **Small sample:** two runs per task.

## What the solvers tripped on (their own reports)

| Issue | Runs | Kind |
|---|---|---|
| Shuffle names (`over` …) can't be used as word names; the K105 error points at `tick`, not the word | paddle-1, paddle-2 (+ eval designer) | doc gap, confusing error location |
| Tests compare f32 exactly; `600 × 1/60` isn't exactly 10, so hand-written expectations fail | bouncer-1, bouncer-2, swarm-1, paddle-1 | doc gap |
| "An alias is accepted wherever its underlying type is" is wrong for enum components; you must write `Active Player` | swarm-1, swarm-2 | doc wrong |
| `requires`/`ensures` quotations see every input on the stack, even named ones | swarm-1, swarm-2 (+ eval designer) | doc gap |
| Kiln handler state (e.g. `Rng`) persists across `test` blocks, so tests are order-dependent | swarm-1 | real footgun (compiler/test runner) |
| No example of state setup without a `world` handler (zero-input systems, `e:Entity` init) or of scene words changing entities | bouncer-1, paddle-2, eval designer | doc gap |
| Field read on an unnamed stack value (`p.x` after a call) needs `:>` first | swarm-2 | doc gap |
| Hook message points at "section 12" for error codes; they are in section 16 | paddle-1, swarm-1 | wrong cross-reference |
| `dup drop swap` row listed twice | all six | typo |
| Pass order inside `tick` can't be tested from a test block | bouncer-1, bouncer-2 | known limit |
