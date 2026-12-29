# Events and aggregation queries

Read this when systems must talk to each other (a detector emits, readers act next tick: `event`, `.emit`, `each-event`) or a word needs a fold over entities (`count sum min max argmin argmax any all first nearest`).

## Events: `event`, `Hit.emit`, `each-event`

Systems talk to each other through events: a detector emits, readers act on it next tick.

```kiln
component Pos    v2
component Rock   { radius:f32 }
component Bullet { life:i32 }
event Hit { rock:Entity at:v2 } cap 64        # a record type Hit + a built-in device Hit; cap defaults to 256
device Cmd { despawn ( Entity -- ) }
layer Host  Cmd world ;

pairs shoot ( r:Entity rp:Pos k:Rock & bp:Pos s:Bullet -- Rock & Bullet ) +Hit
  near 16.0
  rp bp v2.dist k.radius f<  k.radius 0.0 f> and
  [ r rp Hit.emit  k 0.0 >>radius  s 0 >>life ]  [ k s ]  if ;
: on-hit ( h:Hit -- ) +Cmd  h.rock Cmd.despawn ;               # a reader: one input, the event
: tick ( World -- World ) +Hit +Cmd  [ on-hit ] each-event  [ shoot ] each-pair ;
export tick

test shot-emits  { 4 Entity 1.0 2.0 Pos 5.0 Rock  2.0 2.0 Pos 9 Bullet }  [ shoot ]
  =>  { 0.0 Rock 0 Bullet }  emits Hit { Hit 4 1.0 2.0 } ;
test miss-quiet  { 4 Entity 1.0 2.0 Pos 5.0 Rock  9.0 2.0 Pos 9 Bullet }  [ shoot ]
  =>  { 5.0 Rock 9 Bullet }  emits Hit { } ;
test on-hit-it   { 4 Entity 1.0 2.0 v2 Hit }  [ on-hit ]  =>  { } ;
```

- `event Name { field:Type ... } [cap N]` declares a record type `Name` and a device `Name` (no layer entry) with one port, `Name.emit ( fields -- )`. Fields are any types (`Entity`, `v2`, records, components); `{ }` is allowed.
- **Emitting is an effect**: `Hit.emit` needs `+Hit` (K102 if missing, K104 if declared and unused), all the way up to `tick`.
- **Reading**: `[ reader ] each-event` is `( World -- World )` and needs `+Hit`; the quotation holds one word `( h:Hit -- )` with no outputs (K101 otherwise). It runs once per event, in emission order. Readers may use any device: `Cmd`, `Audio`, a Kiln handler, `+World` queries, and emit events (which arrive the tick after).
- **Timing: next tick.** Events emitted during an export call are delivered in the next call of an export that needs `+Hit` (a "frame"). At the start of that call the pending queue becomes the read queue and pending empties. So it does not matter where readers and emitters sit in `tick`: a reader never sees an event from its own tick, and sees each event exactly once. Put readers first in `tick` (their effects then apply at the end of the same tick). An exported `draw` that needs `+Hit` is K100: it would start a new frame and take the tick's events. Any other export that needs it (`report`, say) does start one.
- **Overflow:** emits past `cap` in one frame are dropped and counted (`dropped`, cumulative, in the state; read it with `readEvents` from `src/events.ts`). There is no `!Full`.
- **State:** the pending events are in snapshots, the state hash and hot-reload migration (kept by event name if the fields' slots are unchanged), so rollback replays them. `empty-world` also drops them. The read queue is scratch.
- **Tests:** `emits Hit { Hit v1 v2 ...  Hit ... }` after the expectation checks what the quotation emitted: each record starts with the event name, then one value per slot (a `v2` field is two values, an `Entity` is its slot number), `_` matches anything, `emits Hit { }` asserts none. One `emits` clause per test. Readers are plain words: test them with a constructed event (`4 Entity 1.0 2.0 v2 Hit`).

## Aggregation queries: `count sum min max argmin argmax any all first nearest`

A query folds over the entities a system would visit. The system is the filter: its components and `where` clauses pick the entities, and its one output (if any) is the value.

```kiln
component Pos  v2
component Rock { radius:f32 }
component Ship { }
component Hud  { rocks:i32 big:i32 mass:f32 }
device Cmd { despawn ( Entity -- ) }
layer Host  Cmd world ;

system rock?  ( k:Rock -- ) ;                          # filter: no outputs
system big?   ( k:Rock -- bool )  k.radius 8.0 f> ;   # predicate: one bool output
system radius ( k:Rock -- f32 )   k.radius ;          # value: one f32 or i32 output
system ship?  ( s:Ship -- ) ;

system hud ( h:Hud -- Hud ) +World  [ rock? ] count  [ big? ] count  [ radius ] sum  Hud ;
: aim ( from:v2 -- Entity f32 ) +World  from [ rock? ] nearest ;
: tick ( World -- World ) +World  [ hud ] each ;
export tick

test empty-world-counts { }  [ [ rock? ] count  [ radius ] max  [ big? ] any  [ ship? ] first ]  =>  { 0  -1.0 0.0 f/  false  -1 Entity } ;
test nothing-near       { 0.0 0.0 v2 }  [ aim ]  =>  { -1 Entity  1.0 0.0 f/ } ;
```

| Query | Signature | The system | Empty set |
|---|---|---|---|
| `[ s ] count` | `( -- i32 )` | filter, or predicate (counts the true ones) | 0 |
| `[ s ] sum` / `min` / `max` | `( -- T )` | one `f32` or `i32` output T | 0 / +inf / -inf (i32: 0 / 2147483647 / -2147483648) |
| `[ s ] argmin` / `argmax` | `( -- Entity T )` | one `f32` or `i32` score. Returns the lowest slot with the extreme score and the score itself. Ignores NaN. | -1 and the min/max identity |
| `[ s ] any` / `all` | `( -- bool )` | predicate | false / true |
| `[ s ] first` | `( -- Entity )` | filter or predicate: the lowest matching slot | -1 |
| `p [ s ] nearest` | `( P -- Entity f32 )` | filter or predicate, among entities that also have `Pos` (P is Pos's type); distance, not squared | -1 and +inf |

- **Effect:** every query needs `+World` (it reads other entities), plus the system's own needs. So a `requires`/`ensures` can't use one (K113). Queries write nothing.
- **Determinism:** slots are visited in ascending order and the system is called once for every matched slot (no early exit), so `sum` is bit-identical across runs and `nearest`/`first` ties go to the lowest slot. In Kiln tests the world is empty (`n` is 0, nothing spawned): queries return the empty-set values; test the systems as words.
- **Query systems** (one non-component output) can't run in `[ s ] each` (K101: "it is a query"). The wrong shape for a query (e.g. `[ radius ] count`) is K101; `nearest` without a `Pos` component is K110.
- **Cost:** O(slots ever used) per query, one presence-mask check per slot (all `0..n` without a `world` handler). Fine for HUD counters and caps; don't run one per entity inside `[ sys ] each` over thousands of entities.
