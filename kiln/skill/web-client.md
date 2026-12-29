# Linked web clients

Use a second Kiln module for native menus, pointer controls, a separate
animation clock or a custom WebGL2 scene. Keep the replayable world in its
own Session. The two modules have independent linear memories. They can
share record definitions by importing a common Kiln file.

[The small browser test](../test/web.test.ts) builds a complete example with
a button, keyboard input and a counter. [The session test](../test/session-ports.test.ts)
shows point input, a component, an event and a draw record.

## Call a word from a host

Declare a public, non-failing word in the entry file or import it. Use
`expose` in the entry file for each word the host needs.

```kiln
resource Counter { value:i32 }
: label ( prefix:Text -- Text ) +Counter prefix Counter.value fmt-int concat ;
expose label
```

- `binding.call.label("Total ")` returns a string. The call takes no
  implicit entity count and never joins the per-tick export list.
- `binding.invoke("label", {prefix: "Total "})` matches named parameters to
  facts. It only reads properties required by the word.
- Inputs may be scalar numbers, booleans, fieldless enums and Text. Use
  variant names in JavaScript. The combined Text input limit is 8 KiB of
  UTF-8 per call. The runtime decodes records, vectors and other value
  results. Multiple results form a tuple in stack order.
- `binding.group("Counter").value` accesses the live resource. A spread
  such as `{ ...binding.group("Counter") }` reads a snapshot of its fields.
- With a buffers handler, `binding.buffers.floats(slot, count)` allocates
  and clears storage. Omit the count to borrow an existing view. The
  corresponding `ints` and `bytes` views use four and one byte per element.
  Reacquire a view after reallocating its slot.
- Use `export` for a World step. An exposed word can issue drawing commands
  and use a buffer or an explicitly linked device. The result of
  `binding.draw.take()` is a decoded copy of the commands. It resets the
  cursor so a callback can safely draw another list. Compile a single-port
  list with `drawCursor: true` to provide the end cursor.

## Link a page

1. Compile the simulation with `compileGame`. Set the session's `per_tick`
   explicitly when the simulation exports both tick and draw.
2. Compile the client with `compileGame(path, {drawCursor: true})`. Declare
   the devices it uses in the client layer. Import `std.web` for page
   devices and `std.session` for reading the simulation. Imported modules
   can provide additional layers. The entry file chooses the active one.
3. Build the [WebPackage](../runtime/web.ts) with base64 Wasm and metadata
   for both modules, session options, the [model archive](../runtime/library.ts),
   the compiled shader map (`client.c.shaders ?? {}`), optional audio
   bytes and image data URLs.
   Empty scene archives have empty `images`, `models` and `buffers` maps.
4. Call `const app = await Kiln.web(canvas, data)`, then `app.start()`.
   This calls `mount ( -- )` and `start ( hash:Text -- bool )`. Returning true
   starts the fixed clock. Returning false leaves stepping to the caller.
   Expose `step ( -- bool )` to report whether a tick ran and
   `frame ( seconds:f32 -- )` to render. Call `app.dispose()` to release
   listeners, timers, the mixer and GPU objects.
5. For one offline file, [web-entry.ts](../runtime/web-entry.ts) reads a
   base64 gzip-compressed JSON package from the element with id `assets`
   and uses the first canvas. It publishes a `kiln-ready` event to test
   harnesses on `#test` and `#verify`.

For a smaller custom host, `Kiln.linkClient(wasm, meta, ports)` links just
the declared extern imports. Supply functions keyed by `Device.port` or a
factory receiving the client. Arguments become JS values. Results must
match the port signature, including the fields of a returned record. Use
this for trusted clients with explicit permission to access these devices.
The replay loader continues to reject arbitrary external host functions.

## Design a standalone page

A third, build-time Kiln module can describe the page. Its exposed
`appearance` word runs once during packaging. The two live modules
keep their own clocks and memories.

```kiln
use std.page
layer Design Style styleSheet Shell webShell Glyph webGlyph ;
: appearance ( -- ) +Shell +Style +Glyph
  "Orbit" 0x031627 "Starting…" Shell.title
  "sky" "Star field" Shell.canvas
  "ui" Shell.overlays "status" Shell.panel
  "status" target 0xe7ffff rgb Style.ink 1.0 rem Style.size
  600 maxWidth
    "status" target 14.0 px Style.size
  Style.end
  "beacon" 16.0 glyph 1.5 true Glyph.pen
    8.0 8.0 7.0 ring
  Glyph.end ;
expose appearance
```

[std.page](../std/page.kiln) supplies page and glyph devices. Pass
font files as a map of keys to `{kind, bytes}` with format `ttf`, `woff`
or `woff2`. Use `Shell.font` with the matching key, family and weights.
[std.style](../std/style.kiln) supplies typed measures, inks, selectors,
responsive constraints and motion. Each new selector starts a new rule.
Close a media group or motion with `Style.end`. Use [std.dom](../std/dom.kiln)
for values that change during a frame, such as opacity or gauge fill.

With the [packaging helpers](../src/web-page.ts) and the package above,
create the offline file in a Bun build script.

```ts
const design = await compileGame("appearance.kiln")
const page = await buildAppearance(design.c.bytes!, design.meta, faces)
await Bun.write("index.html", await standaloneWeb(data, page, notices))
```

The platform supplies the [shared reset](../src/web-base.css), HTML
template and browser entry. The package contains the resulting styles
and vector symbols. See the [build tests](../test/web-page.test.ts)
for errors such as missing fonts, unclosed shapes and mismatched units.

## Session boundary

- `State.Name ( -- Record )` reads selected fields of resource Name.
  `State.Name ( index:i32 -- Record )` reads columns of component Name.
  Fields match by name. An invalid index fails before reading a column.
- A `Tick` port taking a record supplies input actions by name and ticks
  once. A point action is a v2. A port with no inputs presses a single
  button with the port name. Read events after every tick, including
  each catch-up step.
- `"Hit" Sim.pending` snapshots the pending events and returns their
  count. Declare `Events.Hit ( index:i32 -- Notice )` to access each one.
- `Query` and `Present` call matching exposed simulation words.
  `Present` dispatches the resulting draw list through the page's DOM
  ports. Keep queries side-effect free.
- `"paint" Sim.collect` samples a separate World export. Use
  `"Ink.disk" Sim.count` and a matching client device
  `Ink.disk ( index:i32 -- v2 i32 )` to read a drawing with v2 and i32
  arguments. A port without an index reads the first row. A new sample
  replaces all rows. `Sim.reset` restores the initial world.
- Client draw lists dispatch to the exposed name `on-Device-port`.
  `std.score` commands go directly to the active mixer. Decode the
  entire list before issuing another draw from one of its callbacks.

## Devices

[std.browser](../std/browser.kiln) registers delegated events with
`Browser.listen`. Use a CSS selector, `@window` or `@document`. Exposed
callbacks receive the requested [event facts](../runtime/browser.ts) and
the optional record returned by `eventState`. A Kiln callback can cancel
default handling, capture a pointer or request full screen. Gamepad polling
provides raw standard axes and a button mask. Define action bindings,
dead zones and edge handling in Kiln.

[std.dom](../std/dom.kiln) creates native controls and updates style,
attributes and text. It inserts text as text nodes. Use a template for
static icons. [std.paths](../std/paths.kiln) draws on a 2D canvas selected
with `Web.canvas`. Select it again after rebuilding a menu.

[std.web](../std/web.kiln) provides page facts, storage, audio and timing.
Use `Storage.prefix` with a stable separator, then load a key and read
typed fields with defaults. `Storage.snapshot` starts a document with a
Session save and its live-state hash. Add metadata before saving. A failed
write returns false and keeps the document in this tab. A failed restore
leaves the world intact. Register the mixer's stems before `Mixer.start`,
unlock it from a gesture and use [std.score](../std/score.kiln) for
playback. GPU pass times are optional and sampled without blocking.

[std.surfaces](../std/surfaces.kiln) uses the browser's WebGL2 context.
Declare [Kiln shaders](shaders.md) as assets. Pair vertex and fragment handles
with `Programs.pair`. Use `Library` for multi-part meshes and samplers,
`Graph` for node transforms, `Paint` for material parameters and
`Surface` for render targets, projections and passes. Import
[std.stage](../std/stage.kiln) and expose `stageLayout composeStage`
for hierarchy traversal. Reserve the slot passed to `Surface.start`
for its transforms. Stored streams and texture slots must stay valid
for the life of their surfaces. On WebGL context loss the web host
suspends the loop's work. Handle the two context events in Kiln to
release held input and request a redraw after restoration.
