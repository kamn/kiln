# Modules and the std library

A program can span files. `use` lines go at the top of a file (anywhere works; position only orders the code):

```
use "lib/collide.kiln"     # a path relative to THIS file, quoted, ending in .kiln
use std.math               # a standard module: kiln/std/math.kiln
```

- **Plain imports** bring public names into scope directly. With `use std.math`, call `lerp`. Two declarations with the same visible name give **K122 name-clash**, including both locations.
- **Qualified imports** give a module a local alias. Use `use std.math as Math` to call `Math.lerp` or `Math.v2.dot`. A relative path works too, for example `use "stats.kiln" as Stats`. Write `p:Stats.Player`, `Stats.Player[Stats.LANES]`, `+Stats.Run`, `Stats.Run.points` or `!Stats.Empty`. Choose a distinct alias without dots. An alias only applies in its own file. It includes public names the module imports without an alias.
- Multiple paths to the same file share one copy of its code, types and state. The compiler prefers the plain name when available, then the first shortest qualified name. This name appears in the host bindings and save paths. Keep aliases on saved resources stable.
- **`private`** before `:`, `record`, `enum` (its variants too) or `const` keeps the item to its own file; using it from another file is **K123 private-name**. **Private names are scoped to their module:** an imported module's privates never clash with your names or another module's privates (your private or public `walk` next to std.grid's private `walk` is fine). Inside compiler output (an error in the module, `inferred`) such a name reads `walk~grid` (name~module). Only public names share the one namespace (K122). One exception: a module private that the same module also uses as a local name (`walk:i32`, `:> walk`) stays unscoped, so it can still clash.
- **Each module is linked once**, at its first `use` (a diamond import is fine). A module that imports itself, or files that import each other, is **K121 import-cycle** with the `cycle` chain. A missing file or std module, or `use foo` without quotes or `std.`, is **K120 unresolved-import** (the fix lists the std modules).
- **Only what you use is compiled.** An imported item nothing refers to is dropped (an unused word isn't even type-checked), so importing a module costs nothing until you call it. Check a module on its own with `kiln check`/`kiln test` on its file; the edit hook does that.
- **Tests, props and exports of an imported module are dropped** from the program. They run when the module is the file you test (`bun run src/cli.ts test sim/combat.kiln`), or **all at once: `kiln test game.kiln --all`** runs the entry's tests, then each imported non-std module's tests and props exactly as `kiln test <module>` would (the module compiled as its own entry, so with its own first layer), named `module:test` with the module's path from the entry's directory: `{"test":"sim/combat:graze","status":"pass"}`. A module that doesn't compile is one failed result, `{"test":"sim/combat:*","status":"fail","error":"compile","errors":[...]}`. Without `--all`, a run whose imports have tests prints `{"hint":"imported modules have tests this run left out","modules":[{"module":"sim/combat","tests":15}],"fix":"kiln test game.kiln --all runs them too"}` before the summary. Only the file you pass to `kiln build`/`test`/`check` exports.
- **Layers:** the entry file's first layer stays the default (for exports without `with`, and tests). An imported layer is used by name: `export tick with Sixes`, `[ ... ] Sixes provide`. Handlers are imported like words; a layer anywhere can name a handler from any file.
- **Errors in an imported file** carry `"file"` (relative to the working directory) and that file's `at.line`. `kiln check` lists the files it read: `{"ok":true,...,"imports":["std/grid.kiln","std/tween.kiln"]}`.
- Paths in `font` and `asset` declarations resolve against the entry file's directory, as before.

```kiln
use std.math
use std.tween
component Pos v2
: halfway ( a:Pos b:Pos -- v2 )  a b 0.5 v2.lerp ;                    # v2.lerp from std.math
: glide ( a:f32 b:f32 t:f32 -- f32 )  a b  t ease-cubic-in-out  lerp ;
test halfway-it { 0.0 0.0 Pos  4.0 2.0 Pos }  [ halfway ]  =>  { 2.0 1.0 v2 } ;
test glide-q    { 0.0 8.0 0.25 }  [ glide ]  =>  { 0.5 } ;
```

```kiln
use std.math as Math
: lerp ( -- i32 )  17 ;
test local-and-library { }  [ lerp  2.0 8.0 0.5 Math.lerp ]  =>  { 17 5.0 } ;
```

```kiln expect=K122
use std.math
: lerp ( a:f32 b:f32 t:f32 -- f32 )  a ;    # K122. Give std.math an alias to keep both words.
```

```kiln expect=K123
use std.tween
: half ( -- f32 )  -1.0 tween-exp2 ;          # K123: tween-exp2 is private to std/tween.kiln
```

```kiln
use std.grid
private : walk ( n:i32 -- i32 )  n 1 i+ ;      # fine: std.grid's private walk is its own
test walk-it { 1 }  [ walk ]  =>  { 2 } ;
```

## The standard library (`kiln/std/`, written in Kiln, each file with its own tests)

**`use std.math`** (built-ins like `fclamp fsin fatan2 v2.len` need no import):

| Words | Signature |
|---|---|
| `clamp` / `clamp01` | `( x lo hi -- f32 )` / `( x -- f32 )` |
| `lerp` / `inv-lerp` | `( a b t -- f32 )` / `( a b x -- f32 )` t such that lerp(a, b, t) = x |
| `remap` | `( x a0 a1 b0 b1 -- f32 )` |
| `smoothstep` | `( e0 e1 x -- f32 )` 0 below e0, 1 above e1 |
| `sign` | `( x -- f32 )` -1.0, 0.0 or 1.0 |
| `wrap` | `( x lo hi -- f32 )` into [lo, hi) |
| `approach` | `( x target step -- f32 )` move toward target by at most step |
| `PI TAU` | consts |
| `deg>rad rad>deg wrap-angle` | `( f32 -- f32 )`; wrap-angle is into [-PI, PI) |
| `angle-diff` / `lerp-angle` | `( a b -- f32 )` shortest signed turn / `( a b t -- f32 )` |
| `v2.dot v2.cross` | `( v2 v2 -- f32 )` (cross = z of the 3D cross) |
| `v2.normalize v2.perp v2.neg` | `( v2 -- v2 )`; normalize of (0,0) is (0,0) |
| `v2.rotate` / `v2.clamp-len` | `( v a -- v2 )` / `( v max -- v2 )` |
| `v2.lerp` | `( a b t -- v2 )` |
| `v2.from-angle` / `v2.angle` | `( a -- v2 )` / `( v -- f32 )` |
| `v3.dot` / `v3.cross v3.lerp v3.normalize` | `( v3 v3 -- f32 )` / `( v3 v3 -- v3 )` `( a b t -- v3 )` `( v3 -- v3 )` |

| `round` / `ceil` / `fract` | `( f32 -- f32 )`: nearest, a tie up (`-0.5` → `0.0`) / up / `x - floor x` in [0, 1) |
| `round>i` | `( f32 -- i32 )` round then `f>i` |
| `div-floor` / `mod-floor` | `( a b -- i32 )` towards -infinity: `-1 4 div-floor` is -1, `-1 4 mod-floor` is 3 (the sign of b); b = 0 traps like `i/` |
| `clamp-int` | `( x lo hi -- i32 )` |

Inputs accept any v2/v3 component (`Pos`); results are plain `v2`/`v3` (convert with the constructor: `r.x r.y Pos`). For i32 min/max/abs use the built-in generic `nmin nmax nabs`.

**`use std.tween`**: every `ease-*` word is `( t:f32 -- f32 )`, 0 → 0 and 1 → 1: `ease-linear ease-quad-in ease-quad-out ease-quad-in-out ease-cubic-in ease-cubic-out ease-cubic-in-out ease-back-in ease-back-out ease-back-in-out ease-elastic-in ease-elastic-out ease-bounce-in ease-bounce-out`. Plus:

| Words | Signature |
|---|---|
| `enum Ease` | `Linear QuadIn QuadOut QuadInOut CubicIn CubicOut CubicInOut BackIn BackOut BackInOut ElasticIn ElasticOut BounceIn BounceOut` |
| `ease` | `( t e:Ease -- f32 )` |
| `record Tween` | `{ from:f32 to:f32 time:f32 duration:f32 ease:Ease }` |
| `tween` | `( from to duration e:Ease -- Tween )` starts at time 0 |
| `tween-step` | `( tw dt -- Tween )` time stops at duration |
| `tween-value` / `tween-progress` / `tween-done?` | `( tw -- f32 )` / `( tw -- f32 )` 0..1 / `( tw -- bool )` |

```kiln
use std.tween
test tween-quad { 10.0 20.0 2.0 QuadIn tween }  [ 1.0 tween-step tween-value ]  =>  { 12.5 } ;
```

**`use std.random`** brings `device Rng { unit ( -- f32 ) reseed ( u32 -- ) }`, `xorshift32 ( u32 -- u32 )` and `handler seeded for Rng ( seed:u32 )`: write `layer Host  Rng 1u seeded ... ;` and **don't declare `Rng` yourself** (K122). `Rng.unit` is uniform in [0, 1); `Rng.reseed` restarts the sequence (state `(seed << 1) ^ 1`). Its state is handler state, so snapshots, replays and hot reload keep it.

| Words (all `+Rng`) | Signature |
|---|---|
| `rng-range` / `rng-spread` | `( lo hi -- f32 )` in [lo, hi) / `( r -- f32 )` in [-r, r) |
| `rng-int` | `( lo hi -- i32 )` in [lo, hi) |
| `rng-chance?` / `rng-coin?` | `( p -- bool )` / `( -- bool )` |
| `rng-pick3` / `rng-pick4` | `( w0 w1 w2 -- i32 )` / `( w0 w1 w2 w3 -- i32 )` weighted index |
| `shuffle` | `( xs:T[*] -- T[*] )` Fisher-Yates from the back with `rng-int`: the same seed gives the same order |

```kiln
use std.random
layer Dice  Rng 42u seeded ;
: d6 ( -- i32 ) +Rng  1 7 rng-int ;
test first-roll { }  [ d6 ]  =>  { 1 } ;
```

**`use std.grid`**: cells numbered `i = y * w + x`; directions 0 north (y-1), 1 east, 2 south, 3 west.

| Words | Signature |
|---|---|
| `grid-index` / `grid-x` / `grid-y` | `( x y w -- i32 )` / `( i w -- i32 )` / `( i w -- i32 )` |
| `grid-in?` | `( x y w h -- bool )` |
| `grid-step` | `( i dir w h -- i32 )` the neighbour, or -1 off the grid |
| `grid-manhattan` | `( a b w -- i32 )` |
| `grid-set-wall` / `grid-wall?` | `( i wall:bool -- ) +PathGrid` / `( i -- bool ) +PathGrid` (cells outside 0..255 are walls) |
| `grid-path` | `( start goal w h -- bool ) +PathGrid` A*: true if goal is reachable |
| `grid-next` / `grid-cost` | `( start goal -- i32 ) +PathGrid` the cell after start on the path / `( goal -- i32 ) +PathGrid` steps, -1 if unreached |
| `GRID-MAX` | const 256: the most cells A* searches |
| `grid-line-until` | `( x0 y0 x1 y1 hit:[ i32 i32 -- bool ] -- x y bool )` inline: walk the Bresenham line (both ends included) until `hit` holds; the stop cell and true, or the end cell and false |
| `grid-visible?` | `( a b w -- bool ) +PathGrid` line of sight: no wall on the line strictly between cells a and b |

A* is 4-connected, unit cost, Manhattan heuristic: a shortest path. **Ties** go to the lowest f = g + h, then the lowest h, then the lowest cell number; neighbours are tried north, east, south, west. Same walls, start and goal give the same path on every host. **Storage:** `resource PathGrid { cells:i32[256] walls:bool[256] }`, so **at most 256 cells** (16 × 16, 32 × 8, 256 × 1): `grid-path` on a bigger grid, or with start or goal off it, is false. No entities and no `+World`: words that call std.grid declare `+PathGrid` (no layer entry). It is state (snapshots and the hash include it); `PathGrid.reset` clears the walls, and each test block starts with none, so A* works in test blocks (std/grid.kiln has them). `cells` packs each cell's search state into one i32, `(g * 512 + parent + 1) * 4 + state` (state 0 unseen, 1 open, 2 closed); the open list is that array, scanned with `each-in` (a loop over the resource's memory): O(cells²) worst case, about 0.015 ms corner to corner on an open 16 × 16 in Bun, 0.05 ms through a serpentine maze. Using A* adds about 16 KB of wasm (most of it the snapshot section naming 513 state slots). Full example: `examples/grid/chase.kiln`.

**`use std.tiles`**: tile lookups and AABB move-and-slide against a tile map (`tile-at`, `tile-move`, one-way platforms): `skill/tiles.md`.

**`use std.text`**: formatting, padding and comparing `Text` (`skill/text.md` has the built-ins and the rules).

| Words | Signature |
|---|---|
| `fmt-pad` / `fmt-width` | `( n width -- Text )` zero-padded digits, the sign first (`-7 3` → `-007`) / right-aligned with spaces |
| `fmt-group` / `fmt-group-with` | `( n -- Text )` `1,234,567` / `( n sep -- Text )` another separator byte (46 is `.`) |
| `fmt-sign` | `( n -- Text )` `+5` `0` `-5` |
| `fmt-mmss` / `fmt-time` | `( seconds:i32 -- Text )` `02:05`, minutes past 99 grow, below 0 is `00:00` / `( seconds:f32 -- Text )` rounded down |
| `fmt-percent` | `( f d -- Text )` `0.425 1` → `42.5%` (f × 100 in f32, then `fmt-fixed`) |
| `fmt-args` | `( template a b -- Text )` `%d` `%5d` (spaces) `%05d` (zeros) take a, then b for every later field; any other `%` stays |
| `text-repeat` | `( c n -- Text )` n copies of byte c |
| `pad-left` / `pad-right` | `( t width c -- Text )` |
| `text-take` / `text-drop` | `( t n -- Text )` first n bytes / all but the first n (views, no copy) |
| `text-compare` / `text=` / `text<` | `( a b -- i32 )` -1 0 1 by bytes, a prefix first / `( a b -- bool )` |
| `text-empty?` / `text-find` | `( t -- bool )` / `( t c -- i32 )` first index of byte c, or -1 |

**`use std.sort`** (brings std.array): a key is a quotation `( T -- K )` with K a number type: `[ .score ]`, or `[ ]` for numbers. Every sort is **stable** (equal keys keep their input order) and deterministic; keys must not be NaN. `sort-by` places each element at its rank: O(N²) key reads, N array writes, no scratch memory (N ≤ 256).

| Words | Signature |
|---|---|
| `sort-by` / `sort-by-desc` | `( xs:T[*] key -- T[*] )` ascending / largest first, ties in input order |
| `sort` / `sort-desc` | `( xs:N[*] -- N[*] )` numbers |
| `top-k-by` | `( xs key n -- T[*] )` the n largest, largest first |
| `lower-bound-by` / `upper-bound-by` | `( xs key k -- i32 )` on a sorted array: first index with key ≥ k / > k (len when none); binary search |
| `lower-bound` / `bsearch` | `( xs:N[*] x -- i32 )` / an index holding x, or -1 |
| `insert-sorted-by` | `( xs key x -- T[*] ) !Full` after the equal keys: keeps xs sorted and ties in arrival order |
| `min-by` / `max-by` | `( xs key -- i32 )` index, -1 when empty; the first wins a tie |

**`use std.array`**: generic words over `T[*]` (`skill/quotations-generics.md`). Each copies its array (a value).

| Words | Signature |
|---|---|
| `reverse` / `dedupe` | `( xs -- T[*] )` / first occurrence of each value, order kept |
| `fill` | `( xs x -- T[*] )` every slot up to the capacity holds x (len = cap) |
| `truncate` | `( xs n -- T[*] )` the first n |
| `remove-at` / `insert-at` | `( xs i -- T[*] )` order kept, K204 outside 0..len-1 / `( xs i x -- T[*] ) !Full`, i in 0..len |
| `queue-pop` | `( xs -- T[*] T ) !Empty` the front; push at the back with `push` |
| `ring-push` | `( xs head x -- T[*] i32 )` a ring of the last cap values: pushes until full, then overwrites the oldest; keep the returned head (start at 0) |
| `ring-at` / `ring-newest` | `( xs head k -- T )` k = 0 the oldest / `( xs head -- T )` |
| `map-put` / `map-get` | `( keys vals k v -- K[*] V[*] ) !Full` set or append / `( keys vals k default -- V )` |
| `map-has?` / `map-remove` | `( keys k -- bool )` / `( keys vals k -- K[*] V[*] )` |

The map is two arrays of one capacity (`i32[16] f32[16]`), searched linearly with `index-of`; it iterates in insertion order (`keys [ ... ] each-in`, `vals i at`), an overwrite keeps the key's place, a remove closes the gap.

**`use std.geom`** (brings std.math): boxes are (min, max) corners, a polygon any `v2[*]` array or `v2[]` table. Touching counts as hitting.

| Words | Signature |
|---|---|
| `v2.len-sq` / `v2.dist-sq` | `( v -- f32 )` / `( a b -- f32 )` |
| `v2.reflect` / `v2.project` | `( v n -- v2 )` off a surface with unit normal n / `( v onto -- v2 )`, (0,0) onto (0,0) |
| `v2.angle-between` | `( a b -- f32 )` signed turn from a to b, in (-PI, PI] |
| `segment-closest` | `( p a b -- v2 )` the point of segment a-b nearest p |
| `segment-circle?` / `circle-circle?` | `( a b c r -- bool )` / `( c1 r1 c2 r2 -- bool )` |
| `segments-hit` | `( a b c d -- f32 )` t along a-b in [0, 1] where it crosses c-d, -1.0 for none (parallel: none) |
| `aabb-overlap?` / `aabb-contains?` / `segment-aabb?` | `( amin amax bmin bmax -- bool )` / `( min max p -- bool )` / `( a b min max -- bool )` slab test |
| `point-in-polygon?` | `( p poly:v2[*] -- bool )` even-odd rule, either winding |

**`use std.noise`** (brings std.math): `noise-hash ( x:i32 y:i32 seed:u32 -- f32 )` a lattice value in [0, 1); `noise2 ( x y seed -- f32 )` value noise in [0, 1), smoothstep between lattice points; `fbm2 ( x y seed octaves -- f32 )` octaves at double frequency and half weight (seed + k), normalized to [0, 1). Pure words, the same bits on every host.

```kiln
use std.sort
use std.geom
record Row { who:i32 score:i32 }
test ranked   { [ 1 30 Row  2 10 Row  3 30 Row ] Row[4] }  [ [ .score ] sort-by-desc ]  =>  { [ 1 30 Row  3 30 Row  2 10 Row ] Row[4] } ;
test found    { [ 2 4 4 9 ] i32[8] 4 }  [ lower-bound ]  =>  { 1 } ;
test bounce   { 3.0 -4.0 v2  0.0 1.0 v2 }  [ v2.reflect ]  =>  { 3.0 4.0 v2 } ;
test in-tri   { 1.0 0.5 v2  [ 0.0 0.0 v2  3.0 0.0 v2  0.0 3.0 v2 ] v2[3] }  [ point-in-polygon? ]  =>  { true } ;
```

### Browser clients and scenes

[Linked web clients](web-client.md) can use `std.browser`, `std.dom`,
`std.paths`, `std.web`, `std.session` and `std.score` for input,
native UI, storage, audio and simulation access. The rendering modules
are `std.materials`, `std.surfaces`, `std.stage`, `std.transform` and
`std.store`. Device declarations describe the values crossing a host
boundary. The linked web runtime supplies their browser implementations.
Use `std.page` and `std.style` for the standalone shell, vector icons and
responsive layout. [Kiln shaders](shaders.md) share GPU words with `use`.

## Tools and imports

- `kiln check/test/build` compile the entry file with every import; `kiln mutate` mutates **only the file you pass** (imports are compiled, never mutated); `kiln guard` compares one file's tests and contracts.
- `kiln grade` copies the file and its import closure (std excluded: it comes from this checkout) into its clean directory, keeping relative paths.
- Hot reload (`kiln_reload`, `bun run dev`) re-reads imported files too; the dev server watches each of them. The MCP `kiln_check`/`kiln_load` take the entry file's path and resolve its imports; editing an imported file invalidates the load cache.
- The edit hook checks the edited file, then checks and tests every `kiln/examples/**` file that imports it (`"importers"` in its output).
