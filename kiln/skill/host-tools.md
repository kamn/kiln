# Host code and tools: bindings, `Kiln.game`, projects, page policy (`host`, `persist`, system events), the MCP server, the canonical layout

Read this when writing TypeScript around a Kiln program (bindings, a page, packaging), when the game should decide page behaviour itself (full screen, pausing on focus loss, saved settings, cursor, mix), playtesting headless through the MCP tools (load, step, inspect, snapshots, hot reload, the debugger), or when `kiln fmt --check` reports K004.

## Host code: bindings, `Kiln.game`, projects

Never decode draw-list or memory offsets by hand (`f32[b+4]`, `u32[w]`, `layout.records[...]`). Use the bindings:

- `kiln bindings game.kiln -o game.bindings.ts` writes typed bindings: one handler signature per draw-list port (`Draw`), the input record (`Input`), resources, columns, export args, events and asset handles. Without a build step, `Kiln.bind(session.sim, LAYOUT)` returns the same object.
- Walk the draw list with `k.draw.each({ "Screen.rect"(pos, size, color) { ... } }, { alpha })`; read state with `k.resources["Run.wave"]` and `k.columns["Pos.x"][i]`; write input with `k.input.write({ left: true })`; read events with `k.events.Hit()`.
- Name a port's parameters in the device (`rect ( pos:v2 size:v2 color:u32 -- )`); the handlers get those names.
- A list with one draw-list port is untagged: `k.draw.each(on, { count })`. Two or more ports are tagged and read to `draw_end`.
- Rebuilding the program changes its layout: run `kiln bindings` again (the generated `bind` throws K203 otherwise).
- For a page, `Kiln.game({ canvas, wasm, meta, files, session, kinds, on })` does the session, renderer, input, audio, UI mirror, loop, stats and saves (`g.save()`, `g.load()`; K203 on another layout). For a game drawn on a 2D canvas, `renderer: "2d"` and `on: g => ({ ...handlers using g.ctx2d })`.
- One command per job: `kiln project test` (tests, props, contracts), `kiln project build`, `kiln project package` (one HTML file). Start from `kiln new <name>`.
- `kiln.json` keys for `package`: `"page": "page.html"` (your own page, title and chrome; the runtime, the game and the boot script go where it says `<!--KILN-->`, and the canvas is `canvas#gl`), `"audio": { ... }` (audio host options such as `scale`, `region`, `flipY`).
- **`renderer: "canvas"`** is for a game that draws through a `Canvas` draw-list device (`runtime/canvas2d.ts`: rects, arcs, gradients, images, tiles, sprite stacks, glyphs, on-screen buttons, `Canvas.size` for a fixed art resolution) painted by a Kiln raster module (`"raster": "raster.kiln"`, a second module whose Store is the `buffers` handler) and whose page policy is its own (below). Kiln.game then runs it through `runtime/platform.ts`; the page template needs `canvas#gl` and `nav#actions` (on-screen buttons), and may have `#safe`, `#status` (live region) and `#loading` (hidden after the first frame). `?seed=N` overrides the seed.
- A resource getter returns a copy of a vector, record or active array elements. Assign the whole value through `k.resources[key]`. The binding checks all fields before publishing an aggregate and rejects over-capacity arrays. Values containing `EntityRef` or a payload enum are read-only from JavaScript. Ordinary fixed arrays can still hold component values and payload enums.
- The packaged page sets `window.kilnGame`; with the canvas renderer `kilnGame.status()` gives `{ scene, seed, tick, resources, audio }` for browser tests.

## Linked Kiln web clients

A separate Kiln client can own browser input, native menus, audio commands
and rendering while the simulation remains replayable. See [web clients](web-client.md)
for `expose`, `binding.call`, `binding.invoke`, resource and buffer views,
`Kiln.linkClient`, `Kiln.web` and the session and WebGL2 devices.

## Custom web renderers

A custom renderer can use Kiln's platform services with its existing session and loop.
These functions install no canvas, input listeners or animation frame loop.

- Use `Kiln.createStorage("demo.")` for namespaced JSON, including existing save envelopes. Its `read(key)` returns null on a missing or unreadable entry. Check the boolean from `write(key, value)` and `remove(key)`. Supply `{ backend, strict: true }` to use another Storage implementation and propagate errors.
- Use `Kiln.saveSlots(session, "demo")` for the same versioned `save`, `load`, `saves` and `deleteSave` calls as `Kiln.game`. Loading a missing slot returns false. A damaged or incompatible slot raises K203 and leaves the session alone. New slots include a checksum of the tick and snapshot. Older slots with matching layouts still load. Recreate the slots when replacing the session.
- Use [session audio](audio.md#custom-web-renderers) to play commands on every step, including catch-up ticks.

## Portable players

For a Kiln-only game, start with `kiln new <name> --2d` or `kiln new <name> --3d`. Build the project directory with `kiln build <name> --target web`, `linux`, `macos` or `windows`. The web output is standalone HTML. The desktop archive includes the executable, assets and licenses. See [the native player](../native/README.md) for build tools, supported ports and headless replays.

Use `std.canvas` for 2D artwork or the HUD over a `"renderer": "3d"` scene. A 2D camera is `Canvas.move`: it sets (absolutely, not additively) where art pixel (0, 0) lands for the rest of the frame, and `Canvas.size` resets it, so draw the fixed background first, then `160.0 90.0 v2 cam v2.sub Canvas.move`, then the world. Move back to `0.0 0.0 v2` before a HUD. `std.scene3d` supplies `Camera` and `Scene3D` draw-list devices. The shared software renderer supports opaque solids, triangles and static vertex-colored meshes. To add physics independently of presentation, see [physics.md](physics.md).

## Page policy in Kiln: the `host` handler, `persist`, system events

A game decides what its page does; `runtime/platform.ts` (`new Platform({ s, name, canvas, buttons, audio, safe, status })`, then `start()`, `step(late)` and `frame(now, render)` from `shell.loop`) carries it out, the same for every game.

- **Facts.** A `host` device port shaped `( -- f32 )`/`( -- i32 )` is an arg port the page fills before each frame: `width height seconds inset-left inset-top inset-right inset-bottom fullscreen` (1 on, 0 off, -1 unavailable) `reduced-motion saved` (persisted data was found) `audio-blocked`, and from `runtime/controls.ts` `touch deck gamepad held last-button stick-x stick-y aim-x aim-y hot down pointer px py left-x left-y left-u left-v right-x right-y right-u right-v`. Another name or slot is K100 (the fix lists the names). Facts are not recorded: read them in draw-side exports (`draw`, `report`, `configure`), never in `tick`.
- **Commands.** A `host` port shaped `( ins -- )` queues a record the page takes after every export it calls: `live ( on:bool -- )` (tick every frame, or only on input), `toggle-fullscreen lock-landscape exit clear-input rebind ( -- )`, `cursor ( style:i32 -- )` (0 default, 1 none, 2 crosshair, 3 pointer; declare it every frame), `announce ( text:Text -- )` (or `Str`; the screen-reader live region), `mix ( muted:bool master:f32 music:f32 sfx:f32 -- )`, `listener ( at:v2 -- )` (or v3). The queue is outside the state, so `tick` may emit commands; headless runs never take them (a full queue drops records). `k.host()` (runtime/bind.ts) reads and empties it.
- **Exports the page calls** when present: `configure` after `persist` resources load (check their values there), `report` after every tick and after a load (the place for `live`, `announce`, `mix`, `listener`).
- **`persist`** uses `kiln.<name>.<Resource>` in localStorage. A named field keeps its name in JSON. A single value such as `resource Bonus persist i32` uses `{"value":7}`. Choose a stable game name in `kiln.json`, `Kiln.game` or `Kiln.web`. Otherwise the browser uses the page title. This works across renderers and for the simulation in a linked web client. Bare `Session.open`, `g.open()`, tests and replays do not touch these keys.
- On launch and restart the host loads recognized fields over the starting state, sets the `saved` fact when it restored a field, then calls `configure` if exported. Changes are saved per resource. Keep values that must change together in the same resource. New fields keep their defaults. The browser preserves unknown fields alongside matching ones. Invalid data or a denied read disables writes to that key for the visit. Failed writes are retried. An empty object left by older single-value saves has no progress to recover.
- **Structured saves** use nested objects for records and vectors, JSON arrays for active elements and variant names for fieldless enums. A bare resource uses the same `value` wrapper as a scalar. Changing field order is safe. Added fields inherit reset values, or zero for a new array element field without a reset value. Increasing an array's capacity keeps the saved length, unless the array was full when saved and `reset` fills it now: then it is a table, and its new slots take their reset values. Browser saves record capacities under `$caps`; a save without them, or an array inside another array's elements, keeps its length. Decreasing it keeps the prefix and saves the old row as `kiln.<name>.<Resource>.bak` before replacing it. Unknown fields survive alongside known ones. Keep the complete path stable, including any import alias. Renames need an explicit migration.
- Use an ordinary resource and a snapshot slot for a world-specific `EntityRef`. A plain `Entity` is only an integer slot, so prefer a stable game-defined ID for preferences shared across worlds. `Str`, `Asset`, data table handles and payload enums cannot be saved as structured preferences.
- **System events** become one-tick `pressed` input actions when the program's input declares them: `focus-lost back-button rotated pad-lost pointer-unlocked` (a cancelable `kiln-back` window event from a mobile wrapper; `exit` during it lets the platform go back). They are recorded like any input, so the program decides, deterministically, whether to pause.

```kiln
use std.math
device View { width ( -- f32 ) reduced-motion ( -- i32 ) saved ( -- i32 ) }
device Shell { live ( on:bool -- ) clear-input ( -- ) toggle-fullscreen ( -- ) announce ( text:Text -- ) mix ( muted:bool master:f32 music:f32 sfx:f32 -- ) }
input System { focus-lost:pressed }
input Pad { full:pressed }
resource Options persist { volume:i32 7 shake:bool true }
resource Play { paused:bool }
layer Host  View host  Shell host ;

: configure ( World -- World ) +View +Options
  Options.volume 0 10 clamp-int Options.set-volume
  View.saved 0 i=  View.reduced-motion 1 i=  and  [ false Options.set-shake ] when ;
: tick ( World -- World ) +System +Pad +Play +Shell
  System.focus-lost-pressed? [ true Play.set-paused  Shell.clear-input ] when
  Pad.full-pressed? [ Shell.toggle-fullscreen ] when ;
: report ( World -- World ) +Play +Options +Shell
  Play.paused not Shell.live
  Play.paused [ "Paused" ] [ "Playing" ] if Shell.announce
  false 1.0 0.7  Options.volume i>f 10.0 f/  Shell.mix ;
export configure tick report

test trims-saved-volume { } [ 42 Options.set-volume  Options.volume 0 10 clamp-int ] => { 10 } ;
```

```kiln expect=K100
device View { widht ( -- f32 ) }
layer Host  View host ;
```

## Agent workflows: the MCP tools

`bun run mcp` serves these over stdio (details: `mcp/README.md`). Everything is headless and deterministic.

- **Play and inspect.** `kiln_load(path, entities?, seed?)` then `kiln_step(inputs[], ticks?, query?)` with input records keyed by action (`{ "thrust": true, "turn": 0.5 }`; held/axis stay, pressed lasts one tick). `kiln_state` reads columns by name or prefix (`"Pos"`), `kiln_ui` the laid-out UI tree (click a button: step with `ui_point` at its `center`, then `ui_click`). Columns are read at the program's capacity.
- **Snapshots.** `kiln_snapshot` → id, `kiln_restore(id)`: try a risky input sequence, then come back. In TypeScript: `snapshot/restore/hash/save` from `src/host.ts`; a snapshot holds `n`, the scene, handler state, the UI's last boxes and the live columns, and restores into any build with the same layout (else `K203 snapshot-mismatch`).
- **Hot reload.** Edit the `.kiln` file, then `kiln_reload(session)`: the new code is swapped in and the state comes across (columns and state slots by name, new columns start at 0, a removed scene falls back to the first). On compile errors the session keeps the old code. People get the same with `bun run dev`.
- **Debugger.** `kiln_debug_open` records every tick's input and a ring of snapshots, so any tick is reachable exactly. `kiln_debug_step` (with `inputs` it branches the timeline), `kiln_debug_rewind(tick)`, `kiln_debug_state(at?)`, `kiln_debug_diff(a, b)`, `kiln_debug_history(entity, columns, from, to)`. To find a bug: `kiln_debug_bisect("Pos.y < 0")` gives the first tick a per-entity condition holds (names: columns, `i`, `n`, `tick`, `scene`, state slots, `nonfinite`), then `kiln_debug_diff(first - 1, first)` shows what changed; `kiln_debug_watch(expr)` runs forward until it becomes true.
- **Timeline.** `kiln_play(path, press?, hold?, axis?, point?, script?, random?, ticks?, watch?, only?, emit_scenario?)` is `kiln play` (`skill/testing.md`): one line per tick of what changed, quiet ticks folded; `emit_scenario` keeps the run as a scenario file.
- **Find problems.** `kiln_critic(path)` plays seeded random input and reports non-finite values, frozen state and nondeterminism (the same code as `kiln grade` and `kiln critic`), each with a `kiln play` replay line and `kiln_play` arguments. `kiln_swarm` runs many cubes-layout runs on a debug build and reports K201s.
- **Prove things.** `kiln_prove(path, modes?)` is `kiln prove`: word contracts and array bounds with Z3, every reachable state checked against the `invariant`s (shortest failing input script as a scenario), soft-locks, induction (`skill/proofs.md`).

## The canonical layout (`kiln fmt`)

`kiln fmt` changes only whitespace; tokens and line breaks stay, so a formatted file compiles to the same wasm (`test/fmt.test.ts` checks this for every example, std module, eval reference and block in `SKILL.md` and `skill/`). The rules:

- A top-level item starts in column 1. Every other line is indented 2 spaces per level: one for being inside an item, plus one per bracket `[ { (` left open by an earlier line; a line starting with closers is indented like the line that opened them.
- Between tokens: 1 space stays 1, 2 or more become 2 (the grouping gap, as in `a b f+  c d f+`). Two spaces before a trailing `#` comment; a comment-only line is indented like the next code line.
- No trailing whitespace, no leading blank lines, at most one blank line in a row, one newline at the end. Strings are untouched.
