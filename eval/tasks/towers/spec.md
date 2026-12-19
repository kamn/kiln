# Task: towers (open-ended)

Write `solution.kiln`: a tower-defence lane. Enemies walk a fixed path in three waves; the player places towers
on a grid with the pointer; towers shoot enemies; enemies that reach the end of the path cost a life.

**You design the program.** Components, records, enums, words, systems, constants, how you represent enemies
and towers (lifecycle entities, fixed slots, fields, ...) and how you split the work are your choice. A hidden
suite grades your file **only by playing it**: it sends scripted input and reads a few columns of entity 0
after each tick. It never calls your words, so only the items in the next section are fixed.

## Fixed (the grader depends on exactly these)

| Item | Exactly |
|---|---|
| Input actions | two actions with these names and kinds: `cursor:point`, `place:pressed`. The input's own name (`Pad`, ...) is yours |
| Exports | `reset` and `tick`, both `( World -- World )`. The host calls `reset` once, then `tick` once per frame, always with `n = 32`. If `tick` has `arg` ports, they get `1/60` (f32) or `0` (i32) |
| Entities | entity 0 holds the scoreboard below. The other 31 entities are yours (with a `world` handler, `reset` must spawn the scoreboard entity first, so it gets slot 0) |
| Columns | a component named `Base` with (at least) these `i32` fields, so these columns exist on entity 0: |
| `Base.money` | money |
| `Base.lives` | lives left (may go below 0, see Leaks) |
| `Base.kills` | enemies killed by towers |
| `Base.spawned` | enemies spawned so far |
| `Base.alive` | enemies on the path at the end of the tick (spawned, not killed, not leaked) |
| `Base.towers` | towers built |
| `Base.state` | 0 playing, 1 won, 2 lost |
| `Base.time` | the number of the current tick: 1 during (and after) the first `tick`, 2 after the second, ... |

`Base` may have more fields, in any order, and you may add any other components. All the game's arithmetic,
except reading the pointer, is integer: use `i32` for every quantity below.

## The field

A grid of **12 x 8 cells of 40 x 40 pixels**, with its top-left corner at pixel (0, 0): cell `(c, r)` covers
`40c <= x < 40c + 40`, `40r <= y < 40r + 40`. Its centre is `(40c + 20, 40r + 20)`.

**The path** goes through these waypoints (pixels), in straight lines:

`(20, 60) → (220, 60) → (220, 220) → (380, 220) → (380, 100) → (460, 100)`

Its total length is 720. An enemy's progress **d** is the distance it has walked along the path from the first
waypoint; its position is the point of the path at distance d (so an enemy with d = 230 is at (220, 90): 200
along the first leg, then 30 down the second). The cells the path runs through are **path cells**: row 1 for
columns 0–5, column 5 for rows 1–5, row 5 for columns 5–9, column 9 for rows 2–5, row 2 for columns 9–11.

## Enemies and waves

| Wave | Spawn ticks (`Base.time`) | hp | speed (d per tick) | bounty |
|---|---|---|---|---|
| 1 | 20, 40, 60, 80 | 3 | 2 | 4 |
| 2 | 300, 315, 330, 345 | 6 | 3 | 6 |
| 3 | 347, 362 | 1 | 4 | 10 |

10 enemies in all. Number them 0..9 in spawn order: "spawned earlier" means a lower number.

## Towers

A tower stands on one cell and shoots from that cell's centre. **Range**: an enemy is in range when
`dx² + dy² <= 3600` (60 pixels, inclusive), with dx, dy the difference between the enemy's position and the
tower's centre. Each tower has a **reload** counter, 0 when it is built. A shot takes 1 hp.

Building costs 20. The player starts with **60** money and **5** lives.

## One tick, in this order

1. **Clock.** `time` + 1. If the game is over (state 1 or 2), nothing else happens: only `time` changes.
2. **Move.** Every enemy: d ← d + speed. An enemy with d >= 720 **leaks**: lives − 1, and it is removed.
3. **Shoot.** Every tower: if reload > 0, reload − 1. Then, if reload = 0 and at least one enemy is in range,
   the tower picks a **target**: among the enemies in range, the one with the greatest d; on a tie, the one
   spawned earlier. reload ← 10. All towers pick their targets from the same enemies (the ones left after
   step 2), as if they all shot at once; then every shot lands (hp − 1 per shot). Two towers may pick the same
   enemy, even if one shot would have been enough. Then every enemy with hp <= 0 is removed:
   money + its bounty, kills + 1 (once per enemy).
4. **Build.** If `place` was pressed this tick and the cursor is over a cell that is inside the grid, is not a
   path cell and has no tower, and money >= 20: money − 20, towers + 1, and a tower is on that cell. It shoots
   from the next tick on. The cursor `(x, y)` (pixels, f32) is over cell `(floor(x / 40), floor(y / 40))`; a
   cursor with `x < 0`, `y < 0`, `x >= 480` or `y >= 320` (including the "no pointer" value `(-1, -1)`) is over
   no cell.
5. **Spawn.** If `time` is a spawn tick, a new enemy of that wave appears with d = 0 (spawned + 1). It first
   moves, and can first be shot, on the next tick.
6. **End.** alive ← the number of enemies on the path. If lives <= 0: state ← 2 (lost). Otherwise, if all 10
   enemies have spawned and alive = 0: state ← 1 (won).

`reset`: money 60, lives 5, kills 0, spawned 0, alive 0, towers 0, state 0, time 0; no enemies, no towers.

## Also

- Your own `test` blocks must pass (the grader runs them). Write some.
- The grader also plays seeded random input and fails a file that produces NaN/infinity, freezes (columns
  unchanged for 120 ticks while the input keeps changing), or is nondeterministic.
