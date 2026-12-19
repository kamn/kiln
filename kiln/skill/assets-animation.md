# Assets, interpolation, several record kinds, skeletal animation

Read this to draw meshes, sprites or skinned glTF models, smooth motion between ticks (`interpolated`), use several `draw-list` ports, or read clip ids, durations and bone positions.

## Assets and interpolation

**Assets, interpolation, several record kinds.** `asset name "path"` is a constant of type `Asset` (a `u32` alias; handles 1, 2, ... in declaration order). The kind comes from the extension (`.png .jpg .webp` image, `.glb .gltf` gltf, `.kmesh` mesh, `.ogg .mp3 .wav` audio); `compile().assets` lists `{ handle, name, path, kind }` and the host loads the files. `component C v3 interpolated` (at least one f32 slot) keeps a previous-tick copy outside the state (not in `memory.columns`, snapshots or the hash): a draw-list port taking `C` writes prev, then cur, and the renderer blends them. With more than one draw-list port in a program, every record starts with a u32 tag and the module exports `draw_end`; `memory.records` gives each port's layout.

```kiln
asset fox  "models/fox.glb"
asset pine "art/tree.png"
component Pos v3 interpolated
component Rot v3 interpolated            # pitch yaw roll
component Eye v3 interpolated            # the camera, owned by the game
device Screen { mesh ( Pos Rot v3 Asset u32 -- )  sprite ( Pos f32 f32 Asset u32 -- ) }
device Camera { look ( Eye Pos f32 -- ) }  # eye, target, fov in degrees
layer Host  Screen draw-list  Camera draw-list ;

system draw-fox ( p:Pos r:Rot -- ) +Screen  p r  0.01 0.01 0.01 v3  fox 0xffffffff Screen.mesh ;
system draw-pine ( p:Pos -- ) +Screen  p 0.0 5.0 pine 0xffffffff Screen.sprite ;
system aim ( p:Pos e:Eye -- ) +Camera  e p 60.0 Camera.look ;
: draw ( World -- World ) +Screen +Camera  [ aim ] each  [ draw-fox ] each  [ draw-pine ] each ;
export draw
test fox-handle { }  [ fox ]  =>  { 1u Asset } ;
```

- The previous value is the visited entity's (`[ sys ] each`): exact when the value is the entity's own component, `v + (prev[e] - cur[e])` for a value computed from it, `prev = cur` outside an `each`. A camera that swings around an entity should be its own interpolated component (`Eye`), not an offset computed in `draw`.
- `reset`/`tick` exports copy cur to prev first; spawns write both. After a snapshot restore or hot reload, prev is stale for one tick.

## Skeletal animation: clips, `skinned`, `bone-pos`

A `.glb` asset with a skin is animated by the renderer; the sim only keeps numbers. Naming one of its clips or joints makes the compiler read the file (a program that names none never opens it):

- `fox.walk` ( -- Clip ): a clip id, 1-based in the file's animation order; `0u` is the bind pose. Clip and joint names are lowercased, other characters become `-` (`Walk` → `walk`, `b_Head_05` → `b-head-05`). An unknown name is K110 and its `fix` lists every clip and joint; a missing, unreadable or unsupported file (no skin, two skins, more than 64 joints, CUBICSPLINE) is `K124 bad-asset` with `file`.
- `fox.walk.duration` ( -- f32 ): the clip's length in seconds. Clips loop: keep time growing (the renderer and `bone-pos` wrap it); to play once, stop advancing at the duration.
- A `draw-list` port `skinned ( Pos Rot v3 Asset u32 Anim -- )` draws it (position, rotation, scale, mesh, tint, then the animation). `Anim` is your component with 2 slots `{ clip:u32 time:f32 }` or 5 slots `{ clip:u32 time:f32 clip2:u32 time2:f32 blend:f32 }` (blend 0 shows `clip`, 1 shows `clip2`, between them a crossfade), by position, not by name. Make it `interpolated` so times and blend are smoothed between ticks like positions (an interpolated component may mix u32 and f32 fields; ids are never blended).
- `fox.b-head-05` ( -- Bone ) and `bone-pos ( clip:u32 time:f32 bone:Bone -- v3 )`: a joint's position in the model's own space (before the entity's Pos, Rot and scale) for a hitbox, a hand or a sword tip. The compiler bakes every clip of each joint you name at 60 samples per second into a table after the state (12 bytes per sample: the Fox's 5.3 s of clips cost 3.9 KB per joint; about 30 f32 operations per call) and `bone-pos` interpolates it in f32, so it gives the same bits everywhere. It follows the clip's sampled pose closely, not the renderer's exactly (within 0.2 of the Fox's ~100 model units).

```kiln
asset fox "examples/assets/models/Fox/Fox.glb"
component Pos  v3 interpolated
component Rot  v3 interpolated
component Gait { speed:f32 }                                                       # metres per second
component Anim { clip:u32 time:f32 clip2:u32 time2:f32 blend:f32 } interpolated
component Tip  v3                                                                  # the tail tip, model space
device Time   { dt ( -- f32 ) }
device Screen { skinned ( Pos Rot v3 Asset u32 Anim -- ) }
layer Host  Time arg  Screen draw-list ;

: unit ( x:f32 -- f32 )  x 0.0 fmax 1.0 fmin ;
# both clips play at the rate that matches the speed; blend fades from walk to run between 1.4 and 2.4 m/s
system gait ( g:Gait a:Anim -- Anim ) +Time
  fox.walk  a.time  g.speed 0.9 f/ Time.dt f* f+
  fox.run   a.time2 g.speed 2.4 f/ Time.dt f* f+
  g.speed 1.4 f- unit  Anim ;
system tip ( a:Anim -- Tip )  a.clip a.time fox.b-tail03-014 bone-pos :> p  p.x p.y p.z Tip ;
system draw-fox ( p:Pos r:Rot a:Anim -- ) +Screen  p r 0.01 0.01 0.01 v3 fox 0xffffffff a Screen.skinned ;
: tick ( World -- World ) +Time  [ gait ] each  [ tip ] each ;
: draw ( World -- World ) +Screen  [ draw-fox ] each ;
export tick draw

test clip-ids  { }  [ fox.survey fox.walk fox.run ]  =>  { 1u Clip 2u Clip 3u Clip } ;
test walk-len  { }  [ fox.walk.duration ]  =>  { 0.7083333 } ;
test slow-walks { 0.5 Gait  fox.walk 0.0 fox.run 0.0 0.0 Anim }  [ gait .blend ]  =>  { 0.0 } ;
test tail-bind { }  [ 0u 0.0 fox.b-tail03-014 bone-pos ]  =>  { -0.000032086396 28.084059 -67.301575 v3 } ;
```

```kiln expect=K110
asset fox "examples/assets/models/Fox/Fox.glb"
: jump ( -- u32 )  fox.jump ;
```

```kiln expect=K124
asset fox "models/missing.glb"
: walk ( -- u32 )  fox.walk ;
```

The host side: `scripts/bake-mesh.ts` bakes the `.glb` into a `.kmesh` version 2 (joints, weights, the skeleton and the clips), and `Kiln.render.kinds.skinned({ port: "Screen.skinned", records, assets })` samples the clips, builds the bone matrices on the CPU (`runtime/skin.ts`: no per-frame allocation, a fox costs about 2 µs, and an unchanged pose is not recomputed) and skins 4 joints per vertex in the vertex shader (WebGPU, or WebGL2). Its frame takes `animate: false` (bind pose) and `animOffset` (seconds, render-only). Not supported: IK, morph targets, CUBICSPLINE, animated non-joint nodes, root motion, more than one skin per file, clip events.
