# Task: dungeon (open-ended, several files)

Write a small turn-based roguelike floor: a hero walks a fixed 16 x 12 map, picks up items into a 4-slot bag,
fights goblins and an ogre that chase it with A*, opens a locked door with a key and reaches the exit. When the
run ends (won or lost) the floor restarts by itself after a pause.

**You design the program.** Components, records, words, systems, constants, how you represent the hero,
enemies and items, and how you split the work are your choice, except for the items in the next section. A
hidden suite grades your program by playing it (scripted input, reading a resource and counting an event) and by
calling the four bag words below.

## Files

- `solution.kiln` is the entry file: it holds the exports and imports the rest.
- `lib/bag.kiln` is a module (imported by `solution.kiln` with `use "lib/bag.kiln"`) that holds the bag: the
  `Item` enum, the `Bag` component and the four words below, **with at least 3 `test` blocks of its own**. The
  grader runs your tests the way `kiln test solution.kiln --all` does: every test in every file must pass.
- You may add more modules under `lib/`. The enemies' pathfinding must use `std.grid` (see Enemies).

## Fixed (the grader depends on exactly these)

| Item | Exactly |
|---|---|
| Input actions | five actions with these names and kinds: `up:pressed`, `right:pressed`, `down:pressed`, `left:pressed`, `drink:pressed`. The input's own name is yours |
| Exports | `reset` and `tick` in `solution.kiln`, both `( World -- World )`. The host calls `reset` once, then `tick` once per frame, always with `n = 16`. If `tick` has `arg` ports, they get `1/60` (f32) or `0` (i32) |
| The bag (in `lib/bag.kiln`) | `enum Item { Potion \| Key \| Sword }` (these variants, in this order, no payloads) and `component Bag Item[4]` |
| `bag-add ( b:Bag it:Item -- Bag bool )` | appends `it` at the end; when the bag already holds 4 items it is unchanged and the bool is `false` |
| `bag-take ( b:Bag it:Item -- Bag bool )` | removes the **first** item equal to `it`, keeping the others **in their order**; unchanged and `false` when there is none |
| `bag-has? ( b:Bag it:Item -- bool )` | whether the bag holds at least one `it` |
| `bag-count ( b:Bag it:Item -- i32 )` | how many `it` the bag holds |
| An event | `event Hit { ... }` (any fields, any `cap` of at least 8), emitted **exactly once per attack** (the hero's or an enemy's), in the tick the attack happens |
| A resource | `resource Hud { ... }` with (at least) these `i32` fields: |
| `Hud.x`, `Hud.y` | the hero's cell |
| `Hud.hp` | the hero's hit points |
| `Hud.bag` | how many items the hero's bag holds |
| `Hud.turn` | turns taken this run (see One tick) |
| `Hud.kills` | enemies killed this run |
| `Hud.foes` | enemies alive at the end of the tick |
| `Hud.state` | 0 playing, 1 won, 2 lost |
| `Hud.time` | the number of the current tick: 1 during (and after) the first `tick`, 2 after the second, ...; it keeps counting through restarts |
| `Hud.runs` | how many times the floor has restarted (0 after `reset`) |

`Hud` may have more fields. Use `i32` (or `bool`) for every quantity in this game: there is no float arithmetic.

## The map

Cells `(x, y)`, `x` 0..15 left to right, `y` 0..11 top to bottom; cell number `i = y * 16 + x`.

```
     x: 0123456789012345
y  0    ################
y  1    #@...#....g....#
y  2    #.##.#.##.###..#
y  3    #.#..#..#...#..#
y  4    #.#.###.#.#.##.#
y  5    #...p.#k..#....#
y  6    ###.#.#####.####
y  7    #...#...g..p...#
y  8    #.#####.###+####
y  9    #..s....#......#
y 10    #.p.....#.o..>.#
y 11    ################
```

`#` wall, `.` floor, `@` the hero's start (1, 1), `g` a goblin, `o` the ogre, `p` a potion, `k` a key, `s` a sword,
`+` a locked door, `>` the exit. Cells under the hero, enemies, items, the door (once open) and the exit are
floor. Walls never change.

**Order.** Enemies are numbered in map order (row by row, top to bottom, each row left to right): goblin
(10, 1), goblin (8, 7), ogre (10, 10). "In order" below means this order. Items lie on their cells until picked
up: potion (4, 5), key (7, 5), potion (11, 7), sword (3, 9), potion (2, 10).

| | hp | damage |
|---|---|---|
| hero | 6 (also the maximum) | 1, or 2 while the bag holds a `Sword` |
| goblin | 2 | 1 |
| ogre | 4 | 2 |

## One tick, in this order

1. **Clock.** `time` + 1.
2. **Ended?** If the run is over (state 1 or 2): if this is the **60th tick after** the tick it ended on (it
   ended during tick `T`; now `time = T + 60`), the floor **restarts**: everything is as after `reset` (hero at
   the start with 6 hp and an empty bag, every enemy and item back, the door locked, `turn`, `kills` 0,
   state 0), except that `time` keeps counting and `runs` + 1. Input is ignored on that tick and on every tick
   while the run is over. Then skip to step 5.
3. **The hero's action.** Only the first of `drink`, `up`, `right`, `down`, `left` that is pressed this tick
   counts. `up` is y − 1, `right` x + 1, `down` y + 1, `left` x − 1.
   - `drink`: if the bag holds a `Potion`, take the first one out (`bag-take`) and hp ← min(hp + 3, 6). That is a
     **turn**. Without a potion nothing happens (no turn).
   - A move toward a **wall**: nothing happens (no turn).
   - A move toward the **locked door**: if the bag holds a `Key`, take the first key out, the door opens for good
     (its cell becomes floor) and the hero stays where it is. That is a turn. Without a key nothing happens (no
     turn).
   - A move toward a cell with an **enemy**: the hero attacks it (one `Hit`): its hp − the hero's damage. An enemy
     with hp <= 0 is killed: `kills` + 1, and it is gone **at once**: it does not act, does not block and does not
     count as a foe from now on. The hero stays. That is a turn.
   - Otherwise the hero **moves** there (a turn). If an item lies there and the bag holds fewer than 4 items, it is
     picked up (`bag-add`; it leaves the floor). With a full bag it stays on the floor (walking onto it again
     later, with room, picks it up). If the cell is the **exit**, the run is won: state ← 1, and the enemies do not
     act this tick.
   - Pressing nothing (or only actions that do nothing) is not a turn: the enemies don't act either.
4. **Enemies** (only on a turn, and only while state is 0). Each living enemy, in order, acts once:
   - If it is next to the hero (the hero is one cell up, right, down or left of it), it **attacks**: one `Hit`, the
     hero's hp − its damage.
   - Otherwise it asks `std.grid` for a path: walls are the `#` cells and the door while it is locked (nothing
     else); `start` is the enemy's cell, `goal` the hero's cell, on the 16 x 12 grid. If `grid-path` finds one and
     `grid-cost` of the hero's cell is at most 8, the enemy steps to `grid-next` of its cell, unless another living
     enemy is on that cell right now (enemies that already acted this turn are on their new cells): then it waits.
     With no path, or a longer one, it waits.

   After all enemies acted: if hp <= 0, state ← 2 (lost).
5. **End.** `foes` ← the number of living enemies; `bag` ← the number of items in the bag.

`reset`: as a restart, with `time` 0 and `runs` 0 (and `turn`, `kills` 0, state 0, hp 6, foes 3, bag 0, the
hero on (1, 1)).

## Also

- Write your own `test` blocks in `solution.kiln` and in `lib/bag.kiln` (at least 3 there); all must pass.
- The grader also plays seeded random input and fails a program that produces NaN/infinity, freezes
  (columns unchanged for 120 ticks while the input keeps changing), or is nondeterministic.
