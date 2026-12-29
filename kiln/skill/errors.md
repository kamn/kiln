# Error codes and the stack rules

Every code the compiler reports, with its typical cause and fix. Every error is one JSON line: read `error`, `at.line`/`at.token`, `stack` (types at that token, bottom to top) and `fix`.

| Code | Name | Typical cause | Fix |
|---|---|---|---|
| K004 | not-formatted | `kiln fmt --check` only: the file isn't in the canonical layout (`at.line`, `found`, `expected`) | run `kiln fmt file.kiln` |
| K100 | syntax | parse error; `[x]` without spaces; a stored quotation given to `if`/`when`/`each`/`catch`; an inline word that recurses; code after `fail`; duplicate word/layer/arm; a word named after a built-in word (`swap`, `i+`, `fsqrt`, `v2.len`, `true`, `empty-world`; at the definition); `with` in a test; an exported `draw` that needs an event; defining `tick` with scenes; a contract clause that uses input/output names but first drops only some of its stack copies (`remove the N leading drop/:>`); a named output with an input's name | follow `fix`; separate brackets; use `if/when/unless/each/catch/provide` |
| K101 | stack-mismatch | body leaves wrong types; wrong input types to a word; branches/arms disagree; system over a non-component; export not `( World -- World )`; `1` where f32 is needed; a u32 given to a signed word (`i< i> i<= i>= i/ imod i>f`); a query system in `each`, a wrong system shape for a query or reader, an `emits` record with the wrong number of values | read `stack` vs `expected`/`found`; add `.0`; convert with `i>f`/`f>i`; drop extras |
| K102 | missing-need | port call without `+Device` (also `Event.emit`/`each-event` without `+Event`, a query without `+World`, a call of an inferred private word: `via` shows the chain, `missing` every need); layer has no handler for a needed device (export/test) | add `+Device` (or all of `missing`), add `Device handler` to the layer, `export w with Layer`, or wrap in `[ ... ] Layer provide` |
| K103 | unhandled-fail | callee can fail and you neither declare `!E` nor catch | add `!E`, or `[ ... ] E [ handler ] catch` |
| K104 | unused-effect | declared `+D`/`!E` never happens (also after `provide` removed it); an effects group `+G` none of whose members is used | remove it from the signature |
| K105 | deep-shuffle | `rot over pick nip tuck roll 2dup ...` used where no word of yours has that name (they are free as word names) | name the inputs or bind with `:>` |
| K108 | non-exhaustive-match | `match` misses variants (`missing` lists them) | add `Variant [ ... ]` arms |
| K109 | untested-system | (`kiln mutate` only) no test kills a mutant inside the system | add a test whose expected value depends on the system's arithmetic and branches; for a composition-only or contract-only system, read `fix` |
| K110 | unknown-word | unknown word, type, device, port, handler, layer, variant, `where` component; `_` in a test; `button` without ui input actions; `label` without a font | check spelling; declare it before use |
| K111 | escape-hatch | **warning** (`"severity":"warning"`, build succeeds): `T@`/`T!` used | prefer `pairs`, `Cmd` spawn/despawn or `where` |
| K112 | vacuous-test | (`kiln mutate` only) empty expectation, or the expectation calls the word under test | write the expected values as literals |
| K113 | impure-contract | a `requires`/`ensures` predicate uses a device, writes a resource, or can fail | make the predicate a pure function of the stack and named inputs |
| K114 | bad-data | a `data` table's file or literal doesn't fit the row type: wrong value type, missing/extra field, bad CSV header, unknown layer, JSON syntax (`data: { file, line }`) | fix the data at that line, or the row record |
| K120 | unresolved-import | `use` names a missing file or std module, or isn't `"path.kiln"` / `std.name` | fix the path (relative to the importing file) or pick a listed std module |
| K121 | import-cycle | files import each other in a loop (`cycle` lists them) | move what both need into a third module |
| K122 | name-clash | duplicate visible name or conflicting import alias (`first`, `second`) | give a module a distinct alias such as `use std.math as Math` or make a helper private |
| K123 | private-name | a `private` word/record/enum/const used from another file | use the module's public words, or remove `private` there |
| K124 | bad-asset | a glTF asset whose clips or joints the program names is missing, not a `.glb`, has no skin or two, more than 64 joints, a CUBICSPLINE clip, or two names that lowercase the same; a `tileset` asset whose map/tileset file is missing or unusable (`file` names it) | fix the path; re-export the model (one skin, LINEAR/STEP keys); embed the tileset or save it as .tsj |
| K125 | type-constraint | a generic word's type variable can't be bound: an input outside its kind (`bool` for `N:num`, f32 for `N:int`), or two inputs of one variable with different types (`variable kind bound found`) | convert the inputs (`i>f`, `0.0` for `0`) so every `N` input has one type of the kind |
| K201 | contract-failed | runtime, debug builds and tests: a `requires`/`ensures` was false (`word clause contract entity tick`) | fix the code, or the caller (requires) / the generator `range` (props) |
| K203 | snapshot-mismatch | host `restore` of a snapshot from another layout (runtime, `src/host.ts`), or `Session.replay` of a recording whose input actions differ | rebuild/restore with the same program layout |
| K204 | out-of-range | runtime, every build: `at`/`set`/`swap-remove` with an index outside `0..len-1` (`word op index len at`) | check `len` first, or use `find`/`index-of` (they give -1) |
| K205 | ui-overflow | `kiln check --ui`: a box's text, or a child box, is wider or taller than the box at a sample viewport (usually `fill` on a small screen) | shorten the text, use a smaller font, drop `fill`/`size` on the container |
| K206 | ui-offscreen | `kiln check --ui`: a box ends up outside the viewport | anchor it with `place`, lower the margin, make the UI smaller |
| K207 | loop-bound | runtime, every build: a `while max N` condition was still true after the body ran N times (`word max at`) | fix the loop's exit, or raise N to the real worst case |
| K208 | parent-chain | runtime, `follow-parents`: a Parent chain deeper than 16 links, which includes every cycle (`entity`: where the walk started) | fix the links; a child must never be its own ancestor |
| K210 | extern-in-test | runtime, tests: a test reached an `extern handler` port (tests run without the extern module) | test the words around the port, or play the game in a scenario file (`skill/testing.md`: Box3D is linked there) |
| K211 | extern-link | host `load`: an extern port other than Box3D's `Physics` ports (or a port name Box3D lacks), a missing `Pos`/`Rot`/`Body` column, or a Kiln layout that reaches Box3D's memory (16 MB) | extern-handle only `Physics`; declare the columns; lower `MAX-ENTITIES` |
| K212 | extern-snapshot | host `snapshot` while Box3D is inside a port call | snapshot between export calls |
| K213 | bad-scenario | `kiln test`: a scenario file (`game.<name>.scenario.json`) isn't valid JSON or isn't `{ "script": [...], "expect": [...] }` | fix the file; the format is in `skill/testing.md` |
| K214 | invariant-failed | `kiln prove` (and every scenario, after every tick): an `invariant` is false in a state reachable from `reset`; the finding carries a shortest input script as a scenario | replay the scenario (`--save` writes it next to the game), find the tick that breaks it, fix the code; never weaken the invariant (the guard refuses it) |
| K215 | soft-lock | `kiln prove` warning: a reachable state from which no input of the explored alphabet changes the state (`certain`: it loops), or not for `lookahead` steps | add a way out (restart, a button that stays enabled); if it is a timer, ignore it |
| K216 | contract-refuted | `kiln prove`: inputs (found by Z3, then replayed) that make a word break its `ensures`, call a word outside its `requires`, or index an array outside `0..len-1`; the finding carries a one-case `prop` | fix the word (or the contract), then paste the `prop` into the file so it stays fixed |
| K217 | not-inductive | `kiln prove`: an invariant that some tick can break from a state where it holds (`cti`); `reachable: true` with a scenario when the game gets there | reachable: fix the code; else strengthen the invariant (or add another) so it rules the `cti` out |
| K218 | not-exercised | `kiln test` / `kiln_test` **warning** (never a failure), the line before the summary: what no scenario file played: `scenarios: 0`, `actions_never_pressed`, `exports_never_run` (`reset`/`tick`), `invariants_never_checked`, `events_never_emitted`, `buttons_never_accepted` | run the `kiln play` command in `fix`, read the timeline, add `--emit-scenario` and keep the file after editing its expectations to the spec (`skill/testing.md`) |
| K220 | refinement-refuted | `kiln prove`: a value of a refined type (`refine Slot i32 [ ... ]`) that is not in it: a word's output, or an argument passed where one is expected; with inputs and a one-case `prop` | guard it, or add `requires` to the word so its callers prove it; never widen the refinement (the guard refuses it) |
| K221 | assertion-refuted | `kiln prove`: an `[ ... ] assert`, a `calc` step (named: `calc step 2 of 3`), a lemma's `ensures`, or a lemma's `requires` at a call, is false for these inputs; or an `int>i32` whose value may not fit, an `int/`/`intmod` whose divisor may be 0 | fix the code, or give the proof more steps: an assert of an intermediate fact, a case split, a lemma call |
| K222 | loop-invariant-refuted | `kiln prove`: a loop's `[ ... ] invariant` is false when the loop starts, or one iteration from a state where it holds breaks it | fix it, or strengthen it with what the loop keeps true about every value it changes (skill/proofs.md, loops) |
| K223 | no-termination | `kiln prove`: a `decreases` measure that is negative, or not smaller at a recursive call / after an iteration | a measure (an i32 of the inputs or the loop's values) that is >= 0 and drops each time |
| K224 | not-proved | A proof obligation remains unknown. Strict mode also reports skipped words and unknown induction steps. | Read `why`. Check the name, supply a stronger precondition, add a lemma or split the proof. |
| K225 | assume-used | The proof trusts `[ ... ] assume` or `admit`. This warns by default and fails `--strict`. | Prove the fact with an assertion or lemma and remove the assumption. |
| K226 | ghost-in-code | compile: a `ghost` word or a `lemma` called from code that runs; `int` (a literal like `3n`, `int+`, `i32>int`, an int-typed word) in code that runs, a test, a prop, a world invariant, or a resource/component/record field | call it inside `[ ... ] assert` or `[ ... ] ghost` (proof code, erased), or from a contract or another ghost word; for int: compute with i32 and say what it means with `i32>int` in a contract or assert (skill/proofs.md, int) |
| K227 | incomplete-proof | Strict mode found a conditional result, missing proof coverage or unfinished exploration. | Follow `why` and `dependencies`. Resolve the missing checks or increase the exploration budget named in `limit`. |

K120 unresolved-import, K121 import-cycle, K122 name-clash, K123 private-name: modules, `skill/modules-std.md`. K000 internal is a compiler bug: report it. Not implemented: K107 (impure sim), K202. There is no body-length limit (the old rule K003, 16 tokens per body, was dropped): split a word when it gets hard to read, not at a token count.

```kiln expect=K110
: g ( -- f32 )  2.0 3.0 fpow ;
```

## Examples of the effect errors

A resource read without `+Score`, a call of a word that can fail without `!Neg` or a catch, a port call without `+Time`, a declared `+Time` that is never used:

```kiln expect=K102
resource Score { points:i32 }
: peek ( -- i32 )  Score.points ;
```

```kiln expect=K103
error Neg
: checked ( x:f32 -- f32 ) !Neg  x 0.0 f<  [ Neg fail ]  [ x ]  if ;
: unsafe ( f32 -- f32 )  checked ;
```

```kiln expect=K102
device Time { dt ( -- f32 ) }
layer Host  Time arg ;
: fall ( y:f32 -- f32 )  y Time.dt f- ;
```

```kiln expect=K104
device Time { dt ( -- f32 ) }
layer Host  Time arg ;
: still ( y:f32 -- f32 ) +Time  y ;
```

## The stack rules K001–K007 (as implemented)

| Rule | Text | Enforced today |
|---|---|---|
| K001 | Every word declares its stack effect, needs and fails; only a `private :` word that writes no effects has them inferred (`skill/effects-handlers.md`) | **Yes**: K101 stack-mismatch, K102 missing-need, K103 unhandled-fail, K104 unused-effect |
| K002 | Only `dup drop swap`; deeper shuffles use a name | **Yes**: K105 for `rot -rot over pick nip tuck roll 2dup 2drop 2swap 2over` (unless you define a word with that name); K100 for a word named after a built-in such as `dup drop swap` |
| K004 | One spelling; formatter output only | **`kiln fmt`**: `kiln fmt f.kiln` rewrites the file in the canonical layout, `kiln fmt f.kiln --check` reports K004 not-formatted (exit 1). Whitespace only, so the code is unchanged; `check`/`test` don't require it |
| K005 | No wall clock, network or files in the sim | By construction: devices only reach the host through `arg` export parameters, the input record and the draw list. K107 not implemented |
| K006 | f32 only, deterministic floats | f32 only; input ports turn NaN into 0 and clamp axes to -1..1. No NaN canonicalization elsewhere |
| K007 | Every system has a test | By `kiln mutate`, not `check`: K109 untested-system when no test kills a mutant inside the system (`skill/testing.md`) |

```kiln expect=K105
: aim ( a:f32 b:f32 -- f32 )  a b over f- ;
```

Fix: name the values: `: aim ( a:f32 b:f32 -- f32 )  b a f- ;`.
