---
name: kiln
description: Write, fix, test and debug Kiln (.kiln) code, the typed stack language that compiles to WebAssembly in kiln/. Use whenever you edit a .kiln file, read a K1xx/K2xx error, or run kiln mutate/grade/guard or the kiln_* MCP tools. Core reference here; deep topics in skill/*.md (indexed below).
---

# Kiln skill

Kiln is a typed stack language for deterministic game simulation. You write it; the compiler checks every word's stack effect, needs (`+Device`) and fails (`!Error`) and emits wasm. These files describe **only what `kiln/src` compiles today**; what it doesn't is listed under "Not implemented yet" at the end of this file. `docs/kiln-guide.html` explains the design and the roadmap. Every ` ```kiln ` block in this file and in `skill/` is compiled (and its tests run) by `test/skill.test.ts`; blocks marked `expect=Kxxx` must fail with that code.

**How to read this.** This file is the core: the loop, the syntax, words, types, combinators, records and enums, components and systems, the entity world, resources, devices, input, handlers and layers, errors, drawing, scenes, tests and contracts, the common error codes, the common mistakes. It is enough for a small game. The files in `skill/` go deeper, one topic each, with their own compiled examples; open one when your task touches its topic.

## Reference files (`skill/`)

| File | Read it when |
|---|---|
| [`skill/errors.md`](skill/errors.md) | an error code isn't in the short table below, or you want the full K001–K007 rules |
| [`skill/quotations-generics.md`](skill/quotations-generics.md) | storing or passing quotations (`call dip keep bi tri bi* bi@ v2.bi`, `q:[ i32 -- i32 ]` inputs), loop examples, generic words over number types (`N:num`) or array capacities (`T[*]`) |
| [`skill/world.md`](skill/world.md) | skipping entities whose despawn is queued (`where alive`, `despawning?`), spawn ports that return an `Entity`, parent/child entities (`Parent`, `follow-parents`), `near` on a wrapped field, the pairs grid, `T@`/`T!` |
| [`skill/events-queries.md`](skill/events-queries.md) | systems that talk through events (`event`, `.emit`, `each-event`, `emits` in tests), folds over entities (`count sum min max any all first nearest`) |
| [`skill/effects-handlers.md`](skill/effects-handlers.md) | signatures get long (inferred effects of `private :` helpers, `effects` groups), a layer mixes built-in and Kiln handlers, an error carries data (`error E { f:i32 }`, `NoEntity.id`, `!PoolFull`) |
| [`skill/arrays-data.md`](skill/arrays-data.md) | fixed-capacity arrays `T[N]` (inventories, grids, queues), constant data tables `T[]` from literals, JSON, CSV, Tiled or glTF, `Str` strings, megabytes of scratch data (`buffers`: decoded images, pixel output) |
| [`skill/modules-std.md`](skill/modules-std.md) | more than one file (`use`), or the std library: `std.math std.tween std.random std.grid std.text std.sort std.array std.geom std.noise` (std.tiles is in `tiles.md`) |
| [`skill/text.md`](skill/text.md) | building or formatting text at runtime (`concat`, `fmt-int`, `fmt-fixed`, std.text) |
| [`skill/ui.md`](skill/ui.md) | menus and HUDs: `ui` words, containers, buttons, bars, themes, focus, `kiln check --ui` |
| [`skill/audio.md`](skill/audio.md) | sounds: one-shots, voices, music, `emits Audio` |
| [`skill/assets-animation.md`](skill/assets-animation.md) | meshes, sprites, `interpolated` components, several draw-list ports, skinned glTF clips and `bone-pos` |
| [`skill/tiles.md`](skill/tiles.md) | 2D tile maps: tilesets, drawing layers, tile collision with `std.tiles` |
| [`skill/physics.md`](skill/physics.md) | 2D rigid bodies and raycasts in Kiln, 3D bodies, rays, joints and a character mover via Box3D |
| [`skill/render-fx.md`](skill/render-fx.md) | particles (`fx-list`), point and spot lights, shadows, post-processing |
| [`skill/testing.md`](skill/testing.md) | playing the game headless and reading what changed (`kiln play`, `--emit-scenario`, `kiln critic`, K218), playing the whole game in a test (scenario files: reset, ticks, scripted input, UI, physics), driving a built game from TypeScript, contract builds and K201, a failing prop (shrinking, replay), `kiln mutate` (K109, K112), `kiln guard`/`kiln grade`, `kiln run --trace` |
| [`skill/proofs.md`](skill/proofs.md) | machine-checked facts with `kiln prove` (a tutorial): refinement types, `assert`, loop invariants and measures, lemmas by induction, ghost words, quantifiers, f32 bounds, unbounded `int` specs, lemma patterns, `calc`, world invariants over every reachable state (explore, induction), counterexamples as props and scenarios, what is trusted, K214-K217, K220-K226 |
| [`skill/web-client.md`](skill/web-client.md) | linked web clients, browser input, storage, audio, native controls, typed styles and standalone pages |
| [`skill/shaders.md`](skill/shaders.md) | Kiln vertex and fragment shaders, shared GPU libraries, material bindings and WebGL 2 output |
| [`skill/host-tools.md`](skill/host-tools.md) | TypeScript around a program (bindings, `Kiln.game`, projects), the MCP tools (`kiln_play`, inspect, snapshots, hot reload, debugger), `kiln fmt` layout rules |

## The loop

Run from `kiln/`. Every output line is one JSON object.

```sh
bun run src/cli.ts check file.kiln              # type-check; exit 1 + error lines on failure; K111 warnings don't fail
bun run src/cli.ts test  file.kiln              # check, run the test blocks, then the props (random seed, printed)
bun run src/cli.ts test  file.kiln --prop name --seed S --runs 1   # replay one prop case
bun run src/cli.ts build file.kiln -o out.wasm  # emit wasm + memory layout (release: contracts not checked)
bun run src/cli.ts build file.kiln -o out.wasm --contracts on      # debug build: requires/ensures trap with K201
bun run src/cli.ts play  file.kiln --press fire@10 --hold left@1-30   # play it: one line per tick of what changed (skill/testing.md)
bun run src/cli.ts play  file.kiln --press fire@10 --emit-scenario file.play.scenario.json   # keep that run as a scenario
bun run src/cli.ts critic file.kiln             # random input: NaN/Inf, frozen state, nondeterminism, soft-locks; replay lines
bun run src/cli.ts mutate file.kiln             # mutation testing: surviving mutants, K109, K112 (skill/testing.md)
bun run src/cli.ts guard --base main file.kiln  # did my edit weaken a test, contract or golden hash? (skill/testing.md)
bun run src/cli.ts prove file.kiln              # invariants over every reachable state, contracts with Z3, induction (skill/proofs.md)
bun run src/cli.ts fmt file.kiln [--check]      # canonical layout (whitespace only); --check: K004 if it isn't
bun run src/cli.ts run file.kiln --trace --test name               # every word call of one test: inputs and outputs
bun run src/cli.ts run file.kiln --trace --export reset,tick --n 4 # the same for export calls (--args 0.016, --max lines)
bun run src/cli.ts lsp                          # language server over stdio: diagnostics only, the same check as kiln check
bun test                                        # whole compiler suite
```

In this repo a Claude Code hook runs `check` then `test` after every Edit/Write of a `.kiln` file inside the project (files outside `$CLAUDE_PROJECT_DIR` are skipped). When it fails you get the JSON lines on stderr: read `error`, `at.line`/`at.token`, `stack` (types at that token, bottom to top) and `fix`, then apply the fix.

```json
{"file":"bad.kiln","error":"K102 missing-need","word":"fall","at":{"line":3,"col":28,"token":"Time.dt"},"stack":["f32"],"declared":{"needs":[],"fails":[]},"actual":{"needs":["Time"],"fails":[]},"fix":"add +Time to the signature of fall"}
```

## Syntax essentials

- Tokens are separated by whitespace. **Brackets are tokens**: write `[ x ]`, `{ 1 2 }`, `( a -- b )`, `x ;`. `[x]` is one unknown word.
- `#` starts a comment to end of line. No infix, no precedence: `a b f+` is a+b, `a b f-` is a-b.
- Literals: `42` `-7` (i32), `1.5` `-0.25` (f32; **the dot is required**, `1` is i32), `1/60` (folded to f32), `42u` `0x9c1e44a0` (u32; hex is always u32), `true false` (bool). No exponent form: write `3000000000.0`, not `3.0e9`. A string `"Start"` is a `Text` in any word (`skill/text.md`); in a `data` block it is a `Str` (`skill/arrays-data.md`).
- Names: words kebab-case (`spawn-rock`, `alive?`), types/devices/layers/variants PascalCase.
- Top-level items: `shader const component device error : private system pairs layer input export test prop use record enum handler ui font theme scene resource asset data effects invariant`. A module can supply plain names with `use std.math` or qualified names with `use std.math as Math` and `Math.lerp` (`skill/modules-std.md`).
- `const NAME literal` defines a number/bool constant. `const MAX-ENTITIES 4096` sets entries per column (default 262144; see Components and systems). **For a small game, set it** to a little more than the `n` the host passes (`const MAX-ENTITIES 16` for 4 entities): the default reserves memory for 262,144 entities.
- Field read `p.x` (= `p .x`), chained `s.at.x`; field write `>>x ( T v -- T )` returns a new value. `.x` alone reads the value on top of the stack and consumes it; to read two fields of an unnamed value (a call's result), bind it first: `a b v2.add :> s  s.x s.y` (Records, enums and match).
- Constructors are the type name and take the flattened fields: `1.0 2.0 v2`, `3 1.5 Hit`, `0.0 1.0 0.0 Pos` (a v3 component takes three f32, not a v3).

## Words and signatures

```
: name ( inputs -- outputs ) +Need1 +Need2 !Fail1  body ;
```

- `name:Type` inputs are popped and bound; each use of the name pushes a copy. Unnamed inputs stay on the stack.
- `:> name` binds the top of the stack mid-body.
- Prefer names over shuffles. `dup drop swap` are the only shuffles.
- **Reserved names:** a word, system or pairs can't take the name of a built-in word (`dup drop swap`, `true false`, the operators like `i+ i= fsqrt fclamp fsin v2.len v2.add v3.scale`, `empty-world despawning? follow-parents`): K100 at the definition. The banned shuffles `pick over roll rot nip tuck ...` are not words, so `: pick ( deck:i32 -- i32 )` is fine.
- `private :` (also `private record`, `private enum`, `private const`) hides the item from other files (`skill/modules-std.md`).
- The body must leave exactly the declared outputs (K101). Declared needs/fails must be used (K104); used ones must be declared (K102/K103).
- **Private helpers may leave effects out:** a `private :` word that writes no `+Need` and no `!Fail` gets exactly the effects its body uses (inferred). Everything else declares its effects and is checked. Details and the K102 `via`/`missing` fields: `skill/effects-handlers.md`.
- **Effects groups** shorten long lists: `effects Sim +Time +Snd !Oops ;`, then `+Sim` in a signature (not on exports): `skill/effects-handlers.md`.

```kiln
const G 30.0

: double ( f32 -- f32 )  2.0 f* ;                    # unnamed input stays on the stack
: square ( x:f32 -- f32 )  x x f* ;                  # named input, used twice
: hyp ( a:f32 b:f32 -- f32 )  a square  b square  f+ :> s  s fsqrt ;
: lerp ( a:f32 b:f32 t:f32 -- f32 )  b a f-  t f*  a f+ ;
: drop-g ( vy:f32 dt:f32 -- f32 )  vy  G dt f*  f- ;
: both ( -- i32 i32 )  1 dup ;
: flip ( a:i32 b:i32 -- i32 i32 )  a b swap ;

test double-it  { 1.5 }          [ double ]  =>  { 3.0 } ;
test hyp-345    { 3.0 4.0 }      [ hyp ]     =>  { 5.0 } ;
test lerp-half  { 0.0 10.0 0.5 } [ lerp ]    =>  { 5.0 } ;
test flip-it    { 1 2 }          [ flip ]    =>  { 2 1 } ;
```

```kiln expect=K100
: fsqrt ( a:i32 -- i32 )  a ;    # K100 here, at the definition: "fsqrt is a built-in word ...; rename it"
```

### Built-in words

| Words | Signature |
|---|---|
| `f+ f- f* f/ fmin fmax fcopysign` | `( f32 f32 -- f32 )` |
| `fabs fneg fsqrt ffloor` | `( f32 -- f32 )` |
| `fclamp` | `( x lo hi -- f32 )` = min(max(x, lo), hi) |
| `f= f< f> f<= f>=` | `( f32 f32 -- bool )` |
| `i+ i- i* i/ imod` | `( i32 i32 -- i32 )` `i+ i- i*` also take u32. `i/ imod` are signed and refuse u32 (K101): use `n/`, and `a  a b n/ b n*  n-` for the remainder |
| `i= i< i> i<= i>=` | `( i32 i32 -- bool )`, signed: a u32 is K101 except in `i=`, use `n< n> n<= n>=`; `i=` also takes two values of one enum (`s Alive i=`): equal tag and payload |
| `and or` / `not` | `( bool bool -- bool )` / `( bool -- bool )` (bool only, not bitwise). **No short-circuit**: both operands are computed before `and`/`or` runs; guard a trap (`i/` by 0) with `if` |
| `i>f` `f>i` | `( i32 -- f32 )` `( f32 -- i32 )`. A u32 needs `u>f` (K101). `f>i` truncates toward zero and **saturates, never traps** (wasm `i32.trunc_sat_f32_s`): NaN → 0, ≥ 2^31 → 2147483647, ≤ -2^31 → -2147483648 |
| `u32` `u>f` `u32>unit` | `( i32 -- u32 )` `( u32 -- f32 )` `( u32 -- f32 )` top 24 bits / 2^24 in [0,1) |
| `xor` / `shl shr` | `( u32 u32 -- u32 )` / `( u32 i32 -- u32 )` (shr is logical) |
| `v2.scale v3.scale` | `( V f32 -- V )` |
| `fsin fcos` / `fatan2` / `fmod` | `( f32 -- f32 )` / `( y x -- f32 )` / `( x m -- f32 )` (sign of x, like JS `%`) |
| `v2.add v2.sub` (and `v3.*`) | `( V V -- V )`, keeps the first input's type |
| `v2.len` / `v2.dist` (and `v3.*`) | `( V -- f32 )` / `( V V -- f32 )` |
| `dup drop swap` | `( a -- a a )` `( a -- )` `( a b -- b a )` |
| `entity-count` | `( -- i32 )` the `n` passed to the export. **Only in a program that declares a `font`** (it belongs to the UI words, `skill/ui.md`); K110 otherwise |
| `n Entity` | `( i32 -- Entity )`; an Entity is accepted wherever an i32 is: `e 2 i=`, `e i>f` |
| `empty-world` | `( -- World )` clears every entity now (lifecycle programs only; see Entity lifecycle) |
| `T@` `T!` | `( e:Entity -- T )` `( v:T e:Entity -- )` +World !NoEntity. Either accepts an `EntityRef` too. |
| `entity-ref` / `resolve-ref` | `( Entity -- EntityRef )` / `( EntityRef -- Entity )` +World !NoEntity. Keep a target across despawns using [checked references](skill/world.md#checked-entity-references). |
| `no-ref` / `ref-alive?` | `( -- EntityRef )` / `( EntityRef -- bool )`. Only `ref-alive?` needs `+World`. |
| `len cap at set push pop clear swap-remove index-of sum` | arrays `T[N]` and data tables `T[]` (`skill/arrays-data.md`) |
| `each-in find count` | `arr [ q ] each-in` and friends (`skill/arrays-data.md`) |
| `concat text-push text-slice text-at text-len fmt-int fmt-fixed` | runtime text: `( Text Text -- Text )` ... (`skill/text.md`) |

Arithmetic keeps the type of its **first** input (`Pos 2.0 v3.scale` is a `Pos`; `p.x 1.0 f+` is f32). **Component aliases convert one way only:** a component (`component Pos v2`, `component Mode State`) is accepted wherever its underlying type is, but a plain `v2`/enum/scalar is **not** a component. Convert with the component's constructor: `Active Mode` or `5 Hp` (enum and scalar aliases take the value), `v.x v.y Pos` (v2/v3 and record aliases take the flattened fields). A word declared `( -- Mode )` whose body leaves the enum `Active` is K101; write `Active Mode`. The math words are built from exactly specified f64 operations, so they give the same bits on every host (sin/cos accurate for |x| ≤ 1e5). There is no `fpow ftan fexp flog v2.dot`.

```kiln
: add2 ( a:v2 b:v2 -- v2 )  a.x b.x f+  a.y b.y f+  v2 ;
: rand-bits ( x:u32 -- u32 )  x  x 13 shl xor ;
: half ( i:i32 -- f32 )  i i>f 2.0 f/ ;
: heading ( a:f32 -- v2 )  a fcos  a fsin  v2 ;
: wrap ( x:f32 m:f32 -- f32 )  x m fmod  m f+  m fmod ;     # into [0, m)
test add2-it     { 1.0 2.0 v2  3.0 4.0 v2 }  [ add2 ]  =>  { 4.0 6.0 v2 } ;
test add-builtin { 1.0 2.0 v2  3.0 4.0 v2 }  [ v2.add ]  =>  { 4.0 6.0 v2 } ;
test half-3      { 3 }  [ half ]  =>  { 1.5 } ;
test to-u32      { 5 u32 1 shl }  [ ]  =>  { 10u } ;
test heading-0   { 0.0 }  [ heading ]  =>  { 1.0 0.0 v2 } ;
test wrap-left   { -2.0 320.0 }  [ wrap ]  =>  { 318.0 } ;
test atan2-up    { 1.0 0.0 }  [ fatan2 ]  =>  { 1.5707964 } ;
test len-345     { 3.0 4.0 v2 }  [ v2.len ]  =>  { 5.0 } ;
test dist-345    { 4.0 6.0 v2  1.0 2.0 v2 }  [ v2.dist ]  =>  { 5.0 } ;
```

Conversions and guards: `f>i` already maps NaN and huge values to something finite; clamp first when you need a valid range (a tile index, a slot). `and` evaluates both sides, so a guarded division needs `if`.

```kiln
: to-int     ( x:f32 -- i32 )  x f>i ;
: tile-of    ( x:f32 -- i32 )  x 0.0 959.0 fclamp 240.0 f/ f>i ;       # NaN -> 0, then 0..3
: per        ( a:i32 b:i32 -- i32 )  b 0 i=  [ 0 ]  [ a b i/ ]  if ;    # not: b 0 i> a b i/ ... and (i/ by 0 traps)
: slot-two?  ( e:Entity -- bool )  e 2 i= ;                             # Entity compares as an i32
test sat-big    { 3000000000.0 }  [ to-int ]  =>  { 2147483647 } ;
test sat-nan    { 0.0 0.0 f/ }    [ to-int ]  =>  { 0 } ;
test trunc-neg  { -2.7 }          [ to-int ]  =>  { -2 } ;
test tile-nan   { 0.0 0.0 f/ }    [ tile-of ]  =>  { 0 } ;
test tile-far   { 5000.0 }        [ tile-of ]  =>  { 3 } ;
test per-zero   { 7 0 }           [ per ]  =>  { 0 } ;
test slot-2     { 2 Entity }      [ slot-two? ]  =>  { true } ;
```

```kiln
enum State { Active | Down { timer:i32 } }
component Mode State                     # enum component: column Mode.tag (+ payload)
component Hp   i32
component Pos  v2
: wake  ( -- Mode )      Active Mode ;            # State -> Mode: the constructor takes the value
: full  ( -- Hp )        5 Hp ;
: to-pos ( v:v2 -- Pos ) v.x v.y Pos ;            # v2 -> Pos: the constructor takes the fields
: hurt? ( m:Mode -- bool )  m { Active [ false ] Down [ drop true ] } match ;   # Mode -> State: automatic
test wake-up  { }  [ wake hurt? ]  =>  { false } ;
test to-pos-it { 1.0 2.0 v2 }  [ to-pos ]  =>  { 1.0 2.0 Pos } ;
```

```kiln expect=K101
enum State { Active | Down { timer:i32 } }
component Mode State
: wake ( -- Mode )  Active ;               # leaves a State, not a Mode: write Active Mode
```

Generic words (`: clamp ( x:N lo:N hi:N -- N ) N:num ...`, `n+ nmin nabs n<`) and arrays of any capacity (`xs:T[*]`): `skill/quotations-generics.md`.

The stack rules, in short: every word declares its stack effect, needs and fails (K101–K104); only `dup drop swap` shuffle (K105); `kiln fmt` gives the one layout (K004); no wall clock, network or files in the sim (devices reach the host only through exports, input and the draw list); f32 only; every system has a test (`kiln mutate`, K109). The table with what is enforced how: `skill/errors.md`.

## Combinators and quotations

Quotations `[ ... ]` written directly before `if when unless each each-pair each-event catch provide` (and as `requires`/`ensures` clauses) are that combinator's arguments and are inlined. Anywhere else a quotation is a **compile-time value** (`skill/quotations-generics.md`). A quotation may consume values from below it.

| Form | Effect |
|---|---|
| `cond [ a ] [ b ] if` | both branches must leave the same types |
| `cond [ a ] when` / `cond [ a ] unless` | quotation must leave the stack types as it found them |
| `[ sys ] each` | `( World -- World )`, exactly one system name inside |
| `[ p ] each-pair` | `( World -- World )`, exactly one `pairs` name inside (see pairs and each-pair) |
| `[ reader ] each-event` | `( World -- World )`, one word `( h:Event -- )`; last tick's events (`skill/events-queries.md`) |
| `[ s ] count` (`sum min max any all first`, `p [ s ] nearest`) | aggregation queries, `+World` (`skill/events-queries.md`) |
| `[ body ] Err [ handler ] catch` | handler gets the body's input stack, must leave the same types |
| `[ q ] Layer provide` | runs q with Layer's Kiln handlers (see Devices) |
| `x { A [ ... ] B [ ... ] } match` | see Records, enums and match |

```kiln
: bounce-floor ( y:f32 vy:f32 -- f32 f32 )
  y 0.0 f<  [ 0.0  vy fabs ]  [ y vy ]  if ;
: cap ( v:f32 -- f32 )  v  v 10.0 f>  [ drop 10.0 ] when ;
: inc-unless ( x:i32 b:bool -- i32 )  x  b [ 1 i+ ] unless ;
test floor-below  { -0.5 -3.0 }  [ bounce-floor ]  =>  { 0.0 3.0 } ;
test cap-high     { 12.0 }  [ cap ]  =>  { 10.0 } ;
test cap-low      { 3.0 }   [ cap ]  =>  { 3.0 } ;
test inc-false    { 1 false }  [ inc-unless ]  =>  { 2 } ;
```

```kiln expect=K101
: pick-one ( b:bool -- f32 )  b [ 1.0 ] [ 0 ] if ;
```

```kiln expect=K100
: pick-q ( b:bool -- i32 )  [ 1 ] [ 2 ] :> no :> yes  b yes no if ;   # if takes literal quotations, not stored ones
```

A quotation anywhere else is a compile-time value you can name, pass and run with `call dip keep bi tri bi* bi@ v2.bi`; a word can take one as an input (`q:[ i32 -- i32 ]`, an inline word). Both: `skill/quotations-generics.md`.

### Bounded loops: `times` and `while max N`

| Form | Effect |
|---|---|
| `n [ q ] times` | `( ..a i32 q -- ..a )`: runs q `( ..a i32 -- ..a )` with the index i = 0, 1, ..., n-1 on top; n ≤ 0 runs nothing |
| `[ cond ] [ body ] while max N` | cond `( ..a -- ..a bool )`, body `( ..a -- ..a )`: while cond holds, run body. **The bound is required**: N is a literal or const (1 to 1048576) |

There are no unbounded loops, so a tick's running time is bounded. `while` runs its body at most N times; when cond is still true after N runs it traps with the runtime fault **K207 loop-bound** (every build, like K204: `{"error":"K207 loop-bound","word":"spin","max":5,"at":{...}}`), so an off-by-one in a loop is a loud, deterministic failure rather than a hang. Choose N as the real worst case (path length, grid size), not a big number. Both quotations may be literal or stored values; like `each-in`, they may update values below (an accumulator).

```kiln
: sum-to ( n:i32 -- i32 )  0 n [ i+ ] times ;                       # 0 + 1 + ... + n-1
: pow2 ( n:i32 -- i32 )  1 n [ drop 2 i* ] times ;                  # drop the index when you don't need it
test sum-5     { 5 }   [ sum-to ]    =>  { 10 } ;
test pow2-10   { 10 }  [ pow2 ]      =>  { 1024 } ;
```

## Records, enums and match

```kiln
record Hit  { a:i32 b:f32 }
record Shot { hit:Hit at:v2 }                 # records nest; declare before use
enum ShipState { Alive | Dead { timer:i32 } }

: score ( h:Hit -- f32 )  h.a i>f h.b f* ;
: bump  ( Hit -- Hit )  dup .a 1 i+ >>a ;
: aim-x ( s:Shot -- f32 )  s.at.x ;

: alive? ( s:ShipState -- bool )
  s {
    Alive [ true ]
    Dead  [ drop false ]          # the arm gets the variant's fields: Dead pushes timer
  } match ;

: tick-respawn ( s:ShipState -- ShipState )
  s {
    Alive [ Alive ]
    Dead  [ 1 i- :> t  t 0 i<= [ Alive ] [ t Dead ] if ]
  } match ;

test hit-score   { 3 1.5 Hit }  [ score ]  =>  { 4.5 } ;
test hit-bump    { 3 1.5 Hit }  [ bump ]   =>  { 4 1.5 Hit } ;
test shot-x      { 1 2.0 Hit 7.0 8.0 v2 Shot }  [ aim-x ]  =>  { 7.0 } ;
test dead-down   { 3 Dead }  [ tick-respawn ]  =>  { 2 Dead } ;
test dead-back   { 1 Dead }  [ tick-respawn ]  =>  { Alive } ;
test dead-alive  { 120 Dead }  [ alive? ]  =>  { false } ;
```

Field reads on a value that has no name (a call's result): `.x` reads one field and consumes the value; for more than one field, bind it with `:>`.

```kiln
: mid     ( a:v2 b:v2 -- v2 )   a b v2.add 0.5 v2.scale ;
: mid-x   ( a:v2 b:v2 -- f32 )  a b mid .x ;                  # one field: .x on the top value
: mid-sum ( a:v2 b:v2 -- f32 )  a b mid :> m  m.x m.y f+ ;    # two fields: bind, then m.x m.y
test mid-x-it   { 0.0 0.0 v2  4.0 2.0 v2 }  [ mid-x ]    =>  { 2.0 } ;
test mid-sum-it { 0.0 0.0 v2  4.0 2.0 v2 }  [ mid-sum ]  =>  { 3.0 } ;
```

- Variant constructors: `Alive ( -- ShipState )`, `120 Dead ( i32 -- ShipState )`.
- `match` must cover every variant (K108), arms must leave the same types (K101), unknown arm K110, duplicate arm K100.
- No field reads on enums (`s.timer`): use `match`. Equality works: `s Alive i=`, `a b i=` (same variant and same payload).

```kiln expect=K108
enum Light { Red | Green | Blue }
: go? ( l:Light -- bool )  l { Red [ false ] Green [ true ] } match ;
```

## Components and systems

```kiln
component Pos  v3                         # columns Pos.x Pos.y Pos.z
component Vel  v3
component Spin { angle:f32 rate:f32 }     # inline record

device Time { dt ( -- f32 ) }
layer Host  Time arg ;                    # Time.dt becomes an export parameter

system fall ( p:Pos v:Vel -- Pos Vel ) +Time
  v.y  30.0 Time.dt f*  f-  :> vy
  p  p.y vy Time.dt f* f+  >>y
  v  vy >>y ;

system spin ( s:Spin -- Spin ) +Time
  s  s.angle s.rate Time.dt f* f+  >>angle ;

: tick ( World -- World ) +Time  [ fall ] each  [ spin ] each ;
export tick                               # wasm: tick(n, dt)

test spin-advances  { 1.0 30.0 Spin }  [ spin ]  =>  { 1.5 30.0 Spin } ;
```

- **Component constructors** take the flattened fields in declaration order, bools included: `true false 0 Plot` for `component Plot { planted:bool ripe:bool score:i32 }`. Field writes chain: `p 1.0 >>x 2.0 >>y` (each `>>f` takes the value and leaves the updated one).
- **Columns** are `Comp.field` (`Plot.planted`, `Pos.x`, nested `Spin.axis.x`); a bool column holds 0/1. An enum component has `Comp.tag` (the variant index, in declaration order) and one shared set of payload columns for all variants, i32 payload fields first as `Comp.i0 Comp.i1 ...`, then f32 ones as `Comp.f0 ...`: for `component Mode State` with `Down { timer:i32 }`, the timer is `Mode.i0`. Unused payload slots are 0.

```kiln
component Plot { planted:bool ripe:bool score:i32 }
component Pos  v2
: plant  ( p:Plot -- Plot )  p true >>planted  0 >>score ;   # chained writes
: corner ( p:Pos -- Pos )    p 1.0 >>x  2.0 >>y ;
test plant-it   { false true 7 Plot }  [ plant ]  =>  { true true 0 Plot } ;
test corner-it  { 5.0 5.0 Pos }        [ corner ]  =>  { 1.0 2.0 Pos } ;
```

- A system's inputs and outputs must all be components, plus optionally `e:Entity` as an input (the slot id) (K101 otherwise). Inputs are loaded from their columns; outputs are stored back, in signature order. No output = read-only.
- Without a `world` handler (as here), `[ sys ] each` runs over entities `0..n` and every entity has every component.
- A system can have **no inputs** (it writes its outputs to every entity) or take `e:Entity` (the slot index). That is how to set up state without a `world` handler:

```kiln
component Pos v2
component Vel v2
system place ( e:Entity -- Pos )  e i>f 40.0 f* 20.0 f+  100.0 Pos ;   # entity i at (20 + 40i, 100)
system still ( -- Vel )  0.0 0.0 Vel ;                                   # zero inputs: same value for every entity
: reset ( World -- World )  [ place ] each  [ still ] each ;
export reset                                                             # the host calls reset(n) once
test place-3  { 3 Entity }  [ place ]  =>  { 140.0 100.0 Pos } ;
test still-it { }  [ still ]  =>  { 0.0 0.0 Vel } ;
```

- A system is also a plain word: call it directly in tests.
- Exported words must be `( World -- World )`. Exporting a system exports a generated `[ sys ] each` wrapper. Wasm signature: `(n, ...arg ports the word needs)`.

**`const MAX-ENTITIES N`** (1..262144, K100 otherwise) sets the entries per column, and so the memory: the scenes examples below, at 16, take 3 pages instead of hundreds. `--max-entities N` on `build` (or `compile(src, { maxEntities })`) overrides it. Keep the `n` you pass to exports at or below it. Host tools read the capacity from `compile().memory.max`; never assume 262144.

### Entity lifecycle: the `world` handler, spawn, despawn, `where`

Give a device the built-in `world` handler and the program gets a lifecycle: entities are spawned and despawned, each slot has a presence mask, and systems only visit live entities that hold their components.

```kiln
component Pos    v2
component Vel    v2
component Bullet { life:i32 }
component Ship   { }                      # a tag: no columns, only a presence bit
device Time { dt ( -- f32 ) }
device Cmd  { spawn-ship ( Pos Vel Ship -- )  spawn-bullet ( Pos Vel Bullet -- )  despawn ( Entity -- ) }
layer Host  Time arg  Cmd world ;

system move ( p:Pos v:Vel -- Pos ) +Time  p  v Time.dt v2.scale  v2.add ;
system drag ( v:Vel -- Vel )  where with Ship  v 0.99 v2.scale ;
system age ( e:Entity b:Bullet -- Bullet ) +Cmd
  b.life 1 i- :> l  l 0 i<= [ e Cmd.despawn ] when  b l >>life ;
: tick ( World -- World ) +Time +Cmd  [ move ] each  [ drag ] each  [ age ] each ;
: reset ( World -- World ) +Cmd
  drop empty-world  160.0 90.0 Pos  0.0 0.0 Vel  Ship  Cmd.spawn-ship ;
export reset tick

test move-it      { 1.0 2.0 Pos  60.0 0.0 Vel }  [ move ]  =>  { 2.0 2.0 Pos } ;
test bullet-ages  { 3 Entity 9 Bullet }  [ age ]  =>  { 8 Bullet } ;
```

- A `world` port is either `( C1 C2 ... -- )` (distinct components: spawn an entity with exactly those) or `( Entity -- )` (despawn). Anything else is K100.
- **Commands are deferred**: they are applied at the end of the export call, in order. Systems later in the same tick still see a despawned entity; a spawn shows up on the next export call. Despawning a dead or out-of-range id is ignored.
- **Skipping what is already despawned:** `where alive` on a system or pairs skips entities whose despawn is queued in this export; `e despawning?` asks for one entity (`skill/world.md`).
- Slots: a spawn reuses the most recently freed slot (freed in an earlier tick), else takes the next new one. With no free slot (`n` is the capacity) the spawn is dropped. Same commands, same slots: deterministic.
- A system runs on an entity that holds every component it reads or writes, every `where with X`, and no `where without X`. `where` and `empty-world` without a `world` handler are K100; a `where` name that isn't a component is K110.
- `reset` starts with `drop empty-world`, which clears the world immediately (not as a command), so a reset gives the same slots and hash as a fresh instance. Spawn order sets the slots: here the ship is slot 0.
- At most 31 components in a lifecycle program. Spawns past capacity are dropped (a port that returns the id returns -1, see "Spawn ids" in `skill/world.md`; a port that declares `!PoolFull` raises `PoolFull` instead, `skill/effects-handlers.md`); components can't be added to or removed from a live entity.

### pairs and each-pair

```kiln
component Pos    v2
component Rock   { radius:f32 }
component Bullet { life:i32 }
device Cmd { despawn ( Entity -- ) }
layer Host  Cmd world ;

pairs shoot ( r:Entity rp:Pos k:Rock & b:Entity bp:Pos s:Bullet -- Rock & Bullet ) +Cmd
  near 16.0
  rp bp v2.dist k.radius f<  s.life 0 i>  and
  [ r Cmd.despawn  b Cmd.despawn  k 0.0 >>radius  s 0 >>life ]  [ k s ]  if ;
: tick ( World -- World ) +Cmd  [ shoot ] each-pair ;
export tick

test shot-hits    { 1 Entity 0.0 0.0 Pos 5.0 Rock  2 Entity 1.0 0.0 Pos 10 Bullet }  [ shoot ]  =>  { 0.0 Rock 0 Bullet } ;
test shot-misses  { 1 Entity 0.0 0.0 Pos 5.0 Rock  2 Entity 9.0 0.0 Pos 10 Bullet }  [ shoot ]  =>  { 5.0 Rock 10 Bullet } ;
```

- `pairs p ( a-inputs & b-inputs -- a-outputs [& b-outputs] )`. `[ p ] each-pair` calls it for every (i, j), i ≠ j, i from the first group and j from the second, both ascending: a symmetric pair is seen twice.
- Outputs go back right after each call (before the `&` to i, after it to j), so a later pair sees them. The despawn only happens at the end of the export: add `where alive` so later pairs (and later systems with `where alive`) skip what an earlier pair despawned, or zero a "spent" field (`k 0.0 >>radius`).
- `near R` keeps pairs whose `Pos` are within R; both groups must read `Pos`. Add `wrap W H` for a wrapped field (`skill/world.md`). `where with/without X` filter the first group, `where second with/without X` the second.
- In tests, call a pairs word as a plain word with both groups' inputs concatenated. `[ pairs ] each` and `[ system ] each-pair` are K101. Without `near` the loop is O(|A|·|B|); with it, a grid takes over on big worlds (`skill/world.md`).

More in `skill/world.md`: spawn ports that return the new `Entity` (`spawn-boss ( Pos Hp -- Entity )`), parent/child entities (`Parent`, `Local`, `follow-parents`), `near R wrap W H` and the pairs grid, and the escape hatch `T@`/`T!` (read or write another entity's component; a K111 warning).

### Resources: `resource`

```kiln
resource Score { points:i32 lives:i32 3 }   # one per program; a literal after a field is its start value (else 0)
resource Clock f32                          # a single value: Clock.get / Clock.set / Clock.reset

: add-points ( k:i32 -- ) +Score  Score.points k i+ Score.set-points ;
: hurt ( -- ) +Score
  requires [ Score.lives 0 i> ]             # contracts may read a resource (never write one: K113)
  Score.lives 1 i- Score.set-lives ;
: tick ( World -- World ) +Clock  Clock.get 1/60 f+ Clock.set ;
: reset ( World -- World ) +Score +Clock  Score.reset  Clock.reset ;
export tick reset

test starts-fresh  { }  [ Score.points Score.lives ]  =>  { 0 3 } ;
test scores        { 5 }  [ add-points  2 add-points  Score.points ]  =>  { 7 } ;
test hurt-twice    { }  [ hurt hurt Score.lives ]  =>  { 1 } ;
```

- A field can hold `i32 u32 f32 bool Entity EntityRef`, a scalar refinement, a fieldless enum, `v2`, `v3`, a plain record or a fixed array. Records and arrays can nest. Scalar fields accept initial literals. Records and vectors start at zero, arrays start empty and a checked reference starts invalid. Set other defaults in the game's `reset` word.
- A named field has `R.field ( -- T )` and `R.set-field ( T -- )`. A single value has `R.get` and `R.set`. `R.reset ( -- )` restores the declaration. Each needs `+R` (K102 missing, K104 unused). No layer entry is needed.
- Reading returns a value. Use `>>field` to change a copy, then write it back. `Probe.last.point.z` also reads as `Probe.last .point .z`. Keep names distinct. The compiler reserves `reset` and the `set-` prefix for generated ports.

```kiln
record RayHit { point:v3 fraction:f32 }
resource Probe { hit:bool last:RayHit }
resource Aim v2

: remember ( p:v3 f:f32 -- ) +Probe  p f RayHit Probe.set-last  true Probe.set-hit ;
: retarget ( p:v3 -- ) +Probe
  ensures [ Probe.last.fraction [ Probe.last.fraction ] old f= ]
  Probe.last p >>point Probe.set-last ;

test copy-hit { 1.0 2.0 3.0 v3 0.5 remember }
  [ Probe.last :> before  4.0 5.0 6.0 v3 retarget
    before.point.z Probe.last.point.z Probe.last.fraction ]
  => { 3.0 6.0 0.5 } ;
```

- Snapshots, hashes, rollback and saves include every leaf. Hot reload matches paths such as `Probe.last.point.z` by name. Reordering fields keeps their values. Moving or renaming a field creates a new path and requires an explicit migration if you want to retain the old value.
- **Each test starts from the declared values** (like handler state). `empty-world` doesn't touch resources: call `R.reset` in `reset`.
- Hosts find them in `compile().memory.resources["Score.points"]` (`{ at, type }`); grading scenarios check `{ "resource": "Score.points", "op": ">", "value": 0 }`.
- **`persist`** keeps preferences and progress between visits. For example, `const LANES 4` lets `resource Run persist { wave:i32 1 health:i32[LANES] }` and array literals share one capacity. Live browser and native players load before `configure` and the first tick. Check game-specific ranges in `configure`. Use a whole-world save slot for `EntityRef`. Tests and headless sessions start clean. See [host tools](skill/host-tools.md) and [native profiles](native/README.md#saved-preferences).

### Events and queries

Systems talk through events: `event Hit { rock:Entity at:v2 }`, emit with `Hit.emit` (`+Hit`), read next tick with `[ on-hit ] each-event`. A word folds over entities with a query: `[ rock? ] count`, `sum min max any all first`, `p [ s ] nearest` (all `+World`). Both: `skill/events-queries.md`.

## Devices, input, handlers, layers, provide, fail/catch

- `device Name { port ( ins -- outs ) ... }`. Calling `Name.port` adds `+Name` to the word's needs.
- Effects compose: a word's needs/fails are the union of its body's. Declared must equal actual.
- `layer Name  Device [literal...] handler ... ;`. The **first** layer is the default (exports without `with`, tests, words outside `provide`). Built-in handlers: `arg` (port `( -- f32 )`/`( -- i32 )` becomes an export parameter; tests read 1/60 or 0) `draw-list` (port `( ins -- )` appends a record), `world` (spawn/despawn commands; Entity lifecycle, above), `host` (page facts like `width` and commands like `toggle-fullscreen`, names checked: `skill/host-tools.md`) and `buffers` (`Buf 16 buffers`: numbered byte/i32 scratch buffers in the module's memory, not state; `skill/arrays-data.md`).
- `export tick with Layer` picks a layer for one export.
- Kiln handlers implement every port with the exact signature and declare no needs/fails. `state s u32 seed` gives `s` (push) and `set-s ( T -- )`; state must be scalar. A parameter pushes the layer's literal.
- `[ q ] Layer provide` binds the layer's Kiln-handled devices at compile time, resets their state, and removes those needs from the enclosing word.

```kiln
device Rng  { unit ( -- f32 ) }
device Time { dt ( -- f32 ) }

: xorshift32 ( x:u32 -- u32 )
  x  x 13 shl xor :> a
  a  a 17 shr xor :> b
  b  b 5 shl xor ;

handler seeded for Rng ( seed:u32 )
  state s u32 seed
  : unit ( -- f32 )  s xorshift32 dup set-s  u32>unit ;
;
handler fixed for Time ( step:f32 )
  : dt ( -- f32 )  step ;
;

layer Headless  Time 1/60 fixed  Rng 42u seeded ;
layer Other     Rng 7u seeded ;

: two ( -- f32 f32 ) +Rng  Rng.unit Rng.unit ;
: pair ( -- f32 f32 )  [ two ] Headless provide ;       # no +Rng: provided
: step ( -- f32 )      [ Time.dt ] Headless provide ;

test same-twice  { }  [ pair pair :> d :> c :> b :> a  a c f=  b d f= and ]  =>  { true } ;
test other-seed  { }  [ [ Rng.unit ] Other provide  [ Rng.unit ] Headless provide  f= ]  =>  { false } ;
test fixed-step  { }  [ step ]  =>  { 1/60 } ;
```

One layer can mix built-in and Kiln handlers (`layer Host  Time arg  Rng 42u seeded ;`): `skill/effects-handlers.md`. Box3D physics is an `extern handler`: `skill/physics.md`.

**Input.** `input Pad { brake:held  burst:pressed  fire:released  wind:axis  aim:point }` generates device `Pad` with ports `brake? ( -- bool )`, `burst-pressed? ( -- bool )`, `fire-released? ( -- bool )`, `wind ( -- f32 )` (-1..1), `aim ( -- v2 )`. Page data (counts, clocks, bit sets) uses the value kinds `i32 u32 f32` (below). The port name follows the kind: a `pressed` action has no `-released?` port (K110); declare a separate `name:released` action for that. Words still declare `+Pad`; no layer entry is needed. The host writes one record per tick. Ports are always `Pad.`-prefixed, so an action may share its name with a word (`input Pad { move:axis }` and `: move ...` are fine). To use input in a system, read `Pad.*` inside it and declare `+Pad` on it and on `tick`.

- **Values the page sets: `name:i32`, `name:u32`, `name:f32`.** For data that comes from the page, not a player: a peer count, a shared clock, a bit set of who just acted. The port has that type (`Net.peers ( -- i32 )`), is **not clamped** (an `axis` is -1..1), holds its value until the page sets it again, and reads 0 until then (f32 NaN reads 0). Page code writes it with `kilnGame.input.set("peers", 3)` (`Kiln.game`) or `platform.set("peers", 3)` (`runtime/platform.ts`); no `kiln.json` key binding. `input.set` and `input.axis` throw for a name they can't deliver (undeclared, the wrong kind, an axis with no binding) instead of dropping it. Script it with `kiln play --set peers=3@10-40` or `{ "peers": 3 }` in a scenario segment. Recorded like any input, so replays reproduce what the page sent. Not on the native player yet.
- **No pointer:** every host in this repo (the browser pages on pointer-leave, `kiln grade` scenarios, the MCP tools, the debugger) writes `(-1, -1)` for a `point` when there is no pointer. Before the first record is written (inside `reset`, in a fresh instance) memory is zero, so a point reads `(0, 0)`, held/pressed `false` and axes `0.0`. NaN in the record reads as 0. Treat any point outside your play area as "no pointer", and don't act on input in `reset`.
- **In `test` blocks** nothing writes the record: every input port reads its zero value (`false`, `0.0`, `0.0 0.0 v2`). Test the words that take the input values as parameters, and play the game with scripted input in a scenario file (Tests, below).

```kiln
component Vel v3
device Time { dt ( -- f32 ) }
input Pad { brake:held  burst:pressed  wind:axis }
layer Host  Time arg ;

: brake ( v:Vel -- Vel ) +Pad +Time
  v  Pad.brake? [ 1.0 2.5 Time.dt f* f- v3.scale ] when ;
system steer ( v:Vel -- Vel ) +Pad +Time
  v  v.x Pad.wind f+ >>x  brake
  Pad.burst-pressed? [ dup .y 22.0 fmax >>y ] when ;
export steer
```

**Errors.** `error Name`, or with a payload `error Name { field:Type ... }` (`skill/effects-handlers.md`). `Name fail` raises it; the word must declare `!Name` or catch it. `[ body ] Name [ handler ] catch` removes one fail; others propagate. Nothing may follow `fail` in the same quotation (K100).

```kiln
error Neg
: checked ( x:f32 -- f32 ) !Neg  x 0.0 f<  [ Neg fail ]  [ x ]  if ;
: safe ( f32 -- f32 )  [ checked ] Neg [ drop 0.0 ] catch ;
test safe-neg  { -1.0 }  [ safe ]  =>  { 0.0 } ;
test safe-pos  { 2.0 }   [ safe ]  =>  { 2.0 } ;
```

Errors with data (`error OutOfAmmo { needed:i32 }`, read as `OutOfAmmo.needed` in the handler), `NoEntity.id` and `!PoolFull` on spawn ports: `skill/effects-handlers.md`. Examples of K102, K103 and K104: `skill/errors.md`.

## Drawing

A `draw-list` port appends its flattened inputs (4 bytes each) to the draw list; the renderer reads them. Keep drawing in its own `draw` export so `tick` never needs `+Screen`.

```kiln
component Pos  v3
component Tint f32
device Screen { cube ( Pos f32 -- ) }
layer Host  Screen draw-list ;

system draw-cube ( p:Pos t:Tint -- ) +Screen  p t Screen.cube ;
: draw ( World -- World ) +Screen  [ draw-cube ] each ;
export draw
```

Sounds: `skill/audio.md`. Meshes, sprites, interpolation, several draw-list ports, skeletal animation: `skill/assets-animation.md`. Tile maps: `skill/tiles.md`. Particles, lights, shadows, post-processing: `skill/render-fx.md`. UI (menus, HUDs, buttons): `skill/ui.md`. Text built at runtime: `skill/text.md`.

## Scenes

```kiln
const MAX-ENTITIES 16
input Pad { start:pressed }

scene Title  tick title ;
scene Play   tick play ;

: title-next ( start:bool -- Scene )  start [ Play ] [ Title ] if ;
: title ( World -- World ) +Pad +Scene  Pad.start-pressed? title-next Scene.go ;
: play ( World -- World )  ;
export tick

test title-starts   { true }  [ title-next ]  =>  { Play } ;
test go-is-deferred { }  [ Play Scene.go  Scene.current ]  =>  { Title } ;
```

Scene words can run systems (`[ serve ] each` sets up the next scene's entities), and a **system** can call `Scene.go` (declare `+Scene` on it and on the scene word):

```kiln
const MAX-ENTITIES 16
component Ball  v2
component Score { points:i32 lives:i32 }
input Pad { start:pressed }

scene Title  tick title ;
scene Play   tick play ;
scene Over   tick over-screen ;                 # not "over": that name is reserved

system serve ( e:Entity -- Ball Score )  e i>f 10.0 f*  50.0 Ball  0 3 Score ;
system fall ( b:Ball -- Ball )  b  b.y 1.0 f-  >>y ;
system miss ( b:Ball s:Score -- Ball Score ) +Scene
  b.y 0.0 f<  [ b 50.0 >>y  s s.lives 1 i- >>lives ]  [ b s ]  if  :> s2 :> b2
  s2.lives 0 i<=  [ Over Scene.go ]  when
  b2 s2 ;

: title ( World -- World ) +Pad +Scene
  Pad.start-pressed?  [ [ serve ] each  Play Scene.go ]  when ;    # set up the entities, then switch
: play ( World -- World ) +Scene  [ fall ] each  [ miss ] each ;
: over-screen ( World -- World ) +Pad +Scene  Pad.start-pressed? [ Title Scene.go ] when ;
export tick

test serve-2    { 2 Entity }  [ serve ]  =>  { 20.0 50.0 Ball  0 3 Score } ;
test miss-life  { 1.0 -0.5 Ball  0 3 Score }  [ miss ]  =>  { 1.0 50.0 Ball  0 2 Score } ;
```

- `scene Name tick <word> [draw <word>] ;`. Scene words are `( World -- World )`. The first scene is the start.
- Generated: `enum Scene { ... }`, device `Scene { go ( Scene -- ) current ( -- Scene ) }` (declare `+Scene`, no layer entry), and the `tick`/`draw` words. Do not define `tick`/`draw` yourself (K100); `export tick draw` as usual.
- `Scene.go` takes effect at the end of the tick. It only stores the next scene, so **the last call in the tick wins**: when several entities call it from one `[ sys ] each`, the highest slot that calls it decides (systems visit entities in ascending order); a later word in the tick overrides them all. No enter/exit hooks: the word that calls `Scene.go` sets up the next scene.
- The scene is in the snapshot state block, so it survives snapshots, hot reload and rewind.

## Tests

```
test name { inputs } [ quotation ] => { expected } ;
```

- Both sides run; their stacks must have the same types (K101) and equal values (**exact** float compare, bit for bit).
- **Each test starts from the module's initial state**: Kiln handler state (an `Rng` seed) is reset before every test and every prop case, so tests don't depend on their order, and two tests that read `Rng.unit` first both get the same value.
- **f32 rounding:** `1/60` is not exact in f32, so `600.0 1/60 f*` is not exactly `10.0`, and ten ticks of a word are not one multiplication. Don't hand-compute expectations for values that involve `dt`: compute them in the expectation with the same f32 operations (built-ins, not the word under test), or compare with a tolerance (both in the first example below).
- Tests use the first layer: `arg` ports read 1/60 (f32) or 0 (i32), and input ports read `false`/`0.0`/`(0, 0)` (nothing writes the record). `n` is 0, so `[ sys ] each` does nothing in a test: **test systems by calling them as words** on constructed components.
- Needs a test can't satisfy from the first layer (input devices, `Ui` and `Scene` are fine) are K102. Fails must be caught inside the test (K103).
- Tests run with contracts on: a failing `requires`/`ensures` fails the test with K201.
- The expectation must not call the word under test (`{ 2.0 } [ dbl ] => { 2.0 dbl }`): `kiln mutate` reports that as K112 vacuous-test. Write literals.
- No `with`, `replay`, `snapshot` in tests yet; `_` only inside `emits` (`skill/audio.md`, `skill/events-queries.md`).
- **Play the game in a test: scenario files.** `game.<name>.scenario.json` next to `game.kiln` runs `reset`, then ticks with a scripted input timeline (held keys, presses, axes, the pointer, UI focus keys), and checks columns, resources, the scene, events and the UI text/focus at given ticks; Box3D is linked when declared. `kiln test` runs them after the test blocks (`{"scenario":"<name>/<label>",...}` lines) and `kiln mutate` uses them to kill mutants in `tick` and `ui` words. Don't write one from scratch: play the game with `kiln play` and keep the run with `--emit-scenario`, then edit it. `kiln test` ends with a K218 warning listing what no scenario exercised. Format and examples: `skill/testing.md`.

```json scenario=walker
{ "script": [ { "ticks": 10, "input": { "right": true } }, { "ticks": 1, "input": { "jump": true } } ],
  "expect": [ { "label": "walked", "at": 10, "column": "Pos.x", "entities": 0, "op": ">", "value": 5.0 },
              { "label": "jumped", "at": 11, "resource": "Stats.jumps", "op": "==", "value": 1 } ] }
```

- **Test a whole game with `kiln test game.kiln --all`**: the tests of every imported module of yours run too, as `module:test` (`skill/modules-std.md`). Plain `kiln test game.kiln` runs the entry file's tests only and prints a `hint` line listing the modules it left out.

```kiln
device Time { dt ( -- f32 ) }
layer Host  Time arg ;
: fall ( vy:f32 -- f32 ) +Time  vy  600.0 Time.dt f*  f- ;
test fall-one   { 0.0 }  [ fall ]  =>  { 0.0  600.0 1/60 f*  f- } ;                       # same ops as fall: exact
test fall-five  { 0.0 }  [ fall fall fall fall fall  -50.0 f- fabs 0.001 f< ]  =>  { true } ;   # tolerance
```

```kiln
input Net { peers:i32  seen:u32  clock:f32 }
: crowd? ( -- bool ) +Net  Net.peers 12 i> ;           # no -1..1 clamp: 40 peers read 40
test values-in-tests  { }  [ Net.peers  Net.seen  Net.clock ]  =>  { 0 0u 0.0 } ;
```

```kiln
input Pad { move:axis  jump:pressed  aim:point }
: move ( x:f32 -- f32 )  x 1.0 f+ ;                  # a word may share an action's name
test input-in-tests  { }  [ Pad.move  Pad.jump-pressed?  Pad.aim ]  =>  { 0.0 false 0.0 0.0 v2 } ;
test move-word       { 1.0 }  [ move ]  =>  { 2.0 } ;
```

```kiln expect=K101
: one ( -- i32 )  1 ;
test wrong-type  { }  [ one ]  =>  { 1.0 } ;
```

## Contracts and props

```kiln
component Pos v2
: toward ( p:v2 t:v2 speed:f32 -- r:v2 )
  requires [ speed 0.0 f>= ]                     # uses names: starts with an empty stack
  ensures  [ r t v2.dist  p t v2.dist  f<= ]     # named output r: never farther from t than p was
  t p v2.sub :> d  d v2.len :> len
  len speed f<=  [ t ]  [ p  d speed len f/ v2.scale  v2.add ]  if ;
system pos-ok ( p:Pos -- )  requires [ p.y 0.0 f>= ] ;   # contract-only system (empty body)
: half ( i32 -- i32 )  requires [ 0 i>= ]  ensures [ 0 i>= ]  2 i/ ;   # no names: the clause sees the stack
test toward-snaps  { 0.0 0.0 v2  3.0 4.0 v2  10.0 }  [ toward ]  =>  { 3.0 4.0 v2 } ;
test toward-steps  { 0.0 0.0 v2  0.0 8.0 v2  2.0 }   [ toward ]  =>  { 0.0 2.0 v2 } ;
```

**Contracts.** `requires` / `ensures` go after the signature of a `:` word or a system (not `ui` or handler words). A clause is a quotation `( stack -- bool )` or a predicate word. Several clauses are checked in order.
- **What a clause sees:** a clause that **names** an input or output starts with an **empty stack** and reads every value by name: `( hp:i32 lo:i32 hi:i32 -- r:i32 ) requires [ lo hi i<= ] ensures [ r lo i>=  r hi i<= and ]` (name the outputs in the signature to use them). A clause that names nothing starts with every input (`requires`) or every output (`ensures`) on its stack, in signature order: `( i32 -- i32 ) ensures [ 0 i>= ]`. It must leave exactly one `bool` (K101). Older clauses that drop or `:>` every stack copy first (`requires [ drop drop lo hi i<= ]`) still mean the same; dropping only some of them while using names is K100 ("remove the N leading drop/:>").
- A predicate word gets the same stack: it takes all the inputs (or outputs) and returns `bool`.
- **Pure (K113 impure-contract):** a predicate may not use a device or fail, directly or through a word.

**Props.** `prop name given x:T [range lo hi] ... { inputs } [ q ] [ => { outputs } ] [ runs N ] ;` (default 100 runs).
- **Generators come from the types:** `f32 i32 u32` uniform in `range lo hi` (default -1000..1000; u32 the full range), `bool`, records and components field by field (`range` applies to every numeric leaf), enums a uniform variant then its payload.
- **No `where` filters** (K100, on purpose: rejection sampling hides how few cases get through). Constrain with `range` or a narrower type.
- A case fails on K201, any other trap, or (with `=>`) different values. If the word's own `requires` fails, your generator range is wrong.
- A worked example (a contract checked by a prop), shrinking, the `replay` command, and debug vs release builds: `skill/testing.md`.

### Invariants and `kiln prove`

`invariant name [ ... ]` states what must be true in every state the game can reach: a quotation `( -- bool )` that may read resources and query the World, nothing else (K113). Scenarios check every invariant after every tick; the guard protects them.

```kiln
component Hp i32
resource Run { score:i32 }
system dead? ( h:Hp -- bool )  h 0 i< ;
invariant hp-never-negative [ [ dead? ] count 0 i= ]
invariant score-never-negative [ Run.score 0 i>= ]
```

`kiln prove game.kiln` (MCP `kiln_prove`) explores every state reachable from `reset` over the declared actions (each invariant holds up to a depth, or a **shortest** failing input script comes back as a ready-to-save scenario: K214; soft-locks: K215), proves each word's `ensures`, its callees' `requires`, its array indices and divisions with Z3 for **all** inputs (i32 wraparound and IEEE f32 exactly; a counterexample comes back as a one-case `prop` to paste: K216), and tries induction (K217). `unknown` (long loops, timeouts, budgets) changes nothing.

Use `kiln prove game.kiln --strict --words --induct` in CI to require proved contracts and invariants. For a focused check, use `--strict --words --word step`. This checks imported helpers too. Assumptions, skipped proofs and unknowns fail strict runs. Adding `--explore` requires the frontier to empty within the budget. See [strict mode](skill/proofs.md#strict-mode) for the JSON summary, limits and exit codes.

### Proofs: refinements, asserts, loop invariants, lemmas

State facts for `kiln prove` to check; all of it is erased from builds (the game runs the same bytes). Tutorial: `skill/proofs.md`.

```kiln
refine Slot i32 [ :> s  s 0 i>=  s 16 i<  and ]                  # an i32 in 0..15: inputs assumed, outputs/arguments proved (K220)
: next ( s:Slot -- Slot )  s 15 i<  [ s 1 i+ ]  [ 0 ]  if ;
: sum-to ( n:i32 -- r:i32 )  requires [ n 0 i>=  n 100 i<= and ]  ensures [ r 0 i>= ]
  0  [ :> i  dup :> acc  i 0 i>=  acc 0 i>= and  acc i 100 i* i<= and ] invariant  n [ i+ ] times ;   # loop invariant (K222)
ghost : tri ( n:i32 -- i32 )  decreases [ n ]  n 0 i<=  [ 0 ]  [ n 1 i- tri n i+ ]  if ;          # proof-only word
lemma tri-pos ( n:i32 -- ) requires [ n 0 i>=  n 1000 i<= and ] ensures [ n tri 0 i>=  n tri n n i* i<= and ] decreases [ n ]
  n 0 i>  [ n 1 i- tri-pos ]  when ;                                                              # induction on n
: use ( n:i32 -- i32 )  requires [ n 0 i>=  n 9 i<= and ]  [ n tri-pos ] ghost  [ n tri 81 i<= ] assert  n ;
test next-wraps { 15 } [ next ] => { 0 } ;
```

- `[ q ] assert` (K221) states a fact at that point, proved and then known; `[ q ] assume` / `admit` are trusted and reported (K225); the guard refuses adding them, or weakening a refinement, invariant, `decreases` or lemma.
- A refined resource field or component is a world invariant (`refine-<Res>-<field>`, `refine-<Comp>`), proved by `--induct`. `lo hi [ q ] forall` / `exists` are quantifiers to the prover, loops at run time. `[ Res.f ] old` in an `ensures` is the value before the call.
- Recursive words need `decreases [ m ]` (K223/K224). A ghost word or lemma in code that runs is K226: call it inside `[ ... ] ghost` or `assert`.
- `int` is an unbounded integer for specs only (K226 in running code): `3n`, `int+ int- int* int/ intmod int<= ...`, `i32>int`, `int>i32` (must fit, K221), `nat`: `ensures [ r i32>int  a i32>int b i32>int int+ int= ]` says `i+` didn't wrap. `lemma ... pattern [ n f ]` makes a lemma an axiom Z3 applies wherever `n f` appears; `[ [ a ] int= [ b ] int<= [ c ] ] calc` proves a chain step by step.

## Error codes (the common ones)

Every error is one JSON line with `error`, `at`, `stack` and `fix`. The full table, with every code and its fix: `skill/errors.md`.

| Error | Typical cause | Fix |
|---|---|---|
| K100 syntax | parse error; `[x]` without spaces; a stored quotation given to `if`/`when`; code after `fail`; `while` without `max N`; `where` without a `world` handler | follow `fix`; separate brackets |
| K101 stack-mismatch | body leaves the wrong types; `1` where f32 is needed; branches or arms disagree; an enum or v2 where a component is declared | read `stack` vs `expected`/`found`; add `.0`; `i>f`/`f>i`; `Active Mode` |
| K102 missing-need | a port, resource, event or query without `+Device`/`+R`/`+World` in the signature | add it to this word and every caller up to the export |
| K103 unhandled-fail | a callee can fail and you neither declare `!E` nor catch | add `!E`, or `[ ... ] E [ handler ] catch` |
| K104 unused-effect | a declared `+D`/`!E` never happens | remove it |
| K105 deep-shuffle | `rot over pick nip tuck roll 2dup ...` used (and no word of yours has that name) | name the values or bind with `:>` |
| K108 non-exhaustive-match | `match` misses variants | add the arms in `missing` |
| K110 unknown-word | unknown word, type, port, variant; `fpow` | check spelling; declare before use |
| K111 escape-hatch | warning only: `T@`/`T!` | prefer `pairs`, `Cmd`, `where` |
| K113 impure-contract | a contract uses a device, a query or can fail | make it a pure function of the stack |
| K122 name-clash | one public name declared twice across files (`device Rng` with `use std.random`); module privates never clash | rename yours |
| K125 type-constraint | a generic word's inputs disagree (`1.0 0 2 clamp`) | convert so every `N` input has one type |
| K201 contract-failed | runtime: a `requires`/`ensures` was false | fix the code or the caller |
| K204 out-of-range | runtime: `at`/`set`/`swap-remove` outside `0..len-1` | check `len`, or use `find`/`index-of` |
| K207 loop-bound | runtime: `while max N` still true after N runs | fix the exit, or N |
| K214 invariant-failed | `kiln prove` or a scenario: an `invariant` is false in a reachable state | replay the scenario it gives, fix the code |
| K216 contract-refuted | `kiln prove`: Z3 inputs (replayed) that break a contract or an index | fix the word, paste the `prop` it gives |
| K220-K226 | `kiln prove`: a refinement, assert, loop invariant or measure refuted or unproved; an assume used; a ghost word in code | `skill/proofs.md`; `skill/errors.md` |
| K227 incomplete-proof | strict mode found an unchecked claim, a conditional result or unfinished exploration | inspect `why` and `coverage` in the proof output |
| K218 not-exercised | warning at the end of `kiln test`: no scenario presses some action, runs `tick`, emits some event or fires some button | run the `kiln play` command in `fix`, then keep it with `--emit-scenario` |

## How to add a feature

1. Read the file and its tests. Find the component/system/word that owns the behaviour.
2. Write the test first: `test new-thing { inputs } [ word ] => { expected } ;` against a plain word or a system called as a word.
3. Write the smallest words that pass it: declare the signature first (types, `+needs`, `!fails`) and name values instead of shuffling.
4. Save. The hook runs `kiln check` then `kiln test`; or run `bun run src/cli.ts check f.kiln` and `... test f.kiln` yourself. Fix errors in order: the first error's `fix` usually clears the rest.
5. Wire it in: add `[ sys ] each` / `[ p ] each-pair` to `tick` (order is the run order), add needs to `tick`'s signature, export if the host calls it.
6. **Play it.** `kiln play f.kiln --press build@5 --point cursor=45,100@5 --ticks 300` (its first line lists the input actions). Read the timeline against the spec: did the thing spawn, the event fire, the money drop, the focus move? Test blocks never run `tick` or press a key; this does. A surprise is a bug: fix the code, play again.
7. **Keep the run**: add `--emit-scenario f.play.scenario.json`. It writes the script plus what the run showed (first changes, end values, events, scenes, focus), and passes at once. Delete expectations the spec doesn't promise, correct any it contradicts (then fix the code). `kiln test` and `kiln mutate` run it from now on.
8. State an invariant as a contract (`ensures`) and a `prop` over it when the behaviour has one ("stays inside the walls"). State what must always hold as an `invariant` and run `kiln prove` (`skill/proofs.md`).
9. Run `kiln mutate` and add tests or scenarios until the new code has no survivors you can kill and no K109/K112. Run `kiln critic f.kiln` (NaN, frozen state, nondeterminism, soft-locks; each finding has a `kiln play` line that replays it).
10. Build: `bun run src/cli.ts build f.kiln -o build/f.wasm` and check `pages`/`columns` in the output.

**Done** means: `kiln test` (`--all` with modules) passes **with no K218 warning**: scenario files press every input action, run `tick`, emit every event and fire every button. `kiln critic` has no findings, `bun test` in `kiln/` and `kiln guard --base main f.kiln` pass. Never call a game done that you have not played with `kiln play`. The MCP tools (`skill/host-tools.md`: `kiln_play`, `kiln_load` + `kiln_step` + `kiln_state`/`kiln_ui`, `kiln_reload`, the debugger) do the same interactively.

Tracing a failing test call by call (`kiln run --trace`), `kiln mutate`, `kiln guard` and `kiln grade`: `skill/testing.md`. The MCP tools and the `kiln fmt` layout: `skill/host-tools.md`.

## Common mistakes

- `1` for a float: it is i32. Write `1.0` (K101).
- Naming a word after a built-in (`swap`, `i+`, `fsqrt`, `v2.len`, ...): K100 at the definition; rename it.
- Hand-computed float expectations for anything involving `1/60` (`600.0 1/60 f*` isn't `10.0`): compute them with the same ops or use a tolerance (Tests).
- Returning an enum or `v2` where a component is declared: `Active` is not a `Mode`; write `Active Mode` / `v.x v.y Pos` (Built-in words).
- A `requires`/`ensures` quotation that forgets the inputs are on its stack even when named: `drop` them (Contracts and props).
- `[x]`, `{1 2}`, `x;`: brackets and `;` need spaces around them.
- Forgetting `+Device` on every word up the call chain, including `tick` (K102); or leaving a stale one after removing a call (K104). Make inner helpers `private :` with no effects (inferred), and group long lists with `effects` (`skill/effects-handlers.md`).
- Expecting `[ tick ]` in a test to move entities: `n` is 0 in tests. Call the system directly, or play the game in a scenario file (Tests).
- `fpow`, `v2.dot`: not built (K110; `v2.dot` is in `std.math`). Use fields and named values.
- `cond p q if` with stored quotations `p q`: `if` takes literal ones (K100); write `cond [ p call ] [ q call ] if`.
- Expecting a despawn or spawn to show within the same tick: commands apply at the end of the export. Use `where alive` (or `e despawning?`) to skip an entity whose despawn is queued, or zero a field to mark it spent.
- `where` or `empty-world` without a `world` handler (K100); `where` in a `prop` (K100: use `range`).
- Reading a resource without `+R` (K102); expecting `empty-world` to reset resources (call `R.reset`); using a spawn id as if the entity were alive in the same tick (`T@` raises `NoEntity`).
- `T@`/`T!` without `+World` (K102), or without catching `NoEntity` (K103). Prefer `pairs`.
- A contract predicate that reads a device (K113).
- Editing an existing test's expectation to make it pass: the guard refuses it. Fix the code.
- Assuming 262144 entries per column in host code: read `compile().memory.max`.
- A `when` quotation that changes the stack shape: it must leave the same types it found.
- `if` with one branch: use `when`/`unless`.
- Using a type before its `record`/`enum` declaration.
- Reading an enum field directly: `match` on it.
- Calling a Kiln-handled device from a test without the handler in the **first** layer: wrap in `[ ... ] Layer provide`.
- Defining `tick` in a file with `scene` declarations.
- Expecting an emitted event to be read in the same tick: readers see it in the next export call that needs `+Event`. `+Event` on an exported `draw` is K100: it would take the tick's events.
- A query without `+World` (K102), or inside a contract (K113); `[ query-system ] each` (K101).
- Keeping a `Text` past the frame it was built in: it lives in the per-frame scratch (`skill/text.md`); store the number and format it again.

## Not implemented yet (do not write these)

Animation: IK, morph targets, CUBICSPLINE clips, root motion, clip events, `bone-pos` rotations (positions only). Quotations as closures that outlive their word (they are compile-time values, inlined); `replay`, `snapshot`, `with` in tests, `emits` for devices other than `audio-list` and events, more than one `emits` clause per test; events: `!Full`, readers as quotations, filtering events by field, reading the dropped count from Kiln; queries: early exit, a query over `pairs`, `nearest` with wrap-around; props: `with`, `emits`, `where`, `stream random` pads, joint shrinking across generators; contracts on `ui`/handler words, `old` values beyond the named inputs; payloads on `Full`/`Empty`, `!PoolFull` on a despawn or a non-world port; adding/removing components on a live entity, resources holding a single record, an enum with a payload, `v2` or `v3`, named contract predicates that read resources; scene enter/exit hooks, per-scene layers, scene stacks, data passed with `Scene.go`; extern handlers for devices other than `Physics` (the host links only Box3D, `skill/physics.md`), `on-tick`, layer extension, `export layer`, `export Pos`; `fpow ftan fexp flog` (`v2.dot` and `v3.dot` need `use std.math`), bitwise `and/or` on ints, u32 division/comparison except through `n/ n<` ...; generic records, generic systems; text: bytes outside ASCII 32..126 (drawn as `?`), `Text` in components, records or resources, parsing numbers from text, `f32` formatting with an exponent; arrays: generated by props, a capacity named by a `const` (`i32[MAX]`), arrays inside data rows, a `data` file other than JSON/CSV/Tiled .tmj (infinite or base64 Tiled maps); tiles: imported flip bits, several tilesets per map, animated tiles, slopes, isometric maps (`skill/tiles.md`); `input ... players N`, scripted/replay Pad handlers; UI `image clip`, per-column grid widths, `Ui.free?`, kerning, text input, UI words in Kiln test blocks (scenario files play them); K004 inside `kiln check` (only `kiln fmt --check` reports it), K107, K202, a token-level `--trace` (it traces word calls), hash ids (`move#a41c`), `.d.ts` generation; mutation `# kiln: equivalent` markers and `--changed`; proofs: f32 arithmetic in `kiln prove` (it comes back unknown), invariants in imported modules, k-induction and liveness beyond soft-locks (`skill/proofs.md`).
