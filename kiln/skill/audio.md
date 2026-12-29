# Audio: the audio-list handler

Read this to play sounds: one-shots, continuous voices, music, and testing them with `emits`.

`asset name "path"` is a `u32` handle (1, 2, ... in declaration order across all assets, shared with images and meshes; kind from the extension: wav/ogg/mp3 are audio). The name pushes an `Asset`. A device with the built-in `audio-list` handler writes one record per call to the audio list; ports are known by name and shape (Pos may be v2 or v3):

- `play ( Asset Pos f32 f32 -- )`: a one-shot (asset, position, volume, pitch).
- `voice ( Entity Asset Pos f32 f32 -- )`: a continuous sound; declare it **every tick** while it should play. Not declared = the host stops it.
- `music ( Asset f32 -- )`: the one music track and its volume; declare it every tick too.

The list holds one tick (emptied at the start of each export that needs the device) and is not in the snapshot or hash. Test sounds with `emits Device { ... }` after the expectation: one record per `play asset x y z volume pitch` / `voice entity asset x y z volume pitch` / `music asset volume` (z is 0.0 for a v2 Pos), in emission order; `_` matches any value; `emits Audio { }` asserts silence.

```kiln
asset bounce "sfx/bounce.wav"
asset hum    "sfx/hum.wav"
component Pos v2
component Vel v2
device Audio { play ( Asset Pos f32 f32 -- )  voice ( Entity Asset Pos f32 f32 -- )  music ( Asset f32 -- ) }
layer Host  Audio audio-list ;

system land ( p:Pos v:Vel -- Vel ) +Audio
  p.y 0.0 f<=  v.y -2.0 f<  and
  [ bounce p  v.y fabs 0.1 f*  1.0  Audio.play  v  v.y fneg >>y ]  [ v ]  if ;
system whirr ( e:Entity p:Pos v:Vel -- ) +Audio
  v v2.len :> s  s 1.0 f>  [ e hum p  0.5  s 0.25 f*  Audio.voice ] when ;

test hard-landing  { 1.0 0.0 Pos 0.0 -5.0 Vel }  [ land ]  =>  { 0.0 5.0 Vel }  emits Audio { play bounce 1.0 0.0 0.0 _ 1.0 } ;
test soft-landing  { 1.0 0.0 Pos 0.0 -1.0 Vel }  [ land ]  =>  { 0.0 -1.0 Vel }  emits Audio { } ;
test hums          { 3 Entity 1.0 2.0 Pos 4.0 0.0 Vel }  [ whirr ]  =>  { }  emits Audio { voice 3 hum 1.0 2.0 0.0 0.5 1.0 } ;
```

A failed `emits` is `{"test":"hard-landing","status":"fail","error":"emits","message":"expected { ... } but the test emitted { ... }"}` (assets print as handles). Host side: `runtime/audio.ts` (`createAudio`, call `tick(time)` after every sim tick).

## Custom web renderers

`session.attachAudio({ sounds })` takes audio assets by path as bytes or URLs.
Unpack base64 with `Kiln.b64` first. Call `audio.unlock()` on a user gesture.
`session.step(input, true, late)` reads and plays the tick once. Pass the loop's
lateness in seconds and avoid playing the command list again in the render pass.

```ts
const audio = session.attachAudio({ sounds, stems: [calm, action], muteWhenHidden: true })
audio.setStem(calm, 1)
audio.setStem(action, 0)
// On entering combat, fade levels on the same music clock.
audio.setStem(calm, 0, 0.4)
audio.setStem(action, 1, 0.4)
```

Stem IDs are asset handles. Each stem starts silent unless given a level. They
start together after decoding and loop at the shortest duration. A missing
layer leaves the set silent and records the failure in `audio.stats.errors`.
The single `music` port remains independent. For a menu cue, use `audio.play(id)`
or the optional `audio.synth` instruments after unlocking. The optional
`playback` callback can set volume, delay in seconds or spatialization per
merged command. Call `audio.dispose()` when discarding the session.

A [linked web client](web-client.md) can use `Mixer` from `std.web` and
the `Score` draw list from `std.score`. Keep asset selection, envelopes,
music transitions and cue timing in Kiln. The web runtime handles the
audio context, buses, decoding, scheduling and synchronized playback.
