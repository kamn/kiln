# Rendering effects: particles, lights, shadows, post-processing

Everything here is presentation: it is drawn from records or page settings and never changes the sim, its snapshots or its hash.

## Particles: the `fx-list` handler, `burst`

Particles are presentation, like sound: the sim writes "a burst here, this tick" and forgets it. The renderer animates every particle from its burst's seed and age alone (no particle state anywhere), so bursts cost nothing in the sim, are not in snapshots or the state hash, and a replay shows the same sparks at the same ticks. A device with the built-in `fx-list` handler has one port:

- `burst ( Pos Vel Burst -- )`: Pos and Vel both `v2` (a plane: z = 0 and the particles stay in it) or both `v3`. Vel is the velocity every particle starts with (a rock's drift, a ship's exhaust); each particle adds a random direction times up to `speed`. `Burst` is your record of 7 slots, by position: `{ count:i32 seed:u32 color:u32 speed:f32 life:f32 gravity:f32 size:f32 }`: particles (at most 1024 a burst, 4096 bursts a tick), a seed (the host mixes in the tick and the burst's index, so `0u` is fine), colour `0xRRGGBBAA`, speed in units/s, life in seconds (each particle lives 55-100% of it), gravity in units/s² along -y, size in world units. Any other port name or shape is K100.
- The list holds one tick: emptied at the start of each export that needs the device, so emit from `tick` (from a reader of an event for a one-shot, or a system every tick for a continuous emitter such as exhaust).

```kiln
component Pos v3
component Vel v3
record Burst { count:i32 seed:u32 color:u32 speed:f32 life:f32 gravity:f32 size:f32 }
device Fx  { burst ( Pos Vel Burst -- ) }
event Landed { at:Pos }
layer Host  Fx fx-list ;

: dust ( -- Burst )  24 0u 0xc8b89aff 3.0 0.9 6.0 0.3 Burst ;
system land ( p:Pos v:Vel -- Vel ) +Landed
  p.y 0.0 f<=  v.y 0.0 f<  and  [ p Landed.emit  v 0.0 >>y ] [ v ] if ;
: on-landed ( l:Landed -- ) +Fx  l.at  0.0 1.0 0.0 Vel  dust  Fx.burst ;      # a one-shot, from a reader
system smoke ( p:Pos -- ) +Fx  p  0.0 2.0 0.0 Vel  2 0u 0x80808080 0.5 2.0 -0.5 0.6 Burst  Fx.burst ;   # every tick: an emitter
: tick ( World -- World ) +Fx +Landed  [ on-landed ] each-event  [ land ] each  [ smoke ] each ;
export tick

test dust-size  { }  [ dust .count ]  =>  { 24 } ;
```

```kiln expect=K100
component Pos v3
record Burst { count:i32 seed:u32 color:u32 speed:f32 life:f32 gravity:f32 size:f32 }
device Fx { burst ( Pos Burst -- ) }
layer Host  Fx fx-list ;
```

Host side (`runtime/kinds/particles.ts`): `const fx = Kiln.particles.pool()`, then `fx.feed(session)` after every tick (the bursts are born at `session.tick`), `fx.frame(session.tick + alpha)` before each render, and the pass `kinds.particles({ pool: fx })` after the opaque kinds (a 3D frame uses `camera`; a 2D page passes `fxView: { vp, right, up }`). The vertex shader hashes (seed, particle index) into a direction, speed and lifetime and places the particle at `p + v t - g t²/2`, shrinking and fading it over its life; additive blending, depth-tested, no depth writes; WebGPU and WebGL2 (one instance per 32 particles, 6 vertices each). `fx.enabled = false` hides them; `fx.particles` is the live count. The asteroids and cubes pages show it (rock hits, crashes and thrust; the Burst sparks). Not supported: collisions, per-particle colour ramps or textures, sorting (additive only), particles in a snapshot (they are never state).

## Lights: point lights, spot lights, hemisphere ambient, specular

Lights are draw records too, so they are presentation. A `draw-list` port shaped `light ( Pos u32 f32 -- )` (position, colour `0xRRGGBBAA` whose alpha is the intensity, 0xff = 2, and a radius in world units) is a point light; the page picks the 8 nearest the camera with `Kiln.lights.of(sim, scene, records, "Screen.light", eye)` and passes them as `lights`. The lit kinds (`mesh`, `skinned`) shade per pixel: `base * (mix(ground, sky, n.y / 2 + 1/2) + sun * max(n.l, 0))` plus, for each light, `base * colour * max(n.l, 0) * (1 - d / radius)²`; sprites get the same without the normals. The frame's `ambient: { sky, ground }` and `sun` (default 0.62) set the rest; without them it is the old flat 0.38 ambient and the one directional `light`. Distance fog is the frame's `sky` and `fog`.

```kiln
component Pos v3 interpolated
component Lamp { color:u32 reach:f32 }
device Screen { light ( Pos u32 f32 -- ) }
layer Host  Screen draw-list ;

system glow ( p:Pos l:Lamp -- ) +Screen  p l.color l.reach Screen.light ;
: draw ( World -- World ) +Screen  [ glow ] each ;
export draw
```

A port shaped `spot ( Pos v3 u32 f32 f32 -- )` is a spot light: position, direction (any length), colour as above, range in world units, and the cone's half-angle in degrees (the edge fades over its outer fifth). `Kiln.lights.of` recognises it by that shape and returns the 4 nearest the camera; pass them as `spots` (a separate budget of 4, beside the 8 point lights). A spot lights like a point light times the cone: `colour * max(n.l, 0) * (1 - d / range)² * smoothstep(cos(angle), cos(0.8 angle), -l.dir)`.

```kiln
component Pos v3 interpolated
component Rot v3 interpolated
component Eye v3
device Screen { spot ( Pos v3 u32 f32 f32 -- ) }
layer Host  Screen draw-list ;

# the assets page's lantern: ahead of the lead fox (the one with an Eye), shining forward and down
system lantern ( p:Pos r:Rot e:Eye -- ) +Screen
  r.y fsin :> sx  r.y fcos :> cz
  p.x sx 0.6 f* f+  2.2  p.z cz 0.6 f* f+  Pos   sx -0.9 cz v3   0xffd08aff 9.0 32.0 Screen.spot ;
: draw ( World -- World ) +Screen  [ lantern ] each ;
export draw
```

Specular is a page setting: `renderer.submit({ ..., specular: { strength: 0.5, shininess: 32 } })` (or `specular: true` for those) adds a white Blinn-Phong highlight, `strength * max(n.h, 0)^shininess` with `h = normalize(l + v)`, from the sun (shadowed like its diffuse term), every point light and every spot, scaled by their colour and falloff. Off when unset, so existing pages draw as before. It applies to `mesh` and `skinned`; sprites have no normal and get none.

The assets page shows it all: its Light menu's Dusk dims the sun and ambient and its 24 fireflies light the foxes (the nearest 8), the Lantern toggle is the lead fox's spot light, and Specular adds highlights. Not supported: more than 8 point lights or 4 spots at once, a per-mesh material (glTF roughness and metallic are not read: one shininess per frame), coloured sun specular, light on the `cubes`, `shapes`, `bodies` and `ui` kinds (their own fixed lighting), shadows from point or spot lights.

## Shadows: one directional shadow map

Shadows are a page setting, not Kiln code: `renderer.submit({ ..., shadows: true, shadowBox: 24 })` renders the `mesh`, `skinned` and `cubes` kinds into one 2048² depth map from the directional `light` (an orthographic square of 2 × `shadowBox` world units around the camera's target) before the main pass, and those kinds darken their sun term where the map says the light is blocked: one comparison lookup with linear filtering, the hardware's 2 × 2 PCF. WebGPU and WebGL2 both (the casters draw depth only); the assets page has a Shadows toggle (off by default on touch screens) and the cubes page one (off by default). Not supported: point-light shadows, cascades, sprites casting, soft shadows wider than 2 × 2.

## Post-processing, mipmaps, culling

Also page settings, never Kiln code. `renderer.submit({ ..., post: { bloom, threshold, exposure, vignette } })` (or `post: true` for 0.8, 0.7, 1.15, 0.35) resolves the scene offscreen, then adds bloom (a bright pass above `threshold` at half resolution and a 9-tap separable blur, times `bloom`), multiplies by `exposure`, tone-maps with the ACES curve and darkens the corners by `vignette`; with `post` unset the canvas pipeline is the plain one. Bloom toggles: asteroids, cubes, assets. Image and mesh textures get mipmaps (WebGL2 `generateMipmap`, WebGPU a blit per level), and `mesh`, `sprite`, `skinned`, `cubes`, `bodies` and `shapes` skip records whose bounding sphere is outside the view (and, with shadows on, outside the shadow box; a culled fox is not posed either); `frame.cull = false` turns that off and `frame.culled` counts what was skipped. A list longer than 4096 records (`cubes`) is probed at every 64th record first and drawn as it is when all of those are in view, so a scene that fits the screen costs almost nothing extra. Not supported: HDR render targets (the scene is 8-bit before tone mapping), depth of field, SSAO, anti-aliasing beyond 4× MSAA, occlusion culling, culling of `particles`, `lines`, `tiles` (those cull their own cells) and `ui`.
