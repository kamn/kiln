# Task: paddle (medium)

Write `solution.kiln`: a one-player paddle game with a title screen, a ball that bounces off three walls and a
paddle, a score, three lives and a game-over screen.

A hidden test suite grades your file. It calls the words below **by name, with exactly these types**, and
plays the game with scripted input, reading the columns and the scene named below. Anything not fixed here is
your choice.

## Interface (fixed)

| Item | Exactly |
|---|---|
| Entity capacity | `const MAX-ENTITIES 16` |
| Components | `BallPos` = `v2`, `BallVel` = `v2`, `Paddle` = `f32` (the paddle's centre x), `Game` = record `{ score:i32 lives:i32 }` in that field order. Columns: `BallPos.x BallPos.y BallVel.x BallVel.y Paddle Game.score Game.lives` |
| Lifecycle | none: no `world` handler. The game lives in entity 0 |
| Time | `device Time { dt ( -- f32 ) }`, bound to the built-in `arg` handler in the **first** layer |
| Input | `input Pad { serve:pressed  slide:axis }` |
| Scenes | exactly three, in this order: `Title` (the start), `Play`, `Over` |
| Exports | `tick` (the scene-generated one). Nothing else is required |

The host calls only `tick`, once per frame, with `n = 1` and `dt = 1/60`. There is no init call: every column
starts at 0.

## Field and constants

y points **up**. The field is `0 <= x <= 200`, `0 <= y <= 300`. The ball is a point.

| Name (yours to choose) | Value |
|---|---|
| field width / height | `200.0` / `300.0` |
| paddle height (y of its top edge) | `10.0` |
| paddle half-width | `20.0` |
| paddle speed | `240.0` per second at full axis |
| kick added to the ball's upward speed on a return | `10.0` |
| lives per game | `3` |
| serve | ball at `(100, 150)` with velocity `(60, -120)` |

## Required words

The input names are yours; the types, their order and the outputs are fixed. `dt` is `Time.dt`.

| Signature | Behaviour |
|---|---|
| `title-next ( pressed:bool -- Scene )` | `Play` if pressed, else `Title` |
| `play-next ( g:Game -- Scene )` | `Over` if `lives <= 0`, else `Play` |
| `over-next ( pressed:bool -- Scene )` | `Title` if pressed, else `Over` |
| `new-game ( -- BallPos BallVel Paddle Game )` | the serve, paddle at `100.0`, score `0`, lives `3` |
| `paddle-step ( x:Paddle axis:f32 -- Paddle ) +Time` | `x ← clamp(x + axis · 240 · dt, 20, 180)` |
| `move-ball ( p:BallPos v:BallVel -- BallPos ) +Time` | `p ← p + v · dt` |
| `walls ( p:BallPos v:BallVel -- BallPos BallVel )` | the wall rules below, in this order |
| `hit? ( p:BallPos v:BallVel x:Paddle -- bool )` | `vy < 0` and `p.y <= 10` and `|p.x − x| <= 20` |
| `paddle-hit ( p:BallPos v:BallVel x:Paddle g:Game -- BallPos BallVel Game )` | if `hit?`: `p.y ← 10`, `vy ← |vy| + 10`, `score ← score + 1`; else all unchanged |
| `miss ( p:BallPos v:BallVel g:Game -- BallPos BallVel Game )` | if `p.y < 0`: ball back to the serve, `lives ← lives − 1`; else all unchanged |

`walls` rules (strict comparisons):

1. **left**: if `x < 0`: `x ← 0`, `vx ← |vx|`
2. **right**: if `x > 200`: `x ← 200`, `vx ← −|vx|`
3. **top**: if `y > 300`: `y ← 300`, `vy ← −|vy|`

There is no bottom wall: a ball below `y = 0` is a miss.

## Scenes, per tick

- **Title**: if `serve` was pressed this tick, set entity 0 to `new-game` and go to `Play`. Otherwise stay.
- **Play**, in this order on entity 0:
  1. `Paddle ← paddle-step(Paddle, Pad.slide)`
  2. `BallPos ← move-ball(BallPos, BallVel)`
  3. `walls`
  4. `paddle-hit` (with the new paddle)
  5. `miss`
  6. go to `play-next(Game)` (so the tick that loses the last life switches to `Over`)
- **Over**: if `serve` was pressed this tick, go to `Title` (the state is left as it is). Otherwise stay.

## Also

- Your own `test` blocks must pass (the grader runs them). Write some.
- The grader also plays seeded random input and fails a file that produces NaN/infinity, freezes, or is
  nondeterministic.
