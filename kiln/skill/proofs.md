# Proofs: refinement types, asserts, loop invariants, lemmas, world invariants, f32

Read this to state and machine-check facts about a Kiln program with `kiln prove` (MCP `kiln_prove`): refinement types (`refine Slot i32 [ ... ]`), `requires`/`ensures` proved for **all** inputs, `[ ... ] assert`, loop invariants and measures, lemmas proved by induction, invariants of the whole game for every reachable state, f32 bounds, unbounded `int` specs, lemma patterns (SMT triggers) and `calc` chains; or when you see K214–K217 or K220–K227. Contracts themselves are in `SKILL.md`; props and scenarios in `skill/testing.md`.

**How it works.** `kiln prove` compiles the program in a *proof build* and runs every word's wasm (the code the game runs) on symbolic inputs with the Z3 solver: i32 is 32-bit two's complement (wraparound, shifts mod 32, `i/` and `imod` trap), f32 is IEEE binary32. Each check is an **obligation**: `proved` (for every input), `counterexample` (Z3's inputs, replayed as a one-case `prop`), or `unknown` (with `why`). Everything in this file except `requires`/`ensures` and `invariant` is **erased** from normal builds: `kiln build`, `kiln test` and the game compute exactly what they computed without it (the same bytes).

```sh
bun run src/cli.ts prove game.kiln                  # --words, --explore and --induct
bun run src/cli.ts prove game.kiln --words --word step,clamp-hp
```

Kiln prints one JSON object per line, then `{"summary":true,...}`. Without `--strict` the command exits 1 for a counterexample, a K214, or any obligation **you wrote to be proved** (a refinement, assert, loop invariant, decreases, lemma) that is not `proved`. Ordinary runs cache each result using the code the word reaches. Set `KILN_PROVE_CACHE=0` to turn off the cache.

## 1. Refinement types

`refine Name Base [ pred ]` is `Base` restricted to the values where `pred ( Base -- bool )` holds (the value is on the predicate's stack). The base is `i32 u32 f32 bool Entity` or another refinement. On the stack a refined value is just its base (`s 1 i+` is an i32); the refinement is checked at the **boundaries**:

- a word's input of a refined type is a `requires` (callers prove it), an output an `ensures` (the word proves it). A record or component input with a refined field gets one for that field;
- a resource field of a refined type is the invariant `refine-<Res>-<field>`, a component with a refined field the invariant `refine-<Comp>`: `reset` must establish it and every tick keep it (`--induct`), and words may assume it on entry.

They are contracts: checked in debug builds (`kiln test`) like any `requires`, erased in release, proved by `kiln prove`.

```kiln prove
refine Slot i32 [ :> s  s 0 i>=  s 16 i<  and ]
: get ( xs:i32[16] s:Slot -- i32 )  s xs len i<  [ xs s at ]  [ 0 ]  if ;   # the index is proved in range
: next-slot ( s:Slot -- Slot )  s 15 i<  [ s 1 i+ ]  [ 0 ]  if ;             # proved: the result is a Slot
: third ( xs:i32[16] -- i32 )  xs 3 get ;                                    # proved: 3 is a Slot
test next { 15 } [ next-slot ] => { 0 } ;
```

```kiln prove=K220
refine Slot i32 [ :> s  s 0 i>=  s 16 i<  and ]
: bad-next ( s:Slot -- Slot )  s 1 i+ ;
```

```json
{"word":"bad-next","check":"output is a Slot (refinement)","status":"counterexample","error":"K220 refinement-refuted","inputs":{"s":"15"},"prop":"prop prove-bad-next given { 15 } [ bad-next ] runs 1 ;","fix":"..."}
```

Paste the `prop`: it fails (K201) until the word is fixed. Refine scalars only; for a relation between fields (`ripe` only when `planted`) write an `invariant` (The whole game, below) or an `ensures`.

## 2. Contracts that say more: names, `old`, quantifiers, ghost words

- **Names.** A clause that names an input or output starts with an empty stack: `( hp:i32 lo:i32 hi:i32 -- r:i32 ) requires [ lo hi i<= ] ensures [ r lo i>=  r hi i<= and ]`.
- **`[ Res.field ] old`** in an `ensures` is the field's value before the call (`[ Clock.get ] old` for a single-value resource).
- **`lo hi [ q ] forall`** / **`exists`** `( i32 i32 q -- bool )`: q `( i32 -- bool )` holds for every / some i in lo..hi-1. At run time it is a loop (keep ranges small in code that runs every tick); to the prover it is a quantifier, so an `ensures` or `requires` over a whole array is proved and used without unrolling.
- **`ghost : name ...`**: a pure word (no effects) that only proof code may call: contracts, invariants, `[ ... ] assert`, `[ ... ] ghost`, lemmas, other ghost words (else K226). Ghost words may recurse (give them `decreases`: Lemmas and induction); the prover treats a recursive pure word as a function symbol and unfolds it once per use.

```kiln prove
resource Score { points:i32 }
: all-small ( xs:i32[8] -- bool )  0 xs len [ :> i  xs i at 100 i< ] forall ;
: first ( xs:i32[8] -- r:i32 )  requires [ xs all-small ]  ensures [ r 100 i< ]  xs len 0 i>  [ xs 0 at ]  [ 0 ]  if ;
: add ( k:i32 -- ) +Score  requires [ k 0 i>=  Score.points 1000000 i<  and ]  ensures [ Score.points [ Score.points ] old i>= ]
  Score.points  k 1000 imod  i+  Score.set-points ;
test first-1 { [ 4 5 ] i32[8] } [ first ] => { 4 } ;
```

## 3. `assert` and `assume`

`[ q ] assert` inside a word states a fact at that point: q `( -- bool )` reads values by name (an empty stack). `kiln prove` proves it from what is known there (K221 if not), and it is known afterwards: a stepping stone for a fact Z3 can't see at once. `[ q ] assume` is taken as true without proof and reported loudly (K225 warning); `admit` assumes false (everything after it is "proved"). Both are escape hatches for an unfinished proof: the guard refuses adding them.

```kiln prove
: halve ( x:i32 -- i32 )  requires [ x 0 i>= ]  [ x 2 i/ x i<= ] assert  x 2 i/ ;
```

```kiln prove=K221
: wraps ( x:i32 -- i32 )  [ x 1 i+ x i> ] assert  x ;   # x = 2147483647: x + 1 wraps
```

## 4. Loops: invariants and measures

Without help the prover unrolls a loop 16 times and then over-approximates (anything it writes may hold any value), so facts about long loops come back `unknown`. `[ inv ] invariant` right before a `times` or `while` makes it inductive instead: the prover checks inv **on entry** and that **one iteration keeps it** from any state where it holds (and the loop goes on); after the loop it knows inv (and the exit condition). For `n [ body ] times` the invariant sees `( ..a i -- ..a bool )`: the loop's stack and the index, 0..n (n after the last iteration); for `while` it is `( ..a -- ..a bool )`, like the condition. `[ m ] decreases` (while loops) is an i32 measure `( ..a -- ..a i32 )` that is >= 0 and smaller after every iteration: the loop ends, and when the measure starts below N, `while max N` can't run out (K207 proved).

```kiln prove
: sum-to ( n:i32 -- r:i32 )
  requires [ n 0 i>=  n 100 i<=  and ]
  ensures [ r 0 i>= ]
  0  [ :> i  dup :> acc  i 0 i>=  acc 0 i>= and  acc i 100 i* i<= and ] invariant  n [ i+ ] times ;
: count-to ( n:i32 -- i32 )
  requires [ n 0 i>=  n 100 i<=  and ]
  0  [ dup :> x  x 0 i>=  x n i<= and ] invariant  [ dup :> x  n x i- ] decreases
  [ dup n i< ] [ 1 i+ ] while max 1000 ;
test sum-5 { 5 } [ sum-to ] => { 10 } ;
```

A K222 says which half failed. *Holds when the loop starts* comes with a replayable prop. *Is kept by every iteration* means: some state where the invariant holds goes one iteration and breaks it; that state may not be reachable, so the invariant may just be **too weak**: say what the loop keeps true about every value it changes (bounds of the index, the accumulator, the array length).

```kiln prove=K222
: weak ( n:i32 -- r:i32 )  requires [ n 0 i>=  n 100 i<=  and ]  ensures [ r 0 i>= ]
  0  [ drop dup 0 i>= ] invariant  n [ i+ ] times ;   # says nothing about i: i may be negative
```

## 5. Lemmas and induction

`lemma name ( inputs -- ) requires [ ... ] ensures [ ... ] decreases [ m ]  proof ;` is a theorem: for all inputs that meet `requires`, `ensures` holds. Its body is the **proof**, ordinary Kiln that never runs: call other lemmas (their `ensures` is then known), split cases with `if`/`match`, `[ ... ] assert` intermediate facts. A lemma that calls **itself** is a proof by induction: the recursive call's `requires` must hold and its `ensures` is the induction hypothesis; `decreases [ m ]` (an i32 >= 0 that is smaller at every recursive call, K223 if not) makes it well-founded. Use a lemma from a word with `[ ... ] ghost` (a block of proof steps, `( -- )`, erased): `[ n tri-bound ] ghost`.

```kiln prove
ghost : tri ( n:i32 -- i32 )  decreases [ n ]  n 0 i<=  [ 0 ]  [ n 1 i- tri  n i+ ]  if ;   # 0 + 1 + ... + n
lemma tri-bound ( n:i32 -- )
  requires [ n 0 i>=  n 1000 i<=  and ]
  ensures [ n tri 0 i>=  n tri  n n i*  i<=  and ]
  decreases [ n ]
  n 0 i>  [ n 1 i- tri-bound ]  when ;                     # induction on n
: uses-it ( n:i32 -- i32 )  requires [ n 0 i>=  n 10 i<=  and ]  [ n tri-bound ] ghost  [ n tri 100 i<= ] assert  n ;
```

Without the upper bound the lemma is false: `tri` overflows i32 for a large n, and the prover says so (K221, exact: no approximation on the path). Recursive words need `decreases` (else K224 *terminates*). The eval reference `eval/reference/garden.kiln` proves `growth-bounded`: k ticks of the game's real `grow` raise a crop's growth by at most k, by induction on k over a ghost `grow-n`.

## 6. The whole game: invariants for every reachable state

`invariant name [ ... ]` (a top-level item, `( -- bool )` over the game state: resources and World queries `count sum min max any all first`) must hold in every state the game can reach. A refined resource field or component (Refinement types) adds one. Three tools check them:

- **`--explore`**: every state reachable from `reset` over the declared actions, breadth-first, up to `--depth` (default 20): a failure comes back as the **shortest** input script, a ready-to-save scenario (K214). Also reachable traps and soft-locks (K215).
- **`--induct`**: induction over `tick`: `reset` establishes it, and from **any** state where it holds, every tick (with any input) keeps it: then it holds forever. `not-inductive` comes with a **cti** (counterexample to induction), triaged by the explorer: `reachable: true` (with the scenario) means a real bug; `reachable: false` means the invariant is too weak to prove by induction: strengthen it (K217).
- **Per entity, per word.** A system is a word over one entity's components: a refined component makes every system that takes it assume the refinement and every system that makes one prove it, so the world invariant follows entity by entity, with no unrolling over entities. Frames are exact: a callee is inlined, so whatever it leaves unchanged stays known (a call more than 12 deep, or an impure recursive one, loses every fact about memory).

```kiln prove
const MAX-ENTITIES 4
const WATER 120
refine Moisture i32 [ :> m  m 0 i>=  m WATER i<=  and ]
component Crop { growth:i32 moisture:Moisture }
input Pad { water:pressed }
system soak ( c:Crop -- Crop ) +Pad  c  Pad.water-pressed?  [ WATER >>moisture ]  when ;
system dry ( c:Crop -- Crop )  c  c.moisture 0 i>  [ c.moisture 1 i- >>moisture ]  when ;
system seed ( -- Crop )  0 0 Crop ;
: reset ( World -- World )  [ seed ] each ;
: tick ( World -- World ) +Pad  [ soak ] each  [ dry ] each ;
export reset tick
```

Here every system is proved to return a `Moisture` from a `Moisture` (`--words`), and `refine-Crop` is inductive (`--induct`). Invariants that relate fields (`ripe` only when `planted`) or resources and entities are written as `invariant`s; good ones are ranges, implications, conservation (`bag len <= bought`) and budgets (`[ enemy? ] count MAX-ENEMIES i<=`), one idea each. Every scenario run also checks every invariant after every tick (K214 with the tick), and the guard refuses weakening one.

```kiln expect=K113
resource Farm { coins:i32 }
: spend ( -- ) +Farm  Farm.coins 1 i- Farm.set-coins ;
invariant cheap [ spend  Farm.coins 0 i>= ]   # K113: an invariant only reads the state
```

## 7. f32

f32 is IEEE binary32 exactly as wasm computes it (Z3's floating-point theory): round to nearest even, `-0.0 = 0.0`, every comparison with a NaN false (`f=` too), `fmin`/`fmax` return NaN if either input is, `f>i` saturates (NaN gives 0). A NaN result may be any NaN (wasm leaves its bits open). So bounds proofs must say what happens to NaN and infinities, and the prover finds the case you forgot:

```kiln prove=K216
: clamp01 ( x:f32 -- r:f32 )  ensures [ r 0.0 f>=  r 1.0 f<=  and ]  x 0.0 fmax 1.0 fmin ;   # x = NaN: r is NaN
```

```kiln prove
const W 960.0
refine Coord f32 [ :> x  x 0.0 f>=  x W f<=  and ]
refine Axis f32 [ :> a  a -1.0 f>=  a 1.0 f<=  and ]
: onto-track ( x:f32 -- r:Coord )  x x f=  [ x 0.0 fmax W fmin ]  [ 0.0 ]  if ;
: step ( x:Coord a:Axis -- r:Coord )  x  a 300.0 f*  1/60 f*  f+  onto-track ;
```

The input record gives `axis` actions in -1..1 and never NaN, and the prover knows it. `examples/proofs/glide.kiln` is a whole game proved this way (the paddle never leaves the track). FP problems are hard for the solver: a nonlinear one (`b a f- t f* a f+` over ranges) may time out after 4 s and comes back `unknown` (K224 when you asked for it), never `proved`. Help it with a clamp the prover can see, or a range `assert` first. `fsin fcos fatan2 fmod`, `u32>unit` and f64 code (text formatting) are not modeled: their results are any value (sound, may make a proof `unknown`).

## 8. `int`: what the i32 code means, in mathematical integers

`int` is an unbounded integer (Z3's Int) for **specifications only**: ghost words, lemmas, `requires`/`ensures`, `assert`, loop invariants, `decreases` measures, quantifier bounds and refinements may use it; code that runs may not (K226: also tests, props, world invariants and resource/component/record fields). It is never compiled into a game: a ghost word, lemma or clause that uses int is type-checked and left out of every build but the proof build (the same bytes as without it), so an `ensures` that uses int is checked by `kiln prove` only, never at run time.

- Literals: digits and `n`: `0n`, `-3n`, `4294967296n`. `nat` is `int` that is `>= 0` (a refinement, declared for you).
- Words: `int+ int- int* int/ intmod intmin intmax intneg intabs`, `int= int< int<= int> int>=` (as `i+ ... i>=` for i32, `f+ ...` for f32).
- `int/` and `intmod` are **Euclidean**, as in F* and SMT-LIB: `intmod` is in `0 .. |b|-1` and `a = b*(a int/ b) + a intmod b` (`-7n 2n int/` is `-4n`, `-7n 2n intmod` is `1n`). The divisor must not be 0: an obligation (K221).
- Conversions are exact: `i32>int` (signed), `u32>int` (unsigned), and `int>i32`, whose value must be in i32 range: an obligation (K221).

The point is to say what wrapping i32 code computes: "this sum doesn't overflow", "the result is the true value".

```kiln prove
: clamp-hp ( hp:i32 lo:i32 hi:i32 -- r:i32 )
  requires [ lo hi i<= ]
  ensures [ r i32>int  hp i32>int lo i32>int intmax  hi i32>int intmin  int= ]   # the true clamp
  hp lo i<  [ lo ]  [ hp hi i>  [ hi ]  [ hp ]  if ]  if ;
: add-exact ( a:i32 b:i32 -- r:i32 )
  requires [ a i32>int b i32>int int+ :> s  s -2147483648n int>=  s 2147483647n int<= and ]   # the sum fits
  ensures [ r i32>int  a i32>int b i32>int int+  int= ]                                    # so i+ doesn't wrap
  a b i+ ;
test clamp { 150 0 100 } [ clamp-hp ] => { 100 } ;
```

Without the `requires`, `add-exact` is refuted (`a = b = 2^30`: `i+` wraps), and an `int>i32` of a value that may not fit is K221:

```kiln prove=K221
: twice ( x:i32 -- i32 )  [ x i32>int 2n int* int>i32  x 2 i* i= ] assert  x 2 i* ;   # x = 2^30: 2x is no i32
```

Nonlinear int facts (`n * (n + 1)`) are fine in ghost words and lemmas over int inputs (Z3's nonlinear arithmetic); mixing them with i32 code works best through a lemma, as below. `lo hi [ q ] forall` with int bounds quantifies over ints, and a `decreases` measure may be an int.

## 9. Patterns: lemmas Z3 uses by itself

A lemma is used where you call it. With `pattern [ term ]` (F*'s SMTPat) it is also an **axiom**: "for all inputs, `requires` implies `ensures`", which Z3 instantiates by itself for every term that matches: `pattern [ n sum ]` fires at each `t sum` in any proof. The term is one call of a ghost word on the lemma's inputs (it must name every input; K100 if not). Every word gets the pattern lemmas; a ghost word or lemma only those declared **before** it (so two lemmas can't prove each other). The lemma itself must still be proved; until it is, everything that used it rests on it (`kiln prove` fails on the lemma).

```kiln prove
ghost : sum ( n:int -- int )  decreases [ n ]  n 0n int<=  [ 0n ]  [ n 1n int- sum  n int+ ]  if ;   # 0 + 1 + ... + n
lemma sum-closed ( n:nat -- )
  ensures [ n sum 2n int*  n n 1n int+ int*  int= ]          # 2 * sum n = n (n + 1)
  pattern [ n sum ]
  decreases [ n ]
  n 0n int>  [ n 1n int- sum-closed ]  when ;                  # induction on n
lemma sum-bound ( n:nat -- )                                    # proved from sum-closed's pattern alone: no call
  requires [ n 46340n int<= ]  ensures [ n sum 1073741823n int<= ]  pattern [ n sum ]  ;
: sum-to ( n:i32 -- r:i32 )                                     # the i32 loop never overflows: r is the true sum
  requires [ n 0 i>=  n 46340 i<= and ]
  ensures [ r i32>int  n i32>int sum  int= ]
  0  [ :> i  dup :> acc  i 0 i>=  i n i<= and  acc i32>int  i i32>int sum  int= and ] invariant
  n [ 1 i+ i+ ] times ;
test sum-4 { 4 } [ sum-to ] => { 10 } ;
```

Each step of the loop adds `i + 1` to `acc`; the invariant says `acc` is exactly `sum i`, which is only possible if no `i+` wrapped: `sum-bound`, instantiated at `(i+1) sum`, keeps it below 2^30. Without `pattern` on `sum-closed`, `sum-bound` comes back K224. A `forall` takes a pattern too, written before it: `[ :> k  k f ] pattern  0n n [ :> k  k f k int= ] forall`.

**Matching loops.** A pattern whose `ensures` makes a new matching term (`pattern [ n f ]` with `ensures [ n f  n 1n int+ f int<= ]`: each instance makes `(n+1) f`, which matches again) can instantiate forever. Z3 stops at the solver timeout (4 s): the obligation comes back `unknown` (K224), never a hang. Pick a term that the `ensures` doesn't grow (`[ n sum ]` with `sum n` facts), or call such a lemma explicitly.

## 10. `calc`: a chain of steps

`[ [ a ] rel [ b ] rel [ steps ] [ c ] ... ] calc` proves `a rel b`, then `b rel c`, ... each step its own obligation (K221 names the step: `calc step 2 of 3: ...`); `[ steps ]` before a term is an optional proof block for the step that ends there (lemma calls, as in `[ ... ] ghost`). Afterwards every step is known, so `a rel ... c` follows. `rel` is any `( T T -- bool )` word: `int= int<= i< f<=`, or a ghost word.

```kiln prove
ghost : sq ( x:int -- int )  x x int* ;
: square-step ( a:i32 -- )  requires [ a 0 i>=  a 1000 i<= and ]
  [ [ a i32>int 1n int+ sq ]  int=  [ a i32>int sq  2n a i32>int int* int+  1n int+ ]
                              int<= [ a i32>int sq  2001n int+ ] ] calc ;
```

```kiln prove=K221
ghost : sq ( x:int -- int )  x x int* ;
: wrong-step ( a:i32 -- )  [ [ a i32>int 1n int+ sq ]  int=  [ a i32>int sq  1n int+ ] ] calc ;   # forgot 2a
```

**Quantifiers over entities.** World invariants already quantify over every live entity: `[ c.moisture 0 i>= ] all` and `any` (The whole game); `--induct` proves them over n symbolic entities. A symbolic `forall` over an unbounded set of entities would need a new memory model for columns, so there is none.

## Reading the output

```json
{"word":"step","status":"proved","checks":["output is a Coord (refinement)"]}
{"word":"wraps","check":"assert [ x 1 i+ x i> ] (line 1)","status":"counterexample","error":"K221 assertion-refuted","inputs":{"x":"2147483647"},"prop":"prop prove-wraps given { 2147483647 } [ wraps ] runs 1 ;","fix":"..."}
{"word":"lerp","check":"ensures [ ... ]","status":"unknown","error":"K224 not-proved","why":"solver gave up (timeout; f32 arithmetic is expensive for it)","fix":"..."}
```

| Code | When | Fix |
|---|---|---|
| K216 contract-refuted | inputs that break an `ensures`, a callee's `requires`, an array index (K204), `while max N` (K207), or make `i/`/`imod` divide by 0 | fix the word or its contract; paste the `prop` |
| K220 refinement-refuted | a value of a refined type that is not in it (an output, or an argument) | guard it, or `requires` on the word |
| K221 assertion-refuted | an `assert`, a `calc` step, a lemma's `ensures`, or a lemma's `requires` at a call; an `int>i32` out of range, an `int/`/`intmod` by 0 | fix the code, or add proof steps |
| K222 loop-invariant-refuted | false on entry, or not kept by an iteration | fix or strengthen the invariant |
| K223 no-termination | a `decreases` measure that is negative or doesn't decrease | a measure that does |
| K224 not-proved | an obligation you asked for came back `unknown` (`why`) | split it: asserts, a lemma, an invariant, `requires` |
| K225 assume-used (warning) | an `assume` or `admit` the proof depends on | prove it and remove it |
| K226 ghost-in-code (compile) | a ghost word or lemma called from code that runs; `int` in code that runs (tests, world invariants and fields too) | call it inside `[ ... ] assert` / `[ ... ] ghost`; compute with i32 and state what it means with `i32>int` in a contract |

A counterexample is **replayed** before it is reported: the prover appends the one-case `prop` to the file, runs it in a proof build, and only if it hits the same check is it called one (a recursion too deep to replay, or a measure, which has no run-time check, is reported when the path had no approximation). `unknown` keeps the run-time checks; its `why` is one of: a loop past its unroll limit without an invariant, a call too deep or recursive and impure (its result is any value), an unmodeled operation (above), a witness that did not trap when replayed (the check depends on state the inputs don't set: props start from initial resources), a `World` or table input (no prop), the budget (3 s per word), or a solver timeout.

**Words, not games.** A word's obligations are for every input of its types, not just the ones today's callers pass. `examples/tiles`' `kind-of ( g:i32 -- TileKind ) g info len i< [ info g at .kind ] [ Open ] if` was refuted with a negative `g`; a guard (`g 0 i>= g info len i< and`) or a `requires` that callers prove fixes it.

## The modes

```sh
bun run src/cli.ts prove game.kiln --explore --depth 30 --hold 10 --ignore Run.time --save
bun run src/cli.ts prove game.kiln --induct
bun run src/cli.ts build game.kiln -o out.wasm --elide-proved   # drop the K204 checks proved unnecessary
```

- **`--words`**: every word with a function of its own, on symbolic inputs (a `bool` is 0/1, an enum names a variant, an array's `len` is at most its capacity): its `ensures` given its `requires`, the `requires` of every word it calls at every call, its array indices, `while max N`, divisions, and everything of the sections above. Checks inside callees are theirs (proved when they are analyzed), so here they are assumed; data tables are read-only, so their lengths and rows are known.
- **`--explore`**: from `reset` (n = `--entities`), breadth-first over input records, each held `--hold` ticks (default 1). The alphabet: each `pressed`/`held` action off or on, each `axis` at -1, 0, 1, each `point` at none or a 4x3 grid over the 960x540 viewport (x 120 360 600 840, y 90 270 450); all combinations when at most 64, else records with at most 2 actions changed. States are deduplicated by snapshot; `complete: true` means every state reachable with this alphabet was checked (a proof for it), else `up_to` says how deep. `--ignore Res.field,Col.x` leaves a tick counter out of the state key (an abstraction you choose). `--save` writes each failing scenario next to the game: it is a regression test until the code is fixed. K215 soft-lock (warning): a reachable state where no input changes anything for 8 more steps (`certain` when it loops).
- **`--induct`**: as in The whole game, over all memory (every resource, column and the input record) with n entities.
- **`--elide-proved`** (build): leaves out each K204 bounds check proved in range when nothing the proof assumed is unproved (the run was complete, every word it reaches is fully proved, it needs only resources and World, and every caller proved its `requires`). It never changes the state: the same ticks give the same memory.

```json
{"invariant":"moisture-in-range","status":"fails","error":"K214 invariant-failed","depth":3,"ticks":3,"scenario":{"name":"invariant moisture-in-range fails","entities":4,"script":[{"ticks":1,"input":{"aim":[120,90],"plant":true}},{"ticks":1,"input":{"aim":[120,90],"water":true}},{"ticks":1,"input":{"aim":[120,90],"water":true}}],"expect":[{"label":"holds","at":3,"invariant":"moisture-in-range"}]},"fix":"..."}
{"invariant":"ripe-is-planted","induction":"inductive","holds":"every reachable state","by":"reset establishes it and every tick keeps it"}
{"invariant":"hp-ok","induction":"not-inductive","cti":{"Hp[0]":0},"error":"K217 not-inductive","reachable":true,"scenario":{...}}
```

## Strict mode

Use `--strict` in CI when success must mean the selected checks passed. For example, the first command checks Glide's word contracts and proves its paddle stays on the track after reset and every tick. The second checks just one word and its dependencies.

```sh
bun run src/cli.ts prove examples/proofs/glide.kiln --strict --words --induct
bun run src/cli.ts prove examples/proofs/glide.kiln --strict --words --word step
```

Exit **0** means the selected checks passed, **1** means a check failed or remains open, and **2** means invalid CLI arguments. The equivalent MCP call uses `kiln_prove` with `strict: true`. Ordinary runs keep their existing exit rules and cache. Strict runs compute fresh results.

- **Words.** `--word` selects the roots. Kiln also checks the helpers they call, including imports, contract predicates and pattern lemmas used as axioms. An explicit `requires` still defines the allowed inputs. To verify that callers supply those inputs, include the callers. An `assume` or `admit` (K225), an unknown or skipped word (K224), a missing name, or a selected word with no checks fails the run. Kiln reports dependent checks as `conditional` (K227) and excludes them from the proved count.
- **Induction.** Both reset and the step must pass. The step checks the transition with debug contracts erased. A possible trap or solver limit leaves the step unknown. A counterexample to induction (K217) fails even if the explorer cannot reach it. Strict mode reports `reachable: true` only with a concrete violation. `reachable: false` is scoped to `up_to`. Strict word proofs use world refinements only when the same run establishes them by induction.
- **Exploration.** The frontier must empty for the chosen input alphabet, entity count and hold duration. Kiln checks intermediate ticks of a held input and continues after an invariant fails. A depth, state or time limit with work left fails the run (K227). Increase `--depth`, `--states` or `--ms`, or select `--words --induct` to require just those proofs. Strict exploration rejects `--ignore`. Soft-lock warnings (K215) remain advisory.

With no mode flags all three modes run. A run with no claims fails. A successful word can list its input `requires` and verified `dependencies`. The final JSON line includes `strict`, `failed`, `modes`, `limits` and `coverage`. Execution and query times are per word or invariant and per solver call respectively. `--ms` controls the exploration budget. Inspect `coverage.skipped` for words the prover could not analyze and `coverage.withoutChecks` for words without obligations. Helpers with no checks are allowed unless explicitly selected.

Automatic field checks currently stop at array elements and enum payloads. Strict mode identifies such unchecked refinements in the selected signatures or world, even if another claim passed. An explicit invariant can catch a bad value, but the prover cannot establish that it covers every missing automatic check.

`kiln build --elide-proved` uses the strict word checks to decide which array bounds checks can be removed. An unproved assumption in a helper, a predicate or a caller responsible for a precondition keeps the affected checks in the build.

## How to use it

1. Put the facts that matter in types and contracts as you write: refine indices and ranges (`refine Slot i32`), `requires` on helpers that index, `ensures` on what a word promises. Run `kiln prove game.kiln --words`; paste each counterexample's prop and fix the word.
2. Write the game's invariants next to `export`. `--explore` finds the shortest input script that breaks one; `--induct` proves it for all time, or says how to strengthen it.
3. When a fact needs reasoning Z3 can't do in one step: `assert` the stepping stones, give loops invariants, state the general fact as a lemma (by induction when it is about n steps) and call it in `[ ... ] ghost`.
4. Never weaken a refinement, invariant or contract to make a proof pass, and don't leave `assume`/`admit`: the guard refuses both. Fix the code.
5. Keep `kiln test` green: scenarios check the invariants on every tick, debug builds check contracts and refinements on every call.

## What is trusted

A `proved` rests on: **Z3** (the solver); the **encoder** (`src/smt.ts`: wasm semantics in SMT: i32 bitvectors, wraparound, shifts mod 32, division traps, IEEE f32, memory as an array of 32-bit words); and the **compiler front end** (`src/compile.ts`: the proof build is the same code as the game's plus the checks, so a front-end bug that miscompiles a word is proved about faithfully). `test/prove-diff.test.ts` runs every modeled i32/f32 operation on the engine and through the encoding, on random and edge inputs (NaN, ±0, ±inf, subnormals, INT_MIN, shifts past 31), and requires the same result; `test/prove-spec.test.ts` checks that proof code is erased (identical bytes); `test/prove-int.test.ts` runs every int operation and conversion (and i32>int of i32 arithmetic) through the encoding against BigInt. `i32>int` of i32 arithmetic is translated to the same Int arithmetic wrapped into i32 range ((x + 2^31) mod 2^32 - 2^31), with exact order facts between the i32 values it rests on, so Z3 rarely has to reason about bit-vector to integer conversion. Not modeled (any value, so sound but maybe `unknown`): i64/f64 and narrow loads (text helpers), `fsin fcos fatan2 fmod`, Box3D and other extern ports, memory.grow, bulk memory. Not covered: invariants of imported modules, `ui` layout, liveness beyond soft-locks ("eventually"), multi-tick induction (k-induction), and refinements of records, enums or arrays as a whole (refine their scalar fields).
