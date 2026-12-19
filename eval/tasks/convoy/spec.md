# Task: convoy (open-ended)

Write `solution.kiln`: two trucks drive right across the screen while raiders come at them from the right.
Turrets ride on the trucks and shoot the nearest raider in range. The player buys more turrets by clicking on a
truck. A raider that reaches a truck damages it; a destroyed truck takes its turrets with it.

**You design the program**, with one requirement: the turrets are **child entities** of their truck, using
Kiln's entity hierarchy (`component Parent Entity`, `component Local v2`, `follow-parents`; `skill/world.md`), so
a truck's turrets move with it and are removed with it. Everything else (components, words, systems, events,
resources, queries) is your choice. A hidden suite grades your file **only by playing it**: it sends scripted
input, reads columns of entity 0 and counts one event.

## Fixed (the grader depends on exactly these)

| Item | Exactly |
|---|---|
| Input actions | `cursor:point`, `build:pressed`. The input's own name is yours |
| Exports | `reset` and `tick`, both `( World -- World )`. The host calls `reset` once, then `tick` once per frame, always with `n = 14`. If `tick` has `arg` ports, they get `1/60` (f32) or `0` (i32) |
| Entities | a `world` handler. `reset` spawns, in this order: the scoreboard (slot 0), truck A, truck B, A's first turret, B's first turret. Raiders and later turrets are spawned during play; all 14 slots are shared (see Spawning) |
| Hierarchy | `component Pos v2`, `component Parent Entity`, `component Local v2`; every turret has all three, with its truck as `Parent` |
| Event | `event Shot { ... }` (any fields, `cap` at least 16), emitted **exactly once per shot**, in the tick it is fired |
| Columns | a component named `Base` on entity 0 with (at least) these `i32` fields: |
| `Base.money` | money |
| `Base.kills` | raiders killed by turrets |
| `Base.lost` | raiders that rammed a truck |
| `Base.trucks` | trucks alive at the end of the tick |
| `Base.turrets` | turrets alive at the end of the tick |
| `Base.raiders` | raiders alive at the end of the tick |
| `Base.shots` | shots fired so far |
| `Base.refused` | spawns refused because all 14 slots were in use |
| `Base.state` | 0 driving, 1 arrived, 2 lost |
| `Base.time` | the number of the current tick: 1 during (and after) the first `tick`, 2 after the second, ... |

All positions are whole numbers of pixels: keep them in the `v2` components (`f32` holds them exactly) and
compute distances squared, never square roots. Everything else is `i32`.

## The world

- **Trucks** A and B start at (40, 100) and (40, 200), with 3 hp each. A truck's **box** is every point within
  16 pixels of its position on both axes (`|x − tx| <= 16` and `|y − ty| <= 16`).
- **Turrets** sit at their truck's position plus their `Local` offset. A's first turret has `Local` (0, −12), B's
  first (0, 12). Each turret has a reload counter, 0 when it is made.
- **Raiders** are numbered 0, 1, 2, ... in spawn order. Raider `k` spawns on tick `20 + 20k` (k = 0..16, so the last
  on tick 340) at (700, 90) if k is even, (700, 210) if odd, with 3 hp.

## One tick, in this order

1. **Clock.** `time` + 1. If the game is over (state 1 or 2), nothing else happens.
2. **Drive.** Every truck: x + 1. Then every turret's position becomes its truck's position plus its `Local`
   (`follow-parents`), so turrets shoot from where they are now.
3. **Raiders move.** Every raider: x − 3 (raiders that pass a destroyed truck's row keep going).
4. **Shoot.** Every turret: if reload > 0, reload − 1. Then, if reload = 0 and some raider is **in range**
   (`dx² + dy² <= 10000`, dx and dy from the turret to the raider), the turret picks a **target**: the raider in
   range with the smallest `dx² + dy²`; on a tie, the lower number. It fires (one `Shot`, `shots` + 1) and
   reload ← 15. All turrets pick from the same raiders, as if they fired at once; then every shot lands (hp − 1
   per shot). Every raider with hp <= 0 is killed: money + 5, kills + 1, and it is gone **at once**: it can't ram
   in step 5.
5. **Rams.** Every remaining raider inside a living truck's box rams it: the raider is removed, `lost` + 1, the
   truck's hp − 1. A truck at hp <= 0 is **destroyed**: removed together with all its turrets (despawning a parent
   despawns its children). A destroyed truck is gone at once for the rest of the tick (step 6 can't build on it).
6. **Build.** If `build` was pressed this tick and the cursor `(x, y)` (f32 pixels) is inside the box of a living
   truck, that truck has fewer than 3 turrets and money >= 20: a new turret for that truck with `Local` =
   `(floor(x) − tx, floor(y) − ty)` (the truck's position this tick). If the spawn is refused (see Spawning),
   `refused` + 1 and nothing else changes; otherwise money − 20. The new turret first shoots on the next tick.
7. **Spawn.** If `time` is a raider's spawn tick, it appears (see Spawning; refused: `refused` + 1, and that raider
   never comes). It first moves on the next tick.
8. **End.** Count `trucks`, `turrets` and `raiders` alive after this tick's removals (a destroyed truck's
   turrets no longer count). If trucks = 0: state ← 2 (lost). Otherwise, if the trucks' x is 400 or more: state ← 1
   (arrived).

**Spawning.** All 14 entity slots are shared by the scoreboard, the trucks, the turrets and the raiders. A spawn
is refused when no slot is free; a slot freed by a removal during this tick is free again from the next tick (as
Kiln's `world` handler does it: removals apply at the end of the tick). Use a spawn port that declares
`!PoolFull` (`skill/effects-handlers.md`) or check the result: either way, a refused spawn must leave no trace.

`reset`: money 40, kills 0, lost 0, shots 0, refused 0, state 0, time 0; the two trucks with their first turrets;
no raiders (so trucks 2, turrets 2, raiders 0).

## Also

- Your own `test` blocks must pass (the grader runs them). Write some.
- The grader also plays seeded random input and fails a file that produces NaN/infinity, freezes (columns
  unchanged for 120 ticks while the input keeps changing), or is nondeterministic.
