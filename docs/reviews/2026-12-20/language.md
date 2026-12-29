# Kiln language review

20 December 2026 UTC · [Run the language checks](language.ts) · [Original review](README.md)

**All five language changes are implemented in this working tree.** A resource can store a complete hit, an array can share a constant with its callers, and a saved target can detect slot reuse. [The runnable example](target.kiln) combines them with a qualified import and persistent hit history. [Its scenario](target.scenario.json) exercises a despawn and replacement over three ticks.

## The case for structured resources

[The laser scan](../../../kiln/examples/physics/playground.kiln#L252-L254) receives a `v3` point. It immediately pulls the value apart.

```kiln
p.x Probe.set-x  p.y Probe.set-y  p.z Probe.set-z
```

[Drawing the result](../../../kiln/examples/physics/playground.kiln#L286) reads all three fields again. The same pattern appears in [the clock's pointer](../../../kiln/examples/clock/game.kiln#L9-L13), [2D gravity](../../../kiln/std/physics2d.kiln#L8-L15) and [the reference game's turret aim](../../../eval/reference/convoy.kiln#L49-L55). In each case the program already has a vector. Separate setters allow a caller to change one coordinate and forget another.

[The checks](language.ts) parsed 82 source files in the examples, standard library, templates and primary reference solutions, excluding alternate and deliberately broken solutions. Sixteen files declare 30 resources with 125 fields. Six fields are fixed arrays. Four resources have the coordinate pattern above. This is a small sample of shipped code.

| Check | Original compiler | Updated compiler |
|---|---|---|
| Store `v2`, `v3`, a one-field record or [`UtcStamp`](../../../kiln/std/clock.kiln#L4) | K101 | Accepted |
| Store `Entity` in a named record | K110 | Accepted |
| Declare `i32[LANES]` with `const LANES 4` | Rejected | Same storage and code as `i32[4]` |
| Save a record or fixed array with `persist` | K101 | Accepted |
| Read a target after its slot is reused | Raw `Entity` reaches the replacement | `EntityRef` raises `NoEntity` |
| Define a local `lerp` and use the library version | K122 | `use std.math as Math` exposes `Math.lerp` |
| Declare duplicate resource fields | Ambiguous slots | K100 |

## Storing a complete value

```kiln
record RayHit { point:v3 fraction:f32 }
resource Probe { last:RayHit hit:bool target:Entity -1 crowd:i32 }

: remember ( p:v3 fr:f32 -- ) +Probe
  p fr RayHit Probe.set-last ;

: retarget ( p:v3 -- ) +Probe
  Probe.last p >>point Probe.set-last ;

: hit-z ( -- f32 ) +Probe
  Probe.last .point .z ;
```

`Probe.last` returns a value. The stored hit changes when `Probe.set-last` runs. The [copy test](../../../kiln/test/structured.test.ts) reads a hit at (1, 2, 3), replaces the point with (4, 5, 6) and checks that the first read still has z = 3. The saved point has z = 6 and fraction 0.5. This passes with and without optimization.

Each leaf has a stable path such as `Probe.last.point.z`. Reordering a record keeps its values across reload. Renaming a field or moving `Probe.x` under `Probe.last.point` changes the path and needs an explicit migration. `Probe.reset` restores scalar literals, empty arrays and zeroed records. Set other defaults in your reset word. The compiler rejects duplicate names and generated port collisions. A standalone enum with a payload, a string handle and a data table remain outside the supported resource values.

## Sharing a capacity and saving progress

```kiln
const LANES 4
resource Run persist { wave:i32 1 bank:i32 6 health:i32[LANES] }
: restart-lanes ( -- ) +Run  [ 10 10 10 10 ] i32[LANES] Run.set-health ;
```

A positive integer constant works in declarations, signatures and literals. [`std.grid`](../../../kiln/std/grid.kiln#L17-L18) now declares its capacity once. The [slot limits](../../../kiln/skill/arrays-data.md) still apply.

[Browser saves](../../../kiln/runtime/persist.ts) use nested JSON and [native profiles](../../../kiln/native/src/profile.hpp) use typed paths. An added field takes its starting value and enums are restored by name. If an array shrinks, the player keeps the prefix that fits and backs up the older data before replacing it. Malformed data cannot partially update a resource. Whole-world snapshots have stricter compatibility checks and include the complete entity pool.

## Keeping a target across ticks

A raw `Entity` remains a slot. Capture the current identity with `entity-ref`, use `ref-alive?` to check it, or pass the reference to `Hp@` or `Hp!`. Use `resolve-ref` if an operation requires the raw slot. A reserved spawn can be captured immediately. Reads succeed once the spawn takes effect. The [checked-reference tests](../../../kiln/test/entity-ref.test.ts) cover slot reuse, reset, rollback, capacity changes and corrupted generations.

Use a regular resource for a target lock and reserve `persist` for progress that makes sense in a different world. A preference containing `EntityRef` gives K101. Save a stable game ID or use a whole-world slot.

## Importing two libraries

```kiln
use std.math as Math
: lerp ( -- i32 )  17 ;
test both { }  [ lerp  1.0 3.0 0.5 Math.lerp ]  =>  { 17 2.0 } ;
```

Aliases work for [relative imports, types, constants, errors and effects](../../../kiln/test/qualified.test.ts). Plain imports keep K122 on a public name clash. Private helpers stay private. Repeated imports share one copy of a module's state. Keep the canonical qualified name stable if it is part of a saved path.

## Reproducing the checks

Run from the repository root with the Kiln dependencies installed.

```sh
bun docs/reviews/2026-12-20/language.ts
bun kiln/src/cli.ts test docs/reviews/2026-12-20/target.kiln
```

The first command checks 24 language cases and six scenario expectations. The second runs the two Kiln tests and the same scenario. The example intentionally uses direct component access, which emits the existing K111 warning.
