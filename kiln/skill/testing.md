# Testing in depth: playing the game in tests, contract builds, props, mutation testing, guard and grade, tracing

Read this to play a game headless and see what changed tick by tick (`kiln play`), to keep that run as a test (`--emit-scenario`), for `kiln critic` and the K218 warning, to test a whole game (reset, ticks, scripted input, UI, physics) with scenario files, or to drive a built game from TypeScript; when a prop fails (shrinking, replay), when running `kiln mutate` (K109, K112), before weakening a test (the guard), or to trace a failing test call by call. Test, contract and prop basics are in `SKILL.md`.

## Playing it: `kiln play`

Test blocks never run `tick` or press a key. `kiln play` does: it runs the game as a scenario does (reset, then the per-tick exports with the input record written each tick, contracts on, UI at 960x540, Box3D linked) and prints **one line per tick that changed something**, with only the changes. Run it after every feature, and read the lines against the spec.

```sh
kiln play game.kiln --press build@5 --point cursor=45,100@5 --ticks 400   # compact script
kiln play game.kiln --hold left@1-30 --axis move=1@5-20 --press fire@10,20   # held keys, axes, repeated presses
kiln play game.kiln --script game.win.scenario.json      # or '[{"ticks":4},{"ticks":1,"input":{"fire":true}}]'
kiln play game.kiln --random 7 --ticks 600                # kiln critic's input stream for seed 7
```

- **Script.** `--press a@T[,T2...]` (pressed/released), `--hold a@A-B`, `--axis a=V@A-B`, `--point a=x,y@A-B`; ticks count from 1 (`t1` is the first tick after reset), ranges are inclusive, `A-` runs to the end. Default length: 30 ticks past the last scripted one, at least 60; `--ticks N` sets it (and pads a `--script`). The first line lists the program's actions.
- **Reading it** (convoy, a turret bought on tick 5; lines shortened):

```
kiln play convoy.kiln: 400 ticks, n=14, actions cursor:point build:pressed
t0 alive=5 G.money=40 G.trucks=2 G.turrets=2
t1–t4 ×4 each: G.time+1; now G.time=4
t5 +e5{Pos.x=45 Pos.y=100 Parent=1 Turret.target=-1} G.money 40→20 G.turrets 2→3 G.time 4→5
…
t156 !Shot×2{turret:3,raider:0}{turret:5,raider:0} G.shots 0→2 G.time 155→156 … Turret.reload[3] 0→15 Turret.target[3] -1→0 Raider.hp[6] 3→1 Pos.x×12
t157–t170 ×14 each: G.time+1 Turret.reload[3]-1 Turret.reload[5]-1 Pos.x×12; now G.time=170 Turret.reload[3]=1 Turret.reload[5]=1
t171 -e6 !Shot×3{…} G.money 20→25 G.kills 0→1 G.raiders 8→7 G.shots 2→5 … +9 more
…
end t400 hash=91994ee0 alive=11 faults=0 nonFinite=none broken=none
```

  `name old→new` is a resource field, `Col[i]` a column of entity i (only entities that are alive and have the component); a column changing on more than 3 entities folds to `Pos.x×12`. `+eN{...}` spawned (its non-zero values), `-eN` despawned, `!Event×k{payload}` (payloads up to 3 records). Also `scene A→B`, `focus "Buy"→"Sell"`, `ui[i] "old"→"new"` (UI texts in tree order), `disabled=[...]`, `BROKEN invariant:x`, `NONFINITE Pos.x[3]=NaN` (the first one), and `FAULT {K201 ...}`, which ends the run (exit 1). Ticks with no change fold to `tA–tB no change`; ticks that change the same fields the same way (i32 by delta, f32 by direction ↑/↓) to `tA–tB ×k each: ...; now <values at tB>`.
- **Budget and focus.** `--max-lines 60` (then `… N more lines not shown`), `--max-items 12` per line, `--from T` (print from tick T on), `--only G,Truck` (only those names/prefixes), `--watch G.money,Truck.hp` (append these values to every line), `--at 0,120` (the whole state at those ticks), `--entities N`, `--json` (one object per line). Deterministic: the same command prints the same lines.
- **Keep the run: `--emit-scenario game.play.scenario.json`.** Writes the script and expectations of what the run showed (scene changes, the first ticks each event fired, focus changes, each changed resource field and up to 3 entities per i32 column at its first change and at the end, the UI texts at the end, then f32 end values; `--max-expect 30`), one per line, replays it and says whether it passes (it should). Then **edit it**: delete what the spec doesn't promise, fix values the spec contradicts (and then the code). `kiln test` runs it from now on and `kiln mutate` uses it to kill mutants in `tick` and `ui` words.
- MCP: `kiln_play` takes the same options (`press`, `hold`, `axis`, `point`, `script`, `random`, `watch`, `only`, `emit_scenario`...) and returns the timeline.

## Not exercised: K218

`kiln test` (`--all`, `kiln_test`) ends with a warning line before the summary when the program has exports and its scenario files leave something untouched:

```json
{"file":"convoy.kiln","error":"K218 not-exercised","severity":"warning","scenarios":0,"actions_never_pressed":["cursor","build"],"exports_never_run":["reset","tick"],"events_never_emitted":["Shot"],"fix":"play the game and keep the run as a scenario: kiln play convoy.kiln --point cursor=480,270@10-25 --press build@30 --ticks 150, ..."}
```

Other fields: `invariants_never_checked` (no scenario ran, and scenarios check every invariant every tick), `buttons_never_accepted` (UI buttons seen but never fired with `ui-accept` while focused or `ui-click` while hovered). It never fails the run; a game isn't done while it shows (SKILL.md, How to add a feature).

## Random input: `kiln critic`

`kiln critic game.kiln [--seeds 3] [--ticks 600] [--window 120] [--entities N] [--explore-ms 3000]` runs the same critic as `kiln grade` and `kiln_critic`: seeded random input on every action, each seed twice, then non-finite f32 columns, columns + resources frozen for `window` ticks while the input keeps changing, and nondeterminism. It also searches briefly for a certain K215 soft-lock (a reachable state no input ever leaves, `src/explore.ts`). Every finding has a `replay`, a `kiln play` command that shows the ticks leading to it:

```json
{"finding":"non-finite","seed":1,"tick":10,"detail":{"column":"X","entity":0,"value":"Infinity"},"replay":"kiln play b.kiln --random 1 --ticks 10 --from 0 --entities 4"}
{"file":"b.kiln","seeds":1,"ticks":100,"window":120,"entities":4,"findings":1,"softlocks":0,"ok":false}
```

Exit 1 on a finding (a soft-lock is a warning). Fix the code, not the critic: don't add state that changes only to dodge `frozen-state`.

## Playing the game: scenario files

A `test` block calls words; it can't run `tick` on a World or press a key. A **scenario file** plays the game: next to `game.kiln`, every `game.<name>.scenario.json` (and `game.scenario.json`) is run by `kiln test game.kiln` after the test blocks, by `--all` for each imported module of yours (as `module:<name>/<label>`), by the edit hook, by `kiln_test`, by `kiln grade` (as own checks) and by `kiln mutate`. It is the same format as `kiln grade`'s held-out scenarios (`grading/README.md`).

The game runs as a host runs it: its exported `reset` once (`"init"`: another export, or `"none"`), then each tick the input record is written and every other export is called in order (`"per_tick": ["tick"]` to choose; `draw` runs by default, which a UI needs). `n` is `"entities"` (default: `MAX-ENTITIES`, at most 100), `arg` ports get `"args": { "Time.dt": 0.0166667 }` (default 1/60, 0 for an i32), the UI viewport is 960x540, Box3D is linked when the program extern-handles `Physics`. The build has contracts on, so a broken `requires`/`ensures` fails the scenario with its K201 (and the tick).

For `examples/ui/menu.kiln` (UI focus keys, a scene, a column, and a `never`):

```json scenario=examples/ui/menu.kiln
{
  "name": "keyboard only: Settings from the title, raise Speed twice",
  "entities": 1,
  "script": [
    { "ticks": 2 },
    { "ticks": 1, "input": { "ui-down": true } },
    { "ticks": 1, "input": { "ui-down": true } },
    { "ticks": 1, "input": { "ui-accept": true } },
    { "ticks": 1 },
    { "ticks": 1, "input": { "ui-down": true } },
    { "ticks": 1, "input": { "ui-accept": true } },
    { "ticks": 1, "input": { "ui-accept": true } },
    { "ticks": 1 }
  ],
  "expect": [
    { "label": "focus", "at": 4, "ui": "focused", "value": "Settings" },
    { "label": "opens-settings", "at": 5, "scene": "Settings" },
    { "label": "speed", "at": 10, "column": "Prefs.speed", "entities": 0, "op": "==", "value": 5 },
    { "label": "orb-still-in-menus", "never": true, "column": "Orb", "op": "!=", "value": 0 }
  ]
}
```

For a walker (`Pos` v2, `input Pad { right:held jump:pressed push:axis aim:point }`, `resource Stats { jumps:i32 }`, `event Jumped`):

```json scenario=walker
{
  "script": [
    { "ticks": 10, "input": { "right": true } },
    { "ticks": 1, "input": { "jump": true } },
    { "ticks": 20, "input": { "push": -0.5, "aim": [480, 270] } }
  ],
  "expect": [
    { "label": "walked", "at": 10, "column": "Pos.x", "entities": 0, "op": "==", "value": 10 },
    { "label": "jumped", "at": 11, "resource": "Stats.jumps", "op": "==", "value": 1 },
    { "label": "jump-event", "at": 11, "event": "Jumped", "op": "==", "value": 1 },
    { "label": "finite", "at": 31, "column": "Pos.x", "op": "finite" },
    { "label": "never-behind-start", "never": true, "column": "Pos.x", "some": true, "op": "<", "value": 0 }
  ]
}
```

- **Script.** Segments run in order; `input` is the **whole** record for those ticks, keyed by action name: `held` and `axis` (-1..1), `point` (`[x, y]`) and values (`i32 u32 f32`, any number) apply on every tick of the segment; `pressed`/`released` only on its **first** tick (to press twice, use two segments: `{ "ticks": 1, "input": { "jump": true } }` twice); unlisted actions are off, `0.0`, and points `[-1, -1]` (no pointer). `{ "ticks": k, "random": seed }` is seeded random input. `"save": "a"` / `"restore": "a"` on a segment snapshot and restore the state (rollback).
- **Expectations**, checked after tick `at` (0 = after `reset`): `column` (every entity 0..n-1, or `"entities": 0` / `[1, 5]`, `"some": true`; `op` is `== != < <= > >= finite`; bools read 0/1, an enum column's `.tag` is the variant index), `resource` (`"Score.points"`, a single-value resource by its name), `scene`, `event` (records emitted during that tick), `ui` (`"texts"`: every label/number/button text in tree order; `"has"`, `"focused"` (null: none), `"disabled"`), `hash`, `hash_of`. `"mark": "m"` records the first tick a condition holds, `"after": "m", "at": k` checks k ticks later, `"never": true` fails on the first tick it holds, so write the **bad** state: `"some": true, "op": "<", "value": 0` is "no entity ever goes below 0"; without `some` it is only "not every entity at once" (and 0 entities is every entity). `"never": true` with `"op": "finite"` fails on every finite game at tick 0: check `finite` at a tick, or let `kiln critic` (non-finite) watch every tick. Full table: `grading/README.md`.
- **UI.** Drive focus with `ui-up/down/left/right/accept` (nothing is focused until the first focus key; focus keeps its index across scenes), or click: `"ui-point": [x, y]` and `"ui-click": true` in the same segment. A button's tick shows the old screen; the next tick shows the result. Find texts and coordinates with a first run: a failing `ui` check prints the actual value.
- **Results** are lines `{"scenario":"settings/opens-settings","status":"pass"}`; a failure carries `detail` (`tick`, `expected`, `actual`, or the K201/K204/K207 fault). A file that isn't valid JSON or isn't `{ script, expect }` is **K213 bad-scenario**; an unknown action, column, resource or export fails its expectations with a message listing the ones the program has.
- `examples/ui/menu.kiln` with `examples/ui/menu.settings.scenario.json` is a worked example. The edit hook and the guard don't cover `.json` files: don't weaken a scenario to make it pass.

## Driving a built game from TypeScript

Don't probe memory. `runtime/session.ts` is the host loop every tool uses:

```ts
import { compile } from "./src/compile"; import { program } from "./src/modules"; import { meta } from "./runtime/meta";
import { load } from "./src/host"; import { Session } from "./runtime/session";
const src = await Bun.file("game.kiln").text(), c = compile(src, { dir: "." });
const s = new Session(await load(c.bytes!), meta(program(src, "."), c), { entities: 8 }); // calls reset
s.step({ right: true, aim: [100, 50] });   // one tick with this whole record; s.column("Pos.x")(0), s.hash()
```

`kiln bindings` (`skill/host-tools.md`) gives typed access to the same record. If you must write it yourself, `kiln build` prints `input` (the record's address) and `inputs`: per `input` device, in declaration order, `{ base, actions: [{ name, kind, at, bit? }] }`. Each device's record is a u32 of `held` bits at `base`, a u32 of edge bits (`pressed` and `released` actions, one bit each in declaration order) at `base + 4`, then one f32 per `axis` and two (x, y) per `point` in declaration order. Write it before every tick, set an edge bit only on the press's tick, and write `[-1, -1]` for no pointer. A program with UI also reads the viewport, two f32 at `ui.viewport`. Exports take `(n, ...arg ports)`.

## Contracts: debug and release builds, K201, purity

- **Debug vs release.** `kiln test` builds with contracts on; `build`/`check` default to off (release: the predicates are type-checked but never called), `--contracts on` makes a debug build. Release and debug compute the same state.
- **K201 contract-failed** (runtime, debug builds): a false predicate traps. The host reads `{ "error": "K201 contract-failed", word, clause, contract, entity, tick }` (`src/contracts.ts` `fault()`); `entity` is the index inside `[ sys ] each`, -1 outside. After a trap the instance is broken: restore a snapshot.
- A contract-only system (`system cube-ok ( p:Pos ... -- ) requires ... ;` with an empty body) run by an `invariants` export checks every entity in a debug build; cubes and its swarm do this.

```kiln expect=K113
device Rng { unit ( -- f32 ) }
layer Host  Rng arg ;
: noisy ( x:f32 -- f32 ) +Rng
  requires [ drop Rng.unit 0.5 f< ]
  x Rng.unit f+ ;
```

## Props: an example, shrinking and replay

```kiln
const W 320.0
: in-field ( x:f32 -- bool )  x 0.0 f>=  x W f<  and ;
: wrap ( x:f32 m:f32 -- f32 )
  requires [ swap drop 0.0 f> ]        # sees the inputs: x m
  ensures  [ m 0.0 f>= ]               # names m: starts with an empty stack
  ensures  in-field                    # a named predicate word
  x m fmod  m f+  m fmod ;
: double ( x:i32 -- i32 )  x 2 i* ;

prop wrap-in-field   given x:f32 range -1000.0 1000.0  { x W } [ wrap ]  runs 300 ;   # no =>: the contracts are the check
prop double-is-sum   given x:i32 range -1000 1000  { x } [ double ]  =>  { x x i+ } ;
test wrap-right  { 321.0 W }  [ wrap ]  =>  { 1.0 } ;
```

- **Shrinking and replay.** A failure is shrunk (numbers toward 0, integers before fractions, `false` before `true`, earlier variants first) and printed with the seed of that case. Widening the example above to `prop wrap-any-width given x:f32 range -1000.0 1000.0  m:f32 range 1.0 400.0  { x m } [ wrap ] runs 300 ;` breaks `in-field` once `m > W`:

```json
{"prop":"wrap-any-width","status":"fail","runs":4,"seed":42,"case":3668340053,"error":"K201 contract-failed","word":"wrap","clause":"ensures","contract":"in-field","entity":null,"tick":0,"shrunk":{"x":-1,"m":321},"original":{"x":-20.31650161743164,"m":340.62823486328125},"shrinks":11,"replay":"kiln test wrap.kiln --prop wrap-any-width --seed 3668340053 --runs 1"}
```

Run the `replay` command (as `bun run src/cli.ts test ...`) to reproduce exactly that case after a fix. Without `--seed` each run picks a fresh random seed (printed), so a prop can find a new failure on a later run. A test that breaks a contract fails the same way: `{"test":"wrap-wide","status":"fail","error":"K201 contract-failed","word":"wrap","clause":"ensures","contract":"in-field",...}`.

```kiln expect=K100
: double ( x:i32 -- i32 )  x 2 i* ;
prop even  given x:i32 where [ 0 i> ]  { x } [ double ]  =>  { x x i+ } ;
```

## Mutation testing: `kiln mutate`

`bun run src/cli.ts mutate file.kiln [--max N]` makes one small change at a time (`f+`↔`f-`, `<`→`>=`/`<=`, literals `x`→`-x`/`x+1`, `true`↔`false`, swapped `if` branches, emptied `when`, inserted `swap`, dropped calls and `[ sys ] each`, other enum variants), reruns the test blocks, and prints each **survivor** with a hint, then diagnostics, then a summary. A mutant the checker rejects counts as `rejected` (the types caught it), not killed.

```json
{"survived":"arith","word":"dbl","at":{"line":1,"col":31},"original":"f*","mutant":"f/","hint":"a test whose expected value depends on this operation, with inputs where the two operations differ (avoid 0 and 1)"}
{"file":"v.kiln","error":"K112 vacuous-test","test":"dbl-vacuous","at":{"line":3,"col":6,"token":"dbl-vacuous"},"fix":"dbl-vacuous computes its expectation with dbl, the word it tests, so a bug in dbl changes both sides; it doesn't count toward K109. Write the expected values out as literals"}
{"file":"v.kiln","error":"K109 untested-system","word":"noop","at":{"line":2,"col":8,"token":"noop"},"survived":0,"fix":"no mutation operator applies inside noop, ..."}
{"file":"v.kiln","generated":3,"rejected":0,"killed":0,"survived":3,"score":0,"scoreWithTypes":0,"testKills":{"dbl-vacuous":0},"skipped":[]}
```

- **K109 untested-system** is evidence, not coverage: a system counts as tested only when some test **kills a mutant inside its body**. Calling it in a test isn't enough. A system with no applicable operator is reported too; the `fix` says which case it is: a body that only composes words or built-ins (`system move ( p:Pos v:Vel -- Pos ) +Time  p v Time.dt v2.scale v2.add`: test the words it calls, or leave it), or a contract-only system with an empty body (nothing to fix).
- **K112 vacuous-test**: an empty `=> { }`, or an expectation that calls the word under test. It earns no K109 credit.
- To kill a survivor, add a test whose expected value depends on that exact token: boundary inputs for comparisons (`x` exactly at the wall), inputs other than 0 and 1 for arithmetic, both branches of every `if`. Mutants in `tick` (a `World` word) and `ui` words can't be killed from test blocks: add a scenario file (above). With one, `kiln mutate` runs the scenarios for every mutant the test blocks miss (they count as `scenario:<name>` in `testKills` and give K109 credit) and mutates `ui` words too; without one, `ui` words are skipped and the hint says so.
- Mutants run in the same build as `kiln test` (the program's `MAX-ENTITIES`). With extern ports (`Physics`, `skill/physics.md`): a test that reaches a port unmutated (K210) is skipped, and a mutant that makes a test reach one is unknown for that test, not a kill; `skipped` lists both, and the scenario files (Box3D linked) decide those mutants.

## Grading and the guard: `kiln grade`, `kiln guard`

You can always make a file green by weakening its tests. Don't; two tools check for it:

- **`kiln guard old.kiln new.kiln`** (or `guard --base <git-ref> file.kiln`) refuses, with exit 1 and JSON `reasons`, an edit that deletes or changes an existing `test`/`prop` (inputs, quotation or expectation), adds a `_` wildcard, lowers `runs`, removes or changes a `requires`/`ensures` clause, or changes a `const` whose name contains `HASH`. New tests, props and contracts are always allowed. `scripts/guard-hook.ts` is a PreToolUse hook that runs it on every Edit/Write of a `.kiln` file. **If the guard refuses your edit, fix the code instead, or add a new test.** Only the user can approve a spec change (`--allow "<reason>"` or `KILN_GUARD_ALLOW`).
- **`kiln grade file.kiln --suite grading/<game>`** copies the file alone into a temp dir and scores it on a held-out suite you don't see (`*.tests.kiln` compiled with the game, scripted-input scenarios), its own tests and scenario files, and the critic (non-finite values, frozen state, nondeterminism). One deterministic JSON scorecard; exit 1 on `"verdict":"fail"`. Held-out tests call your words, systems and constants by name, so renaming them fails the suite. Don't read `grading/`.

## Debugging with `kiln run --trace`

When a test fails and you can't see why, trace it. Each line is one call of a word you wrote (`:` words, systems, pairs, handler ports, generic instances like `sq<i32>`), in call order, with `depth`, its inputs `in` and outputs `out` (a `v2` is `[x, y]`, a record its slots, `World` is `"World"`), or `"failed": true` when it raised. Inline words and quotations don't appear (they are inlined into their caller); built-ins aren't traced. `{"call": ...}` lines separate export calls; a trap ends the trace with `"trap"`.

```json
{"call":"test:ss"}
{"depth":0,"word":"sq-sum<i32>","in":[3,4],"out":[25]}
{"depth":1,"word":"sq<i32>","in":[3],"out":[9]}
{"depth":1,"word":"sq<i32>","in":[4],"out":[16]}
{"ok":true,"lines":4,"truncated":false}
```
