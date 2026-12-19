# Task: platformer (open-ended)

Write `solution.kiln`: a one-screen platformer. A player runs and jumps on a fixed tile map, lands on solid
tiles and one-way platforms, collects three coins and reaches the goal. Falling out of the map respawns.

**You design the program.** Components, records, enums, words, systems, constants and how you split the work
are your choice. A hidden suite grades your file **only by playing it**: it sends scripted input and reads a
few columns after each tick. It never calls your words, so only the items in the next section are fixed.

## Fixed (the grader depends on exactly these)

| Item | Exactly |
|---|---|
| Input actions | three actions with these names and kinds: `left:held`, `right:held`, `jump:pressed`. The input's own name (`Pad`, ...) is yours |
| Exports | `reset` and `tick`, both `( World -- World )`. The host calls `reset` once, then `tick` once per frame, always with `n = 1`. If `tick` has `arg` ports, they get `1/60` (f32) or `0` (i32) |
| Entity | entity 0 is the player |
| Columns | a component named `Player` with (at least) these fields, so these columns exist on entity 0: |
| `Player.x`, `Player.y` | `i32`: the top-left corner of the player's box, in pixels (y grows downwards) |
| `Player.vy` | `i32`: the vertical speed, as defined below |
| `Player.coins` | `i32`: coins collected so far |
| `Player.won` | `bool` (or a 0/1 `i32`): 1 once the goal has been reached with all coins |
| `Player.deaths` | `i32`: times the player fell out of the map |

`Player` may have more fields, in any order, and you may add any other components. All the game's
arithmetic is integer: use `i32` for every quantity below.

## The map

16 columns x 10 rows of 16x16-pixel tiles. Tile `(c, r)` covers `16c <= x < 16c + 16`, `16r <= y < 16r + 16`.

```
     c: 0123456789012345
r 0     ################
r 1     #..............#
r 2     #.............G#
r 3     #.......o..#####
r 4     #......####....#
r 5     #..............#
r 6     #..o..===..##..#
r 7     #P.........##..#
r 8     ####o###########
r 9     ####.###########
```

`#` solid, `=` one-way platform, `o` coin, `G` goal, `.` (and `o`, `G`, `P`) empty. `P` marks the start.
Tiles outside the map are empty (the player can only leave it downwards, through the pit at column 4).

## The player

The player is a box **10 wide and 14 tall**: it covers `x <= px < x + 10`, `y <= py < y + 14`. A box overlaps
a tile when they share at least one pixel (touching edges is not overlapping). The start position is
`x = 20, y = 114` (standing on the floor), with `vy = 0`.

The player has two hidden counters, **coyote** and **buffer** (both 0 after `reset`), and a **grounded** flag.

## One tick, in this order

1. **Buffer.** If `jump` was pressed this tick, buffer ← 8. Otherwise, if buffer > 0, buffer − 1.
2. **Jump.** If buffer > 0 and coyote > 0: vy ← −9, buffer ← 0, coyote ← 0.
3. **Run.** vx = +2 if `right` is held and `left` is not; −2 if `left` is held and `right` is not; else 0.
   x ← x + vx. If the box now overlaps a solid tile, push it back out along x so that it touches that tile
   (moving right: its right edge on the tile's left edge; moving left: its left edge on the tile's right edge).
4. **Gravity.** vy ← min(vy + 1, 6).
5. **Fall or rise.** y ← y + vy. Then:
   - vy > 0 (falling): if the box overlaps a solid tile, **or** a one-way tile whose top edge the box's bottom
     crossed in this step (bottom edge `y + 14` was at or above the tile's top before the step and is below it
     after), put the box on top of that tile (`y` = tile top − 14), vy ← 0, and the player is **grounded**.
   - vy < 0 (rising): if the box overlaps a solid tile, put the box just under it (`y` = tile bottom), vy ← 0.
     One-way tiles never stop a rising player, nor a player moving sideways.
   - The player is grounded on this tick only if it landed in this step.
6. **Coyote.** If grounded, coyote ← 6. Otherwise, if coyote > 0, coyote − 1.
7. **Pit.** If y >= 160 (the box's top is below the map): deaths + 1, and the player is back at the start:
   x = 20, y = 114, vy = 0, coyote = 0, buffer = 0. Coins already collected stay collected.
8. **Coins.** Each coin tile the box overlaps that was not collected before is collected: coins + 1.
   A collected coin never counts again.
9. **Goal.** If the box overlaps the goal tile and coins = 3: won ← 1. Won stays 1 for good; the game goes on
   as before (the player can still move).

So a player standing on the floor is pulled down by 1 and put back every tick: it stays at the same `y`,
grounded, with `vy = 0`. Speeds never exceed 6 pixels per tick, so the box never skips over a tile.

`reset`: the player at the start, `vy = 0`, coins 0, won 0, deaths 0, coyote 0, buffer 0, no coin collected.

## Also

- Your own `test` blocks must pass (the grader runs them). Write some.
- The grader also plays seeded random input and fails a file that produces NaN/infinity, freezes (columns
  unchanged for 120 ticks while the input keeps changing), or is nondeterministic.
