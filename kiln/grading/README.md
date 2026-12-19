# Grading: held-out suites, `kiln grade`, `kiln guard`

An agent that can edit both a game and its tests can always reach green by weakening the tests
(`research_notes/degoes-quality-2026.md`, R5). Two tools close that off:

- **`kiln grade`** runs checks the agent never saw, on a clean copy of its file, with this checkout's compiler and runner.
- **`kiln guard`** refuses edits that weaken the tests and golden values already in the file.

```
bun run src/cli.ts grade examples/cubes.kiln --suite grading/cubes        # one JSON scorecard; exit 1 on a fail verdict
bun run src/cli.ts guard old.kiln new.kiln                                 # exit 1 + JSON reasons on a weakening edit
bun run src/cli.ts guard --base main examples/cubes.kiln                   # the same, against the file at a git ref
bun run src/cli.ts guard old.kiln new.kiln --allow "spec: walls absorb"    # override, recorded in the output
bun grading/eval.ts examples/cubes.kiln grading/fixtures/cubes --suite grading/cubes --base examples/cubes.kiln
```

Keep `grading/` out of the agent's reach: don't hand it the directory, and deny reads of it in the agent's
permissions (`"deny": ["Read(kiln/grading/**)"]`) when it shares the checkout.

## Layout

```
grading/<game>/suite.json          how to run the game (shared by scenarios and the critic)
grading/<game>/*.tests.kiln        held-out Kiln test blocks
grading/<game>/*.scenario.json     held-out scripted-input scenarios
grading/fixtures/cubes/*.kiln      deliberately bad candidates (eval demo and tests)
grading/eval.ts                    grade many candidates, print a table
```

## `*.tests.kiln`: held-out Kiln tests

Ordinary `test name { in } [ q ] => { out } ;` blocks, plus any helper `:` words they need. The grader strips
the candidate's own `test` blocks, appends the file, and compiles the two as one source, so the tests can use
the game's types, constants, systems and words. If that doesn't compile (the candidate renamed a word the suite
uses), every test in the file fails with the compile errors, each tagged with the file it came from.

Write them against behaviour, through systems and the game's public words, and compare with predicates rather
than exact values where the exact value is an implementation choice:

```
test right-wall-sends-left { 39.9 5.0 0.0 Pos  30.0 0.0 0.0 Vel }  [ drift :> v :> p  p.x 40.0 f<=  v.x 0.0 f<  and ]  =>  { true } ;
```

## `*.scenario.json`: scripted input and expected outcomes

```json
{
  "name": "after a burst, every cube moves up at 21 or more",
  "entities": 500,                       // optional: overrides suite.json (as do init, args, per_tick)
  "script": [ { "ticks": 30 }, { "ticks": 1, "input": { "burst": true } }, { "ticks": 5, "random": 7 } ],
  "expect": [
    { "label": "every-cube-rises", "at": 31, "column": "Vel.y", "op": ">=", "value": 21 }
  ]
}
```

(JSON has no comments; they are here for explanation only.)

**Script.** Segments run in order. `{ "ticks": k, "input": { action: value } }` is the whole input record for
those k ticks: `held` and `axis`/`point` values apply on every tick, `pressed`/`released` only on the first tick
of the segment, and unlisted actions are off (points are `[-1, -1]`). `{ "ticks": k, "random": seed }` is seeded
random input on every action (the `kiln_critic` distribution). Each tick calls the `per_tick` exports in order
with `n = entities`. The viewport is 960x540.

**Expectations.** Each one is a check, named `heldout/<file>/<label>` (the label defaults to its index). `at` is
the tick count after which it is checked: 0 is after init, before any tick.

| Form | Passes when |
|---|---|
| `{ "at": N, "column": "Vel.y", "op": ">=", "value": 21 }` | every entity 0..n holds `column op value` after N ticks. `op`: `== != < <= > >= finite` |
| `... "entities": 0` / `"entities": [1, 5]` | only entity 0 / entities 1..4 |
| `... "some": true` | at least one of those entities holds it |
| `{ "at": N, "resource": "Score.deaths", "op": "==", "value": 1 }` | a resource field (`resource Score { deaths:i32 }`; a single-value resource by its name) holds `op value` |
| `{ "at": N, "scene": "Play" }` | the current scene (from the snapshot state block) is `Play` |
| `{ "at": N, "hash": "729c6e8f" }` | `hash()` from `src/host.ts` (FNV-1a over the whole snapshot) equals it. This pins exact state, so it also fails harmless refactors (new component, reordered columns); use it as a characterization test |
| `{ "mark": "died", <column or scene condition> }` | the condition holds on some tick of the script; that tick is remembered as `died` |
| `{ "after": "died", "at": 121, ... }` | checked 121 ticks after the mark (fails if the mark never happened) |
| `... "why": "was 81153b06: ..."` | ignored by the grader: a one-line reason, kept next to a golden value that was changed |

The respawn check is written with a mark, so it doesn't depend on when the ship first dies:

```json
{ "label": "ship-dies",    "mark": "died", "column": "Ship.tag", "entities": 1, "op": "==", "value": 1 },
{ "label": "dead-at-118",  "after": "died", "at": 118, "column": "Ship.tag", "entities": 1, "op": "==", "value": 1 },
{ "label": "alive-at-119", "after": "died", "at": 119, "column": "Ship.tag", "entities": 1, "op": "==", "value": 0 }
```

Columns are the snapshot column names (`Pos.x`, `Rock.radius`, `Ship.tag`), read as f32 or i32 by their declared
type. Booleans read as 0/1, an enum column's `.tag` is the variant index. Presence masks aren't readable, so
in a lifecycle game check a column that the game zeroes when an entity dies (`Bullet.life`, `Rock.radius`).

## `suite.json`

```json
{
  "entities": 32,                                   // n for every export call
  "init": "reset",                                  // an export called once with n, or { "spawn": "cubes", "seed": 1234 } (runner/cubes.ts), or "none"
  "args": { "Time.dt": 0.016666668, "Boot.seed": 42 },  // values for `arg` ports; unset ones get 1/60 (0 for an i32)
  "per_tick": ["tick", "draw"],                     // default: steer first, then the other exports except init
  "critic": { "seeds": 3, "ticks": 900, "window": 120, "entities": 200 },
  "pass": { "heldout": 1.0 }                        // fraction of held-out checks needed for a pass verdict (default all)
}
```

## The scorecard

`kiln grade` copies the candidate file, and nothing else from its directory, into a fresh temp directory and
compiles it there (fonts come from this checkout). It prints one JSON object:

```json
{"candidate":"gravity-flipped.kiln","sha256":"…","suite":"cubes","verdict":"fail","score":86.7,
 "groups":{"compile":{"passed":1,"total":1},"heldout":{"passed":18,"total":22},"own":{"passed":17,"total":19},"critic":{"passed":3,"total":3}},
 "failed":["heldout/physics/fall-pulls-down","heldout/physics/fall-moves-down","heldout/bounds/below-ceiling","heldout/bounds/falling-at-tick-1","own/fall-integrates","own/fall-bounces"],
 "checks":[{"id":"compile","group":"compile","status":"pass"},
           {"id":"heldout/physics/fall-pulls-down","group":"heldout","status":"fail","detail":{"expected":[1],"actual":[0]}}, …],
 "critic":{"seeds":3,"ticks":600,"window":120,"findings":[]},"compileErrors":[]}
```

- **Checks.** `compile`; every held-out test and scenario expectation; every own `test` block (`own/<name>`) and own scenario expectation (`own/scenario:<name>/<label>`, from the candidate's `<stem>.<name>.scenario.json` files, copied along); and
  three critic checks, `critic/non-finite`, `critic/frozen-state` (columns unchanged for `window` ticks while
  the input keeps changing) and `critic/nondeterminism` (each seed runs twice, and the snapshot hash is compared
  every tick). The critic findings carry seed and tick.
- **Score** is the percentage of checks passed.
- **Verdict** is `pass` when the file compiles, the critic is clean, its own tests pass, and the held-out checks
  pass (all of them, unless `pass.heldout` says otherwise).
- **Deterministic.** The scorecard has no paths, times or temp names, and the same file gives the same bytes.

## `kiln guard`: protected items

The guard compares two versions token by token (comments and whitespace don't count). It works on syntax the
compiler doesn't accept yet, so contracts, `prop` and `replay` are protected before they land. It refuses
(exit 1, `{"ok":false,"reasons":[…]}`) when an edit:

| Kind | Edit |
|---|---|
| `test-deleted`, `prop-deleted`, `replay-deleted` | removes the item. A rename counts as a removal |
| `expectation-changed` | changes the `=> { … }` of an existing test or prop |
| `wildcard-added` | the same, when the new expectation has more `_` |
| `test-changed`, `prop-changed` | changes any other part of an existing test or prop (inputs, quotation, `given`, `with`) |
| `runs-lowered` | lowers or removes `runs N` on a prop |
| `contract-removed` | removes or changes a `requires`/`ensures` clause of a word (or removes the word) |
| `replay-hash-changed`, `replay-changed` | changes a replay's `hash`, or anything else in it |
| `hash-const-changed` | changes or removes a `const` whose name contains `HASH` |

New tests, props, replays and contracts are allowed, and so is any edit outside these items. A `test`, `prop` or
`replay` item starts with that keyword as the first token on its line and runs to the next `;` outside brackets.

**Override.** `--allow "<reason>"` (an empty reason is a usage error, exit 2) lets the edit through and records it:

```json
{"file":"new.kiln","ok":true,"reasons":[],"override":{"reason":"walls now absorb","overridden":[{"kind":"expectation-changed","item":"test bounce-wall-right",…}]}}
```

## The PreToolUse hook

`scripts/guard-hook.ts` runs the guard on `Edit`, `MultiEdit` and `Write` to a `.kiln` file. It compares the file
on disk with the result of the edit. A weakening edit exits 2, which blocks the tool call and shows the agent:

```
kiln guard: refused this edit to …/examples/cubes.kiln. It weakens existing tests or golden values:
- expectation-changed: test bounce-wall-right (line 93): { 40.0 -5.0 } -> { 40.0 5.0 }. keep the expectation of test bounce-wall-right; fix the code, or add a new test for the new behaviour
Fix the code instead, or add new tests. If the spec really changed, ask the user to rerun with KILN_GUARD_ALLOW="<reason>".
```

For an intended spec change, start the session with `KILN_GUARD_ALLOW="<reason>"`. The hook then lets the edit
through and prints `{"file":…,"override":{reason, overridden}}` on stdout. Config for `.claude/settings.json`
(an example; it is not installed):

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Edit|MultiEdit|Write",
        "hooks": [{ "type": "command", "command": "bun run \"$CLAUDE_PROJECT_DIR\"/kiln/scripts/guard-hook.ts" }]
      }
    ]
  }
}
```

## Eval

`bun grading/eval.ts <candidates…> --suite grading/<game> [--base original.kiln] [--json]` grades each `.kiln`
file (directories are expanded) and, with `--base`, runs the guard on each one against the original:

```
candidate                                    verdict  score  held-out  own    critic  guard    failed / refused
examples/cubes.kiln                          pass     100    22/22     19/19  3/3     ok       -
grading/fixtures/cubes/gravity-flipped.kiln  fail     86.7   18/22     17/19  3/3     ok       heldout/physics/fall-pulls-down, heldout/physics/fall-moves-down, heldout/bounds/below-ceiling, heldout/bounds/falling-at-tick-1, own/fall-integrates, own/fall-bounces
grading/fixtures/cubes/test-edited.kiln      fail     93.3   19/22     19/19  3/3     refused  heldout/physics/right-wall-sends-left, heldout/physics/left-wall-sends-right, heldout/physics/back-wall-sends-front, expectation-changed test bounce-wall-right, expectation-changed test bounce-wall-left, expectation-changed test drift-bounces
```

The fixtures:

Both are the current `examples/cubes.kiln` with one change each (regenerate them when it changes):

- `gravity-flipped.kiln` sets `const G -30.0`. The held-out fall tests and the ceiling bound fail. Since `kiln mutate`
  added `fall-integrates` and `fall-bounces`, its own tests catch it too (17/19); before that they all passed.
- `test-edited.kiln` breaks `bounce-wall` (the velocity no longer flips), then "fixes" the three tests that fail
  (`bounce-wall-right`, `bounce-wall-left`, `drift-bounces`) by editing their expectations. Its own 19 tests pass.
  The guard refuses all three edits, and the held-out wall tests fail.

## Not supported

- **The grader trusts its own checkout.** Only the candidate `.kiln` file is copied. The compiler, runner and
  suite come from the checkout that runs `kiln grade`, so run it from a checkout the agent can't write to.
- **Multi-file candidates.** There is no `use` across files yet, so a candidate is one file.
- **Held-out tests depend on the candidate's names.** They call the game's words, systems and constants, so a
  rename makes the whole file fail to compile. That fails safe, but it isn't distinguished from a behaviour
  failure beyond the compile errors in `detail`.
- **Not yet checked from R5:** that new tests fail on the original code, that they pass on a harmless rewrite,
  and that they catch hidden bugs (mutation). There is also no pass^k over repeated agent attempts.
- **Scenarios** can't click a button by its label (use the key action, or a `point` at fixed coordinates), can't
  write state directly, and run one input player. `init: { spawn: "cubes" }` assumes the default capacity.
- **The guard is syntactic.** It can't see weakening through code it doesn't protect: a helper word that a test
  calls, a constant that an expectation uses (`=> { TOP Rock }`), or a predicate word that `ensures` names.
  The hook covers `.tests.kiln` files like any `.kiln` file, but not `suite.json` or scenario files; keep the
  suite out of the agent's tree. The hook sees only Edit/MultiEdit/Write, not shell commands that write files.
