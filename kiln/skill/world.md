# The entity world in depth: pending despawns, spawn ids, hierarchy, wrap-aware near, the escape hatch

Read this for programs with a `world` handler that need more than spawn/despawn/`where`: skipping entities whose despawn is queued (`where alive`, `despawning?`), spawn ports that return the new `Entity`, parent/child entities, pairs on a wrapped field, the `near` grid, or reading another entity's component (`T@`/`T!`). The basics are in `SKILL.md` (Components and systems).

## Pending despawns: `where alive`, `despawning?`

- **Pending despawns are visible on request.** `where alive` on a system, pairs (both groups) or query system skips entities whose despawn is already queued in this export; `e despawning? ( Entity -- bool ) +World` asks for one entity (in an event reader, say). A despawn doesn't change anything else until the apply: plain systems, `T@`/`T!`, other queries and `count` still see the entity, and it is still in the snapshot. Only a direct `despawn` marks; a child removed with its parent (`Parent`) is marked at the apply. In a `pairs ... where alive`, a pair is skipped as soon as either side is despawned, even by an earlier pair in the same `each-pair`.

```kiln
const MAX-ENTITIES 16
component Pos  v2
component Hp   i32
component Shot { }
device Cmd { zombie ( Pos Hp -- )  shot ( Pos Shot -- )  despawn ( Entity -- ) }
resource Kills i32
layer Host  Cmd world ;
# a shot that lands removes the zombie and itself; where alive: neither takes part in a later pair, or in chase
pairs hit ( z:Entity p:Pos h:Hp & b:Entity q:Pos s:Shot -- ) +Cmd +Kills  near 1.5  where alive
  Kills.get 1 i+ Kills.set  z Cmd.despawn  b Cmd.despawn ;
system chase ( p:Pos h:Hp -- Pos )  where alive  p 0.1 0.0 v2 v2.add ;
system gone? ( e:Entity h:Hp -- bool ) +World  e despawning? ;
: tick ( World -- World ) +Cmd +Kills  [ hit ] each-pair  [ chase ] each ;
: reset ( World -- World ) +Cmd  drop empty-world  0.0 0.0 Pos 3 Hp Cmd.zombie  0.5 0.0 Pos Shot Cmd.shot  1.0 0.0 Pos Shot Cmd.shot ;
export reset tick
test marked { }  [ 0.0 0.0 Pos 3 Hp Cmd.zombie  0 Entity Cmd.despawn  0 Entity despawning? ]  =>  { true } ;
```

## Spawn ids: `( C1 C2 ... -- Entity )`

```kiln
const MAX-ENTITIES 64
resource Boss { id:Entity -1 }            # a resource (SKILL.md, Resources) keeps the id across ticks
component Pos v2
component Hp  i32
device Cmd { spawn-boss ( Pos Hp -- Entity )  despawn ( Entity -- ) }
layer Host  Cmd world ;

: reset ( World -- World ) +Cmd +Boss
  drop empty-world  Boss.reset  160.0 20.0 Pos 50 Hp Cmd.spawn-boss  Boss.set-id ;
: blink ( World -- World ) +Cmd  1.0 1.0 Pos 1 Hp Cmd.spawn-boss :> e  e Cmd.despawn ;   # never visible
export reset blink

test ids-in-order  { }  [ 1.0 1.0 Pos 9 Hp Cmd.spawn-boss  2.0 2.0 Pos 9 Hp Cmd.spawn-boss ]  =>  { 0 Entity 1 Entity } ;
```

- A spawn port may return `Entity`: the id the entity will have. The slot is **reserved when the port is called** (most recently freed slot from an earlier tick, else the next new one), so the id is final; the entity becomes alive when the commands apply at the end of the export.
- Before that, in the same export: systems skip the slot, `T@`/`T!` on it raise `NoEntity`, and a `despawn` of it applies after the spawn (the entity is never visible; the slot is freed).
- A full pool returns `-1 Entity` and the spawn is dropped (or raises `PoolFull` when the port declares `!PoolFull`, `skill/effects-handlers.md`). `despawn` of -1 is ignored and `T@` raises `NoEntity`; check `e 0 i>=` when it matters.
- In tests `n` is 0, so the spawn capacity is `MAX-ENTITIES`; each test starts from slot 0.

## Checked entity references

An `Entity` is a slot number. After despawn another entity can take that slot. Keep an `EntityRef` when a lock, target or owner can outlive the entity it names. Capture it when the identity is known. Converting an old slot number later captures whoever holds it then.

```kiln
const MAX-ENTITIES 16
component Hp i32
resource Lock { target:EntityRef }
device Cmd { spawn ( Hp -- Entity ) kill ( Entity -- ) }
layer Host Cmd world ;

: pick ( World -- World ) +Cmd +World +Lock
  [ 7 Hp Cmd.spawn entity-ref Lock.set-target ] NoEntity [ no-ref Lock.set-target ] catch ;
: hp ( -- i32 ) +Lock +World
  [ Lock.target Hp@ ] NoEntity [ -1 Hp ] catch ;
: release ( World -- World ) +Cmd +World +Lock
  [ Lock.target resolve-ref Cmd.kill ] NoEntity [ ] catch  no-ref Lock.set-target ;
export pick release
test empty-lock { }  [ Lock.target ref-alive? hp ]  =>  { false -1 } ;
```

- `entity-ref ( Entity -- EntityRef ) +World !NoEntity` accepts a live entity or a slot just reserved by spawn. A full pool's `-1 Entity` and a free slot raise `NoEntity`.
- `ref-alive? ( EntityRef -- bool ) +World` is false for `no-ref`, for a pending spawn and for a stale reference. A queued despawn takes effect at the end of the export. Check `despawning?` on a resolved ID if the queue matters now.
- `resolve-ref ( EntityRef -- Entity ) +World !NoEntity` checks the slot, generation and live bit. `T@` and `T!` accept a reference directly and also check for the requested component. Stale reads and writes raise `NoEntity`, even if a new entity in the same slot has the same component.
- An `EntityRef` occupies three 32-bit words. Only worlds that use checked references store a 64-bit allocation counter and a 64-bit generation per slot. `empty-world` invalidates existing references and keeps the counter. Snapshots, rollback and hot reload carry the counter with the world. A checked reference belongs to that world. Use a game-defined ID for cross-session preferences.
- A reference is opaque in Kiln. Host bindings expose a read-only copy with `id`, `generationLo` and `generationHi`. Resources containing references are read-only through the bindings. Change them through Kiln words.

## Entity hierarchy: `Parent`, `Local`, `follow-parents`

A child entity follows its parent through three plain components, declared with these exact names, and one built-in word:

| Declare | Meaning |
|---|---|
| `component Parent Entity` | the link to the parent |
| `component Local v2` (same type as `Pos`, v2 or v3) | offset form: Pos = parent's Pos + Local |
| `component Local { at:v2 angle:f32 }` and `component Angle f32` | rotation form (v2 Pos): Pos = parent's Pos + Local.at rotated by the parent's Angle; Angle = parent's Angle + Local.angle |
| `follow-parents` | `( World -- World )`: sets every child's Pos (and Angle) from its parent's. Put it in `tick` after the systems that move parents |

- A **child** is a live entity with `Parent`, `Local` and `Pos` whose parent is live and has `Pos`. A parent that is -1 or dead leaves the child's Pos alone (it then acts as a root for its own children).
- **Order: parents before children**, whatever the slots: depth 1 children first (ascending slot), then depth 2, and so on, so a grandchild reads its parent's Pos from this same call. Deterministic.
- **Depth limit 16.** A deeper chain, and so any cycle (`a`'s parent is `b`, `b`'s is `a`), traps with the runtime fault **K208 parent-chain** (`{"error":"K208 parent-chain","entity":0}`) when `follow-parents` runs.
- **Despawning a parent despawns its children** (and theirs), in the same end-of-export apply, in a program that declares `component Parent Entity`. Nothing is orphaned by a despawn; to detach a child, despawn it and spawn a new root.
- The link and offsets are ordinary columns: snapshots, the state hash, hot reload and `kiln_state` include them. Spawn a child with the parent's id from its spawn port (reserved at once, so it works in the same `reset`).
- Needs a `world` handler (K100 otherwise); missing or mistyped components are K100 with the declaration to add. Example: `examples/hierarchy/tank.kiln` (a hull, a swivelling turret, a muzzle on the barrel).

```kiln
const MAX-ENTITIES 16
component Pos    v2
component Angle  f32
component Parent Entity
component Local  { at:v2 angle:f32 }
component Hull   { speed:f32 }
component Turret { rate:f32 }
device Time { dt ( -- f32 ) }
device Cmd { spawn-hull ( Pos Angle Hull -- Entity )  spawn-turret ( Pos Angle Parent Local Turret -- Entity )  despawn ( Entity -- ) }
layer Host  Time arg  Cmd world ;

system drive  ( p:Pos h:Hull -- Pos ) +Time  p  h.speed Time.dt f* 0.0 v2  v2.add ;
system swivel ( l:Local t:Turret -- Local ) +Time  l  l.angle t.rate Time.dt f* f+  >>angle ;
: tick ( World -- World ) +Time  [ drive ] each  [ swivel ] each  follow-parents ;
: reset ( World -- World ) +Cmd
  drop empty-world
  10.0 10.0 Pos 0.0 Angle 30.0 Hull Cmd.spawn-hull :> hull
  0.0 0.0 Pos 0.0 Angle hull Parent  4.0 0.0 v2 0.0 Local  1.0 Turret Cmd.spawn-turret drop ;
export reset tick
test swivel-it { 4.0 0.0 v2 0.5 Local  3.0 Turret }  [ swivel ]  =>  { 4.0 0.0 v2 0.5 3.0 1/60 f* f+ Local } ;
```

```kiln expect=K100
component Pos v2
component Parent Entity
component Local v2
: tick ( World -- World )  follow-parents ;    # no world handler: children need entity presence
```

## Wrap-aware `near`, and the grid

```kiln
const W 320.0
const H 180.0
component Pos  v2
component Ship { }
component Rock { radius:f32 }
component Hits i32
device Cmd { despawn ( Entity -- ) }
layer Host  Cmd world ;

pairs crash ( h:Hits sp:Pos & rp:Pos k:Rock -- Hits )  near 20.0 wrap W H  where with Ship
  h 1 i+ Hits ;
: tick ( World -- World )  [ crash ] each-pair ;
export tick

test crash-counts  { 0 Hits 1.0 90.0 Pos 318.0 90.0 Pos 4.0 Rock }  [ crash ]  =>  { 1 Hits } ;
```

- `near R wrap W H`: one size per `Pos` axis (literals or consts). Distance on a torus: per axis `d = |a - b| mod W`, then `min(d, W - d)`. Here (1, 90) and (318, 90) are 3 apart. `wrap` only filters: a body that compares a radius must measure the wrapped distance itself (asteroids' `wrap-dist`). `wrap` without `near` is K100; the wrong number of sizes is K101.
- With `near`, from 256 used slots `each-pair` runs a uniform grid built inside wasm. It visits **exactly the same pairs in the same order** as the N² loop, so hashes don't depend on it. It is skipped (N² always) when either group writes `Pos` or the word has `+World`.

## The escape hatch: `T@` / `T!` (K111 warning)

```kiln
component Hp i32
: hp-of ( e:Entity -- Hp ) +World  [ e Hp@ ] NoEntity [ 0 Hp ] catch ;   # K111 warning, still builds
test no-such-entity  { 3 Entity }  [ hp-of ]  =>  { 0 Hp } ;
```

`T@`/`T!` read or write another entity's component. The word must declare `+World` (built in, no layer entry; K102 without it). A dead, out-of-range, or `T`-less entity raises the built-in `NoEntity` (catch it or declare `!NoEntity`, else K103). Every use is a `K111 escape-hatch` warning with `"severity":"warning"`; it doesn't fail `check`. Prefer `pairs`, `Cmd` and `where`.
