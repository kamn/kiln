# Task: swarm (hard)

Write `solution.kiln`: a player in an arena; enemies spawn on a ring around the centre every 30 ticks, up to 8 at
a time, and chase the player. An enemy that touches the player is used up (despawned) and, unless the player is
still recovering from the last hit, costs it a hit point. At 0 hit points the player is down: it can't move and
no more enemies spawn.

A hidden test suite grades your file. It calls the words below **by name, with exactly these types**, and
plays the game with scripted input, reading the columns named below. Anything not fixed here is your choice.

## Interface (fixed)

| Item | Exactly |
|---|---|
| Entity capacity | `const MAX-ENTITIES 64` |
| Enum | `PlayerState` with variants in this order: `Active`, `Hurt { timer:i32 }`, `Down` |
| Components | `Pos` = `v2`; `Enemy` = record `{ speed:f32 }`; `Player` = `PlayerState`; `Game` = record `{ clock:i32 alive:i32 spawned:i32 hp:i32 }` in that field order. Columns include `Pos.x Pos.y Enemy.speed Player.tag Game.clock Game.alive Game.spawned Game.hp` |
| Lifecycle | entities are spawned and despawned with the built-in `world` handler (device and port names are yours) |
| Entities | the player entity holds exactly `Pos Player Game`; an enemy holds exactly `Pos Enemy` |
| Time | `device Time { dt ( -- f32 ) }`, bound to the built-in `arg` handler |
| Randomness | `device Rng { unit ( -- f32 ) }` with a **Kiln handler** you write (below) |
| First layer | must bind `Time` (`arg`), `Rng` (your handler) and your spawn/despawn device (`world`): the hidden tests run in it |
| Input | `input Pad { move-x:axis  move-y:axis }` |
| Exports | `reset` and `tick`, both `( World -- World )`. Nothing else is required |

The host calls `reset` once, then `tick` once per frame, with `n = 16` and `dt = 1/60`.

## Arena and constants

The arena is `0 <= x <= 320`, `0 <= y <= 180`; its centre is `(160, 90)`.

| Name (yours to choose) | Value |
|---|---|
| player walk speed | `100.0` per second per unit of axis (each axis separately) |
| spawn ring radius | `80.0` around the centre |
| TAU | `6.2831855` |
| enemy speed | `20 + 40·u` for a random `u` in [0, 1) |
| touch distance | `8.0` (strict: `distance < 8`) |
| spawn period / cap | every `30` ticks / at most `8` alive |
| hurt time | `30` ticks |
| starting hp | `3` |

## The Rng handler

`unit` keeps a `u32` state that starts at `2024u`. Each call replaces the state with its xorshift32 step
(`x ← x xor (x shl 13)`, then `x ← x xor (x shr 17)` with a logical shift, then `x ← x xor (x shl 5)`) and returns
the new state converted with the built-in `u32>unit`.

## Required words

The input names are yours; the types, their order and the outputs are fixed. `dt` is `Time.dt`.

| Signature | Behaviour |
|---|---|
| `clamp-arena ( p:Pos -- Pos )` | clamp `x` into `[0, 320]` and `y` into `[0, 180]`. **Must carry an `ensures` clause** stating the result is inside the arena |
| `walk ( p:Pos ax:f32 ay:f32 -- Pos ) +Time` | `p + (ax, ay) · 100 · dt`, then `clamp-arena` |
| `steer-to ( from:Pos to:Pos speed:f32 -- Pos ) +Time` | **Must carry a `requires` clause** `speed >= 0`. With `step = speed · dt` and `d = distance(from, to)`: if `d <= step` the result is `to`; otherwise `from + (to − from) · (step / d)` |
| `hurt ( s:Player g:Game -- Player Game )` | the contact rule: `Active` → `hp ← hp − 1`, then `Down` if `hp <= 0`, else `Hurt` with timer `30`. `Hurt` and `Down`: both unchanged |
| `recover ( s:Player -- Player )` | `Hurt t` → `t − 1`, and `Active` when that is `<= 0`; `Active` and `Down` unchanged |
| `due? ( clock:i32 alive:i32 -- bool )` | `clock mod 30 = 0` and `alive < 8` |
| `spawn-pos ( u:f32 -- Pos )` | with `a = u · TAU`: `(160 + 80·cos a, 90 + 80·sin a)` |
| `enemy-speed ( u:f32 -- f32 )` | `20 + 40·u` |
| `pairs touch ( e:Entity ep:Pos k:Enemy & s:Player g:Game pp:Pos -- Enemy & Player Game )` plus your device need | if `k.speed > 0` and `distance(ep, pp) < 8`: despawn `e`, `k.speed ← 0`, `alive ← alive − 1`, then `(s, g) ← hurt(s, g)`. Otherwise all unchanged |

## `reset`

Clear the world, then spawn the player first (so it is entity 0): `Pos (160, 90)`, `Active`, `Game { 0 0 0 3 }`.

## `tick`

In this order:

1. **move the player**: unless it is `Down`, `Pos ← walk(Pos, Pad.move-x, Pad.move-y)`
2. **recover** the player
3. **chase**: every enemy `ep ← steer-to(ep, player Pos, k.speed)`
4. **touch**: `touch` for every (enemy, player) pair
5. **spawn**, on the player entity: `clock ← clock + 1`; then if the player is not `Down` and `due?(clock, alive)`:
   draw `u1 = Rng.unit`, then `u2 = Rng.unit` (in that order), spawn an enemy at `spawn-pos(u1)` with speed
   `enemy-speed(u2)`, and do `alive ← alive + 1`, `spawned ← spawned + 1`

So the first enemy is spawned on tick 30.

## Also

- Your own `test` blocks must pass (the grader runs them, with contracts on). Write some.
- The grader also plays seeded random input and fails a file that produces NaN/infinity, freezes, or is
  nondeterministic.
