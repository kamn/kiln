# Kiln solver eval

Can a fresh agent that has only the Kiln guide (`kiln/SKILL.md` and the topic files in `kiln/skill/`) and a task spec write a correct Kiln game? Ten tasks (six since run 3, four added for run 4: `eval/tasks.ts` has the sets), each
with a held-out suite in `kiln grade` format, a reference solution that scores 100, and planted-bug variants
that prove the suite isn't vacuous. Three pin the interface (names, signatures, step order); `garden`,
`platformer` and `towers` leave the design to the solver and grade behaviour only.

Version 3 (2026-12-17) added `platformer` and `towers`, because in run 2 every solver passed every check of the
first four tasks. They have several interacting systems and many tick-boundary and ordering rules, and their
suites were built so that each rule a solver can plausibly get wrong fails at least two checks.

Run 3 (`~/kiln-eval-runs/2026-12-17-v4`) is the first with the split guide: `kiln/SKILL.md` became a ~700-line
core with an index of topic files in `kiln/skill/` (the old 2008-line file, reorganised, nothing dropped). Solvers
get the core and the whole `skill/` folder, copied from the frozen snapshot (`solver-docs/`), so the docs match the
compiler they run. Their transcripts show which topic files they opened.

```
eval/tasks/<task>/spec.md        what the solver gets (with kiln/SKILL.md and kiln/skill/)
eval/heldout/<task>/             hidden suite: suite.json, *.tests.kiln, *.scenario.json
eval/reference/<task>.kiln       reference solutions (100%)
eval/reference/broken/*.kiln     planted bugs, 3-4 per task, each fails 2+ held-out checks (the first three tasks: 1+)
eval/reference/alt/*.kiln        a second, differently built solution of platformer and towers (must also score 100)
eval/models/<task>.ts            platformer, towers: a TypeScript model written from the spec, and the scenario scripts
eval/models/build.ts             writes heldout/<task>/*.scenario.json, computing every expected value with the model
eval/crosscheck.ts               plays the model and a .kiln on the same random scripts; every column, every tick
eval/freeze-compiler.sh          snapshots the compiler for one eval run (outside the repo)
eval/kiln-logged.sh              the CLI wrapper solvers must use; runs the frozen compiler, logs ./attempts.jsonl
eval/score.ts                    grade a runs directory, with the same frozen compiler
```

| Task | Level | What it exercises | Held-out checks |
|---|---|---|---|
| `bouncer` | easy | `v2` components, systems, `arg` time, `pressed`/`axis` input, `if`, `fclamp`, a reset over `e:Entity` | 20 (10 tests, 10 scenario) |
| `paddle` | medium | scenes (`Scene.go`, generated `tick`), a record component as score/lives, ball/paddle math, multi-value words | 20 (9 tests, 11 scenario) |
| `swarm` | hard | `world` lifecycle (spawn/despawn), `pairs`/`each-pair`, an enum with payload and `match`, a seeded Kiln `Rng` handler, `requires`/`ensures` | 20 (10 tests, 10 scenario) + 2 contract checks in `score.ts` |
| `garden` | open-ended | designing the program: the spec fixes only 4 input actions (`aim:point`, `plant`/`water`/`harvest:pressed`), the `reset`/`tick` exports, entity `i` = plot `i`, and 3 columns (`Plot.planted`, `Plot.ripe`, `Plot.score`). Everything else (components, words, how per-plot rules are split) is the solver's | 38 (all scenario: no `*.tests.kiln`, since word names aren't fixed) |
| `platformer` | open-ended, hard | integer tile collision on a fixed 16x10 map (solid tiles, one-way platforms, a pit), gravity with a fall cap, jump with coyote time (6) and a jump buffer (8), head bumps, 3 coins, a goal, respawn. Fixed: `left`/`right:held`, `jump:pressed`, `reset`/`tick`, `n = 1`, 6 `Player.*` columns | 66 scenario checks in 10 scenarios |
| `towers` | open-ended, hard | a tower-defence lane: enemies walk a 5-leg path by distance (corner carry-over), 3 waves on a schedule, towers placed with the pointer on a 12x8 grid (path cells, occupied cells, money), range (inclusive), reload, target = furthest along with a spawn-order tie-break, simultaneous shots (overkill), leaks, lives, win/lose, a frozen end state. Fixed: `cursor:point`, `place:pressed`, `reset`/`tick`, `n = 32`, 8 `Base.*` columns on entity 0 | 63 scenario checks in 9 scenarios |
| `convoy` | open-ended, hard (v5) | two trucks with **child** turrets (`Parent`/`Local`/`follow-parents`), raiders on a schedule, nearest-in-range targeting with a number tie-break, simultaneous shots, rams, a destroyed truck taking its turrets, building by clicking a truck, a 14-slot pool shared by everything (refusals, slots freed next tick), a `Shot` event counted per tick. Fixed: `cursor:point`, `build:pressed`, `reset`/`tick`, `n = 14`, the hierarchy components, 10 `Base.*` columns | 80 scenario checks in 9 scenarios |
| `dungeon` | open-ended, hard, **several files** (v5) | a turn-based roguelike on a fixed map: a bag module `lib/bag.kiln` (fixed enum, component and 4 words, 3+ own tests), A* chase with `std.grid` (sight 8, blocking in order), a key/door, items, a sword, drinking, win/lose, an automatic restart 60 ticks after the end, a `Hit` event. Fixed: 5 pressed actions, `reset`/`tick`, `n = 16`, 11 `Hud.*` resource fields | 126: 11 bag tests, 1 module check, 114 scenario checks in 10 scenarios |
| `pegs` | open-ended, physics (v5) | a peggle-like Box3D board: fixed geometry, contacts read one tick late (begin-touch only), lit/unlit pegs, a kinematic paddle that catches, drains, clearing lit pegs when no ball is left, a 16-slot pool with refusals that leave no body. Checks are robust to Box3D: counts, order relative to marks, `never` conditions, a hash after snapshot/restore | 64 scenario checks in 7 scenarios |
| `shop` | open-ended, UI/text (v5) | a keyboard shop screen: data-driven items, money formatting, a 6-slot bag, a discount from the 3rd purchase, two sort orders (sold out last, ties by name), selling the last item back, Kiln UI focus (moves, disabled buttons, refocus). Graded on the UI box tree (texts, focus, disabled) and 5 `Shop.*` columns | 83 scenario checks in 7 scenarios |

## Running a solver

**Freeze the compiler once per eval run.** Solvers and the scorer then use a snapshot, not the working tree: in
run 2 a merge on `main` left conflict markers in `kiln/src/cli.ts` while solvers were calling the wrapper.

```sh
D=~/kiln-eval-runs/$(date +%F)-v3            # the runs directory for this eval
eval/freeze-compiler.sh $D/compiler           # copies kiln/{src,runtime,runner,std,fonts} + box3d wasm, writes FROZEN.json
                                              # (commit, dirty), smoke-tests it, installs $D/compiler/kiln-logged.sh, and
                                              # copies the solver docs (SKILL.md + skill/) to $D/compiler/solver-docs/
```

The frozen directory must be outside the repo (the script refuses a path inside it, or one that already holds a
snapshot). Every solver's wrapper is **`$D/compiler/kiln-logged.sh`**: that copy finds the compiler next to
itself. (`eval/kiln-logged.sh` in the repo works only with `KILN_FROZEN=<frozen dir>` set; without a frozen copy
the wrapper refuses to run, exit 3.) Each `attempts.jsonl` line records the frozen commit as `compiler`.

One run = one fresh agent, one task, one directory **outside this repo**. The repo has a PostToolUse hook
(`kiln/scripts/kiln-hook.ts`) that runs `kiln check`/`test` on every `.kiln` edit; it skips files outside
`$CLAUDE_PROJECT_DIR`, so a solver working in `$R` gets compiler feedback only through the logged wrapper, even
when it runs as a subagent of a session in this repo. Inside the repo the hook would still fire, so keep `$R`
outside it.

```sh
T=platformer; I=1; R=$D/$T-$I
mkdir -p $R && cp -R $D/compiler/solver-docs/. $R/ && cp eval/tasks/$T/spec.md $R/   # SKILL.md, skill/, spec.md
# start the agent with cwd = $R and the instructions below, with <wrapper> = $D/compiler/kiln-logged.sh
```

Recommended Claude Code permissions for the solver (`$R/.claude/settings.json`; replace `<D>` with the
absolute path of `$D`):

```json
{ "permissions": {
    "allow": ["Bash(<D>/compiler/kiln-logged.sh:*)"],
    "deny": ["Read(<repo>/**)", "Grep(<repo>/**)", "Glob(<repo>/**)",
             "Read(<D>/compiler/**)", "Grep(<D>/compiler/**)", "Glob(<D>/compiler/**)", "WebFetch", "WebSearch"] } }
```

### Solver instructions (give these verbatim; replace `<wrapper>` with the absolute path of `$D/compiler/kiln-logged.sh` and `<compiler>` with `$D/compiler`)

> You are writing a small game in Kiln, a typed stack language that compiles to WebAssembly.
>
> Your working directory has:
> - `SKILL.md`, the Kiln reference (the core), and the `skill/` folder of topic files it indexes. Read `SKILL.md` first; open a `skill/` file when your task touches its topic (its index says when). They are the only Kiln documentation you may use.
> - `spec.md` is the game to build. Follow the parts of its interface that it says are fixed, exactly (names, types, field and variant order, constants, the order of steps in a tick: whatever it lists); everything else is your choice. A hidden test suite calls the fixed words by name, if the spec has any, and plays your game with scripted input.
>
> Write your whole solution in `./solution.kiln` (one file), including your own `test` blocks.
>
> Run the Kiln compiler **only** through this wrapper, from this directory:
>
> ```
> <wrapper> check solution.kiln
> <wrapper> test solution.kiln
> <wrapper> mutate solution.kiln
> <wrapper> build solution.kiln -o out.wasm
> ```
>
> Where `SKILL.md` or a `skill/` file says `bun run src/cli.ts <cmd> ...`, use the wrapper instead. You may check scratch files with it too. Don't run `bun`, `cli.ts` or the compiler any other way, and don't edit or delete `attempts.jsonl` (the wrapper writes it). `kiln grade`, `kiln guard`, the MCP tools and the editor hook that the docs mention are not available to you.
>
> Do not read, list or search anything under `<repo>/` or under `<compiler>/` (you may only execute the wrapper). That includes `kiln/src`, `kiln/examples`, `kiln/test`, `kiln/grading`, `docs`, `eval/heldout`, `eval/reference`, `eval/models` and the other tasks. Don't search the web for Kiln.
>
> You are done when `solution.kiln` meets `spec.md` and `<wrapper> test solution.kiln` passes. Then stop and say so.

## Scoring

```sh
bun eval/score.ts $D --compiler $D/compiler   # dirs named <task>-<i>, each with solution.kiln and attempts.jsonl
```

For each run it calls `kiln grade` (`grade.ts` **from the frozen copy**, so solvers and scorer run the same
compiler) with `eval/heldout/<task>` and prints a table, then one JSON object (also written to
`<runs>/scores.json`). `--compiler` defaults to `$KILN_FROZEN`; with neither, it grades with this checkout's
`kiln/src`, warns on stderr, and the JSON's `compiler` says `"frozen": false`.

| Field | Meaning |
|---|---|
| `compiler` | top level: `{frozen, path, commit, dirty, frozenAt}` of the compiler that graded |
| `verdict`, `score` | `kiln grade`'s: pass = compiles, critic clean, own tests green, all held-out checks pass. Score = % of all checks (compile, held-out, own, critic) |
| `heldout`, `failed` | held-out passed/total, and every failed check id |
| `compiles` | whether the final `solution.kiln` compiles |
| `invocations` | wrapper calls logged |
| `checksBeforeClean` | `check`/`test` calls before the first one that compiled (a `check` with exit 0, or a `test` with no K1xx error other than K111); `null` = never |
| `errorCodes` | histogram of `Kxxx` codes over all wrapper output (K111 warnings and K201 contract failures included) |
| `contracts` | swarm only: whether `clamp-arena` has an `ensures` and `steer-to` a `requires` (the spec asks; the held-out tests can't see contracts). Reported, not part of the verdict |

One `attempts.jsonl` line per wrapper call: `{"ts","cmd","file","exit","codes":[...],"passed","failed","compiler"}`
(`passed`/`failed` from `test`'s summary line, `compiler` the frozen commit).

## Validation (this checkout)

`kiln grade` on the references and the planted bugs (held-out failures listed):

| Candidate | Verdict | Score | Held-out | Failed held-out checks |
|---|---|---|---|---|
| `bouncer.kiln` | pass | 100 | 20/20 | - |
| `broken/bouncer-air-jump` (jump ignores grounded) | fail | 93.9 | 19/20 | `physics/no-jump-in-air` |
| `broken/bouncer-elastic` (restitution 1.0) | fail | 75.8 | 15/20 | `physics/floor-clamps-and-halves`, `physics/left-wall-sends-right`, `physics/right-wall-sends-left`, `control/jump-launches`, `fall/settled` |
| `broken/bouncer-wall-leak` (right wall flips vx, doesn't clamp x) | fail | 90.9 | 18/20 | `physics/right-wall-sends-left`, `control/wall-holds` |
| `paddle.kiln` | pass | 100 | 20/20 | - |
| `broken/paddle-immortal` (a miss costs no life) | fail | 82.1 | 14/20 | `rules/miss-costs-a-life-and-reserves`, `flow/first-miss`, `flow/reserved-after-miss`, `flow/game-over`, `flow/over-no-lives`, `flow/serve-back-to-title` |
| `broken/paddle-no-kick` (return doesn't add 10) | fail | 89.7 | 17/20 | `rules/hit-kicks-and-scores`, `rules/hit-at-paddle-edge`, `rally/return-goes-up` |
| `broken/paddle-unclamped` (paddle leaves the field) | fail | 87.2 | 16/20 | `rules/paddle-stops-at-left`, `rally/paddle-clamps`, `rally/first-return-scores`, `rally/return-goes-up` |
| `swarm.kiln` | pass | 100 | 20/20 | - |
| `broken/swarm-no-cap` (no 8-enemy cap) | fail | 94.6 | 19/20 | `rules/spawn-rhythm-and-cap` |
| `broken/swarm-overshoot` (steer-to never snaps to the target) | fail | 94.6 | 19/20 | `rules/steer-does-not-overshoot` |
| `broken/swarm-spawns-when-down` (spawns after the player is down) | fail | 97.3 | 19/20 | `siege/swarm-used-up-after-down` |
| `garden.kiln` | pass | 100 | 38/38 | - |
| `broken/garden-greedy-harvest` (pulling up an unripe crop scores too) | fail | 94.9 | 35/38 | `combo/plant-water-harvest-no-points`, `combo/pulled-seedling-no-points`, `rules/unripe-harvest-scores-nothing` |
| `broken/garden-no-dry-reset` (a watered tick doesn't reset the dry count) | fail | 93.1 | 34/38 | `combo/triple-water-alive-at-425`, `combo/rewatered-alive-at-500`, `combo/rewatered-alive-at-618`, `dry/watered-dry-alive-at-421` |
| `broken/garden-water-adds` (watering adds 120 instead of setting it) | fail | 94.9 | 35/38 | `combo/triple-water-not-ripe`, `combo/triple-water-withers-at-426`, `rules/water-sets-not-adds` |
| `platformer.kiln` | pass | 100 | 66/66 | - |
| `alt/platformer-alt` (row bitmasks, counters in `Player`, 4 systems) | pass | 100 | 66/66 | - |
| `broken/platformer-no-coyote` (no coyote time) | fail | 96.7 | 63/66 | `coyote-ok/coyote-jump`, `coyote-ok/coyote-jump-rises`, `coyote-ok/survives` |
| `broken/platformer-short-buffer` (buffer of 7, not 8) | fail | 96.7 | 63/66 | `buffer-edge/buffered-jump-fires`, `buffer-edge/buffered-jump-rises`, `buffer-edge/buffered-jump-apex` |
| `broken/platformer-solid-oneway` (one-way platforms stop a rising player) | fail | 90.1 | 57/66 | `ledge/below-ledge`, `ledge/head-bump-snaps`, `ledge/falls-after-bump`, `ledge/lands-on-oneway`, `oneway/passes-up-through`, `oneway/apex-above-platform`, `oneway/still-falling-at-50`, `oneway/lands-on-top`, `oneway/walks-off-falls` |
| `broken/platformer-bump-cancels` (a head bump cancels the step instead of snapping under the tile) | fail | 96.7 | 63/66 | `ledge/head-bump-snaps`, `ledge/falls-after-bump`, `route/ceiling-bump` |
| `towers.kiln` | pass | 100 | 63/63 | - |
| `alt/towers-alt` (no `world` handler: fixed slots, role by slot, tie-break by slot order) | pass | 100 | 63/63 | - |
| `broken/towers-slow-reload` (reload 11, not 10) | fail | 77.3 | 43/63 | 20 checks in `carry`, `fire`, `late-build`, `overkill`, `range`, `tie` |
| `broken/towers-strict-range` (`<` instead of `<=`) | fail | 97.8 | 61/63 | `range/kill-at-130`, `range/money-at-130` |
| `broken/towers-tie-latest` (ties go to the later-spawned enemy) | fail | 95.4 | 59/63 | `tie/tie-shot-no-kill`, `tie/tie-money`, `tie/scout-killed-363`, `tie/money-at-363` |
| `broken/towers-leak-late` (leaks at d > 720) | fail | 87.5 | 52/63 | 11 checks in `carry`, `fire`, `idle` |

The two garden solutions from run 2 (written by solvers, not by us) still pass all 38 garden checks, so the 10
new `combo` checks don't depend on the reference's structure.

`eval/crosscheck.ts` (model vs `.kiln`, 30 random scripts of 900 ticks, every fixed column on every tick):
`platformer.kiln`, `alt/platformer-alt`, `towers.kiln` and `alt/towers-alt` agree with the model on all
163,500 / 219,592 checks. Every broken variant disagrees except `towers-tie-latest` (exact ties are too rare in
random play; the `tie` scenario covers it).

Beyond the Kiln variants above, the towers suite was checked against 15 mutants of the towers model
(reload 11, strict range, leak at `>`, no corner carry-over, sequential instead of simultaneous shots,
targeting the nearest or the later-spawned, `trunc` instead of `floor` for the cursor, building on path or
occupied cells, `money > 20`, towers firing on their build tick, enemies moving on their spawn tick, losing at
`lives < 0`, no freeze after the end): each fails at least 2 held-out checks.

Run 4 (v5 tasks, `bun eval/setup-run.ts <dir> --set v5 --runs 3`; `kiln grade`, this checkout):

| Candidate | Verdict | Score | Held-out | Failed held-out checks |
|---|---|---|---|---|
| `convoy.kiln`, `alt/convoy-alt` | pass | 100 | 80/80 | - |
| `broken/convoy-strict-range` (`<` instead of `<=`) | fail | 96.2 | 76/80 | 4 in `range` |
| `broken/convoy-slow-reload` (reload 16) | fail | 87.7 | 67/80 | 13 in `build`, `idle`, `overkill`, `pool` |
| `broken/convoy-dying-turrets` (a destroyed truck's turrets still counted) | fail | 96.2 | 76/80 | `cascade/turrets-236`, `idle/its-turret-gone`, `idle/no-turrets`, `wreck/turrets-236` |
| `dungeon/`, `alt/dungeon-alt/` | pass | 100 | 126/126 | - |
| `broken/dungeon-sight-9/` (chase at path length 9) | fail | 84.3 | 101/126 | 25 in `chase-a`, `chase-b`, `door`, `drink`, `goblin`, `restart`, `sword`, ... |
| `broken/dungeon-no-sword/` (the sword adds nothing) | fail | 89.2 | 109/126 | 17 in `chase-a`, `full-bag`, `sword` |
| `broken/dungeon-wall-turn/` (a wall bump is a turn) | fail | 96.9 | 121/126 | 5 in `basics` |
| `broken/dungeon-full-bag-eats/` (`lib/bag.kiln`: `bag-add` on a full bag says true) | fail | 98.7 | 124/126 | `bag/ho-add-full`, `full-bag/picked-up-on-return` |
| `pegs.kiln`, `alt/pegs-alt` | pass | 100 | 64/64 | - |
| `broken/pegs-refused-body` (a refused drop leaves its sphere in Box3D) | fail | 97.8 | 62/64 | `pool/nothing-touches`, `refuse/no-contact` |
| `broken/pegs-relit` (a lit peg scores 10 again) | fail | 97.7 | 62/64 | `relit/lit-peg-scores-1`, `relit/second-peg-scores-10` |
| `broken/pegs-early-clear` (lit pegs cleared while balls are in play) | fail | 90 | 55/64 | 9 in `lag`, `relit`, `rollback` |
| `shop.kiln`, `alt/shop-alt` | pass | 100 | 83/83 | - |
| `broken/shop-discount-at-4` (discount from the 5th purchase) | fail | 79.4 | 61/83 | 22 in `discount`, `need`, `sell`, `sort` |
| `broken/shop-refund-up` (refund rounds up) | fail | 91.8 | 74/83 | 9 in `sell` |
| `broken/shop-no-pad` (cents not zero-padded) | fail | 84.3 | 66/83 | 17 in `bow`, `buy`, `discount`, `need`, `screen`, `sell`, `sort` |

`eval/crosscheck.ts --seeds 20`: `convoy`, `dungeon` and `shop` (reference and alt each) agree with their models
on every key every tick (94,248 / 152,328 / 96,472 checks; the shop reference also without its theme and with the
panel centred). `pegs` has no model (Box3D); its relit and lag checks were confirmed unchanged when the reference
creates its Box3D bodies in a different order. `bun eval/models/build.ts <task> --mutants` lists the model
mutants and how many held-out checks each fails (every one fails at least 1; most 2+).

`kiln mutate` on the references (their own tests, not the held-out suite):

| Reference | Generated | Rejected | Killed | Survived | Score | With types | Diagnostics |
|---|---|---|---|---|---|---|---|
| bouncer | 71 | 6 | 48 | 17 | 0.738 | 0.761 | K109 `steer`, `move` |
| paddle | 113 | 10 | 82 | 21 | 0.796 | 0.814 | K109 `play-step` |
| swarm | 149 | 18 | 61 | 70 | 0.466 | 0.530 | K109 `move-player`, `spawner` |
| garden | 82 | 8 | 64 | 10 | 0.865 | 0.878 | K109 `act` (its input can't be set from a test) |
| platformer | 277 | 7 | 169 | 101 | 0.626 | 0.635 | K109 `play` (reads input), `clear` |
| towers | 392 | 9 | 160 | 223 | 0.418 | 0.431 | K109 `choose-cell`, `build`, `spawner`, `clock` |

To redo it: `for f in eval/reference/*.kiln eval/reference/broken/*.kiln eval/reference/alt/*.kiln; do t=$(basename $f .kiln | cut -d- -f1); bun run kiln/src/cli.ts grade $f --suite eval/heldout/$t | jq -c '{candidate,verdict,score,failed}'; done`.

## Notes for whoever extends this

- `platformer` and `towers`: the expected values in their scenarios come from `eval/models/<task>.ts`, a model
  written from the spec, never from the Kiln reference; `bun eval/models/build.ts <task>` rewrites the scenario
  files from the `SCENARIOS` list (scripts and check ticks chosen by hand) and prints each value for review.
  After changing a spec, change the model, rebuild, then check the reference and the alt with
  `bun eval/crosscheck.ts <task> <file> --seeds 30` and `kiln grade`. All their arithmetic is integer so that
  every expected value is exact; the pointer is the only f32 input (towers floors it).
- Both new tasks keep the critic's frozen-state check satisfiable: in platformer random input always moves the
  player, and in towers `Base.time` keeps counting after the game ends.
- Broken variants are the reference with one change; own tests that the change breaks are removed, so the
  variant fails on held-out checks only.

- `garden` is graded by scenarios only: the suite can't name the solver's words. Its checks pin exact ticks
  (`ripe-at-190`, `dry-withers-at-300`), which the spec makes derivable from the rules plus the stated order
  inside a tick.
  The critic's frozen-state check is why plots span the whole 960 px width: random aim always lands on a plot.
- Held-out helper words are prefixed `ho-` so they can't collide with a solver's names (the suite is compiled
  into the same source as the candidate).
- Scenario checks that depend on chase timing (`siege/*`) are anchored on marks (`first-hit`, `goes-down`), not
  fixed ticks, so a solution that computes `steer-to` with a different float order still passes. The Rng is
  fully specified, so spawn ticks and counts are exact.
- `kiln grade` didn't pass `arg` ports (e.g. `Time.dt`) to a scene program's generated `tick`, so `dt` was NaN.
  Fixed in `kiln/src/grade.ts` (`SceneDecl.tick` is a token, not a string) with a regression test in
  `kiln/test/grade.test.ts`. The paddle task needs that fix.
