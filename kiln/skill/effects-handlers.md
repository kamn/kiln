# Effects in depth: inference, effects groups, mixed layers, error payloads

Read this when signatures get long (private helpers with inferred effects, `effects` groups), when one layer mixes built-in and Kiln handlers, or when an error carries data (`error OutOfAmmo { needed:i32 }`, `NoEntity.id`, `!PoolFull`). The basics (devices, `+Need`, `!Fail`, handlers, layers, `provide`, `fail`/`catch`) are in `SKILL.md`.

## Private helpers: inferred effects

- **Private helpers may leave effects out.** A `private :` word that writes **no** `+Need` and **no** `!Fail` gets exactly the needs and fails its body uses, through everything it calls (inferred). Write a helper's effects only when they are the point of the word. `kiln check` prints what was inferred: `"inferred":{"step":{"needs":["Time"],"fails":[]}}`.
- **Everything else declares, and is checked.** Public words, systems, pairs, `ui` words, exports, handlers and tests are never inferred, and neither is a private word that writes any effect (then it must be exact: K104/K102 as usual), an exported private word, or one with a quotation input or type variable. A public word calling an inferred one must declare what it needs; the K102 carries `via` (the chain of private words and the token that brings the need in) and the word's first K102 lists everything missing in one fix: `"fix":"add +Snd +Time to the signature of pub (noisy is private and inferred: noisy uses Snd.beep at line 6)","missing":["+Snd","+Time"]`.

```kiln
device Time { dt ( -- f32 ) }
device Snd  { beep ( f32 -- ) }
error Oops
layer Host  Time arg  Snd draw-list ;
private : step ( x:f32 -- f32 )  x Time.dt f+ ;                  # inferred: +Time
private : noisy ( x:f32 -- f32 )  x step  dup Snd.beep ;         # inferred: +Time +Snd (through step)
private : checked ( x:f32 -- f32 )  x 0.0 f< [ Oops fail ] when x ;   # inferred: !Oops
: tick ( World -- World ) +Time +Snd  1.0 noisy  [ checked ] Oops [ drop 0.0 ] catch  drop ;   # public: written out
export tick
test step-it { 1.0 }  [ step ]  =>  { 1.0 1/60 f+ } ;
```

```kiln expect=K102
device Time { dt ( -- f32 ) }
device Snd  { beep ( f32 -- ) }
layer Host  Time arg  Snd draw-list ;
private : step ( x:f32 -- f32 )  x Time.dt f+ ;
private : noisy ( x:f32 -- f32 )  x step  dup Snd.beep ;
: pub ( x:f32 -- f32 )  x noisy ;     # K102: add +Snd +Time (via noisy -> step)
```

## Effects groups

- **Effects groups** shorten long lists: `effects Name +A +B !E ;` (members may be other groups), then `+Name` in a signature. A group is a **bound**, not a list: the word gets its written effects plus the members its body actually uses, so a member it never uses is not K104 and is not passed on to its callers. A use outside the group (and not written) is K102; a group none of whose members is used is K104 on `+Name`; an unknown member is K110. **Exported words can't use a group** (K100: the host reads an export's needs; write them out). Groups are names like devices: one namespace across files (K122).

```kiln
device Time { dt ( -- f32 ) }
device Snd  { beep ( f32 -- ) }
error Oops
layer Host  Time arg  Snd draw-list ;
effects Sim  +Time +Snd !Oops ;
: drift ( x:f32 -- f32 ) +Sim  x Time.dt f+ ;            # needs +Time only: Snd and Oops are unused members
: blip ( -- ) +Sim  1.0 drift Snd.beep ;                 # +Time +Snd
: tick ( World -- World ) +Time +Snd  blip ;             # an export writes its needs out
export tick
test drift-it { 1.0 }  [ drift ]  =>  { 1.0 1/60 f+ } ;
```

## Mixed layers

**Mixed layers.** One layer can bind built-in handlers and Kiln handlers together. Put it first: exports without `with` and tests use it, so a test can call a word that needs `+Rng +Time` directly (`Time.dt` reads 1/60 in tests). `provide` swaps in another layer's Kiln handlers for one quotation.

```kiln
device Rng  { unit ( -- f32 ) }
device Time { dt ( -- f32 ) }
component Spark { life:f32 }

: xorshift32 ( x:u32 -- u32 )  x x 13 shl xor :> a  a a 17 shr xor :> b  b b 5 shl xor ;
handler seeded for Rng ( seed:u32 )
  state s u32 seed
  : unit ( -- f32 )  s xorshift32 dup set-s  u32>unit ;
;

layer Host    Time arg  Rng 42u seeded ;      # built-in arg + Kiln handler: tick(n, dt), Rng runs inside wasm
layer Replay  Rng 7u seeded ;

system flicker ( s:Spark -- Spark ) +Rng +Time  s  s.life Time.dt f-  Rng.unit 0.1 f* f+  >>life ;
: replay-unit ( -- f32 )  [ Rng.unit ] Replay provide ;   # Replay's Rng, from its seed; no +Rng
: tick ( World -- World ) +Rng +Time  [ flicker ] each ;
export tick

test flicker-fades  { 1.0 Spark }  [ flicker .life 1.0 f< ]  =>  { true } ;
test seeds-differ   { }  [ replay-unit  Rng.unit  f= ]  =>  { false } ;
```

## Error payloads, `NoEntity.id` and `!PoolFull`

- `error OutOfAmmo { needed:i32 }` declares a payload: `n OutOfAmmo fail` (the name is a constructor taking the fields, like a record). Fields may be any value type.
- **In a catch handler, the payload is read by name**: `OutOfAmmo.needed` (chains work: `Blocked.at.y`). The handler's stack is unchanged, still the body's input stack, so adding a payload to an error never breaks an existing handler. Outside a handler for that error, `OutOfAmmo.needed` is K110.
- **`NoEntity.id`**: in a `NoEntity` handler, the entity `T@`/`T!` was given (an `Entity`).
- **`!PoolFull`**: a world spawn port may declare it, `spawn-boss ( Pos Hp -- Entity ) !PoolFull`; a spawn into a full pool then raises the built-in error `PoolFull` (catch it, or declare `!PoolFull`, else K103) instead of returning -1. Without `!PoolFull` the port keeps the `-1 Entity` sentinel, so existing programs are unchanged. It works for ports with or without the `Entity` output.

```kiln
const MAX-ENTITIES 2
error OutOfAmmo { needed:i32 }
error Blocked { at:v2 }
component Hp i32
device Cmd { spawn ( Hp -- Entity ) !PoolFull  despawn ( Entity -- ) }
layer Host  Cmd world ;
: shoot ( ammo:i32 -- i32 ) !OutOfAmmo  ammo 3 i<  [ 3 ammo i- OutOfAmmo fail ]  [ ammo 3 i- ]  if ;
: try-shoot ( ammo:i32 -- i32 )  [ ammo shoot ] OutOfAmmo [ OutOfAmmo.needed 100 i* ] catch ;
: walk ( p:v2 -- v2 ) !Blocked  p.x 10.0 f>  [ p Blocked fail ]  [ p 1.0 0.0 v2 v2.add ]  if ;
: bounce ( p:v2 -- v2 )  [ p walk ] Blocked [ Blocked.at.y Blocked.at.x v2 ] catch ;
: hp-or-id ( e:Entity -- Hp ) +World  [ e Hp@ ] NoEntity [ NoEntity.id 1000 i+ Hp ] catch ;
: spawn3 ( -- Entity ) +Cmd  [ 1 Hp Cmd.spawn drop  2 Hp Cmd.spawn drop  3 Hp Cmd.spawn ] PoolFull [ -7 Entity ] catch ;
test shoot-ok    { 5 }  [ try-shoot ]  =>  { 2 } ;
test shoot-short { 1 }  [ try-shoot ]  =>  { 200 } ;
test bounce-it   { 12.0 3.0 v2 }  [ bounce ]  =>  { 3.0 12.0 v2 } ;
test no-entity   { 7 Entity }  [ hp-or-id ]  =>  { 1007 Hp } ;
test pool-full   { }  [ spawn3 ]  =>  { -7 Entity } ;
```
