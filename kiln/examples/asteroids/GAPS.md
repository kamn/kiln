# Asteroids in Kiln: the gaps

`asteroids.kiln` is a playable asteroid field: the ship turns, thrusts, shoots and wraps; rocks drift, spin, wrap, spawn over time and split in two when shot, with a sound; the ship dies on contact, with a sound, and respawns two seconds later.

The first version was written against the MVP compiler plus one escape hatch, `T@` / `T!` (28 uses). This file ranked what it had to work around. The game has since been ported onto entity lifecycle, `where` filters, `pairs`, `std.math`, enums and the `Rng` handler (see `kiln/README.md`). **It now uses `T@`/`T!` zero times**, and `kiln check` reports no K111 warnings for it.

It is 211 lines, 126 of them code (non-blank, non-comment lines before the tests; 114 by the same count before the events port merged in), against 102 in the first version. The extra lines are new behaviour (rocks split, a rock cap, a seeded `Rng` handler, a wrapped distance, events, sounds), not workarounds.

| # | Feature (guide name) | Status |
|---|---|---|
| 1 | `pairs` / `each-pair` (with `near`) | **Closed**, now wrap-aware (`near 20.0 wrap W H`), with a grid broad phase for big worlds |
| 2 | `Cmd` device: spawn and despawn from a system | **Closed**, spawn returns the id (a full pool returns -1; no `!PoolFull`) |
| 3 | `enum` + `match`, and `where` filters | **Closed** |
| 4 | Resources: globals, and `Entity` inputs | **Closed** (`resource Score`, `resource Field`) |
| – | Events and queries | **Closed** (`event Hit`, `event Crash`, `[ live-rock ] count`) |
| 5 | `Rng` device with a `seeded` handler | **Closed** |
| 6 | `std.math`: `fsin` `fcos` `fmod` | **Closed** (no `fpow`) |
| 7 | Draw-list variants (`Screen.circle`, `Screen.line`) and its length | Open |
| 8 | Test layers (`with Headless`), `replay`, `prop` | Partly: `provide` pins the RNG in Kiln tests |
| 9 | `std.v2`: `v2.add` `v2.dist` `v2.bi` | Mostly closed (`v2.bi` missing) |
| 10 | Implicit conversion into component newtypes | Open (paper cut) |
| 11 | Contracts (`ensures in-bounds`) | Open |
| – | The `T@`/`T!` escape hatch | **0 uses** (was 28); kept in the compiler, now typed, checked and warned |

---

## 1. `pairs` / `each-pair`: closed

Collisions are two pair systems:

```
pairs shoot ( r:Entity rp:Pos rv:Vel k:Rock & b:Entity bp:Pos s:Bullet -- Rock & Bullet ) +Cmd +Hit
  near 16.0 wrap W H ...
pairs crash ( s:Ship sp:Pos & rp:Pos k:Rock -- Ship ) +Crash
  near 20.0 wrap W H ...
```

`shoot` despawns both, emits `Hit`, and writes both entities back (`-- Rock & Bullet`): a hit rock's radius and the spent bullet's life drop to 0 at once, so a later pair in the same tick skips them. Without that, two bullets on one rock would score twice. `crash` writes the ship's `ShipState` directly and emits `Crash`. The consequences are event readers (see "Events and queries").

**Closed since.**
- Collisions work across the screen edge. `near 20.0 wrap W H` keeps pairs by their distance on the torus, and the bodies compare radii with `wrap-dist` (three lines of Kiln over `fmod`, with `torus`). A rock at x=318 now hits a ship at x=1 (`collisions work across the screen edge` in `test/asteroids.test.ts`, `crash-across-the-edge` and `shot-across-the-edge` here, two held-out rules in `grading/asteroids/`).
- The broad phase has a uniform grid (`src/grid.ts`) that visits exactly the N² loop's pairs in the same order, from 256 used slots on. Asteroids stays under that (capacity 128), so it still runs the N² loop; a 20,000-entity field would not (81× faster there, see the README).

**What remains.**
- The respawn still has no safe zone. A pairs system can't stop a respawn yet, because `respawn` runs per ship, not per pair.

## 2. `Cmd`: closed

`device Cmd { spawn-ship ... spawn-bullet ( Pos Vel Bullet -- ) spawn-rock ... despawn ( Entity -- ) }` with `Cmd world` in the layer.
- `fire` is one `Cmd.spawn-bullet`.
- `age` despawns a bullet whose life runs out.
- `arrivals` spawns a rock every 90 ticks while fewer than `ROCKS` are live.
- `shoot` despawns both; the `Hit` reader spawns the two fragments next tick.

There is no fixed pool layout, ring index, `Alive` column or regrow timer any more. Each system visits only live entities that have its components.

**Closed since.** `spawn-ship ( Pos Vel Angle Ship -- Entity )` returns the ship's id, reserved at the call, and `reset` keeps it in the `Field.ship` resource: the page and the tests find the ship through it instead of assuming a slot.

**What remains.**
- Spawns past the capacity `n` (128 here) are dropped; a spawn that returns its id returns -1 then. There is no typed `!PoolFull` to `catch`.

## 3. `enum` + `match`, and `where`: closed

- `component Ship ShipState` with `enum ShipState { Flying | Dead { timer:i32 } }`. `steer`, `fire`, `respawn`, `crash` and `draw-ship` each `match` on it, so adding a variant is a K108 at every one of them.
- Entity kinds are now component sets (`Ship`, `Bullet`, `Rock`). Each system picks its entities by the components it reads. `where with Ship` (drag) and `where with Bullet` (draw a bullet without reading it) cover the rest.
- The 8 kind tests and the shared `Timer` column are gone.

## 4. Resources: closed

`Entity` as a system input gives the slot id (`age`, `shoot`). Globals are resources:

```
resource Score { points:i32 deaths:i32 }              # what the host shows
resource Field { rocks:i32 clock:i32 ship:Entity -1 } # rocks on the field, ticks since reset, the ship's id
```

- The `Hit` and `Crash` readers write `Score` (`+Score` in their signatures), and the rock spawner is a plain word, `arrivals`, over `Field`.
- Gone: the `Tally` device and its seven-port handler, the `Game` component and entity, `spawn-game`, the `game` system that copied the counters each tick, and the "slot 0 is the Game entity" convention. The ship is now slot 0, found through `Field.ship`.
- Resources are in the snapshot state block, so the score is in hashes, rollback and saves, and survives hot reload by name. The host reads them at `compile().memory.resources`; the grading suite checks `Score.deaths` with a `resource` expectation.

## 5. `Rng`: closed

`handler seeded for Rng ( seed:u32 )` is xorshift32 in Kiln, with a `reseed ( u32 -- )` port, because the layer argument is a compile-time literal and the host's seed arrives at `reset`. Every random word declares `+Rng`. A Kiln test pins the generator with `[ rand ] Headless provide`.

## 6. `std.math`: closed

- The ship and rocks carry an `Angle`. `heading` is `a fcos a fsin v2`. Rock spin is an angle rate. `wrap` is `x m fmod m f+ m fmod`.
- No more small-angle rotation or hand-computed spin constants.
- The functions are polynomials on f64 IEEE ops, and land within 0.5 f32 ulp of `Math.*` on 100,000 samples (see README).

**Still missing:** `fpow` (the guide's frame-rate-independent drag). `DRAG` is per tick.

## 7. Draw-list variants: open

Unchanged:
- one `Screen.sprite` port;
- a glyph code shared with the page's JavaScript by convention;
- an `END` sentinel record, because the host can't read the draw-list length.

## 8. Test layers, `replay`, `prop`: partly

- Kiln tests now call pair systems directly as plain words (`crash` with a ship, two positions and a rock). They no longer write entity slots with `T!`.
- They can pin the RNG with `provide`.

`replay ... hash` and `prop` still don't exist, so the 3,600-tick determinism, death/respawn and scoring checks are TypeScript (`test/asteroids.test.ts`).

## 9. `std.v2`: mostly closed

`v2.add`, `v2.sub`, `v2.len` and `v2.dist` exist, so `move`, `thrust`, `fire` and both collisions are one-liners. `v2.bi` (apply a quotation per field) is still missing, so `move` wraps x and y by hand.

## 10. Component newtypes: open

`Flying Ship`, `RESPAWN Dead Ship`, `SHOT-LIFE Bullet` still need the component constructor. There are fewer of these than before (no `Alive`/`Timer`/`Kind` booleans and ints).

## 11. Contracts: open

---

## The escape hatch: 0 uses left

`T@` / `T!` are still in the compiler (`src/entity.ts`), but they are no longer `any`:
- the index is an `Entity`, not an `i32`;
- the word must declare `+World` (K102 if missing);
- every access is checked at runtime: the entity must exist, be alive and hold the component, else it raises the typed error `NoEntity` (K103 if uncaught);
- every use is reported by `kiln check` as a `K111 escape-hatch` warning, with its word and line.

Asteroids needs none. The 28 old uses split into:
- collisions (`pairs`);
- bullet firing (`Cmd.spawn-bullet`);
- ship death and respawn (`pairs crash` writes the ship; the `Ship` enum);
- the `Game` row (the `Tally` handler and a `Game` entity, now the `Score` and `Field` resources).

---

## Events and queries: closed

The events port (once a separate `asteroids-events.kiln`) is merged into `asteroids.kiln`, on top of the resources.

- **Events for hits.** `event Hit { at:v2 vel:v2 radius:f32 } cap 64` and `event Crash { at:v2 } cap 4`. The pair systems detect: `shoot` despawns the rock and the bullet, marks them spent (radius 0, life 0) and emits `Hit`; `crash` sets the ship `Dead` and emits `Crash`. Readers at the top of `tick` do the consequences one tick later: `on-hit` adds the score, plays `bang` and splits the rock from the event's position, velocity and radius; `on-crash` counts the death and plays `boom`. `shoot` needs only `+Cmd +Hit`, `crash` only `+Crash`.
- **`count` for the rock cap.** `system live-rock ( k:Rock -- bool ) k.radius 0.0 f>` and `[ live-rock ] count` in `arrivals` replace the hand-kept `Field.rocks` counter (`rocks+` in `add-rock` and `split`). `Field.rocks` is still a resource for the host: the count, written each tick.
- **Gone:** the `Tally` handler and the `Game` entity of the events port; score and deaths are the `Score` resource.
- **Sounds:** `Audio audio-list` in the Host layer; `sounds/bang.wav` and `sounds/boom.wav` are generated by `kiln/scripts/make-sounds.ts` (`bun run sounds`; `bun run asteroids` runs it when they are missing) and embedded in the page, which plays them through `Session.attachAudio` after the first click or key press, with a Mute toggle.
- **Behaviour change against the resources version:** the score and the death count rise one tick after the hit or crash, and fragments spawn one tick later (both now happen in the readers). The hit rock and the bullet still vanish in the tick of the hit. The random sequence is drawn in a different order, so the same seed and input give a different game (new golden hashes in `grading/asteroids/field.scenario.json` and `test/pages.test.ts`).
- **Tests:** `emits Hit { ... }`, `emits Crash { ... }` and `emits Audio { ... }` in the file; `test/asteroids.test.ts` checks `Field.rocks` against the live rocks on ticks where nothing spawns; `test/events.test.ts` checks that a `Hit` is scored one tick later and replays a rollback across a tick with pending `Hit` events.
