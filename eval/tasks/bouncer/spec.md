# Task: bouncer (easy)

Write `solution.kiln`: a row of balls that fall under gravity, bounce off the floor and the two side walls,
are pushed sideways by an axis input, and jump when they are on the floor.

A hidden test suite grades your file. It calls the words below **by name, with exactly these types**, and
plays the game with scripted input, reading the columns named below. Anything not fixed here is your choice.

## Interface (fixed)

| Item | Exactly |
|---|---|
| Entity capacity | `const MAX-ENTITIES 64` |
| Components | `Pos` = `v2` (columns `Pos.x`, `Pos.y`) and `Vel` = `v2` (columns `Vel.x`, `Vel.y`) |
| Lifecycle | none: no `world` handler. Every entity `0..n` has `Pos` and `Vel` |
| Time | `device Time { dt ( -- f32 ) }`, bound to the built-in `arg` handler in the **first** layer |
| Input | `input Pad { jump:pressed  move:axis }` |
| Exports | `reset` and `tick`, both `( World -- World )`. Nothing else is required |

The host calls `reset` once, then `tick` once per frame, with `n = 8` and `dt = 1/60`.

## World and constants

y points **up**. The floor is `y = 0`, the walls are `x = 0` and `x = 320`. There is no ceiling.

| Name (yours to choose) | Value |
|---|---|
| gravity | `600.0` per second², pulls `Vel.y` down |
| restitution | `0.5` |
| jump speed | `300.0` |
| sideways acceleration | `400.0` per second² at full axis |
| max sideways speed | `200.0` |
| grounded when | `Pos.y <= 0.5` |
| wall x | `320.0` |

## Required words

The input names are yours; the types, their order and the outputs are fixed. `dt` is `Time.dt`.

| Signature | Behaviour |
|---|---|
| `steer-vel ( axis:f32 v:Vel -- Vel ) +Time` | `vx ← clamp(vx + axis · 400 · dt, -200, 200)`; `vy` unchanged |
| `jump-vel ( pressed:bool p:Pos v:Vel -- Vel )` | if `pressed` and `p.y <= 0.5`: `vy ← 300`; otherwise `v` unchanged |
| `gravity ( v:Vel -- Vel ) +Time` | `vy ← vy − 600 · dt`; `vx` unchanged |
| `move ( p:Pos v:Vel -- Pos ) +Time` | `p ← p + v · dt` |
| `bounce ( p:Pos v:Vel -- Pos Vel )` | the three rules below, applied in this order |

`bounce` rules (comparisons are strict, so a ball exactly on a boundary is left alone):

1. **floor**: if `y < 0`: `y ← 0`, `vy ← |vy| · 0.5`
2. **left wall**: if `x < 0`: `x ← 0`, `vx ← |vx| · 0.5`
3. **right wall**: if `x > 320`: `x ← 320`, `vx ← −|vx| · 0.5`

These may be plain `:` words or systems; the hidden tests call them as words.

## `reset`

Entity `i` (its slot index, `0..n`) gets `Pos (20 + 40·i, 100)` and `Vel (0, 0)`.

## `tick`

Four passes over all entities, in this order:

1. **steer**: `v ← steer-vel(Pad.move, v)`, then `v ← jump-vel(jump pressed this tick, p, v)` (with `p` from before this tick's move)
2. **gravity**
3. **move**
4. **bounce**

## Also

- Your own `test` blocks must pass (the grader runs them). Write some.
- The grader also plays seeded random input and fails a file that produces NaN/infinity, freezes, or is
  nondeterministic.
