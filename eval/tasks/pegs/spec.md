# Task: pegs (open-ended, physics)

Write `solution.kiln`: a peggle-like board simulated with Box3D (`skill/physics.md`). The player drops balls
from the top; they bounce off fixed pegs, which light up and score; a paddle the player slides along the bottom
catches balls for a bonus; balls that fall past it drain. When no ball is left in play, the lit pegs are cleared.

**You design the program**: components, words, systems, events, resources and queries are your choice, except
for the items below. A hidden suite grades your file **only by playing it**. Box3D can't be predicted exactly by
the grader, so its checks are robust ones: counts, the order in which things happen (which tick a score follows
a contact), what never happens, and determinism (the same input gives the same state hash, also after a
snapshot is restored). The exact geometry below still matters: it decides what a dropped ball can hit.

## Fixed (the grader depends on exactly these)

| Item | Exactly |
|---|---|
| Input actions | `drop:pressed`, `aim:axis`, `move:axis`. The input's own name is yours |
| Exports | `reset` and `tick`, both `( World -- World )`. The host calls `reset` once, then `tick` once per frame, always with `n = 16`. If `tick` has `arg` ports, they get `1/60` (f32) or `0` (i32) |
| Physics | `component Pos v3`, `component Rot { angle:f32 axis:v3 }`, `component Body i32` and a `Physics` device bound to `extern handler box3d` (Box3D needs these exact names). Each tick runs `Physics.step` exactly once, then `Physics.sync` |
| Entities | a `world` handler. `reset` spawns, in this order: the scoreboard (slot 0, no body: `0 Body`), the paddle (slot 1), the 8 pegs in the order listed below (slots 2..9). Balls take the other slots |
| Columns | a component named `Board` on entity 0 with (at least) these `i32` fields: |
| `Board.score` | points |
| `Board.dropped` | balls dropped so far |
| `Board.refused` | drops refused because all 16 slots were in use |
| `Board.balls` | balls in play at the end of the tick |
| `Board.caught` | balls caught by the paddle so far |
| `Board.drained` | balls drained so far |
| `Board.pegs` | pegs on the board at the end of the tick |
| `Board.lit` | lit pegs on the board at the end of the tick |
| `Board.contacts` | the number of contact events (`Physics.contacts`) of **this** tick's step |
| `Board.time` | the number of the current tick: 1 during (and after) the first `tick`, 2 after the second, ... |

## The board (meters; x right, y up, everything at z = 0)

- **Walls:** two static boxes (`fixed-box`, no entity) centred at (−7, 7, 0) and (7, 7, 0), half extents
  (0.5, 8, 1), angle 0 about (0, 0, 1). No floor.
- **Pegs:** static boxes, half extents (0.25, 0.25, 0.5), turned 0.785398 rad about (0, 0, 1) (diamonds), centred at,
  in this order: (0, 8), (−1.5, 6.5), (1.5, 6.5), (−3, 5), (0, 5), (3, 5), (−1.5, 3.5), (1.5, 3.5). A peg is unlit
  when made.
- **Paddle:** a kinematic box (`kinematic-box`), half extents (1, 0.2, 0.5), centred at (px, 1, 0) with px = 0
  after `reset`.
- **Balls:** dynamic spheres, radius 0.3, density 1.

## One tick, in this order

1. **Clock.** `time` + 1.
2. **Last tick's contacts.** Go through the contact events of the **previous** tick's step (`Physics.contact`
   0 .. count − 1, in Box3D's order), and for each **begin-touch** event (kind 0) whose two entities are a ball still in
   play and a peg or the paddle (either way round):
   - ball and **unlit peg**: the peg lights up, score + 10;
   - ball and **lit peg**: score + 1;
   - ball and **paddle**: the ball is **caught**: score + 50, `caught` + 1, the ball leaves play (it is removed, and
     later events of this list that name it are ignored).
   Every other event (end touch, hit, ball and ball, ball and wall) is ignored. Kiln events (`skill/events-queries.md`)
   deliver this "next tick" timing by themselves; reading the list yourself one tick later works too.
3. **Paddle.** px ← px + 0.15 × `move`, clamped to −4 .. 4; then `Physics.move-to` the paddle to (px, 1, 0), angle 0.
4. **Drop.** If `drop` was pressed this tick: a new ball at (5.5 × `aim`, 12, 0), `dropped` + 1. If no entity slot is
   free (all 16 in use; a slot freed during this tick is free from the next tick on), the drop is **refused**:
   `refused` + 1, `dropped` unchanged, and nothing else happens (no body is left behind in Box3D).
5. **Step.** `Physics.step`, then `Physics.sync`. `contacts` ← `Physics.contacts`.
6. **Drain.** Every ball still in play whose y < −1 drains: it is removed, `drained` + 1.
7. **Clear.** If no ball is in play any more (after this tick's catches and drains) and some pegs are lit, all lit
   pegs are removed (from the board and from Box3D).
8. **End.** `balls`, `pegs`, `lit` ← the counts at the end of the tick (removals of this tick excluded).

`reset`: everything above made fresh (`Physics.clear` after `empty-world`), score and every counter 0, px 0,
pegs 8, lit 0, balls 0.

## Also

- Your own `test` blocks must pass (the grader runs them). Kiln tests can't reach Box3D's ports (K210): test the
  words around them.
- The grader also plays seeded random input and fails a file that produces NaN/infinity, freezes (columns
  unchanged for 120 ticks while the input keeps changing), or is nondeterministic.
