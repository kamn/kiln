# Kiln native 2D and 3D builds

Run commands from `kiln/`. A game supplies its Kiln source, optional assets and a project manifest. The builder compiles the game ahead of time and links it into a standalone SDL3 executable. Each game gets its own executable from the same player source. Players need neither Bun nor a browser to run the native builds.

## Start a game

```sh
bun src/cli.ts new my-game --2d
bun src/cli.ts project test my-game
bun src/cli.ts build my-game --target web
bun src/cli.ts build my-game --target linux
```

Open `my-game/build/my-game.html` or unpack `my-game/build/linux/my-game/my-game-linux-x64.tar.gz`. Move with the arrow keys, WASD, the D-pad or the left stick. F11 toggles fullscreen. Escape quits a simple game that has no binding for Escape.

The [starter](../templates/2d/) has two files. Edit `game.kiln` for the simulation and artwork, and `kiln.json` for the input bindings, session and window scale. The existing `kiln new` template with browser hooks remains available.

## Play the physics examples

```sh
bun src/cli.ts build examples/physics2d --target web
bun src/cli.ts build examples/physics --target web
bun src/cli.ts new knockdown --3d
bun src/cli.ts project test knockdown
bun src/cli.ts build knockdown --target web
bun src/cli.ts build knockdown --target linux
```

Open the HTML path printed by each build. Use the same project directory with `--target macos`, `windows` or `linux` to get a full desktop package. Gamepad labels below use the Xbox layout.

| Project | Keyboard | Controller |
| --- | --- | --- |
| [Dropworks](../examples/physics2d/game.kiln) · 2D | A/D move the crane, Space drops, X swaps crate and ball, Y blasts, R resets | Left stick or D-pad, A drops, X swaps, Y blasts, B resets |
| [Knockdown](../templates/3d/game.kiln) · 3D | A/D slide, W/S set launch height, Q/E orbit, Space fires, R resets | Left stick or D-pad aims, right stick or bumpers orbit, A or RT fires, Y resets |
| [Playground](../examples/physics/playground.kiln) · 3D | WASD moves, Space jumps, E drops, Q pops, Z zaps, C cuts the bungee, M toggles the walker's gravity | Left stick or D-pad, A jumps, B drops, X pops, Y zaps, LB cuts, RB toggles gravity |

### Choose the simulation and renderer independently

- [`std.physics2d`](../std/physics2d.kiln) runs inside the game. It provides circles, oriented boxes, angular impulses, friction, restitution, sensors, collision groups, segment casts and a fixed-step solver. All body and solver data participates in normal snapshots. Use it with `std.canvas` or run it entirely headless. It tests pairs directly and uses discrete contacts. For fast projectiles, use `ray2` along the path or increase the substep count. See [the physics guide](../skill/physics.md) for API examples.
- [`std.physics3d`](../std/physics3d.kiln) binds Box3D. Each `Physics.step` advances 1/60 s. `MAX-ENTITIES step3` steps and synchronizes the poses. An application that requests this handler links the same Box3D release module on all targets. Game and solver share a 160 MiB linear address space. Resident memory depends on which pages the program touches.
- [`std.scene3d`](../std/scene3d.kiln) with `"renderer": "3d"` draws solids and triangles with a perspective camera, depth testing, lighting and optional directional shadows. Use Y up, radians for rotations, degrees for camera field of view, and half extents for boxes. `Scene3D.model` takes a static indexed `.kmesh` or a compatible `.glb` baked at build time. The opaque renderer averages vertex colors per face. For texture maps and skeletal animation, use the browser GPU renderer.
- [`std.raster3d`](../std/raster3d.kiln) is a separate Kiln software renderer. Its 32 MiB scratch space holds RGBA, depth, shadow map, commands and meshes. The default size is 640×360. A fixed `Canvas.size` sets both the 3D image and the overlay size. Otherwise set `native.width` and `native.height` in the manifest. The build checks the memory budget. Draw the HUD with `std.canvas` after the scene. The supported older `Screen.body`, `Screen.cube`, `Screen.prop` and `Screen.mesh` formats are listed in [spatial.ts](../src/spatial.ts).

## Build hosts and targets

| Target | Output | Build requirements |
| --- | --- | --- |
| `web` | Self-contained HTML, Wasm and metadata | Bun and the existing project packager |
| `macos` | Ad hoc signed app and ZIP for the host architecture | Apple Silicon Mac, Apple command line tools, pkg-config, SDL3, and libwebp for WebP images |
| `linux` | x86-64 folder and tar.gz for Linux and Steam Deck | Zig, CMake, pkg-config and a CMake build tool such as Make |
| `windows` | x86-64 GUI executable, data folder and ZIP | Zig, CMake and a CMake build tool |
| `android` | One signed arm64 APK (Android 8.0+) | Android SDK with an NDK, build-tools and a platform, a JDK 17 or later, and CMake |

The native build scripts run on Apple Silicon macOS and x86-64 Linux. Use Bun, curl and Python 3.12 or later. On the development Mac we used Bun 1.4.2, Python 3.15, Zig 0.17.1 and CMake 4.4.2. For example, Homebrew users can install the native build dependencies with `brew install python cmake pkgconf sdl3 webp zig`.

The first native build downloads the pinned WABT tools. Cross builds also fetch SDL3 source, and Linux builds fetch the headers and libraries listed in [linux.lock.json](linux.lock.json). [sdk.py](sdk.py) checks the SHA-256 hashes. The cache defaults to `kiln/build/native-sdk/`. Set `KILN_NATIVE_CACHE` to keep it elsewhere. Repeated builds reuse the cache. Windows builds convert WebP to PNG at packaging time. The Linux target uses a glibc 2.31 baseline and dynamically loads the system display, sound and controller drivers.

```sh
bun run sounds
bun src/cli.ts build examples/asteroids --target macos
bun src/cli.ts build examples/asteroids --target windows
bun src/cli.ts build examples/asteroids --target linux --out build/games
bun src/cli.ts build examples/asteroids --target web --out build/games/web
```

`bun run sounds` generates the two ignored Asteroids WAV files on a fresh checkout. [Asteroids](../examples/asteroids/game.kiln) reuses the original simulation and adds Kiln artwork. Use left and right to turn, up to thrust and Space to fire. On a controller use the left stick, A and X.

Build output is JSON. Native results include `out` for the executable, `archive` for distribution, byte count and SHA-256. Give players the entire archive. Keep the data folder with the executable. The builder stages before replacing a managed target directory. It refuses an existing output without a matching project and target marker. Keep personal files outside that directory.

## Android

`bun src/cli.ts build my-game --target android` writes `build/android/my-game/my-game-android-arm64.apk`. Install it with `adb install -r <apk>`. There is no Gradle step: the build compiles the same player with the NDK, adds a cached `libSDL3.so` and SDL's Java (built once per SDL, NDK and platform version), then aligns and signs the APK.

- The build finds the SDK through `ANDROID_HOME`, `ANDROID_SDK_ROOT` or the default location (`~/Library/Android/sdk` on macOS), takes the newest NDK unless `ANDROID_NDK_HOME` names one, and finds the JDK through `JAVA_HOME` or `PATH`.
- Without configuration, the APK is signed with a debug key kept in the native cache. Deleting the cache creates a new key, and Android then refuses to update installs signed with the old one. For a release key, set `KILN_ANDROID_KEYSTORE`, `KILN_ANDROID_KEY_ALIAS` and `KILN_ANDROID_KEYSTORE_PASS`.
- The package name is `local.kiln.<name>`. Set `native.package` in `kiln.json`, for example `com.example.mygame`, before publishing.
- The game runs full screen and is locked to landscape or portrait by its native width and height. Taps arrive as the pointer and `Mouse0`. Gamepads and keyboards use the usual bindings. Back acts as Escape.
- Not yet: on-screen touch thumbsticks and buttons, Play Store bundles (AAB), other ABIs, and safe-area insets. `bun run android:test` builds four projects, checks the APKs and, when `adb` lists a device or emulator, runs two of them.

### UTC input for Android and desktop

The SDL player supplies `clock-utc:point` to a game that declares that action. The two components carry a UTC day since 1970-01-01 and seconds within that day. Both come from one [SDL_GetCurrentTime](https://wiki.libsdl.org/SDL3/SDL_GetCurrentTime) call just before the live tick. The offset has 1/128-second resolution. This keeps both components exact in the input record, including after 2038. There is no background process or additional Android permission.

```kiln
use std.clock
input Pad { cursor:point clock-utc:point }
resource Last persist { day:i32 -1 second:i32 }
: tick ( World -- World ) +Pad +Last
  Pad.clock-utc utc-stamp :> now
  now utc-valid? [
    Last.day Last.second i>f UtcStamp :> prior
    prior now utc-elapsed :> seconds
    prior utc-valid? not seconds 0 i> or [
      # Advance the simulation by seconds here before saving the new anchor.
      now.day Last.set-day now.second f>i Last.set-second
    ] when
  ] when ;
export tick
```

* Read the sample in `tick`. Input memory has no measurement during `reset`. The first tick after launch or resume carries current UTC. The SDL player restores persisted fields before that first live tick.
* [std.clock](../std/clock.kiln) validates the pair and computes elapsed whole seconds, saturating at the largest signed 32-bit value. Missing readings, duplicate times and backward changes produce a zero interval. Keep the previous checkpoint on a rollback. A user or the network can change the [Android wall clock](https://developer.android.com/reference/android/os/SystemClock). A forward jump cannot establish how much time truly passed.
* Only the live SDL player samples real time. Native `--headless` and `--self-test` leave the pair at `[-1,-1]` on a tick without a recording. Native `--inputs` uses exactly the supplied bytes. In a shared project, declare the ordinary cursor first because the standard web player routes the pointer to the first point action and supplies no UTC.
* Use one source for each interval. Applying both frame ticks and elapsed time would pay twice. Keep the checkpoint and the corresponding game state together. Break long absences into bounded batches and save how far each batch got.

The [clock example](../examples/clock/game.kiln) shows the clock, first gap and total. Tap to switch between seconds of day and a UTC time. Close the process and start it again to check the saved interval.

```sh
kiln test std/clock.kiln
kiln test examples/clock/game.kiln --all
kiln play examples/clock/game.kiln --entities 1 --script examples/clock/game.scenario.json
kiln build examples/clock --target android
```

## Saved preferences

The live SDL player keeps `persist` fields in `profile` under the game's SDL preference directory. Keep the game name and field names stable. A resource such as `resource Bonus persist i32` uses the key `Bonus`. A field in `resource Run persist { points:i32 lives:i32 3 }` uses `Run.points` or `Run.lives`. The player restores fields after initialization, before `configure` and the first tick. A new field keeps its starting value.

Records and vectors use dotted leaf names such as `Run.pilot.pos.x`. A fixed array uses a length such as `Run.team.len len:4 2`, followed by the active elements at `Run.team.0` and `Run.team.1`. Element records add their field names to that path. A capacity increase keeps the saved length, unless the array was full when saved and `reset` fills it now: its new slots then keep their reset values. Arrays inside another array's elements always keep their length. A decrease keeps the prefix that fits. The reader validates the old length against the stored capacity before trimming. Keep paths and import aliases stable across builds. A renamed field requires an explicit migration.

[The reader](src/profile.hpp) accepts the original key and integer pairs in any order. The versioned format records a field count, types, numeric bits and enum variant names. Legacy profiles had no types or variant names, so keep the original scalar types and enum order while upgrading them. The first changed save after a schema upgrade keeps the old file in `profile.bak`. Writes go through a temporary file and a rename.

A failed read, unsupported version, incompatible field or profile with no recognized keys leaves the existing file untouched. The game can still run with its initial values. Recover using the original build and a copy of the profile. Headless runs leave the player's preferences alone.

## What the player accepts

- The folder or `.kiln` file goes through the usual Kiln compiler. Pass the folder to load `kiln.json`. With a single file, defaults apply. `kiln build file.kiln -o game.wasm` still produces ordinary Wasm.
- The standard entry points are `reset`, `tick` and `draw`. Use `session.init`, `session.per_tick` and `draw` for other names. Session entity count, seed, time step and named argument ports feed the generated calls. Put simulation work in the tick and keep draw independent of the simulation state.
- Import [std.canvas](../std/canvas.kiln), declare `layer Host Canvas draw-list ;` and emit `Canvas.size` before painting in art pixels. A fixed draw export with no parameters supplies the native resolution. Adaptive games that read host facts set `native.width` and `native.height` explicitly. Native dimensions stay fixed during play. Each dimension is 1–4096. `native.scale` is the initial integer window scale from 1–8.
- Use packed RGBA colors, such as `0x182234ffu`. [std.raster](../std/raster.kiln) draws shapes and glyphs, handles stacked GIFs and sorts up to 128 groups per flush. The portable 2D project loads it automatically. A custom raster can be selected with `raster` if it implements the same interface. The legacy `Screen.clear` and `Screen.box` ports work without a raster.
- `keys` maps actions to keyboard codes and `pad:0` through `pad:16`. Axis bindings use `neg`, `pos` and an optional `axis` from 0–3. The player also accepts held, pressed, released and pointer inputs. For advanced platform commands, see [the device signatures](ports.ts).
- PNG, WebP, compatible GIF stacks and WAV files are packaged from asset declarations. The player mixes play, voice and music records and renders planar particle bursts. `audio.scale` and `audio.maxVoices` configure the native mixer.
- Optional `native` settings include `folder`, `executable`, `fullscreen`, `deck`, `profile` and `extras`. Extra files map an archive-relative destination to a source relative to the project.

Custom TypeScript hooks, GPU render passes, retained UI and mobile touch interfaces use their existing browser targets. The native player supports the Box3D extern handler and checks all imports and device signatures before linking. A first Box3D build fetches the pinned SIMDe headers. Later builds reuse a compiled solver object keyed by the source, compiler, target and flags. macOS distribution outside the development environment may require signing and notarization. Windows execution and physical Steam Deck input still need checks on those devices.

## Try one stacked sprite

Place a compatible `pilot.gif` next to the following `game.kiln`. The renderer expects GIF89a frames with a global palette, index zero transparent and no interlacing. Each frame contains a horizontal strip of square slices. The decoder accepts up to 56 pixels per side, 44 layers and 64 full-frame poses. Pass the pose number and angle in radians to `Canvas.stack`.

```kiln
const MAX-ENTITIES 1
use std.canvas
asset pilot "pilot.gif"
resource Model { angle:f32 }
input Pad { turn:axis }
layer Host Canvas draw-list ;
: move ( World -- World ) +Pad +Model
  Model.angle Pad.turn 0.04 f* f+ Model.set-angle ;
: draw ( World -- World ) +Canvas +Model
  256.0 144.0 v2 Canvas.size
  0.0 0.0 v2 256.0 144.0 v2 0x182234ffu Canvas.rect
  128.0 94.0 v2 77.0 34.0 v2 0x253950ffu Canvas.oval
  128.0 94.0 v2 32.0 10.0 v2 0x142538ffu Canvas.oval
  pilot 0 Model.angle 128.0 94.0 v2 2.0 0.59 1 false 0.0 Canvas.stack ;
export move draw
```

Use this `kiln.json` for the viewer.

```json
{
  "name": "stack",
  "renderer": "2d",
  "session": { "init": "none", "per_tick": ["move"], "entities": 1 },
  "native": { "scale": 4 },
  "keys": { "turn": { "neg": ["ArrowLeft"], "pos": ["ArrowRight", "pad:15"], "axis": 0 } }
}
```

## Verify without a display

```sh
bun test ./test/native.test.ts ./test/spatial.test.ts
bun run native:test
bun run spatial:test
```

The unit suite checks the compiler, adapter, file handling, solvers and raster modules offline. The integration runs need Playwright Chromium. `native:test` builds a starter and Asteroids for the current host. `spatial:test` builds the three physics projects, records deterministic inputs in a headless Kiln session, and replays them through packaged SDL and Chromium games. It checks state hashes, complete final frames, native sound output and keyboard/gamepad mappings. No visible window, controller, sound output device or saved profile is needed.

To keep each verified input stream and its expected results, run `bun run spatial:test --recordings build/replays`. Use the tick count in the corresponding JSON file. For example, after building the Dropworks macOS target, run the following from `kiln/`.

```sh
bun src/cli.ts build examples/physics2d --target macos --out build/games
build/games/macos/dropworks/dropworks.app/Contents/MacOS/dropworks --headless 184 --inputs build/replays/dropworks.bin --capture build/dropworks.png
```

Every native executable accepts these checks. Replace `./my-game` with the JSON `out` path on the host platform.

```sh
./my-game --self-test
./my-game --headless 24 --hold ArrowRight --capture keyboard.png
./my-game --headless 24 --hold pad:15 --capture controller.png
./my-game --headless 600 --inputs run.bin
```

`--self-test` checks hidden presentation and reads back the scaled window. `--headless` uses dummy SDL drivers and reports the state hash, final pixel digest, sound count and peak. It skips intermediate gameplay rendering, so its elapsed time does not measure presentation FPS. `--hold` exercises live bindings. `--inputs` replays one raw `Session.record()` per tick from the same build's initial state, without menu routing or preferences. For example, after `const r = s.startRecording()` and the desired steps, write the file with `await Bun.write("run.bin", Buffer.concat(r.ticks))`.

[build.ts](build.ts) stages the inputs. [abi.ts](abi.ts) derives calls and memory ranges from Kiln metadata, and [ports.ts](ports.ts) checks the shapes and offsets of the records. [link.py](link.py) turns the Wasm modules into C with wasm2c and links them with the [shared SDL player](src/). The [benchmark lab](../../bench/native-player/README.md) uses this same player source with separate game-specific test probes.
