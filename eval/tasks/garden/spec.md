# Task: garden (open-ended)

Write `solution.kiln`: a small garden sim. Four plots in a row; the player points at a plot and plants a seed,
waters it or harvests it. A crop grows while it has water, ripens, and withers if it stays dry too long.
Harvesting a ripe crop scores points.

**You design the program.** Components, records, enums, words, systems, constants and how you split the work
are your choice. A hidden suite grades your file **only by playing it**: it sends scripted input and reads a
few columns. It never calls your words, so only the items in the next section are fixed.

## Fixed (the grader depends on exactly these)

| Item | Exactly |
|---|---|
| Input actions | four actions with these names and kinds: `aim:point`, `plant:pressed`, `water:pressed`, `harvest:pressed`. The input's own name (`Pad`, ...) is yours |
| Exports | `reset` and `tick`, both `( World -- World )`. The host calls `reset` once, then `tick` once per frame, always with `n = 4`. If `tick` has `arg` ports, they get `1/60` (f32) or `0` (i32) |
| Entities | entity `i` (slot `i`, `0..3`) is plot `i`. With a `world` handler, `reset` must spawn the four plots in order, so plot `i` gets slot `i` |
| Columns | a component named `Plot` with (at least) these three fields, so the columns `Plot.planted`, `Plot.ripe`, `Plot.score` exist on every plot entity: |
| `Plot.planted` | `bool` (or an `i32` that is 0/1): 1 while the plot holds a crop (growing or ripe) |
| `Plot.ripe` | `bool` (or 0/1 `i32`): 1 while the plot holds a ripe crop |
| `Plot.score` | `i32`: the points harvested from **this** plot so far |

`Plot` may have more fields, in any order, and you may add any other components.

## Behaviour

The pointer `aim` is in screen pixels. Plot `i` covers `240·i <= x < 240·(i + 1)`, any `y`. A pointer with
`x < 0` or `x >= 960` (including the "no pointer" value `(-1, -1)`) is over no plot. An action only affects the
plot under the pointer on the tick it is pressed.

Each plot is empty, growing, or ripe. A growing crop has three counters: **growth**, **moisture** and **dry**.

| Action (on the aimed plot) | Effect |
|---|---|
| `plant` | on an empty plot: plant a seed (growing; growth, moisture and dry all 0). Otherwise nothing |
| `water` | on a growing crop: moisture **is set to** 120 (not added). Otherwise nothing |
| `harvest` | on a ripe crop: score +10, plot becomes empty. On a growing crop: the crop is pulled up, plot becomes empty, no points. On an empty plot: nothing |

Then, every tick, each growing crop (not ripe, not empty) does exactly one of:

- **moisture > 0**: moisture −1, growth +1, dry ← 0. If growth reaches 180, the crop is ripe.
- **moisture = 0**: dry +1. If dry reaches 300, the crop withers: the plot becomes empty (no points).

A ripe crop stays ripe, unchanged, until harvested.

**Order inside one tick:** first the input action on the aimed plot (if more than one is pressed on the same
tick, apply plant, then water, then harvest), then the growth step for every plot. So a seed planted on tick 1
has moisture 0 on that tick's growth step (dry becomes 1); watered on tick 2, it reaches growth 1 at the end of tick 2.

`reset`: every plot empty, score 0.

## Also

- Your own `test` blocks must pass (the grader runs them). Write some.
- The grader also plays seeded random input and fails a file that produces NaN/infinity, freezes (columns
  unchanged for 120 ticks while the input keeps changing), or is nondeterministic.
