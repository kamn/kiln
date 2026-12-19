# Physics in Kiln

## 2D bodies and collision queries

Use [`std.physics2d`](../std/physics2d.kiln) for small 2D worlds. It runs in ordinary Kiln, including tests, replays and snapshots. Positions are in metres, velocities in metres per second, angles in radians. Each physical entity has a `Body2` and a `Collider2`. A circle takes a radius and mass. A box takes half extents and mass. Zero mass leaves the body unaffected by gravity and impulses. Give a zero-mass body a velocity to make a moving platform.

```kiln
const MAX-ENTITIES 16
use std.physics2d
device Cmd { spawn ( Body2 Collider2 -- ) }
layer Host Cmd world ;
: reset ( World -- World ) +Cmd +Physics2
  drop empty-world Physics2.reset
  0.0 9.81 v2 gravity2
  5.0 9.0 v2 body2  5.0 0.5 v2 0.0 box2 Cmd.spawn
  4.0 1.0 v2 body2  0.4 1.0 circle2 0.75 >>bounce Cmd.spawn ;
: tick ( World -- World ) +Physics2  step2 ;
export reset tick

test ray-hits-floor { 5.0 9.0 v2 body2 5.0 0.5 v2 0.0 box2 }
  [ 4.0 0.0 v2 4.0 10.0 v2 ray2 .point ] => { 4.0 8.5 v2 } ;
```

- `step2` uses `Physics2.dt` (1/60 s), gravity (0, 9.81), two substeps and nine solver iterations per substep. Change these with the resource setters, for example `4 Physics2.set-substeps`. Substeps and iterations are clamped to 1–32. Choose the same simulation interval as the session for real-time motion.
- `body shape impulse impulse2` returns the updated body. `body shape impulse world-point impulse-at2` also changes spin. Use `body world-point velocity-at2` to include rotation.
- `a shape-a b shape-b contact2` returns a normal from A to B, depth, and one or two contact points. Negative depth means the shapes are separate. `overlap2?` tests for contact. Setting `true >>sensor` or a shared nonzero `group` disables the physical response while leaving queries available. Adjust `bounce` and `friction` per collider.
- `body shape from to ray2` returns a `RayHit2` with `hit`, `fraction`, `point` and `normal`. A ray starting inside hits at fraction zero with a zero normal. A miss returns the endpoint and fraction one. The solver tests all pairs at discrete times. For a fast bullet use the segment from the previous position to the next. [Dropworks](../examples/physics2d/game.kiln) uses a minimum over these queries to aim the crane.

## 3D rigid bodies

Use [`std.physics3d`](../std/physics3d.kiln) for the component declarations, device and handler. `step3` advances Box3D by 1/60 s and writes poses to the first given number of entity slots. The [3D starter](../templates/3d/game.kiln) adds a camera, a launcher, contacts between blocks and projectiles, and a HUD.

```kiln
const MAX-ENTITIES 16
use std.physics3d
device Cmd { spawn ( Pos Rot Body -- ) }
layer Host Cmd world Physics box3d ;
: reset ( World -- World ) +Cmd +Physics
  drop empty-world Physics.clear 0.0 Physics.ground
  0.0 3.0 0.0 Pos :> p
  p identity3 p 0.5 1.0 Physics.sphere Body Cmd.spawn ;
: tick ( World -- World ) +Physics  MAX-ENTITIES step3 ;
export reset tick
```

The browser, native and headless players link the Box3D module. Standalone Kiln unit tests cannot call extern ports (K210). Exercise these simulations through recorded scenarios or a linked session. Run `bun run spatial:test` to compare the browser and native players. For a custom set of 3D ports, declare your own device as shown below.

**Extern handlers (Box3D physics only).** `extern handler box3d for Physics` makes each port of `Physics` a wasm import (module `Physics`, field = port name); bind it in a layer like any handler (`layer Host  Physics box3d ;`). The compiler accepts an extern handler for any device, but the host (`src/host.ts` `load`, `src/physics.ts`) can only link `Physics` to Box3D (`physics/box3d/box3d-kiln.wasm`, ports listed below), which needs `component Pos v3`, `component Rot { angle:f32 axis:v3 }` and `component Body i32`; anything else fails to link with K211. Limits: no handler parameters (K100); Kiln tests run without the extern module, so a test that reaches a port traps with K210 (test the words around it, or from TypeScript with Box3D linked: `test/physics.test.ts`); Box3D's world is in the snapshot, but a snapshot taken from inside a port call is K212. Example: `examples/physics/cubes-physics.kiln`.

```kiln
component Pos  v3
component Rot  { angle:f32 axis:v3 }
component Body i32
device Physics { box ( Pos v3 f32 -- i32 )  ground ( f32 -- )  impulse ( i32 v3 -- )  step ( -- )  sync ( i32 -- ) }
extern handler box3d for Physics
layer Host  Physics box3d ;
: tick ( World -- World ) +Physics  Physics.step  0 Physics.sync ;
export tick
```

**Box3D's ports.** Declare only the ones you use, with exactly these signatures (a port Box3D lacks is K211). Body ids are i32 from 1; 0 means none (and "the world" in joint ports). Each body gets one shape; the tick runs `Physics.step` then `n Physics.sync`.

| Port | Signature | What it does |
|---|---|---|
| `box` / `sphere` / `capsule` | `( Pos v3 f32 -- i32 )` / `( Pos f32 f32 -- i32 )` / `( Pos f32 f32 f32 -- i32 )` | a dynamic body: centre, then half extents / radius / segment half height and radius (along y), then density. Returns its id (0: 65,536 ids in use) |
| `fixed-box` | `( Pos v3 f32 v3 -- i32 )` | a static box: centre, half extents, angle (radians) about an axis |
| `kinematic-box` | `( Pos v3 -- i32 )` | a kinematic box (centre, half extents): moves only as told, pushes dynamic bodies as if infinitely heavy, is never pushed |
| `velocity` / `spin` | `( i32 v3 -- )` | set a body's linear velocity (m/s) / angular velocity (rad/s about the vector); static bodies ignore it |
| `move-to` | `( i32 Pos f32 v3 -- )` | a kinematic body reaches this pose (centre, angle about an axis) at the end of the next step, pushing what is in the way |
| `point` | `( v3 -- )` | queue a point (relative to the centre of the next hull or mesh); at most 16,384 |
| `hull` | `( Pos f32 -- i32 )` | the convex hull of the queued points (up to 128 vertices kept): centre, density; density 0 or less is static. Empties the queue; 0 for fewer than 4 points or all in a plane |
| `fixed-mesh` | `( Pos -- i32 )` | a static triangle mesh from the queued points, 3 corners per triangle, counter-clockwise seen from the side things rest on; for level geometry from `data level v3[] mesh "level.glb"` (`skill/arrays-data.md`). Empties the queue |
| `ground` | `( f32 -- )` | a static 400 m slab whose top is at y (no id; idempotent) |
| `impulse` | `( i32 v3 -- )` | linear impulse at the centre, N s; wakes the body |
| `step` / `sync` | `( -- )` / `( i32 -- )` | one 1/60 s step (4 sub-steps) / entities 0..n: `Pos`, `Rot` from their `Body` |
| `remove` / `clear` | `( i32 -- )` / `( -- )` | destroy one body and its joints now, and set its entity's `Body` to 0 (below) / every body, joint and mover (call it in `reset` after `empty-world`) |
| `contacts` / `contact` | `( -- i32 )` / `( k:i32 -- kind:i32 a:Entity b:Entity speed:f32 )` | the last step's contact events: how many (at most 4,096), and event k: kind 0 begin touch, 1 end touch, 2 hit (`speed`: approach speed, m/s, over 1 m/s; 0 for the others); entities -1 for a body no entity owns (the ground). Sorted by kind, then body ids |
| `ray` | `( from:v3 to:v3 -- hit:bool Entity point:v3 normal:v3 fraction:f32 )` | closest hit; a miss is `false -1 ... 1.0`. Entity -1 also for the ground and bodies no entity owns yet |
| `overlap-sphere` / `overlap-box` | `( v3 f32 -- i32 Entity )` / `( v3 v3 -- i32 Entity )` | bodies touching a sphere / an axis-aligned box (centre, half extents): count, and the lowest entity among them (-1) |
| `hinge-joint` / `distance-joint` | `( a:i32 b:i32 anchor:v3 axis:v3 -- i32 )` / `( a:i32 b:i32 pa:v3 pb:v3 -- i32 )` | a revolute joint about a world axis through a world point / the two world points keep their current distance. Body 0 is the world. Returns a joint id (0: bad body) |
| `hinge-limits` / `hinge-motor` | `( joint:i32 lower:f32 upper:f32 -- )` / `( joint:i32 speed:f32 torque:f32 -- )` | the hinge turns only between two angles (radians, 0 is its angle when made) / is driven at a speed (rad/s) with at most a torque (N m; 0 turns the motor off) |
| `distance-spring` / `distance-limits` | `( joint:i32 hertz:f32 damping:f32 -- )` / `( joint:i32 min:f32 max:f32 -- )` | the distance joint becomes a spring around its length (frequency, damping ratio; 0 Hz: rigid again) / stays between two lengths (m) |
| `remove-joint` | `( joint:i32 -- )` | destroy one joint; ids are never reused; dead or unknown ids (a joint dies with its bodies) are ignored by every joint port |
| `mover` / `walk` | `( Pos f32 f32 -- i32 )` / `( i32 v3 bool -- Pos bool )` | a character capsule (centre, half height, radius) outside the simulation / one 1/60 s move toward a wished velocity (m/s; x z used, up to its top speed) with a jump: new centre, on ground. Walks up steps and slopes it can, slides along walls, pushes dynamic bodies, rides kinematic ground (a moving platform). Call before `step`, after moving platforms |
| `mover-tune` | `( mover:i32 speed:f32 gravity:f32 jump:f32 step:f32 slope:f32 -- )` | top speed (m/s), gravity (m/s²), jump speed (m/s), step height (m: the ground spring holds the bottom sphere's centre this high, so it walks onto ledges up to about `step - radius × cos(slope)`) and steepest walkable slope (radians; steeper ground is a wall). Defaults 6, 15, 5, 0.5, 53° (0.925) |
| `mover-body` | `( mover:i32 -- i32 )` | the body id of the mover's capsule, a kinematic body that follows it and collides with nothing; put it in the character's `Body` so rays and overlaps report its entity |

- **Entities and bodies.** `sync` records which entity owns each body (the one whose `Body` held it); `ray` and the overlaps report that entity, so a body made this tick reports -1 until the tick's `sync`. In a program with a `world` handler, a **despawned entity's body is destroyed by the next `Physics.step`** (`remove` does it at once); freed ids are reused last-in first-out, like slots. Spawn with `0 Body` or with a body you just made (`p 0.5 1.0 Physics.sphere Body`).
- **Removing a body: despawn, or remove then despawn; both are safe.** (1) **Despawn only** (the usual way): the body stays until the next `step`, which destroys it before simulating. (2) **`b Physics.remove` then `e Cmd.despawn`**, or remove and keep the entity: the body goes at once, and `remove` also sets the owning entity's `Body` to 0 (the entity that held it at the last `sync`, if its column still holds that id), so the freed id, which the next body made gets, is never claimed by the old entity or destroyed by the sweep. Two things stay unsafe because an id is a plain number: don't call `remove` with an id you kept after its entity despawned (the sweep already destroyed it, and the id may belong to a new body by now), and don't let a system write the removed id back into `Body` (output `0 Body`, or don't output `Body`).

```kiln
const MAX-ENTITIES 16
component Pos  v3
component Rot  { angle:f32 axis:v3 }
component Body i32
component Hp   i32
device Physics { sphere ( Pos f32 f32 -- i32 )  ground ( f32 -- )  step ( -- )  sync ( i32 -- )  remove ( i32 -- ) }
extern handler box3d for Physics
device Cmd { spawn ( Pos Rot Body Hp -- Entity )  despawn ( Entity -- ) }
layer Host  Physics box3d  Cmd world ;
: ball ( p:Pos -- ) +Physics +Cmd  p  0.0 0.0 1.0 0.0 v3 Rot  p 0.5 1.0 Physics.sphere Body  3 Hp  Cmd.spawn drop ;
: reset ( World -- World ) +Physics +Cmd  drop empty-world  0.0 Physics.ground  0.0 3.0 0.0 Pos ball ;
system fell ( e:Entity p:Pos -- ) +Cmd  p.y -5.0 f<  [ e Cmd.despawn ] when ;                     # leave it to the sweep
system popped ( e:Entity b:Body h:Hp -- ) +Physics +Cmd                                           # gone this tick, and a new ball reuses the id
  h 0 i<=  [ b Physics.remove  e Cmd.despawn  0.0 3.0 0.0 Pos ball ] when ;
: tick ( World -- World ) +Physics +Cmd  [ fell ] each  [ popped ] each  Physics.step  MAX-ENTITIES Physics.sync ;
export reset tick
```
- **Determinism.** Query results don't depend on the order Box3D finds shapes: the closest hit wins, then the lowest body id; overlaps report the lowest entity; contact events are sorted by kind, then body ids. Everything is in the snapshot (the world, owners, joints, movers, the last step's contacts, mesh data). Movers aren't simulated bodies: rays and overlaps see their capsules (`mover-body`), but falling bodies pass through them.
- **Contact events into Kiln events.** Read them after `sync` (so entities are known) with `Physics.contacts [ ... Physics.contact ... ] times`, and emit your own `event` for the ones you care about; readers see them next tick (`skill/events-queries.md`). A body removed (or despawned) while touching still gets its end event, naming its old entity.
- Not available: compound shapes, a mesh or hull drawn as itself (the playground draws approximations), dynamic meshes (Box3D meshes are static), sensors, prismatic/weld/motor joints, joint angle or force readback, mover-vs-mover collision, more than one shape per body. Example: `examples/physics/playground.kiln`; tests from TypeScript: `test/physics2.test.ts`.

```kiln
const MAX-ENTITIES 64
component Pos  v3
component Rot  { angle:f32 axis:v3 }
component Body i32
device Physics {
  sphere ( Pos f32 f32 -- i32 )  ground ( f32 -- )  step ( -- )  sync ( i32 -- )
  ray ( v3 v3 -- bool Entity v3 v3 f32 )
}
extern handler box3d for Physics
device Cmd { spawn ( Pos Rot Body -- Entity )  despawn ( Entity -- ) }
layer Host  Physics box3d  Cmd world ;
resource Seen { hit:bool who:Entity }
: ball ( p:Pos -- ) +Physics +Cmd  p  0.0 0.0 1.0 0.0 v3 Rot  p 0.5 1.0 Physics.sphere Body  Cmd.spawn drop ;
: reset ( World -- World ) +Physics +Cmd  drop empty-world  0.0 3.0 0.0 Pos ball ;
: look ( -- ) +Physics +Seen
  0.0 10.0 0.0 v3  0.0 -10.0 0.0 v3  Physics.ray :> f :> n :> p :> e :> h
  h Seen.set-hit  e Seen.set-who ;
system fall-out ( e:Entity p:Pos -- ) +Cmd  p.y -5.0 f<  [ e Cmd.despawn ] when ;   # its body goes at the next step
: tick ( World -- World ) +Physics +Cmd +Seen  0.0 Physics.ground  look  [ fall-out ] each  Physics.step  MAX-ENTITIES Physics.sync ;
export reset tick
test fall-out-high { 0 Entity 0.0 1.0 0.0 Pos }  [ fall-out ]  =>  { } ;
```

Contacts as a Kiln event: balls that land hard (an approach speed over 4 m/s) are counted next tick.

```kiln
const MAX-ENTITIES 64
component Pos  v3
component Rot  { angle:f32 axis:v3 }
component Body i32
device Physics {
  sphere ( Pos f32 f32 -- i32 )  ground ( f32 -- )  step ( -- )  sync ( i32 -- )
  contacts ( -- i32 )  contact ( i32 -- i32 Entity Entity f32 )
}
extern handler box3d for Physics
device Cmd { spawn ( Pos Rot Body -- Entity ) }
layer Host  Physics box3d  Cmd world ;
event Thud { who:Entity speed:f32 } cap 64
resource Thuds i32
: ball ( p:Pos -- ) +Physics +Cmd  p  0.0 0.0 1.0 0.0 v3 Rot  p 0.5 1.0 Physics.sphere Body  Cmd.spawn drop ;
: reset ( World -- World ) +Physics +Cmd  drop empty-world  0.0 3.0 0.0 Pos ball ;
: hard ( k:i32 -- ) +Physics +Thud   # kind 2 is a hit; the ground has no entity, so the ball is b
  k Physics.contact :> s :> b drop :> kind  kind 2 i=  s 4.0 f>  and  [ b s Thud.emit ] when ;
: on-thud ( t:Thud -- ) +Thuds  Thuds.get 1 i+ Thuds.set ;
: tick ( World -- World ) +Physics +Thud +Thuds
  [ on-thud ] each-event
  0.0 Physics.ground  Physics.step  MAX-ENTITIES Physics.sync  Physics.contacts [ hard ] times ;
export reset tick
test thud-counts { 0 Entity 5.0 Thud }  [ on-thud Thuds.get ]  =>  { 1 } ;
```
