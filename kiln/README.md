# Kiln (MVP compiler)

A minimal compiler for Kiln, the typed stack language sketched in `../docs/kiln-guide.html`. It is written in TypeScript on Bun, has no dependencies (the MCP server in `mcp/` uses the MCP SDK and zod), and writes WebAssembly bytes directly.

```
bun run src/cli.ts build examples/cubes.kiln -o build/cubes.wasm
bun run src/cli.ts build file.kiln -o out.wasm --max-entities 4096   # a smaller world (overrides const MAX-ENTITIES)
bun run src/cli.ts check file.kiln        # type-check; one JSON object per line
bun run src/cli.ts test  examples/cubes.kiln   # tests, then props (random seed, printed)
bun run src/cli.ts test  file.kiln --prop name --seed S --runs 1   # replay one prop case
bun run src/cli.ts prove examples/proofs/glide.kiln --strict --words --induct   # fail on incomplete or untrusted proofs
bun run src/cli.ts bindings game.kiln -o game.bindings.ts           # typed host bindings (Kiln.bind's types)
bun run src/cli.ts project test|build|package examples/tiles         # one game: tests, build, one HTML file
bun run src/cli.ts new mygame                                         # a minimal project
bun run src/cli.ts mutate examples/cubes.kiln [--max N]   # mutation testing, K109 and K112; JSON lines
bun run src/cli.ts grade examples/cubes.kiln --suite grading/cubes   # held-out suite + critic on a clean copy; JSON scorecard
bun run src/cli.ts guard old.kiln new.kiln     # or: guard --base main file.kiln; refuses edits that weaken tests/hashes
bun run src/cli.ts build file.kiln -o out.wasm --contracts on      # debug build: requires/ensures checked
bun test
bun run embed [cubes asteroids physics physics2 walk debugger audio assets ui tiles]   # bundle runtime/ and embed it with each page's game (scripts/embed.ts)
bun run demo                              # embed cubes into docs/kiln-cubes.html (also: asteroids, physics, walk, debugger, audio, assets, ui)
bun run fonts                             # re-bake fonts/InstrumentSans.sdf.json from the .ttf
bun run dev [file.kiln] [--port 5173]     # watch mode: serve the cubes page, hot-reload on every save
bun run debugger                          # embed the runtime (with the debugger core), cubes and scenes in docs/kiln-debugger.html
bun run asteroids                         # embed asteroids in docs/kiln-asteroids.html
bun run ui                                # embed examples/ui/menu.kiln in docs/kiln-ui.html (scripts/embed.ts ui)
bun run src/cli.ts check file.kiln --ui   # K205/K206: UI overflow and off-screen boxes at sample viewports
bun run mcp                               # the stdio MCP server (mcp/README.md)
bun run physics                           # build examples/physics/cubes-physics.kiln, embed it with Box3D in docs/kiln-physics.html
bun run physics2                          # build examples/physics/playground.kiln, embed it with Box3D in docs/kiln-physics2.html
bun run assets                            # build examples/assets/assets.kiln (and without interpolated), bake its .glb, embed both, the assets and runtime/ in docs/kiln-assets.html
bun run scripts/bake-mesh.ts in.glb -o out.kmesh   # bake a static glTF binary into the .kmesh mesh format
```

For CI, use [`kiln prove --strict`](skill/proofs.md#strict-mode) with the modes you want to require. By default all three run, including exploration until the reachable states run out or a budget stops it.

## Build a portable 2D or 3D game

Run these from `kiln/`. The 2D starter uses `std.canvas` and the shared Kiln sprite renderer. The 3D starter uses `std.scene3d`, Box3D physics and a Canvas overlay. See [Native builds](native/README.md) for prerequisites, controls, stacked GIFs and headless verification.

```sh
bun src/cli.ts new my-game --2d
bun src/cli.ts build my-game --target web
bun src/cli.ts build my-game --target linux
bun src/cli.ts build examples/physics2d --target web
bun src/cli.ts new knockdown --3d
bun src/cli.ts build knockdown --target web
```

## For agents: the skill file and the edit hook

- **`SKILL.md`** is the document an agent loads to write Kiln. It is the core (about 700 lines): the loop, syntax, signatures, built-in words, combinators and loops, records/enums, components and systems, the entity lifecycle, `pairs`, resources, devices/handlers/layers/input, errors, drawing, scenes and `MAX-ENTITIES`, tests and contracts, the common error codes, a feature workflow, common mistakes and "Not implemented yet". It ends its intro with an index of **`skill/*.md`**, one self-contained file per deep topic (full error table, quotations and generics, the entity world, events and queries, effects and handlers, arrays and data, modules and std, text, UI, audio, assets and animation, tiles, physics, rendering effects, testing tools, host code and MCP), each with one line on when to read it; every file in `skill/` must be linked there (`scripts/skill-docs.ts` checks). It covers only what the compiler supports. `test/skill.test.ts` compiles every ` ```kiln ` block in all of them and runs its tests; blocks marked ` ```kiln expect=K101 ` must fail with that code. To use it as a Claude Code skill, link it into `.claude/skills/kiln/SKILL.md`.
- **The check hook**: `../.claude/settings.json` registers a `PostToolUse` hook on `Edit|Write` that runs `scripts/kiln-hook.ts`. It reads the hook JSON on stdin, ignores files that don't end in `.kiln`, and runs check, then the file's tests. On a failure it prints the compiler's JSON lines on stderr and exits 2, which Claude Code shows to the model; on success it exits 0 with `{"ok":true,...}` on stdout. `test/hook.test.ts` pipes sample hook JSON into the configured command. A new hook needs a Claude Code restart (or a visit to `/hooks`) before it fires. The guard hook (`scripts/guard-hook.ts`, see Grading) is not installed by default.

## Editor

`editors/vscode/` (repo root) is a VS Code extension for `.kiln` files: a TextMate grammar, format document / format on save through `kiln fmt --stdin` (the buffer text in, the formatted text out, or one K100 JSON line and exit 1 on a syntax error), and diagnostics from `kiln lsp` (`vscode-languageclient` over stdio). It runs this CLI with bun, found in the workspace (`kiln/src/cli.ts`) or through the `kiln.cliPath` and `kiln.bunPath` settings. Build and install: `cd editors/vscode && bun install && bun run package`, then `code --install-extension editors/vscode/kiln-0.1.0.vsix`; details and its tests in `editors/vscode/README.md`.

## Files

| File | What |
|---|---|
| `src/parse.ts` | lexer (whitespace-separated tokens, `#` comments) and parser |
| `src/tests.ts` | running tests: `runTests` (one compiled program), `collectTests`/`runAll` (`kiln test --all`: the entry plus every imported non-std module, as `module:test`) |
| `src/infer.ts` | effect inference for `private :` words with no written effects (a fixpoint over whole compiles), `effects` groups (bounds), the `via`/`missing` fields of K102/K103 |
| `src/compile.ts` | type checker and code generator, in **one walk**: each token is checked against the stack types and emitted in the same step, so the checker and the emitter can't disagree. Holds the error-code table |
| `src/generics.ts` | type variables `N:num`/`N:int`/`T:any`: binding at a call (K125), substitution, the generic number words `n+ n- ... n>=` |
| `src/hierarchy.ts` | `follow-parents`: `Parent`/`Local` transforms in depth order, the K208 parent-chain fault (the despawn cascade is in `src/life.ts`) |
| `src/combinators.ts` | quotation values, `call dip keep bi tri bi* bi@ v2.bi`, inline words (quotation inputs `q:[ i32 -- i32 ]`) |
| `src/lang.ts` | records, enums + `match`, `u32`, Kiln-written handlers, named layers, `provide`, per-layer word copies. `compile.ts` calls in at a few hook points |
| `src/life.ts` | entity lifecycle: the `world` handler (spawn/despawn commands), presence masks, free list, `where` filters, `pairs`/`each-pair`, `empty-world`, `Entity` |
| `src/opt.ts`, `scripts/state-hashes.ts`, `scripts/bench-sim.ts`, `scripts/wasm-dump.ts`, `scripts/bench-startup.ts`, `test/opt.test.ts` | the wasm optimizer: inlining, unchanged stores, loop fusion, loop-invariant hoisting (see "The optimizer"); an export's optimized code as text; the state-identity check against a baseline compiler; the cubes sim benchmark; time to first frame of every page (see Performance) |
| `src/resources.ts` | `resource Score { points:i32 }`: one-per-program globals in the snapshot state block, read and written through a built-in `+Score` device (`Score.points`, `Score.set-points`, `Score.reset`) |
| `src/grid.ts` | the uniform-grid broad phase for `pairs ... near R`: built per `each-pair` call in wasm, same pairs in the same order as the N² loop |

| `src/events.ts` | `event` declarations: the record type and built-in device, `Name.emit`, `each-event`, the double-buffered queues, `emits` for events, `readEvents` for hosts |
| `src/query.ts` | aggregation queries `count sum min max any all first nearest` over the entities a system visits |
| `src/entity.ts` | `T@ ( e:Entity -- T )` / `T! ( v:T e:Entity -- )` +World !NoEntity: the checked escape hatch, reported as K111 warnings |
| `src/math.ts` | `std.math`: `fsin fcos fatan2 fmod` from IEEE f64 ops only, and `v2.add v2.sub v2.len v2.dist` |
| `src/contracts.ts` | `requires`/`ensures`: desugaring into predicate words and a checking wrapper, the K201 fault record, K113 impure-contract |
| `src/prop.ts` | `prop` blocks: parsing, generators from types, the seeded PRNG, shrinking, `runProps` |
| [`native/`](native/README.md), `std/canvas.kiln`, `std/scene3d.kiln` | SDL3 builds, input and audio, Kiln sprite stacking and software 3D rendering |
| [`std/physics2d.kiln`](std/physics2d.kiln), [`std/physics3d.kiln`](std/physics3d.kiln) | Kiln 2D rigid bodies and the shared Box3D interface, both usable headlessly |
| `src/bindings.ts`, `src/project.ts` | `kiln bindings` (typed host bindings for a program), `kiln project build\|test\|package`, `kiln new` (see Host bindings and Projects under Runtime) |
| `src/scene.ts` | `scene` declarations: parsing, and the desugaring into an enum, a device and `tick`/`draw` words |
| `src/arrays.ts` | fixed-capacity arrays `T[N]` (flat values: length + elements) and the words over arrays and data tables, the K204 out-of-range fault |
| `src/text.ts`, `std/text.kiln` | runtime text: literals in any word, `concat text-push text-slice text-at text-len fmt-int fmt-fixed` in a per-frame scratch, Text compared by content in tests (see Runtime text) |
| `src/data.ts` | `data` tables: literal, JSON, CSV and Tiled `.tmj` loaders (a line-tracking JSON parser for K114), the read-only data segment, `Str` strings and `text` |
| `src/assets.ts` | `asset` handles, `interpolated` previous-tick columns, tagged draw records and `memory.records` |
| `src/tiles.ts`, `runtime/kinds/tiles.ts`, `std/tiles.kiln` | tile maps: `asset x tileset ...` and `data T[] tileset ...` (reading Tiled tilesets), the tile-layer renderer, and the collision words (see Tile maps) |
| `src/rig.ts`, `src/anim.ts` | glTF skins and clips; clip/joint words, `bone-pos` and its baked tracks (see Skeletal animation) |
| `runtime/` | browser side of assets and record kinds: loading, GPU upload, mesh and sprite renderers, mesh and sprite record kinds |
| `src/ui.ts` | UI: `font`/`theme` parsing, ui words, and the wasm runtime for layout, hit tests, focus and UI draw records |
| `runtime/ui-a11y.ts` | reads the UI box tree from memory (`readUi`) and keeps a hidden ARIA mirror of it in the DOM (`createUiA11y`); `createButtonMirror` lays real `<button>`s (aria-label, focus, click) over a canvas game's own on-screen buttons; browser-safe |
| `src/modules.ts`, `std/` | modules: `use "path.kiln"` / `use std.name` linking, K120–K123, unused-item pruning; the std library (`math tween random grid tiles text sort array geom noise`), written in Kiln (see Modules) |
| `src/wasm.ts` | binary encoding (LEB128, sections, block types), with the same helpers as the reference emitter |
| `src/snap.ts` | the snapshot state block (n, scene, Kiln handler state) and the `kiln.snapshot` layout section |
| `runtime/persist.ts`, `native/src/profile.hpp` | automatic preference storage in live players |
| `src/snapshot.ts` | the snapshot format: `snapshot`, `restore`, `hash` (browser-safe; `host.ts` re-exports them) |
| `src/host.ts` | Node host helpers: `load` (compiles a .kiln path, finds Box3D on disk, then `runtime/load.ts`), `snapshot`, `restore`, `hash`, `save` |
| `src/migrate.ts` | hot-reload state migration: a snapshot from one build into a snapshot for another, plus a report (browser-safe) |
| `src/reload.ts` | headless hot reload: `open`, `reload(session, source)`, and `describe`/`swap` shared with the dev server and MCP |
| `src/cli.ts` | `build` / `check` / `test` (plus `runTests`; a trap fails that one test); `mutate`, `grade` and `guard` dispatch to the files below |
| `src/mutate.ts` | mutation testing: operators over the parsed AST, in-process compile and test per mutant, K109 and K112 |
| `src/grade.ts` | `kiln grade`: clean-copy compile, held-out `.tests.kiln` and scenarios, own tests, critic, scorecard |
| `src/guard.ts` | `kiln guard`: refuses deleted/changed tests, wildcards, removed contracts, changed hashes, lowered `runs` |
| `src/prove.ts`, `src/proof-strict.ts`, `src/explore.ts`, `src/vc.ts`, `src/smt.ts` | `kiln prove` (`skill/proofs.md`): `invariant`s over every state reachable from reset (BFS over the declared actions, shortest failing script as a scenario, soft-locks); word contracts and array bounds by symbolic execution of the wasm with Z3 (`z3-solver`), counterexamples replayed as props; induction; `kiln build --elide-proved` |
| `grading/` | held-out suites for cubes, asteroids and scenes, bad cube fixtures, `eval.ts`. Formats: `grading/README.md` |
| `mcp/server.ts` | stdio MCP server for agents: check/build/test, headless sessions (step, state, UI tree, snapshots, replay), swarm and critic. See `mcp/README.md` |
| `mcp/reload-tools.ts`, `mcp/debug-tools.ts` | `kiln_reload` (hot-reload a session's source) and the `kiln_debug_*` tools over the debugger core |
| `runtime/` | the shared host runtime every page and tool uses (see Runtime below): `load`, `meta`, `session`, `debugger`, `hash`, `input`, `controls`, `gamepads`, `render` + `kinds/`, `canvas2d`, `records`, `assets`, `audio`, `shell`, `index` (the browser bundle) |
| `debug/session.ts` | `open()` for a .kiln file over the debugger core in `runtime/debugger.ts` (see Debugger) |
| `runner/` | `swarm.ts` + `worker.ts`: parallel headless cube runs, checked by cubes.kiln's own contracts (a debug build); `cubes.ts`: the seeded spawn they share with the MCP server |
| `scripts/kiln-hook.ts`, `scripts/guard-hook.ts` | the PostToolUse check/test hook and the PreToolUse guard hook |
| `scripts/dev.ts`, `scripts/dev-client.ts` | `bun run dev`: Bun dev server, `fs.watch`, Server-Sent Events, and the page side |
| `scripts/embed.ts` | the pages' build step: bundles `runtime/` with `Bun.build` and embeds it, each page's wasm, layout (`runtime/meta.ts`), atlas, source and extras (Box3D, walk's bugs and frozen builds, the debugger's games, audio files). `embed-*.ts` are one-line wrappers |
| `scripts/bake-font.ts`, `fonts/` | bakes a .ttf into a signed-distance atlas plus metrics (`fonts/*.sdf.json`); Instrument Sans, its OFL license and the baked atlas |
| `examples/cubes.kiln` | the cube systems from `docs/kiln-cubes.html`, with contracts, props and an `invariants` export |
| `examples/lang/*.kiln` | `records.kiln`, `ship.kiln` (enum + match), `rng.kiln` (xorshift handler, layers, provide) |
| `examples/ui/menu.kiln` | the `docs/kiln-ui.html` demo: title → settings → play, focus by keys and gamepad, grid, bars, variations |
| `examples/scenes/scenes.kiln` | title → play → game over → title, with a UI per scene, a seeded `Rng` and `const MAX-ENTITIES 16` |
| `examples/asteroids/` | a playable game on the lifecycle, `pairs`, enums, resources, events, a `count` query and sounds, and `GAPS.md` |
| `SKILL.md`, `skill/*.md`, `scripts/skill-docs.ts`, `test/skill.test.ts` | the agent skill files (the core and its topic files, in index order); every Kiln example in them is compiled and its tests run |
| `scripts/build-guide.ts`, `test/guide.test.ts` | `bun run guide`: builds `docs/kiln-guide.html` from `docs/kiln-guide.template.html`, filling examples, tables, error codes and the tracer from `SKILL.md`, `skill/*.md` and the compiler; the test checks the page is fresh and every Kiln block in it compiles (roadmap blocks are marked and only allowed in the Roadmap part) |
| `src/extern.ts` | `extern handler <name> for <Device>`: ports become wasm imports, the memory becomes an import; `stubImports` for Kiln tests |
| `src/physics.ts` | links a Kiln module with extern `Physics` ports to Box3D over one shared memory; Box3D's world as snapshot ranges (stack left out) and its paged snapshot encoding |
| `examples/physics/cubes-physics.kiln` | cubes that fall, collide and stack, through `device Physics` (Box3D) |
| `examples/physics/playground.kiln` | Box3D's other ports: spheres, capsules, static boxes, removal on despawn, a raycast laser and overlaps, a chain and a hinged door with stops, a motor turnstile, a bungee spring, a character mover on a course (tuned, seen by rays), a pressure plate fed by contact events, a kinematic lift and gate, hull rocks in a glTF half-pipe |
| `examples/physics/make-level.ts` | writes the playground's `pipe.glb` (a static mesh collider) and `pipe-panels.json` (its panels, for drawing) |
| `runtime/kinds/bodies.ts` | record kind `bodies`: 48-byte box / sphere / capsule records, two instanced draws |
| `src/audio.ts` | `asset` handles, the built-in `audio-list` handler (play/voice/music records), `emits` in tests |
| `src/fx.ts` | the built-in `fx-list` handler: `burst ( Pos Vel Burst -- )` particle records, a per-tick list outside the state |
| `runtime/audio.ts` | the audio host (browser-safe): `readAudio`, merging, voice diffing, scheduling, captions (pure), and `createAudio` (Web Audio) |
| `scripts/make-sounds.ts` | `bun run sounds`: procedural WAVs for the audio demo and asteroids' `bang`/`boom` (`bun run audio` / `bun run asteroids`, through `scripts/embed.ts`, make them when missing and embed them in `docs/kiln-audio.html` / `docs/kiln-asteroids.html`; both `sounds/` folders are git-ignored) |
| `examples/audio/balls.kiln` | bouncing balls: a bounce one-shot, a hum voice per ball, a music track, tests with `emits Audio` |
| `examples/tiles/` | the `docs/kiln-tiles.html` platformer: `make-level.ts` paints the tileset PNG and writes the Tiled map; `tiles.kiln` uses std.tiles, an object layer, a parallax layer and a mutable brick chunk (`bun run tiles` embeds it) |

Tests (`bun test`):

| File | What |
|---|---|
| `test/runtime.test.ts` | `runtime/`: input latching, the record writer, record and replay (cubes, asteroids, Box3D), the hashes, save strings |
| `test/pages.test.ts` | every page headless (Playwright, as a local file): determinism check with its known hashes, record/replay, walk's bug replays, the debugger; no page errors |
| `test/physics.test.ts` | build and link, settling (none fall through), burst, determinism, rollback with Box3D's world, step and sync cost |
| `test/physics2.test.ts` | the playground and small programs: shape rest heights, removal and id/slot reuse, analytic rays and overlaps with ties, joint tolerances, the mover's hazards, determinism and rollback per feature, paged snapshots (`test/physics-harness.ts`: open + replays) |
| `test/kiln.test.ts` | reference parity, Kiln test blocks, fail/catch, negative tests K101–K105, CLI JSON |
| `test/lang.test.ts` | records, enums/match, K108, u32, handlers, layers, provide, exports `with` a layer |
| `test/input.test.ts` | input ports never pass NaN or out-of-range axes into the game |
| `test/ui.test.ts` | UI layout, text width from metrics, draw records, two-tick click, cube parity with the HUD; focus moves and accept, focus surviving tree changes and snapshots, grid/margin/center/fill/expand/bar/border/states/variations, `kiln check --ui`, the menu demo by keyboard |
| `test/ui-a11y.test.ts` | the a11y mirror's pure part: roles, bar labels, the structure hash |
| `test/life.test.ts` | spawn/despawn order and slot reuse, filters, pair order and correctness, math accuracy, a 5,000-tick churn run, the escape hatch |
| `test/asteroids.test.ts` | asteroids: builds without the escape hatch, reset slots and resources, determinism over 3,600 ticks, death and respawn, rocks, scoring, `Field.rocks` against the live rocks, bullet expiry, collisions across the screen edge |
| `test/resources.test.ts` | resources: access words, effect errors, per-test reset, snapshots/rollback/saves, hot reload by name; spawn ids: reservation order, same-tick use, the full-pool sentinel |
| `test/grid.test.ts` | `wrap` and the grid: grid vs N² vs a JS N² pair streams on random worlds, when the grid is used, `wrap` errors |
| `test/persistence.test.ts`, `test/native-profile.test.ts`, `test/persist.test.ts`, `test/persist-browser.test.ts` | cross-build migration, profile upgrades, damaged saves and live browser reloads |
| `test/snap.test.ts`, `test/snap-life.test.ts` | snapshot layout and sizes, GGRS-style rollback on cubes, `rng.kiln`, scenes and asteroids, save files, capacity, scene transitions and errors |
| `test/reload.test.ts`, `test/reload-life.test.ts` | hot reload: constants, added/removed columns, compile errors, identical source, scenes, type conversions, lifecycle state, `kiln_reload` |
| `test/mutate.test.ts` | operators on a tiny program, rejected mutants, K109 credit, K112 and `_`, determinism, `--max`, CLI |
| `test/contracts.test.ts` | K201 record (word, clause, entity, tick), K113, debug = release hash on cubes, shrinking, seeds, enum generators, the swarm on planted bugs |
| `test/grade.test.ts` | grade on the real games and the bad fixtures, every guard refusal kind, the override, the hook |
| `test/mcp.test.ts` | the MCP server over stdio: sessions, UI clicks, snapshots, replay, swarm, critic, a `MAX-ENTITIES 16` program |
| `test/debug.test.ts` | rewind = original hashes, diff, watch, bisect vs a linear scan, history, the MCP debug tools over stdio |
| `test/hook.test.ts`, `test/skill.test.ts` | the PostToolUse hook; every SKILL.md and skill/*.md example |
| `test/modules.test.ts` | imports, diamonds, cycles, clashes, privacy, file/line of errors in imports, pruning, layers; multi-file check/test/build, grade, mutate, hot reload, the hook; std tests, A* against a TS reference, the chase example; ported examples keep their hashes |
| `test/tiles.test.ts` | tileset assets (image + size, a map's embedded tileset, an external `.tsj`), per-gid rows from tile properties; drawing is checked in `test/pages.test.ts` |
| `test/audio.test.ts` | audio list records, merging 500 one-shots, voice diffing and cap, timing, captions, same hash with a muted handler, replayed audio stream, `emits`, the demo page in headless Chromium |

## Grading

Kiln `test` blocks sit in the file the agent edits, so an agent can go green by weakening them. `kiln grade` runs a
held-out suite (`grading/<game>/`: `.tests.kiln` files compiled with the game, and scripted-input scenarios with
expected column values, scenes or state hashes) plus the critic on a clean copy of the candidate, and prints a
deterministic JSON scorecard. `kiln guard` and `scripts/guard-hook.ts` refuse edits that delete or change existing
tests, add wildcards, remove `requires`/`ensures`, change golden hashes or lower `runs`, unless `--allow "<reason>"`
(or `KILN_GUARD_ALLOW`) records an intended spec change. See `grading/README.md`.

## Parity with the reference

`bun test` pulls `buildSimModule`, `instantiate`, `spawn`, `makeRng` and `stateHash` from `docs/kiln-cubes.html` (between the `// <emitter>` markers). Two runs are compared, each with 10,000 cubes spawned from seed 1234:

- 600 ticks with no input: every column agrees exactly, the draw list matches, and the state hashes are identical. The tolerance check (≤ 1e-3) is still asserted.
- 900 ticks with a pseudo-random Pad record written before each tick (brake 20%, burst 2%, wind and drift uniform in -1..1), calling `steer(n, 1/60)` then `tick(n, 1/60)`: all 12 columns are bit-identical and the hashes match.

`push` in `examples/cubes.kiln` is written `a PUSH Time.dt f* f*`, which is `a*(PUSH*dt)`, the order the reference module uses. The Kiln source shown in `docs/kiln-cubes.html` writes `a PUSH f* Time.dt f*`, which is `(a*PUSH)*dt`. That rounds differently, and the columns drift by a few ulps within 900 ticks.

## Language decisions (where the guide was ambiguous)

- **Memory layout.** Components get f32/i32 columns in declaration order. Each field of a component gets its own column, and so does each field of a vector (`Pos v3` gives `Pos.x Pos.y Pos.z`). Each column holds 262144 entries unless the program sets a capacity (see Snapshots). Column k starts at byte `k*262144*4`. The draw list comes after the last column. Memory is fixed: min = max = enough pages for the columns plus 262144 of the largest draw record (320 pages for cubes).
- **Layers.** A file can declare any number of named layers: `layer Name  Device {literal} handler ... ;`. The **first** layer is the default: exports without `with`, tests, and words outside `provide` use it. Built-in and Kiln handlers can be mixed in one layer (`layer Host Time arg Rng 42u seeded ;`). There are two built-in handlers:
  - `arg`: each `( -- f32 )`/`( -- i32 )` port becomes an extra parameter of every exported word that needs the device, in layer order. This gives `tick(n, dt)`.
  - `draw-list`: each port call appends its flattened inputs, 4 bytes each, at a cursor that starts at the draw list on every export call. `Screen.cube ( Pos f32 v3 f32 -- )` writes `x y z angle ax ay az hue`.
  - `buffers` (`layer Raster  Store 24 buffers ;`, [src/buffers.ts](src/buffers.ts)): ports named `alloc read write length clear` get 64 numbered byte or i32 buffers in the space (MiB) placed after everything else in memory. Not state. The host finds the slot table through the exported global `buffers` and allocates with `buffers_alloc`, so bulk data crosses with no call per element ([skill/arrays-data.md](skill/arrays-data.md)).
  - The others (`world`, `host`, `audio-list`, `fx-list`) are described with their features. Built-in handler code is the same in every layer that uses it (one global per `arg` port, one function per `draw-list` port).
- **Records.** `record Hit { a:i32 b:f32 }` is a flat value: one wasm value per scalar slot, in field order, nested records inlined (`record Shot { hit:Hit at:v2 }` is 4 slots). Constructor `Hit ( i32 f32 -- Hit )`, reads `.a`/`h.a`/`s.hit.a`, writes `>>a ( Hit i32 -- Hit )`, all reusing the component field machinery. A record can be a component type (`component Last Shot` gives columns `Last.hit.a Last.hit.b Last.at.x Last.at.y`). Types must be declared before they are used.
- **Enums.** `enum ShipState { Alive | Dead { timer:i32 } }`. Representation: slot 0 is an i32 tag (the variant's index in declaration order), followed by a union of payload slots: `max i32 count` i32 slots, then `max f32 count` f32 slots over all variants. A variant's k-th i32 slot goes in union i32 slot k, its k-th f32 slot in union f32 slot k; slots a variant doesn't use are 0, so equal values compare equal in tests. `ShipState` is 2 slots; `enum Shape { Dot | Circle { r:f32 } | Box { w:f32 h:f32 } | Tagged { id:i32 at:v2 } }` is `tag i0 f0 f1`. As a component (`component Ship ShipState`), the columns are `Ship.tag Ship.i0 ...`. Constructors: `Alive ( -- ShipState )`, `120 Dead ( i32 -- ShipState )`. To turn an enum into the component type, use the component constructor: `s tick-respawn Ship`.
- **match.** `s { Alive [ ... ] Dead [ ... ] } match` takes the enum (or a component over one), then runs the arm for its tag with the variant's fields pushed in declaration order. It compiles to an `if/else` chain on the tag (the last arm is the final `else`). Arms are inlined like other quotations, may consume values below, and must all leave the same types (K101). A missing variant is **K108 non-exhaustive-match** (`missing` lists them); an unknown arm name is K110; a duplicate arm is K100.
- **u32.** `42u`, `0x9c1e44a0u` or `0x9c1e44a0` (hex is always u32). `u32` is an i32 slot and is assignable to `i32`, so `i+ i- i* i=` accept it and keep the u32 type; `i/ imod i<` stay signed. New ops: `xor ( u32 u32 -- u32 )`, `shl`/`shr ( u32 i32 -- u32 )` (shr is logical), `u>f`, and `u32>unit ( u32 -- f32 )` = top 24 bits / 2^24, in [0, 1). `5 u32` converts an i32.
- **Kiln handlers.** `handler seeded for Rng ( seed:u32 )  state s u32 seed  : unit ( -- f32 ) ... ;  ;`. Each port must have a word with exactly the port's signature; handler words declare no needs or fails. Inside them, a state name pushes its value, `set-<name> ( T -- )` stores it, and a parameter pushes the layer's literal argument. Parameters are compile-time constants, checked against the literal's type (`Rng 42u seeded`).
  - **State lives in the snapshot state block** in memory (it used to be wasm globals, which the host can't read), one 4-byte slot per state variable per layer entry (`Rng 42u seeded` in two layers is two independent generators). State must be a scalar (`i32 u32 f32 bool`). Slots are initialized by a data segment from the literal or parameter, so exported words keep their state across calls. `[ q ] Layer provide` resets that layer's handler state at entry, so each `provide` starts from the seed (Effect.ts-style: a provided layer is built fresh).
  - Every layer entry gets its own copy of each handler word, named `seeded.unit@Headless` in errors.
- **provide.** `[ q ] Layer provide` inlines `q`, and inside it every device the layer covers with a **Kiln** handler is resolved at compile time: `Rng.unit` compiles to a direct `call` of that layer's `seeded.unit`, and the need is removed from the enclosing word (declaring it anyway is K104). Needs the layer doesn't cover propagate as usual, so a missing one is K102. Built-in entries (`arg`, `draw-list`) are not provided this way; those needs stay on the word.
  - **Per-layer copies.** A word is compiled once for the default layer. When it is called in a context where one of its needs is bound to a different Kiln handler instance (inside `provide`, or from an export `with` another layer), a copy of the word is compiled for that choice of handlers. Only the devices in its own needs matter. Inside the default copy, a port whose device has no handler in the default layer compiles to `unreachable`; exports and tests check coverage up front (K102), and `provide` rebinds it, so that code can't run.
- **Exports pick a layer.** `export tick roll-die with Sim`: `with Layer` applies to the name right before it. Without `with`, the first layer is used. Each need of an exported word must be an input device or have an entry in that layer, else K102 at the export. Tests use the first layer, with the same K102 check.
- **Input.** `input Pad { brake:held burst:pressed wind:axis drift:axis }` (cubes now adds `ui-point:point ui-click:pressed`; see UI) generates a device with these ports: `brake? ( -- bool )`, `burst-pressed? ( -- bool )`, `burst-released? ( -- bool )`, `wind ( -- f32 )` and `aim ( -- v2 )`. Each port reads the record straight from memory, so the device needs no handler in the layer, but words still declare `+Pad`. The record sits right after the draw list (byte 20971520 for cubes) and is laid out as:
  - a u32 of held bits, one bit per `held` action in declaration order;
  - a u32 of edge bits, one bit per `pressed`/`released` action in declaration order;
  - one f32 per `axis`, then two per `point`, in declaration order.

  The reference Pad is 16 bytes (321 pages). Cubes now adds the UI pointer, the viewport and the UI region, which makes 323 pages. The host writes the record; Kiln never clears edge bits.
- **Exporting a system.** `export steer`, where `steer` is a system, exports a generated `( World -- World )` word that runs `[ steer ] each`. Its signature is `steer(n, dt)` because the system needs `+Time`. To keep the reference ABI, `tick` does not run steer; the host calls `steer` and then `tick` each tick. The docs' source runs `[ steer ] each` inside `tick` instead.
- **Builtins added for steer:** `fclamp ( x lo hi -- f32 )`, which computes `min(max(x, lo), hi)`, and `v2.scale`/`v3.scale ( V f32 -- V )`.
- **Exports.** `export tick draw steer`. An exported word must be `( World -- World )`. Its wasm signature is `(n: i32, ...arg ports)`. `World` is a zero-size type, and `n` (the entity count) is a global.
- **Systems** run over entities `0..n`. Without a world handler every entity has every component (see "Entity lifecycle" for spawn, despawn and `where`). Inputs are loaded from their columns. Outputs are components, stored back in signature order. `[ sys ] each` is the only way to run a system over the world. A system can also be called as a plain word, for example in tests.
- **Quotations** are allowed only as literal arguments, written directly before `if`, `when`, `unless`, `each` or `catch`, and are inlined. There are no first-class closures. A branch can consume values below it, and these become wasm block parameters.
- **Types.** `i32 f32 bool v2 v3`, components and errors.
  - A component alias (`Pos v3`, `Tint f32`) can be used wherever its underlying type is expected.
  - Arithmetic keeps the type of its first input. Comparisons return `bool`.
  - Constructors are words named after the type and take the flattened fields (`1.0 2.0 3.0 Pos`, `a r 0.0 1.0 0.0 v3 Spin`).
  - `a/b` literals are folded to f32.
- **Fields.** `p.y` means `p .y`. `>>y` is `( T f32 -- T )`. Paths chain (`s.axis.x`).
- **fail/catch.** `fail` stores an error code in a global and branches to the nearest `$failed` block. A word that declares `!E` wraps its body in that block and returns zeroed dummy results when it fails. Callers check the code after each call to a word that can fail. `[ body ] E [ handler ] catch`: the handler gets the same input stack as the body and must leave the same types. Any other error propagates.
- **Tests.** `test name { inputs } [ q ] => { outputs } ;`. Each side compiles to an exported function that returns its stack (only under `kiln test`, so built modules keep the reference ABI). The two stacks must have the same types (K101), and the values are compared exactly. Tests run with a fixed clock: every `arg` port reads `1/60`, or 0 for i32. `n` = 0.
- **Effects** are checked exactly as the guide says: a missing need is K102, an uncaught fail is K103, and a declared need or fail that the body never uses is K104. A port call to a device that has no handler in the layer is also reported as K102.
- **Inferred effects for private words, and effects groups** (`src/infer.ts`). A `private :` word that writes no `+Need`/`!Fail` (and isn't exported, generic or quotation-taking) gets the needs and fails its body uses. `compile()` runs the whole compile to a fixpoint: pass k compiles each such word with the sets pass k-1 recorded for it (none in pass 0) written into its signature, and records what its body used; the sets only grow, so it ends, and the last pass is an ordinary compile with those signatures, so scenes, layers, `provide`, `catch`, per-layer copies and the optimizer see written signatures. A program with no such word compiles once, as before (and writing the inferred sets out by hand gives the same bytes). A K102/K103 at a call of an inferred word gets `via` (the chain of inferred words and the token that brings the effect in), and the caller's first K102 gets `missing` (every need, one fix). `effects G +A +B !E ;` declares a group; `+G` in a signature is a bound: the word is compiled with its written effects plus the members its body used (same fixpoint), so unused members are neither K104 nor visible to callers (no extra export parameters or list resets); none used is K104 on `+G`; an exported word can't use one (K100), since `runtime/meta.ts` reads export signatures from the source. `compile()` returns `inferred` (each inferred or bounded word's effective sets); `kiln check` prints it.
- **Error codes added:** K100 `syntax` (parse errors, misplaced quotations, code after `fail`, duplicate names/arms) and K110 `unknown-word` (unknown words, types, devices, handlers, layers or variants). K108 `non-exhaustive-match` is implemented. Also: K111 `escape-hatch` (a warning; see the escape hatch), K113 `impure-contract` and the runtime K201 `contract-failed` (Contracts and props), K109 `untested-system` and K112 `vacuous-test` (from `kiln mutate` only), and the host-side K203 `snapshot-mismatch`. The table is `CODES` in `src/compile.ts`; `SKILL.md` lists each with its fix.
- Each error is one JSON line: `error`, `word`, `at {line col token}`, `stack` (types at that token, bottom to top), `expected`/`found` or `declared`/`actual` where relevant, and `fix`. Word hash ids (`move#a41c`) are not generated.

## Combinators, quotation values and loops

`src/combinators.ts`. A quotation `[ ... ]` written right before a built-in combinator (`if when unless each each-pair each-event catch provide`, the array words, a query) is that combinator's argument, as before. Any other quotation is a **compile-time value**: `combinator()` in `compile.ts` used to reject it with K100; now it pushes it with the type `quot@line:col` and zero wasm slots, after capturing the scope (the named values) where it was written.

- `dup drop swap :>` work on it unchanged (zero slots: no code). `call dip keep bi tri bi* bi@ v2.bi` pop it and **inline its body at that point** in the function being compiled, with its captured scope. So there are no closures and no heap, and a quotation can only run inside the word that wrote it (or an inline word it was passed to).
- `dip` (`( x q -- ..b x )`) spills x to locals, inlines q, and pushes x back. It doesn't reorder anything, so it fits the shuffle ban: it scopes a value out of the way. `keep bi tri bi* bi@` are dip-shaped. `v2.bi` checks each quotation is exactly `( f32 -- f32 )` and rebuilds the value with the first input's type.
- **Inline words.** A word with an input `q:[ ins -- outs ]` (a quotation type, parsed by `sigParam` in `parse.ts`) gets no wasm function. `checkAll` checks its body once with an abstract quotation of that type (taking `ins`, pushing `outs`, no effects); at each call the body is inlined with the caller's quotation, bound to a copy that knows its declared type, and checked against it when it runs (K101 with "must be [ i32 -- i32 ]"). The quotation's needs and fails land on the caller. Recursion is K100 (it would inline forever); exporting, returning a quotation, systems with quotation inputs and contracts on inline words are rejected.
- **Not resolvable statically:** `if`/`when`/`each`/`catch` keep taking literal quotations (a stored one is K100 with the `[ q call ]` rewrite in `fix`), and two branches that leave different quotations are K101: quotations are compile-time values, so a runtime branch can't pick one.

### Bounded loops

- `n [ q ] times` compiles to one wasm `block`/`loop` with the passthrough values as block params (like a data table's `each-in`); q is compiled once, with the index i32 pushed for it.
- `[ cond ] [ body ] while max N`: `nodes()` in `compile.ts` hands the `while` token to `loopWhile`, which reads `max N` (a literal or a const, 1 to 2^20). Each iteration runs cond, exits on false, then traps if the body already ran N times, else runs the body. **Decision: an exceeded bound is a runtime fault, K207 loop-bound**, not a typed fail: it is a programming error (the loop's exit is wrong), not a game condition a caller should handle, and a fault can't be swallowed by a `catch`. The site (word, line, col, max) goes into the same `kiln.ranges` table as K204's, and the trap sets the exported global `fault.loop`; `fault()` in `src/contracts.ts` reads it. There is no unbounded loop in the language, so tick time stays bounded.


```
component Bullet { life:i32 }        # a record component; component Tag { } is a tag with no columns
device Cmd { spawn-bullet ( Pos Vel Bullet -- )  despawn ( Entity -- ) }
layer Host ... Cmd world ;            # the built-in world handler: this program now has a lifecycle
system age ( e:Entity b:Bullet -- Bullet ) +Cmd   b.life 1 i- :> l  l 0 i<= [ e Cmd.despawn ] when  b l >>life ;
system drag ( v:Vel -- Vel )  where with Ship  v DRAG v2.scale ;
pairs shoot ( r:Entity rp:Pos k:Rock & b:Entity bp:Pos s:Bullet -- Rock & Bullet ) +Cmd  near 16.0 ... ;
: tick ( World -- World ) +Cmd  [ age ] each  [ drag ] each  [ shoot ] each-pair ;
: reset ( World -- World ) +Cmd  drop empty-world  ... Cmd.spawn-ship ;
```

- **Lifecycle mode** starts when a layer gives a device the built-in `world` handler. Programs without one (cubes) get no new memory and no new code; their `each` loop is unchanged.
- **Commands.** Each port of a `world` device has one of two shapes:
  - `( Entity -- )` despawns;
  - `( C1 C2 ... -- )` (distinct components) spawns an entity that has exactly those components, with those values;
  - `( C1 C2 ... -- Entity )` spawns the same way and returns the id the entity will have (see "Spawn ids").

  A call appends a record to a command buffer. Every exported word applies the buffer after its body, in emission order. So systems later in the same tick still see a despawned entity, and spawns appear on the next export call. A despawn of a dead or out-of-range id is ignored, so a double despawn frees the slot once.
- **Slots and reuse.** The export's `n` is the capacity.
  - A spawn reserves its slot when the port is called: it pops the most recently freed slot (a LIFO free list). If the list is empty, it takes slot `count` and bumps `count`. A slot freed by a despawn is on the list once the commands apply, so it is reused from the next export call on.
  - A spawn with no free slot and `count == n` (or `MAX-ENTITIES`) is dropped, and an id-returning port returns `-1`.
  - Systems visit slots `0..count` in ascending order and skip any slot whose mask fails the filter.

  This is deterministic: the same commands always give the same slots.
- **Presence.** Each slot has an i32 mask: bit 0 is alive, and bit k+1 means it has component k, in declaration order. That allows at most 31 components in a lifecycle program (K100 past that). A system runs on an entity when the entity has every component the system reads or writes, has every `where with` component, and has no `where without` component. `e:Entity` as an input pushes the slot id; `3 Entity` makes one, and an Entity reads as an i32.
- **`empty-world ( -- World )`** zeroes the header, the masks and every column over the used slots, immediately, not as a command. `reset` starts with `drop empty-world`, so a reset gives the same slots and hash as a fresh instance.
- **pairs.** `pairs p ( a-ins & b-ins -- a-outs [& b-outs] )`.
  - `[ p ] each-pair` calls it for every (i, j) with i ≠ j: i from the first group, j from the second, both ascending. A symmetric pair system therefore sees each unordered pair twice.
  - Outputs before the `&` go back to i, and the rest go back to j, right after each call, so a later pair reads the new values. Without `&`, all outputs go back to i.
  - `where with X` / `where without X` filter the first group, and `where second with X` / `where second without X` filter the second.
  - `near R` keeps pairs whose `Pos` components are within R (squared distance ≤ R²). Both groups must read `Pos` (K101 otherwise). `near R wrap W H` measures it on a torus (see "Wrap-aware near and the grid").
  - The loop is O(|A|·|B|) over the filtered slots. With `near`, a uniform grid takes over from 256 used slots, visiting the same pairs in the same order.
  - A pairs word can also be called as a plain word with its two groups concatenated, which is how Kiln tests call it. Without a world handler, pairs run over `0..n` with no filters.
- **Errors:**
  - `where` without a world handler is K100, and so are a world port of another shape and `empty-world` without a world handler;
  - a `where` name that isn't a component is K110;
  - `[ pairs ] each`, `[ system ] each-pair` and `near` without `Pos` are K101.

### Memory: the lifecycle region

The region sits right after the last component column, where the draw list used to start; the draw list and the input record move after it. Offsets are returned in `compile(...).memory.life`. A snapshot of `[life.at, draw)` plus the columns is the whole world.

| Offset | Bytes | What |
|---|---|---|
| `at` (`count`) | 4 | slots ever used; systems visit `0..count` |
| `free` | 4 | free-list length |
| `cmds` | 4 | commands queued this tick (0 between export calls) |
| `live` | 4 | live entities |
| `mask` | capacity × 4 | presence mask per slot (`bits` maps component → bit) |
| `freeList` | capacity × 4 | the free stack |
| `commands` | 16384 × `stride` | i32 kind (0 despawn, k = k-th spawn port; a spawn's reserved slot in bits 8..31), then the payload as raw 32-bit words |
| `doom` (after `commands`) | capacity × 4 | only in programs that use `where alive` or `despawning?`: the export serial at which a despawn of that slot was queued. Not state |
| grid scratch | (2^⌈log₂ capacity⌉ + 1 + 2 × capacity) × 4 + 328 | only in programs with a `pairs ... near` that can use the grid: bucket counts, bucket per slot, slots by bucket, the merge cursors. Not state |

Commands past 16,384 in one tick are dropped. **Pending despawns** (opt-in, so other programs keep their bytes and layout): a program that uses `where alive` or `despawning?` gets the `doom` array and one i32 global, the export serial, which every export and test side increments at its start (and `empty-world` too). A `despawn` port call stores the serial at its slot (when the slot is below `count`); a slot is despawning while its mark equals the serial, so marks never need clearing and a snapshot restore can't revive an old one (the array isn't state). `where alive` adds `mark != serial` to the presence test of a system, query or pairs group (and to the fusion key: `src/opt.ts` fuses only loops with the same filter, and a fusable body can't despawn, needing only `arg`/input devices); a `pairs ... where alive` also tests both sides before every pair, since its body may despawn either, in the N^2 loop and the grid alike. Despawn semantics, the apply and `T@` are unchanged. Handler state (`Rng`, counters) lives in the snapshot state block, not in this region. Snapshots save `[at, commands)`: the command buffer is per-tick scratch.

### Spawn ids

```
device Cmd { spawn-ship ( Pos Vel Angle Ship -- Entity )  despawn ( Entity -- ) }
: reset ( World -- World ) +Cmd +Field  drop empty-world  ... Cmd.spawn-ship Field.set-ship ;   # keep the id in a resource
```

- **The id is reserved immediately and deterministically**: the port call takes the slot the command will occupy (the free-list pop or `count`), so the id is final even though the entity appears only when the commands apply at the end of the export. Every spawn reserves this way, with or without the id.
- **Long-lived targets** can use [checked entity references](skill/world.md#checked-entity-references). Capture a spawned slot with `entity-ref` and store the `EntityRef`. `ref-alive?` tests it. `resolve-ref`, `T@` and `T!` raise `NoEntity` after the slot has been reused.
- **Before it applies** (the rest of the same export): the slot's mask is 0, so systems and pairs skip it and `T@`/`T!` on it raise `NoEntity`. A `despawn` of it in the same export is applied after the spawn (commands apply in order), so the entity is never visible and its slot goes back on the free list.
- **A full pool** returns `-1 Entity` (the sentinel) and drops the spawn. `despawn` of -1 is ignored and `T@` raises `NoEntity`, so a stale -1 is harmless; test `e 0 i>=` where it matters. (No `!PoolFull`: a typed error would force every spawn site to handle it.)
- **Tests**: `n` is 0 in a test, so the spawn capacity there is `MAX-ENTITIES`, and the per-test reset starts every test from slot 0.

### Wrap-aware near and the grid

```
pairs crash ( s:Ship sp:Pos & rp:Pos k:Rock -- Ship ) +Score  near 20.0 wrap W H  ... ;   # W H: literals or consts
```

- **`wrap W H`** (one size per `Pos` axis) measures `near` on a torus: per axis `d = |a − b| mod W`, then `min(d, W − d)`. It is only the filter: a body that tests a radius measures the wrapped distance itself (asteroids' `wrap-dist`).
- **The grid** (`src/grid.ts`) runs inside wasm on every `each-pair` call once `count ≥ 256` (the measured break-even): every second-group slot goes into the bucket of its cell (cells 1.01 R wide, hashed into the next power of two ≥ `count` buckets), a counting sort keeps each bucket's slots ascending, and for each first-group slot the buckets of the 3^D neighbouring cells are merged smallest slot first. So it visits **exactly the N² loop's pairs, in the same order**, and hashes don't depend on which path ran (`test/grid.test.ts` compares both, and a JS N², on random 2D, 3D, 1D, wrapped and filtered worlds).
- It is used only when it can't change the result: not when either group writes `Pos` (the grid reads `Pos` once per call), and not for a word with `+World` (`T!` could move an entity). Then, or without `near`, the loop is N².
- `scripts/bench-pairs.ts` (one entity per 16×16 on a wrapped field, `near 8.0`, one tick of `each-pair`, median, Apple Silicon):

| entities | grid | N² | speed-up |
|---|---|---|---|
| 1,000 | 0.58 ms | 1.82 ms | 3× |
| 5,000 | 2.02 ms | 45.2 ms | 22× |
| 20,000 | 8.79 ms | 714 ms | 81× |

### Events and aggregation queries

`event Hit { rock:Entity at:v2 } cap 64` declares a record type and a built-in device (`src/events.ts`). `Hit.emit ( fields -- )` needs `+Hit`; `[ on-hit ] each-event` ( World -- World ) +Hit calls a reader `( h:Hit -- )` once per event in emission order. Events are **double-buffered per frame**: a frame is one call of an export whose word needs `+Hit`, and at its start the pending queue is copied to the read queue and emptied. An event emitted in tick k is read in tick k+1, whatever the order of systems in `tick` (the alternative, readable later in the same tick, makes a reader placed before its emitter silently miss events, lets a reader that emits its own event type loop, and leaves a half-read queue in the state at a tick boundary). Overflow past `cap` (default 256) drops the event and bumps a cumulative `dropped` counter; no `!Full`, so emitters don't all have to catch it. Tests: `emits Hit { Hit 4 1.0 2.0 }`.

Memory (`compile().memory.events`, after the audio list, a global holds the base): per event type a state part `u32 count, u32 dropped, cap × stride` pending records (all state parts contiguous: the snapshot range `layout.events.range`), then per type a scratch read part `u32 count, cap × stride`. Pending records past `count` are zeroed when a frame starts, so equal histories hash equal. The pending queues are in the snapshot (after the lifecycle region, before the columns), the state hash, and migration (matched by event name; kept when the field names, order and logical slot types are unchanged, cut to a smaller cap with the rest counted as dropped). `empty-world` zeroes the region. Programs without `event` get no region, no global, no code and the same layout hash: every example and SKILL.md block compiles to identical bytes.

Queries (`src/query.ts`): `[ s ] count`, `[ s ] sum/min/max`, `[ s ] any/all`, `[ s ] first`, `p [ s ] nearest`. The system `s` selects entities exactly as `[ s ] each` would (components, `where`, presence masks), and its output is the value: none (a filter), one `bool` (a predicate), or one `f32`/`i32` (for sum/min/max). Such a "query system" can't run in `each` (K101). Every query needs `+World`, so contracts can't use one (K113). Slots are visited in ascending order, the system is called for every matched slot (no early exit), `nearest` compares squared distances with a strict `<` (ties: lowest slot) and returns the distance. O(slots ever used) per query.

`examples/asteroids/asteroids.kiln` uses both: `shoot` and `crash` detect, despawn and emit `Hit`/`Crash`; the readers score into the `Score` resource, play sounds and split rocks; the rock cap is `[ live-rock ] count`. Its tests are in the file, `test/asteroids.test.ts` and `test/events.test.ts`.

### The escape hatch: `T@` / `T!`

`T@ ( e:Entity -- T )` and `T! ( v:T e:Entity -- )` read or write component `T` of another entity. Prefer `pairs`, `Cmd` and `where`. What remains is checked:
- The word must declare `+World`. `World` is a built-in device and needs no layer entry; leaving it out is K102.
- At runtime the entity must be below `count` (or `n` without a world handler), alive, and hold `T`. Otherwise the word raises the built-in error `NoEntity`, which you catch or declare as `!NoEntity` (K103 if not).
- Every use is a `K111 escape-hatch` warning, with `severity: "warning"`, in `compile(...).warnings` and in `kiln check` output (`{"ok":true,...,"warnings":N}`). Warnings don't stop the build.

## Resources

```
resource Score { points:i32 deaths:i32 lives:i32 3 }   # optional scalar literals supply initial values
resource Clock f32 0.5                                 # a single value
: scored ( -- ) +Score  Score.points 1 i+ Score.set-points ;
: reset ( World -- World ) +Score +Clock  Score.reset  Clock.reset ;
```

- **Structured values** include vectors, nested records and fixed arrays. `record RayHit { point:v3 fraction:f32 }` and `resource Probe { last:RayHit }` let you read `Probe.last.point.z` and replace the point with `Probe.last p >>point Probe.set-last`. Values are copied. Scalar literals can set defaults, arrays start empty and other values start at zero. See [resources](SKILL.md#resources-resource).
- **Named capacities** work in declarations, signatures and array literals. With `const LANES 4`, `i32[LANES]` is `i32[4]`.
- **One instance per program** lives in the snapshot state block. Hot reload matches fields such as `Score.points` by name. Reordering fields keeps their values. A new field takes its declared value. See [hot reload](#hot-reload) for type changes.
- **Automatic preferences** work in live browser and SDL players. Use `resource Run persist { points:i32 lives:i32 3 health:i32[4] }` or a single value such as `resource Bonus persist i32`. Nested records, vectors and fixed arrays are saved by field and index. Load happens before the first tick and the optional `configure` export. The browser stores JSON at `kiln.<game>.<resource>`. A bare scalar uses the field `value`. Keep a stable game name. See [host tools](skill/host-tools.md) and [native profiles](native/README.md#saved-preferences).
- **Access is a built-in device** named after the resource: `Score.points ( -- i32 )`, `Score.set-points ( i32 -- )`, `Score.reset ( -- )` (a single-value resource has `get`, `set`, `reset`). Each use needs `+Score` in the signature (K102 / K104 like any device); no layer entry is needed, in exports or in tests.
- **Contracts** can read a resource without `+Score` (they can't declare needs); a write in a `requires`/`ensures` is K113.
- **Tests and props** start from the declared values: the per-test reset restores the state block. `empty-world` leaves resources alone, so `reset` calls `R.reset`.
- **Hosts** read them at `compile(...).memory.resources["Score.points"] = { at, type }` (a byte address); a grading scenario checks one with `{ "resource": "Score.points", "op": ">", "value": 0 }`.

## std.math

`fsin fcos ( f32 -- f32 )`, `fatan2 ( y x -- f32 )` and `fmod ( x m -- x )` (sign of x, like C and JS `%`). WebAssembly has no instruction for them and `Math.sin` differs between engines, so each one is built only from f64 add, sub, mul, div, min, max, floor, trunc, nearest and copysign. Those are exactly specified, so the bits are the same on every host.

The argument is widened to f64 and range-reduced:
- sin/cos use Cody-Waite reduction with a 33+53-bit π/2, then quadrant select;
- atan2 reduces by octant and by π/6.

Then a Taylor polynomial (error below 1e-11) runs, and the result is rounded once to f32.

| Word | Max error (100,000 random f32 inputs vs `Math.*` in f64) | Range |
|---|---|---|
| `fsin` `fcos` | 0.49997 ulp (≤ 3e-8 absolute) | accurate for \|x\| ≤ 1e5; past ~1.6e6 the reduction loses bits (still in [-1, 1], still deterministic) |
| `fatan2` | 0.49998 ulp | all finite inputs; ±0 and ±∞ follow C/JS (`atan2(0, -0)` = π, `atan2(∞, ∞)` = π/4) |
| `fmod` | exact (equals JS `%`) | while \|x/m\| < 2^29; past that the quotient isn't exact |

NaN in gives NaN out. WebAssembly leaves NaN bit patterns open, so a NaN can hash differently per host. `ffloor` and `fsqrt` are native instructions.

`v2.add v2.sub ( V V -- V )` keep the first input's type. `v2.len ( V -- f32 )` and `v2.dist ( V V -- f32 )` are f32 `sqrt`. All four also come as `v3.*`.

## Modules and the std library

`use "lib/collide.kiln"` (relative to the importing file) and `use std.math` (`kiln/std/math.kiln`). `src/modules.ts` links at the program level, before type checking: each module is parsed once (tokens carry its `file`), and its items are spliced into each item list at the position of its first `use`, depth first. So a program is the same as the single file you'd get by pasting each module where it is first used, minus three things:

- **Pruning.** Imported words, types, components, devices, errors, consts, layers, handlers, resources and events that nothing in the entry file (or in anything kept) names are dropped, by a fixpoint over the names in each item. An unused import adds no bytes; `test/modules.test.ts` checks `use std.math` leaves a program's wasm unchanged. Unused imported code is also not type-checked: check modules on their own (the hook does).
- **Tests, props and exports** come from the entry file only. `kiln test game.kiln --all` (`src/tests.ts`) also runs each imported non-std module's tests and props, each module compiled as its own entry exactly as `kiln test <module>` does (its tests are written against its own first layer and its own imports), named `<path from the entry's directory, without .kiln>:<test>`; a module that fails to compile is one failed result with its `errors`. Without `--all`, a `hint` line lists the imported modules that have tests. For a project command: `collectTests(entry, { includeModules })` gives the suites (`{ module, file, compiled }`), `runAll(entry, { includeModules, seed, runs })` the results; `runTests(compiled)` now lives in `src/tests.ts` (`src/cli.ts` re-exports it).
- **Layers**: the entry file's come first, so its first layer stays the default.

Plain imports share one namespace. Give a module an alias with `use std.math as Math` or `use "lib/stats.kiln" as Stats` to use qualified names such as `Math.lerp`, `Stats.Player` and `+Stats.Run`. Duplicate visible names give K122 name-clash (`first`, `second`) before pruning. `private` (words, records, enums with their variants, consts) is enforced on tokens: a token in another file that names it (also as `x:T`, `T.port`, `T@`) is K123. A `use` back into the current chain is K121 with the `cycle`; a missing target K120. Errors carry `file` when the token is from an imported file; `compile()` returns `files` (absolute paths of every import) for watchers. K111 warnings from inside `std/` are not reported.

Tools: everything that called `compile(src, { dir })` follows imports with no change. `program(src, dir)` gives the linked `Program` to the tools that read columns and inputs from it (`reload.describe`, the MCP server, grade, the debugger). `imports(file)` lists a file's import closure: the grader copies it into its temp dir at the same relative paths (std comes from the checkout), the dev server watches each file, the MCP load cache keys on every file's mtime, and the edit hook rechecks the `examples/**` files whose closure contains the edited file. `kiln mutate` mutates the entry file only (mutants are edits of its source).

The std library is plain Kiln with its own test blocks (`bun run src/cli.ts test std/grid.kiln`); `skill/modules-std.md` lists every word. `std.random` is the `xorshift32` + `seeded` handler that walk, asteroids and scenes used to copy: walk and asteroids now import it and compile to byte-identical wasm (sha256 checked against the inlined source in `test/modules.test.ts`); scenes' own `Rng` had no `reseed` port, so its wasm gains that one function, and the test checks its snapshot layout hash and 3,600 ticks of state hashes are unchanged. `std.grid`'s A* keeps its walls and search state in `resource PathGrid { cells:i32[256] walls:bool[256] }`, so grids have at most 256 cells; one packed i32 per cell (g, parent, state) keeps the open-list scan to one `each-in` over one array; both arrays are indexed and written in place (one load or store, a loop over memory for the scan). It needs no entities or `+World`, so its test blocks run A*, and `test/modules.test.ts` also checks it against a TypeScript reference with the same tie-breaking over 40 random mazes. `examples/grid/chase.kiln` uses std.grid, std.tween and std.math. `std.text` (formatting, padding, comparing), `std.sort` (stable sorts, binary search, min/max by key), `std.array` (reverse, fill, dedupe, queue, ring, small map), `std.geom` (reflect/project, segment, circle, box and polygon tests) and `std.noise` (seeded value noise), plus rounding and floor division in std.math, `shuffle` in std.random and Bresenham line of sight in std.grid, are checked by their own test blocks and by TypeScript references in `test/text.test.ts`, `test/std-arrays.test.ts` (JS's stable sort, a JS `Map`'s order) and `test/std-geom.test.ts`; `examples/text/hud.kiln` shows them in a HUD.

Not supported: qualified names or aliases (`use std.math as m`), selective imports, re-exports, a module search path, imported `export`s, packages outside `std/`, and `use` of a directory. Two files can't have private items with the same name.

## UI

The engine draws the UI itself, as Godot does: `ui` words build a box tree inside wasm every tick, layout and hit tests run inside wasm, and `draw` writes rect and glyph records that the page draws on the GPU after the cubes. The browser never lays out or measures anything.

```
font body "fonts/InstrumentSans.ttf" 14
theme Hud
  panel         bg 0x101214d9  radius 6  pad 12  gap 6
  label         fg 0x9aa1a8ff  font body
  button        bg 0x2a47c9ff  fg 0xffffffff  radius 4  pad 6 14
  button:hover  bg 0x3a57d9ff
;
input Pad { ...  ui-point:point  ui-click:pressed }
ui hud ( -- bool ) +Ui
  [ [ "Cubes" label  entity-count number ] hbox
    "Burst" button ] panel
  top-left 16.0 place ;
: tick ( World -- World ) +Time +Ui  hud [ [ burst ] each ] when ... ;
```

- **Words.** `[ … ] vbox`, `[ … ] hbox`, `[ … ] panel` (a vbox in the panel style), `[ … ] margin` (a vbox whose theme `pad` is the margin), `[ … ] center` (children keep their size, centred both ways), `n [ … ] grid` (n columns). `label ( Text -- )`, `number ( i32 -- )`, `button ( Text -- bool )`, `button-if ( Text bool -- bool )` (false: disabled), `bar ( f32 -- )` (progress, clamped to 0..1), the size flags `fill` and `expand` (on the box just built), `place ( Anchor f32 -- )`. Anchors: `top-left top top-right left center right bottom-left bottom bottom-right`. All of these need `+Ui`. Also `entity-count ( -- i32 )`, which is `n`, and `ui-frame ( -- i32 ) +Ui`, which counts UI frames (one per tick in the demo, shown as "Tick").
- **Containers inline their quotation** between an open and a close call, so it can leave values on the stack (a button's `bool`). Children of a vbox fill its width, and children of an hbox fill its height, as in Godot's default size flags. `expand` adds an equal share of the parent's leftover main-axis space (Godot's expand-fill); `fill` makes a root take the viewport less its `place` margin, and a child of `center` stretch across. A grid's cells are uniform: as wide as its widest child and as tall as its tallest, stretched evenly over the grid's size (Godot sizes each column; that is a ponytail cut, see below).
- **String literals** have type `Text` (pointer and length) and are stored once each in a string table in a data segment. Since runtime text (below) they are allowed in any word; a program without UI keeps them in `src/text.ts`'s region instead.
- **Theme.** One theme per module. Selectors: every kind (`panel vbox hbox grid margin center label number button bar`), the button states `:hover :focus :pressed :disabled`, and type variations: `heading is label font big` declares a style and a word `heading` that builds a label in it (a button variation also gets `name-if`; a variation can't share a word's name, K100). Properties: `bg fg` (0xRRGGBBAA), `border width color`, `radius`, `pad y [x]`, `gap`, `font`, `size w h` (minimum size; a bar's default is 120 8). States take `bg fg border`. `number` starts as a copy of `label`, a variation as a copy of its base. Anything else is an error. Each style is 320 bytes in memory: layout values, then 16 paint blocks (bg, fg, border width, border color), one per combination of the state bits hover 1, focus 2, pressed 4, disabled 8, merged at compile time (disabled over pressed over focus over hover). A box's state bits pick its block when it is drawn.
- **Fonts.** `bun run fonts` bakes ASCII 32–126 from the .ttf into a single-channel signed-distance atlas (32 px em, 4 px spread) and metrics: advance, quad and atlas rectangle per glyph. The compiler reads `fonts/X.sdf.json` for `font name "fonts/X.ttf" size`, looking first next to the source (`compile(src, { dir })`), then in the working directory, then in the kiln package. The metrics become a data segment, so text is measured inside wasm by summing advances. All fonts in a module must share one file; sizes can differ, because the distance field scales. Bytes outside 32–126 draw as `?`.
- **One frame per tick.** An exported word that needs `+Ui` (here `tick`) starts a UI frame before its body and lays it out after: measure bottom-up (text width, padding, gaps), then arrange top-down (roots by anchor and margin in the viewport, children at their parent's cursor). The boxes are then copied to a table for the next tick.
- **Clicks.** `button` looks up its box from the previous tick by id and tests the pointer against that rectangle. The id is a hash of the parent's id and the child's position, so it doesn't change while the layout shifts. It returns true on the tick the `ui-click` edge bit is set, so a click needs two ticks. Hover uses the same test and sets the hover state bit. `button` needs input actions named `ui-point:point` and `ui-click:pressed`, or `ui-accept:pressed`, or both (K110 otherwise).
- **Focus and navigation.** The focus is a box id in the UI state, next to the frame counter: `focus` (0 = none), the focused box's centre, and the last fired button and frame (for `:pressed`, shown 8 frames). It is snapshotted, hashed and kept by hot reload. At the start of a UI frame, `ui-up/down/left/right` (pressed edges) move it among last tick's focusable boxes (the `prev` table carries a flags word per box). The first press focuses the first button. After that, a press picks the nearest box whose centre lies in that direction, scored by distance along it plus twice the gap across it. Ties go to tree order. There is no wrap, and a diagonal press moves vertically. `ui-accept` fires the focused button on that tick. At the end of the frame, if the focused id was not built, the focus moves to the focusable box nearest its last centre. A disabled button (`button-if` false) is not focusable. Clicks don't move the focus.
- **Checks.** `kiln check f.kiln --ui` runs the program headless at sample viewports (1280×720, 800×600, 360×640, or `--viewports`) for `--ticks` ticks with no input, then reads the tree: K205 `ui-overflow` when a box's text or a child box is bigger than the box (`fill` on a small screen), K206 `ui-offscreen` when a box leaves the viewport. Only the outermost offender is reported. It is a host pass, `checkUi` in `src/cli.ts`, not a runtime trap: an overflowing menu is a layout bug, not a broken instance, and a debug-build trap would end the run that found it.
- **Reading the tree.** `runtime/ui-a11y.ts` `readUi(buffer, compile().memory.ui)` returns the boxes (kind, style, text, bar value, rect, hover/focus/pressed/disabled). The box record offsets come from the layout's `box` map, so readers never copy constants. `kiln_ui` (MCP) uses it.
- **Accessibility mirror.** `createUiA11y({ root, activate })` from the same file keeps hidden DOM elements under `root`: `button`, `h2` (label variations named `heading*`/`title*`), `role=progressbar` (labelled by the nearest label above or left of it), and text. The focus is mirrored through `aria-activedescendant` on `root`. Call `update(memory.buffer, layout)` after each tick. It rebuilds only when a structure hash (ids, roles, labels, disabled) changes, and patches bar values and numbers in place. Activating a mirrored button calls `activate(node)`, and the host feeds that into its next input record (`ui-accept` if `node.focused`, else a click at `node.center`). It never calls the sim. `test/ui-a11y.test.ts` covers the pure part.
- **Drawing.** An exported word that needs a `draw-list` device (here `draw`) appends the UI runs after its body.

### Memory after the input record

The cube draw list fills its whole region at 262,144 cubes, so the UI runs sit in their own fixed region rather than right after the last cube record. Offsets are returned in `compile(...).memory.ui` (and printed by `kiln build`). For cubes:

| Offset | Bytes | What |
|---|---|---|
| 20971520 (`input`) | 24 | Pad: held bits, edge bits (burst = bit 0, ui-click = bit 1), wind, drift, ui-point x y |
| 20971544 (`viewport`) | 8 | f32 width, height in CSS px, written by the host every tick (so the record is 32 bytes) |
| 20971552 (`frame`) | 24 | UI frame counter, then `focus` (focused id), its centre x y, the last fired id and its frame |
| `prev` | 16 + 256 × 20 | last tick's boxes: count, then id, x, y, w, h in tree order (the hit-test table; an agent can read it too) |
| `prevFlags` | 256 × 4 | flags per `prev` box (4 = focusable): the candidates for focus moves |
| `boxes` | 256 × 96 | this tick's box tree (kind, style, parent, id, text, value, sizes, cursor, anchor, state bits, flags); offsets in `memory.ui.box` |
| `styleAt` | styles × 320 | style table (kinds, then variations; names in `memory.ui.styles`), glyph metrics (95 × 36), number formatting scratch |
| `draw` | 16 | header: rect count, glyph count, rect offset, glyph offset |
| `rects` | 256 × 32 | rect: x, y, w, h, fill 0xRRGGBBAA, radius, border width, border color |
| `glyphs` | 4096 × 36 | glyph: x, y, w, h, u0, v0, u1, v1, color |
| | | string table |

Memory is 323 pages, 2 more than the reference. `frame` through `prevFlags` (the `state` range, 6,192 bytes) are what a replay must restore with the columns. Rects are written in tree order, so parents come before children. All rects are drawn before all glyphs.

### The renderer

`runtime/kinds/ui.ts` draws the UI after the game's records in the same render pass, with its own pipelines: orthographic in CSS px, no depth test, premultiplied alpha, one instanced 4-vertex strip per run. Rounded rects are a signed distance in the fragment shader, with one device pixel of antialiasing. Glyphs sample the atlas (embedded as base64 by `scripts/embed.ts`), and their edges are antialiased with `fwidth`. WebGPU and WebGL2 read the same records straight from wasm memory. Pointer moves and left clicks on the canvas go into `ui-point`/`ui-click`.

`docs/kiln-ui.html` (`bun run ui`, through `scripts/embed.ts`, embeds the runtime bundle, `examples/ui/menu.kiln` and the atlas) is a menu-driven scene: title → settings (a grid of bars and buttons) → play. It runs on a `Kiln.Session` and the shell loop like the other pages. Keys, a gamepad (d-pad or stick, A, B; no auto-repeat) and the mouse all write the same input record through `Kiln.makeInput`, and the a11y mirror (`Kiln.createUiA11y`, from `runtime/ui-a11y.ts`) is on. It draws the `ui` record kind plus the orb as a `lines` disc, so it is the smallest page to copy.

### UI: not supported yet

- Kerning (the advances are summed without it), shaping, non-ASCII text
- `image`, `clip`; per-column grid widths (cells are uniform); `expand` inside `grid` or `center`; `fill` on non-root children outside `center` (they already fill across)
- `Ui.free?`, text input, a `focus` word to set focus from code (the first move focuses the first button), focus on anything but buttons, focus wrapping
- The pixel ratio in the input record (layout is in CSS px; the renderer handles the ratio)
- Overlapping roots: every rect is drawn before every glyph, so a later panel can't cover an earlier panel's text
- Box, rect and glyph limits are fixed (256, 256, 4096); boxes past the limit are dropped
- `ui` words in Kiln `test` blocks (there is no `viewport`/`Pad` scripting yet; `test/ui.test.ts` drives the module from TypeScript)

## Snapshots, capacity and scenes

### Capacity

`const MAX-ENTITIES 4096` (or `compile(src, { maxEntities })`, or `--max-entities N`, which wins over the const) sets the entries per column, from 1 to 262144. The default stays 262144, so `cubes.kiln`'s ABI is unchanged. Memory per instance:

| Program | Capacity | Pages | Bytes |
|---|---|---|---|
| cubes | 262144 (default) | 323 | 21,168,128 |
| cubes | 4096 | 8 | 524,288 (columns 196,608, draw list 131,072, UI tables ~190 KB) |
| scenes | 16 (`const MAX-ENTITIES 16`) | 3 | 196,608 (almost all UI tables) |

### Snapshot ABI

No new exports: the module carries a `kiln.snapshot` custom section (JSON) that says where its state is, and `src/host.ts` copies those ranges. State is:

1. **The state block**, 4-byte slots placed after everything else (a global holds its address): `n` (the entity count the last export call received; every export stores it at the end), then `scene` and `scene.next` if the program has scenes, then every Kiln handler state variable (`seeded@Headless.s`).
2. **UI**: the frame counter, the focus and last tick's boxes, `[ui.frame, ui.boxes)` (6,192 bytes), so a restored click hits the same button and a restored focus is on the same one.
   Then the lifecycle region `layout.life` and the pending events `layout.events.range`, when the program has them.
3. **Columns**, entries `0..n` of each, in declaration order.

Not state: the input record, viewport, draw list, this tick's box tree, and the per-call globals (error code, draw cursor, `arg` ports, UI cursors).

```ts
import { load, snapshot, restore, hash, save } from "./src/host";
const sim = await load("examples/scenes/scenes.kiln");   // or .wasm bytes / a .wasm path; { maxEntities } for .kiln
sim.exports.tick(1);
const s = snapshot(sim);        // Uint8Array: 16-byte header + payload
restore(sim, s);                // also takes a save string
hash(sim);                      // FNV-1a over the payload's u32 words
const text = save(sim);         // "kiln-save:" + base64(snapshot): a portable save file
```

A format 1 header contains four little-endian words. They hold magic `KSNP`, the format, the layout hash and the payload size. Restore and migration check the header, size, entity and event counts, and bounded values such as lengths and enum tags before accepting a snapshot. A mismatch raises `K203 snapshot-mismatch`. Restoring a smaller `n` zeroes entries that are no longer live.

The layout hash covers column and state slot names and types, enum tag order, scene order, event schemas and UI table size. Entity pools include their capacity and the full component order, including markers. Box3D worlds require matching memory bindings. A plain column layout can still cross capacities if `n` fits.

**Upgrading an existing game.** Older raw snapshots and manual slots may lack enough type information to identify a compatible build. Keep their original build and a copy of the data. A different layout hash requires an explicit migration with the original metadata or loading in the original build. Never patch the hash. Automatic [browser preferences](skill/host-tools.md) and [native profiles](native/README.md#saved-preferences) use field names independently of the snapshot hash.

Sizes: cubes at 2,000 cubes is 101,172 bytes (16 header + 4 state + 5,152 UI + 12 × 2,000 × 4 columns), at any capacity. The scenes example is 5,172 bytes.

- **n comes from the host.** `n` is a parameter of every export, so a snapshot taken before the first export call has `n = 0` and holds no entities. A host that spawns entities by writing columns (cubes) must call an export with `n` (e.g. `draw(n)`) before snapshotting.
- After `restore`, call `tick` before `draw`: `draw` lays out this tick's box tree, which is not state.

The rollback test in `test/snap.test.ts` is GGRS's `SyncTestSession`: every tick it saves, steps, then restores the snapshot from k = 1..8 ticks ago, re-simulates the same inputs and compares each tick's hash. It runs on cubes (random Pad input, half the pointer moves and clicks aimed at the Burst button), on `examples/lang/rng.kiln` (a Kiln `Rng` handler) and on the scenes example (900 ticks through all three scenes). Leaving the UI boxes or the Rng seed out of the snapshot makes it fail.

### Scenes

```
scene Title     tick title ;
scene Play      tick play  draw play-draw ;
scene GameOver  tick ended ;
```

Each scene names a `( World -- World )` tick word and, optionally, a draw word. UI is not named separately: a scene's tick word calls its `ui` words, as cubes' `tick` calls `hud`, so each scene builds its own UI and `draw` draws whatever UI the last tick built. The declarations desugar before checking:

- `enum Scene { Title | Play | GameOver }`: scene names are values (`Play`), and `match` works on them. The first scene is the start.
- `device Scene { go ( Scene -- )  current ( -- Scene ) }`. Words that use it declare `+Scene`. It needs no layer entry, like `Ui`.
- `: tick ( World -- World ) +<the tick words' needs> +Scene  Scene.current { Title [ title ] ... } match  scene/apply ;` and the same `draw` over the draw words (a scene without one gets an empty arm). Declaring scenes and also defining `tick` or `draw` is K100. `export tick draw` exports them as usual, so the needs, layers and the UI frame work unchanged.
- `Scene.go` stores the next scene. It becomes current at the end of `tick` (`scene/apply`), so the rest of the tick still runs in the old scene, and a Kiln test can check that (`[ GameOver Scene.go Scene.current ] => { Title }`). Both live in the state block, so the scene is part of every snapshot and hash.
- There are no enter/exit hooks: the word that calls `Scene.go` sets up the next scene (`title` runs `[ new-game ] each` when Start is pressed).

## Mutation testing (`kiln mutate`)

`kiln mutate file.kiln` breaks the program one small change at a time, re-runs its `test` blocks on each mutant and reports every change no test noticed. Mutants are text edits at token positions found by walking the parsed AST, so each one goes through the real parser and checker. A mutant the checker rejects is counted as **rejected**, not as killed: that is the type system doing the work.

| Operator | What it does |
|---|---|
| `arith` | `f+`↔`f-`, `f*`↔`f/`, `i+`↔`i-`, `fmin`↔`fmax` |
| `compare-negate`, `compare-boundary` | `<`→`>=` and `<`→`<=` (and the same for `>`, `<=`, `>=`), for `f` and `i` |
| `literal` | `0`→`1`, `x`→`-x`, `x`→`x+1`, keeping the spelling (`2.5`, `7`, `42u`, hex); `a/b` only negates. Covers `const` values too (not `MAX-ENTITIES`) |
| `bool` | `true`↔`false` |
| `if-swap` | `[ a ] [ b ] if` → `[ b ] [ a ] if` |
| `when-empty` | `[ ... ] when` (or `unless`) → `[ ] when` |
| `swap` | inserts `swap` before an order-sensitive binary op (`f- f/ f< i- imod shl ...`) or a call to a word with two or more inputs; the checker rejects it when the two types differ |
| `drop-call` | deletes a call whose inputs and outputs have the same types (`fabs`, `fneg`, `not`, `( Vel -- Vel )` words) |
| `drop-system` | deletes a `[ sys ] each` (from `tick` or any other word) |
| `variant` | replaces an enum constructor (scene names included) with each other variant of its enum |

Output, one JSON object per line: each survivor (`survived` = operator, `word`, `at {line col}`, `original`, `mutant`, `hint` naming the test that would catch it), then the K109/K112 diagnostics, then a summary: `generated rejected killed survived`, `score` = killed / (killed + survived), `scoreWithTypes` = (killed + rejected) / generated, `testKills` (mutants each test kills) and `skipped`. The order is source order, so the output is deterministic; `--max N` stops after the first N mutants. Each mutant is compiled in-process with a capacity of 1 (tests run with n = 0, so results don't change, and each instance is small) and costs about 3 ms: cubes takes 0.2 s, asteroids 0.5 s. The unmutated program must compile and pass its tests first.

- **K109 untested-system** (guide rule K007) is evidence, not coverage: a system counts as tested only if some test **kills at least one mutant inside its body**. Calling the system in a test is not enough. Mutants in words it calls count for those words, not for the system. A system with no applicable operator (`draw-cube`, which only passes values to `Screen.cube`) is reported too, with a fix that says so.
- **K112 vacuous-test** (new): a test whose expectation can't fail on its own: an empty `=> { }`, or an expectation that calls the word under test (`{ 2.0 } [ dbl ] => { 2.0 dbl }`). A K112 test gets no K109 credit even if a mutant happens to make it fail.
- **The `_` wildcard is designed out.** The guide's `=> { _ }` is not implemented and stays K110 unknown-word. If it is added, an all-`_` expectation is K112 by the same check (`vacuousTest`), and it could never kill a mutant anyway.
- `ui` words are skipped (listed in `skipped`): Kiln tests can't run them yet. Mutants inside `World` words (`tick`) are generated, but their hint says only the host-side TypeScript tests can catch them, since a test block can't build a `World`.

Cubes before and after the tests added for it (`bounce-floor-at-zero` ... `drift-bounces`; the parity tests are unchanged and bit-identical): 65 mutants, 2 rejected, **19 killed / 44 survived (0.302) → 48 / 15 (0.762)**, and K109 went from `fall drift draw-cube burst steer` to `draw-cube`. The 15 left can't be killed from a test block today: `brake`, `BRAKE` and the `burst` call in `steer` need a scripted Pad, and the `tick` mutants need a `World`. With the contracts added since, cubes has 81 mutants: 2 rejected, 58 killed, 21 survived (0.734), and K109 lists `draw-cube` and the contract-only `cube-ok`.

## Hot reload

Change a `.kiln` file while the game runs: the new code is compiled and swapped in, and the state comes across. All state is in the snapshot (see above), so a reload is snapshot, migrate, instantiate the new module, restore.

```ts
import { open, reload } from "./src/reload";
const s = await open(source, { dir });       // s.sim is a host.ts Sim
const r = await reload(s, newSource);        // { ok: true, report } or { ok: false, errors }; on errors s is untouched
```

`bun run dev` does the same in the browser. It serves `docs/kiln-cubes.html` with a dev client injected ahead of the page's script, so the page fetches its wasm from the server (opened as a file, or served by anything else, it runs its embedded build as before). It watches the `.kiln` files in the source's directory, and pushes each build, or the compile errors, over Server-Sent Events. The page migrates in JS with the same `src/migrate.ts` (bundled by `Bun.build`) and swaps the instance at the top of the next animation frame, keeping the renderer, input and page controls. A toast shows the report (`hot reload: kept 12 columns, +1 added`), and compile errors show as an overlay while the old build keeps running. The page change is three hooks (`window.kilnDev?.ready`, `attach`, `frame`), all inert without the dev server. Agents get the same thing as the MCP tool `kiln_reload` (`mcp/README.md`).

The compiler records the schema in `kiln.snapshot`. The reload helper `describe` adds the UI signature. [Migration](src/migrate.ts) follows these rules.

- **Columns** match by name. A new column is zero for every live entity. A removed column is dropped. If a column's type changed (`f32` ↔ `i32`/`u32`/`bool`, or an enum's variants changed), every live value is converted. If all convert exactly the column is kept (`converted`, `lossless: true`); otherwise it is zeroed and reported (`lossless: false`, the first offending entity, and a warning). Enum tags map by variant name, so adding or reordering variants is lossless; removing a variant that an entity holds is not.
- **State slots** match by name. A new slot starts from the new build's initial value. An inexact numeric conversion uses that initial value with a warning. Enum resources follow the stored variant by name. If the variant disappeared, reload returns K203 and keeps the old session.
- **Entity pools** remap every presence bit by component name. Capacity changes preserve entity IDs and free-list order. A shrink that would remove a live entity is refused. **Box3D** state follows a compatible reload byte for byte. Changing its column bindings requires a fresh simulation.
- **Scene**: `scene` and `scene.next` map by scene name, so declaring a new scene before the current one keeps you in it. If the current scene no longer exists, the game falls back to the first scene, with a warning.
- **UI**: the frame counter is kept. Last tick's boxes are kept only if the `ui` words, fonts and themes are unchanged; otherwise they are dropped (`ui: "dropped"`), and a click recovers after one tick.
- **n** is kept, cut to the new capacity if it no longer fits (warning).
- The report is JSON: `kept`, `added`, `removed` (column names), `converted`, `warnings`, `slots {kept added removed}`, `scene {from to}`, `ui`, `n`, and `identical` (no layout change). Reloading identical source gives an identical hash, and the hash stream from there on matches a run that never reloaded (`test/reload.test.ts`).

Not supported:

- Enum payload columns (`Ship.i0`, `Ship.f0`) are matched by name only: if variants change their fields, the payload slots keep their raw values.
- A renamed column or slot is a removal plus an addition (no rename hints). A component that changes shape (`v2` to `v3`) keeps the `.x`/`.y` columns and adds `.z`.
- No default values: new columns are zero. Changing an existing handler's initial value (`Rng 7u seeded` to `Rng 9u seeded`) keeps the running state, as it should for a reload.
- The page: changing `MAX-ENTITIES` or adding/removing the UI needs a page reload (the overlay says so); the page's JS (spawn, input record, state hash, renderer's draw-record layout) is written for cubes, so a reload must keep cubes' exports, Pad record and 32-byte draw record. The font atlas is the embedded one. While paused, the HUD disappears after a swap until the next tick (this tick's box tree is not state), and the "Sim module" byte count is not refreshed.
- MCP `kiln_snapshot` ids are dropped on reload (they hold snapshots in the old layout).

## Contracts and props

```
: within ( x:f32 lo:f32 hi:f32 -- bool )  x lo f>=  x hi f<  and ;
: wrap ( x:f32 max:f32 -- f32 )
  requires [ swap drop 0.0 f> ]     # quotation: sees the inputs on the stack (and the named inputs by name)
  ensures  [ 0.0 W within ]         # quotation: sees the outputs on the stack (and the named inputs by name)
  x max f>=  [ x max f- ]  [ x ]  if ;
prop wrap-stays-in-range
  given x:f32 range 0.0 400.0   max:f32 range 200.0 400.0
  { x max } [ wrap ]  runs 1000 ;          # no =>: the contracts are the check
prop double  given x:i32 range -1000 1000  { x } [ double ] => { x 2 i* } ;
```

- **Predicates.** A quotation must be `( stack -- bool )`: for `requires` the stack is the inputs, for `ensures` the outputs; named inputs are also in scope in both. A named predicate takes the inputs (`requires`), or the outputs or the inputs then the outputs (`ensures`, chosen by its input count). Several clauses are allowed, checked in order. Contracts go on `:` words and systems (not `ui` words or handler words).
- **Pure (K113 impure-contract).** A predicate may not use a device or fail, directly or through a word. Debug and release builds must compute the same state; `test/contracts.test.ts` runs cubes 600 ticks under random input in both and compares the state hash every tick, and the 12 columns at the end.
- **Build modes.** `compile(src, { contracts })`, `--contracts on|off`. The default is on for `kiln test` (`tests: true`) and off for `build`/`check` (release). Either way each clause becomes a predicate word (`wrap/requires/0`) that is type-checked, so a release build rejects the same programs; in release nothing calls it. In debug, `wrap` becomes a wrapper: check each `requires`, call `wrap/body`, check each `ensures`, return the outputs. A body that fails (`!E`) skips the `ensures`.
- **Runtime errors (debug).** A false predicate stores a fault record in four exported mutable i32 globals and traps (`unreachable`); the host catches the `WebAssembly.RuntimeError` and reads them. `fault.code` is 201, `fault.contract` indexes the table in the `kiln.contracts` custom section (`[{word, clause, pred}]`), `fault.entity` is the entity index inside `[ sys ] each` (-1 outside), and `fault.tick` counts calls of the exported `tick` (1 = first; 0 in tests). `contracts.ts` has `contractTable(module)`, `clearFault(exports)` and `fault(exports, table)`, which returns `{ error: "K201 contract-failed", word, clause, contract, entity, tick }`. The trap stops the export mid-loop: entities before the failing one are stored, the rest are not, so treat the instance as broken (or `restore` a snapshot). The tick counter is a global, not state: it is not in snapshots. Release builds have none of these exports.
- **Props.** `prop name given gens { inputs } [ q ] [ => { outputs } ] [ runs N ] ;` (default 100 runs). Each side compiles to `prop:<name>` / `prop-expect:<name>`, exported under `kiln test`, taking the generated values' slots. A run fails on a K201, any other trap, or (with `=>`) different values. Built with contracts off, a prop without `=>` is reported as `skip`. A failing `requires` of the word under test is reported like any other K201: it means the generator's range is wrong.
- **Generators** come from the type: `f32 i32 u32` uniform in `range lo hi` (default -1000..1000, u32 the full range), `bool`, records and component types field by field (`range` applies to every numeric leaf), enums a uniform variant and then its payload. `where` filters are a K100 on purpose (rejection sampling hides how few inputs get through): constrain with `range` or the type's structure.
- **Seeds and shrinking.** Case i of seed S uses mulberry32 seeded with `S + i*0x9e3779b9`, so `--seed <case> --runs 1` replays one case and seeds S and S+1 share no cases; without `--seed` the seed is random and printed. A failure is shrunk greedily (take the first simpler candidate that still fails, repeat; at most 5000 evaluations): numbers toward 0 (or the range end nearest it) by halving the distance, integers before fractions; `false` before `true`; earlier variants before later ones; then each field. Output:

```
{"prop":"wrap-stays-in-range","status":"fail","runs":26,"seed":42,"case":1936384827,"error":"K201 contract-failed","word":"wrap","clause":"ensures","contract":"[ 0.0 W within ]","entity":null,"tick":0,"shrunk":{"x":320,"max":321},"original":{"x":323.0067138671875,"max":358.8655090332031},"shrinks":7,"replay":"kiln test wrap.kiln --prop wrap-stays-in-range --seed 1936384827 --runs 1"}
```

- **Why not `@anomaly/tear`.** Its PBT engine (choice-tape shrinking, tokens, coverage) is good, but here the inputs are a fixed list of scalars, bools, records and enums and the oracle is one wasm call, which ~150 lines cover. Tear would be Kiln's first runtime dependency for the compiler, it was published the day before this was written (0.4.0), it pulls a prebuilt native CLI per platform through optionalDependencies, has no f32 generator, and keeps its own failure database and token format, where Kiln wants `kiln test --prop --seed`.
- **Cubes.** `examples/cubes.kiln` has `ensures` on `fall` (above the floor) and `drift` (inside the walls), two props over them, and `system cube-ok ( p:Pos v:Vel s:Spin -- )` with three `requires` (8 finite columns, floor, walls) and an empty body, run by the new export `invariants ( World -- World )` (`invariants(n)`). That adds one export; `test/kiln.test.ts` and `test/snap.test.ts` assert the new list. In release, `invariants` is an empty loop. `runner/worker.ts` no longer has a TypeScript `check()`: it loads a debug build (by default it compiles `examples/cubes.kiln` with contracts on; `--wasm` takes a debug `.wasm` or a `.kiln`), runs `steer`/`tick` every tick and `invariants` every `--every` ticks, and turns a trap into `cube <i>: <word> <clause> <pred> failed (K201) at Pos ... Vel ...`. A system `ensures` now catches a broken floor on the tick it happens. The MCP `kiln_swarm` passes a debug build.

## The optimizer (`src/opt.ts`)

After every word is compiled, `optimize()` rewrites the module's wasm (no Binaryen; `compile(src, { opt: false })` skips it). It only moves code, so state hashes, draw/audio/fx/event lists, test results and fault records are the same as an unoptimized build: `scripts/state-hashes.ts <baseline-kiln-dir>` builds every example, std module, eval reference, `test/arrays/` fixture and SKILL.md block with both compilers and compares the whole linear memory after every tick (release and contracts-on builds, seeded random input), plus tests, props and `--trace` output.

- **Inlining.** System, pairs, query and event-reader bodies called from their loop (up to 4000 instructions), words of at most 40 instructions and words with one call site are inlined, callees first. Recursive words keep their calls (and frame size). Fault site ids, `ERR`, payload globals and `trace.*` hooks are ordinary code inside the body, so K201/K204/K207/K208, NoEntity and `kiln run --trace` report the same word and line; trace builds inline too and print the same frames. Functions nothing reaches any more become `unreachable`.
- **Unchanged stores.** A loop stores a system's result slot only if the body can change it: a slot that is, on every path, the param loaded from the same column of the same entity, in a body with no store below the column end, bulk memory op or call out, is not stored back (`p y >>y` stores only `Pos.y`).
- **Fusion.** Back-to-back `[ a ] each [ b ] each ...` become one loop when every system in the run (1) is pure: transitively no store, `global.set`, `unreachable`, integer division, bulk memory op, `memory.grow` or imported/indirect call, (2) has no `!Error`, (3) needs only `arg`-handled devices (in every layer) and input devices, and (4) has the same presence filter (components plus `where`; always true without a world handler). The fused body tests the filter once, loads each column some system reads before any wrote it, runs the systems in order with column values in locals, and stores each changed column once. Per entity this equals the separate passes: no body can see another entity (`+World`, queries, `T@` are out by (3)), nothing it calls writes memory, traps or calls out, and presence can't change inside an export (Cmd commands apply after it). Draw-list, audio, fx, events, Cmd, resource and Kiln-handler systems are never pure, so record order and the command buffer are untouched. Contracts (debug builds) make a body impure, so debug builds fuse less. A pure loop on its own is rebuilt the same way, which drops loads of params the body never reads (`spin` doesn't load `Spin.axis`): loading 11 columns at a 1 MB stride per entity cost more than the fusion saved.
- **Hoisting.** In a loop fusion rebuilt (one pure loop or a fused run), after inlining: every load from a constant address at or past the column end (`i32.const C; load offset=K`: the input record, resources, UI state), every `global.get` the loop doesn't set (arg ports such as `Time.dt`) and every non-trapping pure expression over those, constants and locals the loop never sets (the axis' NaN test and clamp, `PUSH Time.dt f*`, a held/pressed bit test) is computed once before the loop into a local; equal code shares one. Allowed only when every store in the loop is one of fusion's column stores (address < column end) and nothing in it calls out, calls an impure word, grows memory or runs a bulk op, so nothing can change what was read; the address is checked against the module's memory, so a hoisted load can't trap even when the loop runs no times. Integer division, remainder and `trunc` never move. `cubes.kiln`'s `steer` at 100k (Node): 0.21 → 0.11 ms; the whole steer + tick 0.51 → 0.40 ms (`cubes-split`, which runs steer inside tick's one fused pass, is 0.30). `scripts/wasm-dump.ts prog.kiln export` prints an export's optimized code.
- **Cost.** About +0.4 ms compile time on average over the 101 programs above (asteroids: 5.6 → 7.7 ms), wasm ~10-20% larger. `scripts/bench-sim.ts` times cubes at 1k/10k/100k against the same logic on typed arrays.

## Performance

Where the time goes and the tools that measure it (all headless; `nice` them on a shared machine):

- **Sim.** `scripts/bench-sim.ts` (Bun) and `bench/threejs/sim.ts` (Node and Bun) time cubes at 1k-100k; `scripts/wasm-dump.ts` shows what the optimizer made of an export. A system that reads input or an arg port per entity pays for it only once per loop now (Hoisting, under The optimizer): `cubes.kiln` at 100k on Node 0.51 → 0.40 ms (`steer` alone 0.21 → 0.11). The rest of the gap to `cubes-split` (0.30) is structural: cubes runs `steer` as its own export, a second pass over `Vel`.
- **Physics snapshots.** Half the size and 2-4× faster since Box3D keeps its dead memory zero (Snapshots with Box3D): 5k bodies 29.8 → 14.9 MB, snapshot 8.4 → 3.5 ms, restore 3.0 → 1.0 ms.
- **Startup.** `scripts/bench-startup.ts [--http]` opens every game page in fresh headless Chromium contexts and reports DOMContentLoaded and the end of the first `requestAnimationFrame` callback, from navigation start (median of 5-7). Two fixes:
  - The pages' Google Fonts stylesheet was render-blocking: a pending stylesheet holds back every script after it, so nothing of Kiln ran until the font CSS came back (80-150 ms, and longer offline). It now loads with `media="print" onload="this.media='all'"` (and a `<noscript>` copy); the page text swaps fonts when they arrive. Parsing the inline base64 was never the cost: the runtime bundle executes in ~5 ms, and Box3D's 860 KB of base64 is one string literal.
  - `Kiln.b64` decodes with `Uint8Array.fromBase64` where it exists (atob and a plain loop elsewhere): `Uint8Array.from(atob(s), f)` took ~30 ms for Box3D. The assets page starts compiling its module before it decodes assets and builds the renderer.

  First frame, file:// (http in brackets), before → after, median of 7: cubes 157 → 59 (149 → 63), asteroids 152 → 56 (135 → 63), physics 199 → 76 (193 → 83), physics2 205 → 83 (208 → 86), walk 160 → 76 (156 → 77), assets 237 → 83 (240 → 78), tiles 139 → 54 (123 → 53), audio 126 → 34 (129 → 34), ui 127 → 41 (128 → 52) ms; DOMContentLoaded 99-174 → 11-47 ms. What is left is the module compile, GL context creation on SwiftShader and the wait for the first frame. Serving the wasm and Box3D as separate files for `WebAssembly.compileStreaming` was not done: over http the pages start no faster than from disk, and the decode it would save is now under a millisecond. `kiln project package` pages never had the font stylesheet; they get the faster decode.

## Runtime

`runtime/` is the one host every page and tool runs a game through. The browser-safe modules are bundled by `scripts/embed.ts` (Bun.build, IIFE) into each page as `window.Kiln`; the Node tools import them directly.

| Module | API |
|---|---|
| `load.ts` | `load(bytes \| Module, { box3d? })` → `Sim` { instance, exports, memory, layout (kiln.snapshot), physics?, f32 u32 i32 u8 }: links Box3D over shared memory for extern `Physics` ports; `layoutOf`, `b64`, `toB64` |
| `meta.ts` | `meta(parse(src), compile(src))` → `Meta`: columns and kinds, the input record layout (each action's bit or offset), export arg ports, scenes, draw/input/UI/lifecycle addresses, bytes of input per tick. Pages embed it as JSON |
| `session.ts` | `Session.open(bytes, meta, { entities, seed, dt, args, init, per_tick, viewport }, { box3d })`; `step(rec, edges, late)` writes a whole record (keyed by action name) and runs the per-tick exports; `attachAudio({ sounds, ...createAudio options })` plays the program's audio list after every tick (`late`: how long ago a catch-up tick was due); `write`, `run`, `call(export)`, `setN`, `cap`; `hash`, `columnsHash`, `snapshot`, `restore(bytes \| save)`, `save`; `startRecording` / `stopRecording` / `replay`, `record()` and `stepBytes` for raw records (unchecked). `replay` compares the recording's `input` (`session.inputLayout`: each action's kind and place) and record sizes first, and raises K203 before the first tick if they differ; `column`, `nonFinite`; `rebind` for hot reload. `resolve` (sticky held/axis/point) and `randomInput` |
| `debugger.ts` | `Debugger` (input log, snapshot ring, rewind, diff, watch, bisect, history) and `fromBytes` |
| `hash.ts` | `hash` (the snapshot's), `columnsHash`, `lifeHash` (resources, then the lifecycle and columns), `bytesHash`, `hex`: the FNV-1a hashes the pages and tools show |
| `input.ts` | `makeInput(bind, { edges, point, click })`: keyboard codes, `pad:<button>`, on-screen codes, axes (keys, else gamepad stick, else a touch axis); edges latch until `take()`, `clearEdges` after a frame's first tick, `releaseAll` on blur. `bindKeys`, `bindHold` (`[data-hold]` buttons), `bindPointer` (pointer → UI point/click), `bindStick` (the mobile virtual stick) |
| `render.ts` | `pick(backend, canvasId, passes, { clear, dpr, onMsg, onLost })` → a renderer: WebGPU (4x MSAA, depth) else WebGL2; `submit(frame)` hands every pass the same frame (`sim`, `n`, `camera`, ... plus dpr and size). `kinds` is the record-kind registry; `mat`, `viewProj`, `boxMesh` |
| `kinds/*.ts` | record kinds: `cubes` (the 32-byte cube record, optional static ground), `ui` (rects and SDF glyphs), `lines` (asteroids' clip-space triangles), `shapes` (walk's boxes, spheres, cylinders, cones with fog), `mesh`, `sprite` and `skinned` (asset records, interpolated by the frame's `alpha`; see Assets and Skeletal animation), `particles` (fx-list bursts; see Particles and effects). A new kind is a module that sets `kinds.<name> = opts => ({ gpu(ctx), gl(ctx) })` and is imported by `index.ts` |
| `records.ts`, `assets.ts`, `audio.ts` | the draw list's tagged records (`scene()`: records per tag and the blended game camera), asset loading (`loadAssets`, `parseKmesh`), the audio host (`createAudio`, `readAudio`); see Assets and Audio |
| `shell.ts` | the page shell: `loop` (fixed 60 Hz or a `STEP` function, at most 4 ticks a frame, a fresh clock after a hidden tab; `step(first, late)`, `frame(now, { alpha, ... })`), `stats`, `dpr` (adaptive cap), `mobile` (touch class, play mode, full screen, `?play`/installed), `desktop` (`window.kilnShell`), `dev` (`window.kilnDev`), `verdict`, `twice`, `hexWords`, `highlight` |
| `canvas2d.ts` | `Canvas2D(canvas, raster)`: a Canvas2D interpreter for a program's `Canvas` draw-list device (rects, ovals, lines, arcs, gradients, images, tinted tiles, sprite stacks, glyphs, depth-sorted groups); `Canvas.size` fixes the art resolution. `load(handle, path, base64, b64)` per asset; `render(game, alpha, entry)` returns the frame's `Canvas.button` records. Shapes and stacks come from a separate Kiln raster module; `Raster(module, pages)` is its host side, over the module's `buffers` (no call per element), with one saved slot table per stack. `Sprites` caches composed stacks. Kiln.game's `renderer: "canvas"` wires Canvas2D, Raster and `platform.ts` together |
| `controls.ts`, `gamepads.ts` | `Controls(canvas, root, host, action, unlock, layout)`: keys, mouse, two touch thumbs, gamepads and Steam Deck quirks for a game that routes input in Kiln through its `bindings`, `pointer`, `navigate` and `steer` exports (`Keymap.*` ports, `Focus.*` args); `poll()`, `take(pad)`, `frame()`, `sync(buttons)`, `clear()`, `disconnect(pad)`. `DeckPads` merges several Gamepad API slots (Steam's virtual pads) into one sample |
| `bind.ts` | `bind(sim, meta)`: the program's memory as typed values (draw records, input, resources, columns, exports, events, assets, audio and fx lists); see Host bindings |
| `game.ts` | `game(opts)`: the standard game runtime around a Session; see Kiln.game |
| `index.ts` | the bundle entry: sets `window.Kiln` (`Kiln.records`, `Kiln.loadAssets`, `Kiln.createAudio`, `Kiln.readAudio`, `Kiln.bind`, `Kiln.game`, `Kiln.Canvas2D`, `Kiln.Controls` included) |

A page keeps only its game: cubes its spawn and the parity check against the hand-built reference, asteroids its vector glyphs and touch layout, physics its spawn, Keep adding and random burst, walk its mouse look, draw-list filter and bug replays, the debugger its UI.

### Host bindings: `Kiln.bind` and `kiln bindings`

Host code never decodes an offset. `Kiln.bind(sim, meta)` (`runtime/bind.ts`) reads the layout once and returns typed accessors; `kiln bindings game.kiln -o game.bindings.ts` (`src/bindings.ts`) generates the TypeScript types of that same object for one program, plus `META`, `LAYOUT_HASH` and `assets` as constants. The generated `bind(sim)` refuses a module from another build of the program with K203 and then returns the runtime's object, so the build-step variant and the no-build variant are the same code.

```ts
import { bind, type Draw } from "./game.bindings";      // or, in a page: const k = Kiln.bind(session.sim, LAYOUT)
const k = bind(session.sim);
k.exports.draw({ "View.width": 640 });                  // n and the arg ports (else k.args, else 1/60 or 1)
k.draw.each({                                           // the records in submission order, one handler per port
  "Canvas.rect"(pos, size, color) { ctx.fillStyle = css(color); ctx.fillRect(pos.x, pos.y, size.x, size.y); },
  "Canvas.text"(text, at) { ctx.fillText(text, at.x, at.y); },
} satisfies Partial<Draw>, { alpha });                  // interpolated fields blended by alpha
k.input.write({ left: true, aim: [3, 4] });             // the input record by action name (held, pressed, axis, point)
k.resources["Run.wave"]; k.resources["Run.wave"] = 2;   // one-slot fields read and write; wider ones read decoded
k.columns["Pos.x"][i];                                  // a Float32Array or Int32Array over the column
k.events.Cue();  k.audio();  k.fx();  k.assets.survivor;
```

Values: `f32`/`i32`/`Entity` numbers, `u32`/`Asset` unsigned, `bool` booleans, `Str` strings (the program's string table, now in the Meta as `strings`), `v2`/`v3` `{ x, y[, z] }`, records objects by field name, a field-less enum its variant name, an enum with payloads `{ tag, ...fields }`, `T[N]` an array of its length, `T[]` (a data table) its handle. A port's handler parameters take the signature's names (`rect ( pos:v2 size:v2 color:u32 -- )`), else the type's (`Pos` → `pos`, `f32` → `f32_2`). The Meta now also carries `types` (record, enum and component shapes), the parameter names on `records`, and the event queues. `draw.list()` returns `{ port, args }` records instead of calling handlers. A list with one draw-list port is untagged and has no `draw_end`: pass `{ count }`. `exports` default an i32 arg port to 1, not the session's seed: use `Session.call` for `reset`.

Tests: `test/bindings.test.ts` (decoded values against raw memory and `records.gameCamera` on tiles and the meadow, enum payloads, Str, input bytes equal to `Session.write`, the generated file type-checks with `tsc --noEmit` and a wrongly typed handler, an unknown action and an unknown resource fail it, K203 on another build).

### Kiln.game

`Kiln.game(opts)` (`runtime/game.ts`) is the standard runtime around a Session, for pages that would otherwise wire it by hand:

```js
const g = await Kiln.game({ canvas: "gl", wasm: KILN_WASM, meta: LAYOUT, files: KILN_FILES,
  session: { init: "reset", per_tick: ["tick"] },
  kinds: { tiles: { ports: ["Screen.layer", "Screen.tile"], camera: "Camera.view" } } });
g.save("slot"); g.load("slot"); g.saves(); g.restart(); g.useRenderer("webgl2"); g.mute(); g.fullscreen();
g.bind.resources["Score.bricks"]; g.session.hash(); (await g.open()).replay({ input: g.session.inputLayout, ticks });
```

It loads the assets, opens the session (and Box3D), builds the renderer with the named record kinds (each gets `layout`, `records`, `assets`, `atlas` and `max` filled in; `particles` is added for an fx-list program and `ui` for a program with a UI and an `atlas`), binds keys, the gamepad, `[data-hold]` touch buttons and the pointer from the program's input actions (`defaultKeys`: arrows/WASD/d-pad for left right up down, Space for jump, Enter and `a11y:accept` for ui-accept, a `touch:<name>` code for every action; `keys` overrides), attaches audio and unlocks it on the first gesture, mirrors the UI to ARIA, runs `shell.loop` (fixed 60 Hz, the frame watchdog, input released and audio muted on a hidden tab), fills the stats panel, calls the draw export every frame and submits the frame with the tagged records (`scene`) and the camera. `renderer: "2d"` makes `g.ctx2d` a Canvas 2D context cleared and scaled to CSS px every frame instead; `on` (an object or `g => object`) gets the decoded records of the ports a game draws itself, typed by its bindings' `Draw`. Saves go to `localStorage["kiln:<name>:<slot>"]` as `{ v: 1, layout, tick, at, data }`; a save from another layout is refused with K203 before anything is restored. Hooks: `paused()`, `interpolate()`, `frame(f, g)` before submit, `after(now, t, refreshed, g)`, `onRenderer(name)`, `onMsg(text)`.

The tiles page runs on it: its script went from 89 lines to 52 with the same controls, and its pinned hashes (headless 0xe343549c, the replay, the WebGPU check) are unchanged. `test/game.test.ts` drives it headless: default keys move the hero, a save restores the exact hash and tick, a tampered layout is refused with K203.

Not covered: IndexedDB (saves are localStorage only, a few MB), more than one wasm module (a separate raster module and its custom imports stay page code), automatic record kinds (a game names its kinds and ports), multiplayer input.

### Projects: `kiln project` and `kiln new`

```sh
kiln project build   [dir | game.kiln] [--out dir]    # <out>/<name>.wasm, <name>.meta.json, the bindings if kiln.json names a file
kiln project test    [dir | game.kiln] [--seed S]     # every test, prop and contract (debug build)
kiln project package [dir | game.kiln] [--out dir]    # <out>/<name>.html: one file, opens from disk
kiln build <project> --target linux|macos|windows|web [--out dir]
kiln new <name> --2d                                   # kiln.json and game.kiln, portable software renderer
kiln new <name> --3d                                   # 3D launcher game with Box3D, sounds and a replay scenario
kiln new <name>                                        # kiln.json, game.kiln (a square on a 2D canvas, two tests), host.ts
```

A project is a folder with `kiln.json`, or by convention a folder with `game.kiln` or a single `.kiln` file, or a `.kiln` file. `kiln.json` (every key optional): `name`, `main`, `title`, `session`, `renderer`, `kinds`, `camera`, `clear`, `keys`, `audio` (audio host options), `host` (a module whose default export is the custom draw hooks, or `g => hooks`), `raster` (with `renderer: "canvas"`: the Kiln raster module, compiled and embedded too; every `.gif` asset must decode), `page` (a page template: the runtime, game and boot script replace `<!--KILN-->`; the canvas is `canvas#gl`), `bindings` (where build writes them), `out` (default `build`). The package holds the runtime bundle, the wasm, the Meta, every asset (a `.glb` baked to `.kmesh`), the font atlas for a UI, Box3D for a physics program, the host hooks bundled, and a default shell on `Kiln.game`: a full-window canvas, FPS and ticks, a full-screen button, touch buttons for the actions on touch screens. Output is JSON lines; compile errors carry their K-codes and exit 1, failing tests exit 1. `project test` asks `runTests` for the imported modules' tests (`includeModules`); with a compiler that does not have that option it runs the main file's. `examples/tiles/kiln.json` is the example project.

`test/project.test.ts`: build and test tiles, a broken project fails with a K-code, a failing test exits 1, `kiln new` passes its tests and writes its bindings, and tiles, the scaffold (2D hooks drawing the square) and the UI menu (its ARIA mirror) are packaged and open from disk headless with zero errors.

## Debugger

`runtime/debugger.ts` is the debugger core, built on `runtime/session.ts` (`debug/session.ts` adds `open()` for .kiln files, through `src/host.ts`, so physics games open too). A `Debugger` holds:
- one instance and its metadata: column names and kinds, the input layout, export parameters and scene names, from `compile()` plus `parse()`;
- the input log, which keeps the resolved record of every tick;
- a ring of snapshots, one every `every` ticks (default 10). The newest `capacity` (default 256) are kept, and tick 0 is always kept.

Any recorded tick is reachable exactly. `rewind(t)` restores the nearest snapshot at or before `t`, then re-simulates from the log. Kiln is deterministic, so the hashes match the original run's.

The other operations:
- `step(k, inputs?)`: without inputs it replays the log, and past the end it records with the sticky input. With inputs it branches the timeline.
- `state(query)`: columns, the state slots, the scene name, and the input record that produced this tick.
- `diff(a, b)`: changed slots, plus changed entities and columns with before/after values.
- `watch(expr)`: runs forward until a per-entity condition such as `Pos.y < 0`, `!finite(Vel.x)`, `nonfinite` or `scene == GameOver` becomes true.
- `bisect(expr)`: finds the first tick where the condition holds, by binary search with rewind.
- `history(entity, columns, from, to)`: one entity's values over a range of ticks.

```ts
import { open } from "./debug/session";
const d = await open("examples/scenes/scenes.kiln", { entities: 1 });
d.step(1, [{ start: true }]);
d.step(299, [{ steer: 1 }]);   // steer stays held: axis values are sticky
d.bisect("Game.score >= 1");   // { first: 122, probes: 10, … }; the cursor is now at 122
d.diff(121, 122);              // slots: seeded@Game.s [7, 1892583]; Rock.x [0, -3.996475], Rock.y [0.000001505017, 10], Game.score [0, 1]
```

Agents reach it through the `kiln_debug_*` MCP tools (`mcp/README.md`). People can use `docs/kiln-debugger.html`, which `bun run debugger` builds. It is plain JS with the core bundled in, and cubes and scenes compiled in. The page has:
- a timeline scrubber;
- back, step and play buttons (play replays the recording, then records random or panel input);
- a 2D plot of positions (click it to select an entity);
- an entity table with selectable columns;
- a value-history sparkline (click it to seek);
- watch, bisect ("first tick where…") and diff boxes.

## Audio

`asset name "path"` declares a `u32` handle (0, 1, 2 ... in declaration order; kind from the extension). A device with the built-in `audio-list` handler writes 32-byte records to an audio list in memory, emptied at the start of every export that needs the device; the layout is `memory.audio` in the compile output and the format is documented at the top of `src/audio.ts`. The list and its tick counter are not in the snapshot or the hash: `test/audio.test.ts` runs the demo with a Kiln handler that drops every sound and gets the same hash every tick. `runtime/audio.ts` is the host: call `tick(time)` after every sim tick, `unlock()` on the first gesture. Headless runs never create an `AudioContext`; Kiln tests check sounds with `emits Audio { play bounce _ _ _ 0.5 1.0 }`.

## Unsupported (skipped on purpose)

- Strings outside `ui` words, field reads on enums (use `match`), enum/record values as handler state
- `on-tick` in handlers, `extern handler`, layer extension (`layer Replay Headless ...`), `with Layer` on tests, `export layer ...`
## Particles and effects

A device with the built-in `fx-list` handler (`src/fx.ts`) writes 64-byte burst records (`burst ( Pos Vel Burst -- )`) to a list emptied at the start of every export that needs it, like the audio list: `memory.fx`, outside the snapshot and the hash. The page feeds each tick's bursts to `Kiln.particles.pool()` (born at `session.tick`) and `runtime/kinds/particles.ts` draws them: every particle comes from a hash of (seed, index) and the burst's age, computed in the vertex shader, so there is no particle state on the CPU or GPU, a replay draws the same sparks, and 32 particles cost 64 bytes of upload a frame. `test/fx.test.ts` checks the records decode, and that asteroids and cubes hash the same with their `Fx.burst` calls replaced by `drop drop drop`; `test/pages.test.ts` checks the pixels change with the Particles toggle and the live run still replays identically.

Lights (`runtime/lights.ts`): a draw-list port `light ( Pos u32 f32 -- )` is a point light; `Kiln.lights.of` picks the 8 nearest the camera and the Frame uniform (`records.ts`, now 180 floats) carries them with a hemisphere ambient and the sun's strength. `mesh` and `skinned` shade with `shade(base, n, w)` (Lambert per pixel), `sprite` with `lit(base, w)`; with no lights or ambient set the result is the old 0.38 + 0.62 Lambert. A port shaped `spot ( Pos v3 u32 f32 f32 -- )` (position, direction, colour, range, cone half-angle in degrees) is a spot light: `Kiln.lights.of` tells the two by shape and keeps the 4 nearest spots, passed as `frame.spots` (the uniform grows by a `spec` vec4 and 12 vec4s: 144 light floats). `frame.specular = { strength, shininess }` adds a Blinn-Phong term for the sun and every light in `shade()` (off when unset: the same pixels as before). The assets page: a lantern on the lead fox (`assets.kiln` system `lantern`, a Lantern toggle) and a Specular toggle; its state hash is unchanged by the new draw record.

Shadows (`runtime/shadow.ts`): with `frame.shadows`, `render.ts` runs a depth-only pass into one shared 2048² map (depth32float on WebGPU, DEPTH_COMPONENT32F with compare mode on WebGL2) before the main pass, calling each pass's `shadow` hook. A caster draws with its own vertex shader and a copy of its uniform whose view-projection is the light's orthographic one, so no caster shader is duplicated; receivers (`mesh`, `skinned` through `shade()`, and `cubes`) sample it once with a comparison sampler and linear filtering (2 × 2 PCF) and scale the sun term. Measured headless (60-frame mean, assets page): WebGL2 16.7 ms off, 29-32 ms on; WebGPU 16.7 ms both (vsync-bound). WebGL2 casters draw with a depth-only program (their vertex shader and `shadow.ts` `DEPTH_FS`; WebGPU's caster pipelines already had no fragment stage): the assets page's shadow pass went from about 41 ms to about 7 ms headless (submit timed to completion, median, shadows on minus off: 56-69 ms against 15-19 before, 24-26 against 17-19 after), with the same pixels.

Post-processing (`runtime/post.ts`): with `frame.post`, WebGPU resolves the 4× MSAA scene into an offscreen texture of the canvas format and WebGL2 draws into a multisampled framebuffer blitted to a texture; then a bright pass and two blur passes at half resolution and one composite (bloom, exposure, ACES, vignette) onto the canvas. Measured headless (assets page, 60-frame mean): WebGL2 16.7 ms off, 17-18 ms on; WebGPU 16.7 ms both. `runtime/mips.ts` gives image and mesh textures full mip chains; `runtime/cull.ts` culls `mesh`, `sprite`, `skinned`, `cubes`, `bodies` and `shapes` records by bounding sphere against the camera (plus the shadow box when shadows are on); `cubes`, `bodies` and `shapes` copy the kept records into a reused buffer (`compact`, which first probes a list over 4096 records at every 64th and uploads it untouched when all are in view). Measured headless (median culled per frame): assets 220 of 333 drawable records in the game camera with shadows off, 18 with shadows on (the shadow box keeps casters), 11 in its default view; walk 511 of 721 shapes; physics2 9 of 127 bodies; cubes 0 of 2,000 and physics 0 of 1,000 (their orbit cameras frame every cube).

## Extern handlers and physics

`extern handler box3d for Physics` (guide section 8) says the device's ports are implemented outside Kiln. A layer picks it like any handler (`Physics box3d`). In wasm:

- Each port is a **function import**: module = device name, field = port name, type = the port's slots (`Physics.box` is `(f32 x7) -> i32`). A port call is a plain `call`. Imports take the first function indices, so `src/extern.ts` reserves them right after parsing, before anything else adds a function; `compile.ts` has two hooks (that reservation, and one branch in the layer loop).
- A program with an extern handler **imports its memory** (`env.memory`, minimum = its pages, no maximum) instead of defining it, so the extern module can share it. Without extern handlers the module is byte-for-byte what it was (cubes and asteroids are unchanged).
- **Kiln tests** run with `stubImports`: a fresh memory, and ports that trap with `{"error":"K210 extern-in-test", ...}`. Test the words around the ports in Kiln; test the ports from TypeScript with the extern linked.
- `extern handler` takes no parameters yet (K100).

### Physics: Box3D

```
device Physics {
  box     ( Pos v3 f32 -- i32 )   # dynamic box: position, half extents, density -> body id (1, 2, ...)
  ground  ( f32 -- )              # static 400 x 400 m slab with its top at y; idempotent
  impulse ( i32 v3 -- )           # linear impulse at the centre, wakes the body
  step    ( -- )                  # b3World_Step(1/60, 4)
  sync    ( i32 -- )              # entities 0..n: Pos and Rot <- their body's pose
}
extern handler box3d for Physics
```

Box3D (pinned commit, SIMD build) plus `../physics/box3d/kiln.c` is built by `../physics/box3d/build-kiln.sh` into `../physics/box3d/box3d-kiln.wasm` (584 KB, committed; `kiln_mv.c` is compiled separately, see below). Its exports are named after the ports. `load()` in `src/host.ts` links it automatically when a module has imports (`src/physics.ts`, `linkPhysics`):

- **Linking: one shared memory (option a).** The host makes one fixed 160 MB `WebAssembly.Memory` and passes it to both modules as `env.memory`, then passes Box3D's exports as the Kiln module's `Physics` imports. Calls go wasm to wasm. Kiln's layout starts at 0; Box3D is built with `-sIMPORTED_MEMORY -sGLOBAL_BASE=16MB`, no memory growth, so its data, 1 MB stack and heap all live from 16 MB up (checked: after 600 steps of 5k cubes, nothing below 16 MB is written). Linking fails with `K211 extern-link` if the Kiln layout reaches 16 MB (cubes-physics uses 0.74 MB at `MAX-ENTITIES 8192`), if an import has no export, or if the module imports anything but `Physics` and `env.memory`.
- **Sync: no copy, no JS.** `kiln_bind(Pos, Rot, Body, max)` tells Box3D the column addresses once, at link time (the program must declare `component Pos v3`, `component Rot { angle:f32 axis:v3 }` and `component Body i32`, else K211). `Physics.sync n` is then one C loop over entities `0..n` writing `b3Body_GetTransform` into those columns. Measured at 1,000 cubes in Bun: **0.015 ms** median sync (0.025 p95), Box3D step 0.89 ms median (1.1 ms while settling, 1.3 ms p95). In Chromium the sync is 0.021 ms.
- **Rotation:** the shim converts the quaternion to the angle + unit axis the cube renderer uses (`angle = 2 atan2(|v|, w)`, `axis = v/|v|`, +y at rest), so the draw record is the cube demo's 32 bytes and the shader only gained a per-draw scale.
- **Bodies and entities:** `Body` is 0 until `make-body` runs on the tick after the host spawns a cube (writes `Pos`/`Tint` and raises `n`). cubes-physics never removes bodies; the playground does (below).

### Snapshots with Box3D

Box3D's whole world is the byte range `[kiln_base, kiln_heap_top())` of the shared memory: its C statics, its malloc heap and the allocator's own state (`sbrk`'s pointer is a C static). The only mutable wasm global that matters is the stack pointer, and it is back at its start between export calls; `physicsState` checks it and throws `K212 extern-snapshot` otherwise. Memory never grows, so no memory size needs restoring. So for a physics program `snapshot()` appends that range after the Kiln payload, less Box3D's 1 MB stack (`[kiln_stack_end, sp)`, which sits between its statics and its heap and is dead between calls), encoded as a bitmap of its 256-byte blocks and the blocks that aren't all zero (`encodeWorld`; `kiln_nonzero`, a C loop in Box3D's own wasm, finds them at ~30 GB/s); `restore()` copies the stored blocks back and zeroes the rest; `hash()` and `physicsState` cover the same bytes, unencoded. Snapshots from before (1 KB pages, or the raw range with the stack) still restore.

**Box3D keeps its dead memory zero** (`physics/box3d/kiln.c`), so the nonzero blocks are the live state: a Box3D allocator hook (`b3SetAllocator`) zeroes every block before freeing it (`explicit_bzero`: a plain `memset` before `free` is a dead store clang removes), kiln.c's own temporary buffers likewise, and after each step `zero_scratch` clears the part of the world's stack allocator the step used (its high-water mark, reset per step; growth happens on the same steps to the same size) and of each task arena. Allocation calls are unchanged (`aligned_alloc`, as Box3D makes them without a hook), so the heap layout is the same and so is the simulation: every columns hash (all poses) is unchanged. The world hash *values* move (0x6efa28f7 → 0x2d5bb66a for the playground check, 0x8ffb4916 → 0xb03e25db for the cubes page) because freed memory now holds zeros instead of stale data; its definition (the raw bytes of the range) is the same, and a restored world is byte-identical to the original, so rollback still compares raw bytes. Dropping dead bytes from the snapshot without zeroing them in the live world does not work: stale bytes flow into live allocations (struct padding, partly written blocks), so a restored world would differ from the original byte-wise even though it simulates the same. The cost is a memset of what is freed and of the scratch a step used, within noise (5k cubes: 11 ms/tick collapsing either way; 1k settled 0.017 → 0.019 ms). Measured in Bun (snapshot / restore time, median of 9):

| World | Whole range | 1 KB pages (before) | 256-byte blocks, dead memory zero (now) |
|---|---|---|---|
| cubes-physics, 1,000 cubes, tick 300 | 7.53 MB | 5.05 MB, 2.5 ms / 0.50 ms | 2.74 MB (-46%), 0.63 ms / 0.24 ms |
| cubes-physics, 5,000 cubes, tick 300 | 35.6 MB | 29.8 MB, 8.4 ms / 3.0 ms | 14.9 MB (-50%), 3.5 ms / 0.98 ms |
| cubes-physics, 5,000 cubes, tick 900 | | 30.2 MB, 14 ms / 4.0 ms | 16.9 MB (-44%), 3.6 ms / 0.87 ms |
| playground, tick 240 | 3.50 MB | 0.86 MB, 1.75 ms / 0.15 ms | 0.63 MB (-27%), 0.34 ms / 0.14 ms |

What is left is live: Box3D's arrays and pools at ~3 KB a body (contacts, manifolds, the broad-phase trees). Still dead but stored: array capacity past `count` and freed block-allocator elements, a few percent (tried: listing those tails as dead cut 5k from 15.4 to 14.9 MB, not worth reading Box3D's internals for). `test/physics.test.ts` rolls back 120 ticks of bursts and wind and re-simulates bit for bit, in the same instance and in a fresh module pair; `test/physics2.test.ts` restores this format, the 1 KB paged one and the raw one into a world 200 ticks further on. Programs whose imports can't be linked fail at `load()` (K211), so no snapshot ever silently leaves extern state out. Not done: incremental snapshots, so per-tick GGRS-style rollback at 5k cubes still copies ~15 MB a tick.

### The page

`docs/kiln-physics.html` (from `bun run physics`) embeds both modules as base64; the shared runtime links them with `src/physics.ts`, so the page and Bun run the same linker. It has the cube page's renderer choice, stats, input record, HUD (Kiln's `hud`, with a Burst button), record and replay (the replay restores Kiln's columns and Box3D's world into fresh modules), "Add cubes" up to 5,000, and a determinism check: two fresh module pairs, 1,000 cubes, 600 ticks of the same seeded input, comparing the column hash and a hash of Box3D's world. Headless via Playwright 1.55.1 the check gave the same hashes in Chromium 140, Firefox 141 and WebKit 26 (columns `fe006f29`, world `d169cda8` then; now columns `faae6d12`, world `901dff0b`, the same in Chromium, Firefox and WebKit: the new ports grew Box3D's data segment and the stack left the world, but every pose is unchanged). Record and replay also matched in all three. Playwright's headless Firefox ran Box3D about 10x slower (14 ms a tick at 1,000 cubes, against 1.2-1.5 ms in Chromium and WebKit), with identical hashes.

The MCP server and the debugger load physics games through the same linker (`kiln_load` / `kiln_debug_open` on `cubes-physics.kiln`; snapshots carry Box3D's world). See "Physics beyond boxes" below for the playground's ports.

### Physics beyond boxes: shapes, removal, queries, joints, a character, contacts, kinematics, hulls and meshes

`examples/physics/playground.kiln` and `docs/kiln-physics2.html` (`bun run physics2`) use the rest of `kiln.c`'s ports (`skill/physics.md` lists them all with signatures):

- **Shapes.** `sphere`, `capsule` (along y) and `fixed-box` (static, rotated) next to `box`. The page draws them with the `bodies` record kind: `( Pos angle axis hue shape size )`, 48 bytes; one box mesh and one sphere mesh that the vertex shader turns into a capsule, a record of the other kind collapsed to a point; a record with a negative shape ends the list.
- **Extended state.** Everything new lives in one struct on Box3D's heap, made at link time (`kiln_ext`) only for a program with a lifecycle or any port beyond the basic five, so cubes-physics' world holds exactly what it did. It holds the lifecycle mask address, each body's owner entity (written by `sync`), the free id stack, joints and movers.
- **Removal.** `sync` skips dead slots; `step` first destroys the body of every entity that despawned since the last sync (dead in the mask and owner of its body at that sync), so a despawned body never takes part in another step; `remove` destroys one at once; `clear` destroys the world for a reset. Freed ids are reused LIFO.
- **Queries.** `ray` collects every hit (`b3World_CastRay` with a callback that never clips) and keeps the closest, then the lowest body id; the overlaps (`b3World_OverlapShape` with a sphere or an 8-point box proxy) count Kiln-made bodies and keep the lowest owner entity. So no result depends on the order Box3D's tree reports shapes.
- **Several results.** A port such as `ray ( v3 v3 -- bool Entity v3 v3 f32 )` is a wasm import with nine results. `kiln_mv.c` holds those exports: it alone is compiled with clang's experimental multivalue ABI (`-mmultivalue -Xclang -target-abi -Xclang experimental-mv`), which returns a struct of scalars as one value per field, and it calls the plain-ABI code in kiln.c through pointers.
- **Joints.** `hinge-joint` (Box3D's revolute joint turns about its frames' z axis, so both local frames are the world frame rotated z -> axis, expressed in each body) and `distance-joint` (rigid, at the current length). Body 0 is a static anchor body made on first use.
- **Character.** `mover` and `walk` port Box3D's `samples/geometric_mover.cpp` to C: Quake friction and acceleration (6 m/s top, gravity 15, jump 5 m/s), a pogo spring ray from the bottom sphere that holds the capsule 0.5 m up and carries it over steps, ground only under 53 degrees, then up to five rounds of `b3World_CollideMover`, `b3SolvePlanes` and `b3World_CastMover`, an impulse on each touched dynamic body, and `b3ClipVector` on the velocity. Dropped bodies pass through movers.
- **Contact events.** Every Kiln-made shape has Box3D's contact and hit events on (the basic five ports' bodies don't, so cubes-physics is unchanged). After `step`, kiln.c copies the begin-touch, end-touch and hit events into its state as (kind, body a, body b, approach speed) with a <= b, sorted by kind, a, b, speed by a merge sort written out in C (a `qsort` comparator would take a function-table slot and renumber Box3D's own callbacks, whose indices sit in its world, which moved the cubes world hash), at most 4,096 a step. `contacts` and `contact k` read them, mapping ids to entities at read time. An end event can name a shape whose body was removed since the step before: `remove` leaves a grave (shape id, body id) for those, and keeps the body's owner until its id is reused, so the event still names the despawned entity. Kiln programs turn the ones they want into their own `event` (the playground's plate: `Touch`), so delivery is Kiln's: next tick, in emission order, snapshotted.
- **Kinematic bodies.** `kinematic-box`, `velocity` and `spin` (any non-static body) and `move-to` (`b3Body_SetTargetTransform` over one 1/60 s step, so a kinematic body arrives exactly and pushes on the way; its angle lags by up to 0.2 degrees, Box3D integrates rotation to first order). A mover standing on a kinematic body (its ground ray's hit) adds the body's point velocity to its move, so it rides lifts and turntables; set the platform's velocity before `walk`.
- **Joint limits, motors, springs.** `hinge-limits`, `hinge-motor`, `distance-spring` and `distance-limits` call Box3D's revolute and distance joint setters and wake the bodies; `remove-joint` destroys one (`b3DestroyJoint`). Joint ids index a table and are never reused; every joint port checks `b3Joint_IsValid` and the joint type, so ports on a joint that died with its body do nothing.
- **Mover tuning and visibility.** `mover-tune` sets speed, gravity, jump speed, step height (the pogo spring's rest length) and the steepest walkable slope per mover; the defaults are the old constants, so the arithmetic is unchanged (the existing mover tests pass untouched). Ground steeper than the walkable slope is now a wall for walking: its collision plane is turned vertical before the plane solver, so a too-steep ramp can't be slid up (pushes still use the true normal). Each mover also gets a kinematic capsule body (category bit 2) moved to it after every `walk`: rays and overlaps (default filters) see it, Kiln shapes don't collide with it (their mask leaves out bit 2), and the mover's own queries leave out bit 2. `mover-body` returns its id for the character's `Body`.
- **Hulls and meshes.** `point` queues points in kiln.c's state; `hull` runs `b3CreateHull` on them (up to 128 vertices) and makes a dynamic body (static for density 0); `fixed-mesh` makes a `b3CreateMesh` (vertices welded within 0.1 mm, shared edges identified) on a static body and keeps the mesh data, which Box3D references, until the body is removed or the world cleared. Level geometry comes from a glTF binary at compile time: `data level v3[] mesh "level.glb"` (src/data.ts with `glbTriangles` in src/rig.ts) is every triangle of the default scene in world space, three corners each, and the program feeds them to `point` and calls `fixed-mesh`. The playground's half-pipe is `examples/physics/pipe.glb`, written with its panel list by `examples/physics/make-level.ts`. The `bodies` renderer has no hull or mesh shape, so the page draws the pipe's panels as thin boxes and the rocks as balls.
- **Tests and determinism (kiln-physics3 added).** A scripted collision on a table gives exactly 2 begin, 2 hit (approach speeds 5.42 and 8.29 m/s within 0.3, free fall from 1.5 and 3.5 m) and then 2 end events, in body-id order, the last after a `remove`; the playground plate's count equals what an overlap query finds on it after 240 ticks of pops and drops; the lift carries its crate up and back (gap under 1 cm) and the gate lands within 1e-6 m of `move-to`'s pose; a kinematic platform carries a box and the mover 2 m in 1 s (±5 cm) and a kinematic wall pushes a box; the door's hinge never passes its 1.3 rad stop (by more than 0.02), the turnstile's motor holds 1.5 rad/s (±0.01 every tick after the first second), the bungee bounces at 1.35-1.55 Hz inside its 1-4 m limits and falls once cut; tuned movers walk at 3 m/s, jump 2.5 m at gravity 5, walk onto a 0.6 m ledge with a 0.9 m step but not at 0.5, refuse a 45 degree ramp at a 30 degree limit; a ray hits a mover's capsule on its side (normal -x) and the playground laser reports the walker's entity; a box-corner hull rests like the box, coplanar or too few points give no hull, a static hull stays put; rays hit the half-pipe's panels at their analytic heights and slopes (20, 40, 60 degrees) and rocks come to rest on its bottom; `data ... mesh` and its K114 errors. Each feature also has two fresh runs with the same hash and a snapshot, re-run, restore and re-run (in the same instance and a fresh one) with the same hash.
- **Tests and determinism (before).** `test/physics2.test.ts`: rest heights, removal with slot and id reuse, rays against analytic hits on boxes, a sphere and the ground with a tie, overlaps, joints within 2 cm (1.1 cm measured), the mover against a 10 cm wall at full speed, a 20 m fall, a wall slide, a corner, 20 cm steps, a 20 degree ramp, a 60 degree slope, a jump and a push; two fresh runs and a rollback for every feature. The page's 600-tick check (seeded walking, jumps, zaps, drops and pops) gave columns `0e80970a`, world `9bef3490` in Bun, Chromium, Firefox and WebKit; with the new demos (and the cut and moon actions in its random input) it gave columns `eeccfd8f`, world `6efa28f7`, the same in all four (Chromium 140, Firefox 141, WebKit 26 headless); world `2d5bb66a` since Box3D zeroes its dead memory (see Snapshots with Box3D). The cubes page keeps columns `faae6d12`; its world hash moved from `901dff0b` to `8ffb4916` (the same in all four; `b03e25db` since Box3D zeroes its dead memory) because the new ports link Box3D functions that were left out before, whose constant data grows Box3D's data segment, so its stack and heap start higher and every heap pointer in the world differs (as when kiln-physics2 added ports). `scripts/cubes-check.ts` and `scripts/playground-check.ts` print both pages' hashes from Bun.
- Not done: compound shapes, several shapes per body, dynamic meshes (Box3D's mesh collision is for static bodies), drawing a hull or mesh as itself, sensors, other joint types (prismatic, weld, motor joint), reading a joint's angle or force, movers colliding with each other or being pushed by kinematic bodies (a moving wall passes through a mover; a mover only rides kinematic ground), contacts naming the touching point or normal.

## Assets, record kinds, camera and interpolation

`src/assets.ts` (parse hook in `src/parse.ts`, three calls in `src/compile.ts`, the spawn hook in `src/life.ts`):

- `asset name "path"` is a constant of type `Asset` (a `u32` alias), handles 1, 2, ... in declaration order. `compile().assets` (and `kiln build` output) lists `{ handle, name, path, kind }`, kind from the extension: `image`, `gltf`, `mesh` (`.kmesh`), `audio`.
- `component C T interpolated` (at least one f32 slot; u32 slots such as clip ids get prev columns too, and records write prev = cur for them) gets previous-tick columns right after the component columns, outside the state: not in `memory.columns`, so snapshots, the state hash, the snapshot layout hash and hot reload ignore them. `memory.prev` maps each component to its address. Every export that draws nothing copies cur to prev for entries `0..n` first (`memory.copy`), and a spawn writes both.
- A draw-list port that takes an interpolated component writes prev, then cur. Prev comes from the entity `[ sys ] each` is visiting: `prev[e]` when the value is the entity's own (bit-exact), else `v + (prev[e] - cur[e])`, and `prev = cur` outside an `each` or when the entity lacks the component.
- With more than one draw-list port in a program, every record starts with a u32 tag (1-based) and the module exports the write cursor as the global `draw_end`. `memory.records` lists `{ tag, device, port, bytes, fields: { type, slots, at, prev? } }` for every port, `memory.tagged` says which layout is in use. Programs with one draw-list port compile to the same bytes as before.

The browser side is part of the shared runtime (`runtime/`, bundled into every page as `window.Kiln`):

- `records.ts`: `readRecords(buffer, start, end, layouts)` (offsets per tag), `gameCamera`, and `scene(sim, layout, { alpha, camera: "Camera.look" })`, which reads a frame's list once: records per tag, and the camera port `( Eye Pos f32 -- )` (eye, target, fov in degrees) blended by alpha, as a `render.ts` camera. Also the Frame uniform the 3D kinds share (view-projection, eye, billboard axes, light with alpha in w, fog) in WGSL and GLSL.
- `assets.ts`: `loadAssets(list, bytes)` (images via `createImageBitmap`, `.kmesh` via `parseKmesh`), texture upload for WebGPU and WebGL2.
- `kinds/mesh.ts`: `kinds.mesh({ port, records, assets })` draws `mesh ( Pos Rot v3 Asset u32 -- )`, one instanced indexed draw per mesh. `kinds/sprite.ts`: `sprite ( Pos f32 f32 Asset u32 -- )`, upright camera-facing quads, one instanced draw per texture, alpha-tested. They are ordinary passes of `render.pick`, like cubes or ui; the frame carries `scene`, `camera` (the game's, or the page's), `alpha` (0..1, 1 when interpolation is off), `sky` and `fog`.

`.kmesh` (`scripts/bake-mesh.ts`): a 44-byte header (magic, version, vertex and index counts, image bytes, bounds), 36-byte vertices (position, normal, uv, rgba8 colour; uv.x < 0 means untextured), u32 indices, then the PNG/JPEG from the `.glb`. The baker applies node transforms, computes missing normals and keeps the first base-colour texture; morphs are dropped. A skinned model is version 2: the same, then 8 bytes per vertex (u8 joints x4, unorm8 weights x4) and the rig as JSON (`src/rig.ts`: joints, parents, rest pose, inverse bind matrices, clips).

## Skeletal animation

The sim owns the animation state, the renderer owns the pose. A game keeps clip ids, times and a blend weight as plain component data; the draw record carries them; the browser samples the clips and skins on the GPU. So the sim stays small and deterministic, and skinning is presentation: it can't change a hash.

- `src/rig.ts` (browser-safe): reads a `.glb`'s skin and animations (`readRig`: joints, parents, rest TRS, inverse bind matrices, LINEAR/STEP translation, rotation and scale channels; CUBICSPLINE, two skins and more than 64 joints are rejected) and samples them (`locals` with looping time, `blend`, `globals`, `skinMatrices`, `jointPos`). The baker, the compiler and the renderer all use it.
- `src/anim.ts` (one hook in `compile.ts`'s word lookup, one at memory placement): `fox.walk` (Clip, 1-based; 0 is the bind pose), `fox.walk.duration` (f32) and `fox.b-head-05` (Bone) read the file on first use, so a program that names none compiles to the same bytes and never opens the file. Unknown names are K110 with the list; file problems are `K124 bad-asset` with `file`. `bone-pos ( clip:u32 time:f32 bone:Bone -- v3 )` samples tracks baked at compile time for the named joints only: every clip at 60 Hz, 12 bytes per sample (the Fox: 323 samples, 3.9 KB per joint), placed after the state in a data segment (`memory.bones`), read by one generated wasm function of about 30 f32 operations with linear interpolation. Same bits headless and in the browser, within 0.2 model units of the renderer's pose for the Fox (about 100 units tall).
- `runtime/kinds/skinned.ts`: `kinds.skinned({ port, records, assets })` draws `skinned ( Pos Rot v3 Asset u32 Anim -- )` where `Anim` is 2 slots `{ clip time }` or 5 `{ clip time clip2 time2 blend }`. Per frame it lerps times and blend by `alpha`, samples and crossfades the clips (slerp per joint), writes one row of 64 bone matrices per instance (a storage buffer on WebGPU, an RGBA32F texture on WebGL2; `runtime/skin.ts` samples without allocating, binary-searches keyframes from a per-channel hint, and skips a row whose mesh, clips, times and blend are the frame before's, so a paused or bind-pose scene uploads nothing; the same floats as `src/rig.ts`, about 1.8 µs per Fox on the CPU against 18 before) and draws one instanced call per mesh; the vertex shader blends 4 joints. `frame.animate = false` draws the bind pose, `frame.animOffset` adds seconds to every clip time (render-only).
- Not supported: IK, morph targets, CUBICSPLINE, animated non-joint nodes, root motion, more than one skin per file, clip events, `.gltf` with external buffers.

`docs/kiln-assets.html` (`bun run assets`) runs `examples/assets/assets.kiln` at 30 Hz: a fox (the Khronos sample Fox, CC0 / CC BY 4.0, licence in `examples/assets/models/Fox/`) and three cubs on an ellipse around a pond, 256 tiles, 12 rocks, 36 pine sprites and 24 firefly sprites, all from the draw list, with the game's chase camera. The foxes are skinned: they speed up and slow down, the Walk and Run clips each play at the rate that matches the ground speed and crossfade between 1.4 and 2.4 m/s (scaled by size), and a glow rides the lead fox's tail tip via `bone-pos`. Toggles: interpolation, animation, 10 Hz slow motion, game or page camera, renderer; "Live run vs headless" pauses the rendered run and replays its ticks headless to compare hashes. It runs on a `Kiln.Session` and the shell loop, whose `alpha` drives the blend. Its check runs the build with and without `interpolated` (both embedded by `scripts/embed.ts`) for 900 ticks and compares the state hashes. `examples/assets/make-art.ts` (`bun run art`) regenerates the tile, rock, pine and firefly files.

## Unsupported (skipped on purpose)

- `Entity` inputs, field reads on enums (use `match`), enum/record values as handler state
- `on-tick` in handlers, `extern handler` parameters and externs other than Box3D's `Physics` (and, in Physics: compound shapes, dynamic meshes, sensors, joint types other than hinge and distance), layer extension (`layer Replay Headless ...`), `with Layer` on tests, `export layer ...`
- Bitwise ops other than `xor shl shr` (`and`/`or` are bool-only), u32 division/comparison
- `dip keep bi tri bi* bi@ times call`, `v2.bi`
- Lifecycle: `!PoolFull` (a full pool returns `-1` from an id-returning spawn instead), adding or removing a component on a live entity; resources of record, enum or `v2` type (fields are scalars), named contract predicates that read resources (read them inline in the clause)
- Contracts on `ui` and handler words, `old` values beyond the named inputs, word hash ids in K201; props: `with`, `emits`, `stream random` pads, `where` (on purpose), shrinking across generators jointly, a give-up rule
- `replay`, `snapshot` (the guide's image test), `with` in tests; `_` outside `emits`; `emits` for devices other than `audio-list`
- Snapshots: the draw-only box tree is not saved (tick before draw after a restore); no delta or compressed snapshots; no in-wasm `snapshot_write` (the host copies the ranges, which works for any capacity without a scratch region); `n` is whatever the last export call received
- Scenes: enter/exit hooks, per-scene layers, scene stacks (pause over play), data passed with `Scene.go`
- `asset` for images and meshes beyond the handle (being added in `src/assets.ts`), interpolated components; audio synthesis in an `AudioWorklet`
- Assets: audio playback (the handles and kinds exist), IK, morph targets and CUBICSPLINE clips, mipmaps, texture atlases; sprites are upright billboards only
- Error payloads (so `NoEntity` doesn't carry the id), `fpow ftan fexp flog`
- `input ... players N`; scripted, replay or random Pad handlers
- K107, runtime codes other than K201/K203, `--trace` (K109 and K112 come from `kiln mutate`, not `kiln check`)
- Mutation: `# kiln: equivalent` markers, `--changed` (mutating only lines in `git diff`), reusing one module across mutants (each mutant is a new module), mutating handler state inits, layer arguments, themes and test blocks
- `.d.ts` generation, binaryen, optimizations: each shuffle and field access uses fresh locals, and the engine's JIT cleans that up

## Arrays, data tables and strings

`src/arrays.ts` and `src/data.ts`, with small hooks in `src/parse.ts` (the `data` item), `src/compile.ts` (type lookup, word and combinator dispatch, `Full`/`Empty`, placement), `src/lang.ts` (column names), `src/reload.ts`/`src/migrate.ts` (capacity changes), `src/contracts.ts` (the K204 record) and `src/mutate.ts`. `skill/arrays-data.md` is the reference.

- **`T[N]` is a value.** Slots: `len` (i32), then `N` elements of `T`, flattened. It lives on the wasm stack and in locals and is copied like a record; `>>field` on a record holding an array is an ordinary slot splice. Chosen over references into memory because Kiln has no heap and no lifetimes: a by-reference array would need an allocator for locals and copy-on-write to keep value semantics. A copy is `1 + N × slots(T)` values; indexing doesn't copy (next bullet). Capacity × slots ≤ 256 (wasm multi-value results and code size stay small), 4096 for a resource field used in place. Elements past `len` are kept zero (`pop`, `swap-remove`, `clear` zero what they vacate, in place too), so slot equality is array equality and the hash is canonical.
- **Indexing: lazy values** (`src/compile.ts` `LRec`, `src/arrays.ts`). The checker/emitter walks the source once, so an array-holding value can be pushed *lazily*: no code yet, a note of where its code would go (code array, offset) and where it is: `{ base, off }` (in memory as `[len, elements...]`: a resource field, `R.f`; an element of one, after `at`) or `{ locals }` (a variable or a field of one). The array words take it as it is: `at` on memory is a bounds check, address arithmetic and a load; `set`/`push`/`swap-remove`/`clear` followed by the field's own setter store only the element and `len`; `len` is one load; `each-in find count sum index-of` loop over memory (unrolled up to 8). Anything else gets the value *materialized*: its code is spliced in at the recorded offset (later records shift), which is exactly what an eager push would have emitted there, so it reads memory at the same moment. `:>` on a memory view binds a lazy variable; it is materialized (loads + `local.set` spliced in at the binding) by the first node that **may write memory** (a resource setter or reset, a call to a word with any `+Device`, an `each`, a combinator, a device port other than an input or `arg` one; a loop or quotation counts as writing if anything in its body might) when the variable's name appears in the code still to compile, or a quotation value captured it. So a view is only read while it still equals the value, and two names never alias (value semantics hold). Before a node that isn't known to touch only its own inputs (blocks, shuffles, match, UI), lazy stack items are materialized; a branch's leftovers are materialized at its end. Programs without arrays emit the same code as before.
- **Values in locals** (word inputs, names, system components, record fields): `at` is a `select` per element up to 8 elements, above that one `br_table` over N nested blocks, each case pushing its element's locals (O(1) at run time, O(N) code, about as big as the select chain was). Loops above 8 elements are one wasm loop whose element fetch is that `br_table`, instead of N copies of the body. `set push pop swap-remove` keep the select chain: their result is N values anyway, and a `br_table` that writes one of N locals made V8 merge every local at the join (slower than the selects). **No scratch region:** spilling a local array to a shadow stack would cost N stores per spill and a stack pointer to keep right across traps and fails, and buys nothing over the `br_table` for reads; component arrays stay values (a system's body gets them as parameters: that is what the optimizer's unchanged-store and fusion passes reason about). So the memory layout and snapshots are unchanged.
- **4096-value resource fields** (`MAX_MEM`). A resource field type may hold up to 4096 values; it is marked `big`, and any use of it outside a resource declaration (word signature, component, record, literal) or any materialization of it is K100 with a fix that lists the in-place operations. The state block holds its slots as for any field (names `R.f.0` ...), and `R.reset` zeroes array fields with a loop. Not raised for values: a 4097-value copy would exceed V8's 1000-param/result limit on word boundaries and bloat code.
- **In state.** A component or record field of array type is columns `C.len`, `C.0`, `C.0.x`, ...; snapshots, `hash` and the layout hash need nothing new. Migration types the length column `len:N`: a capacity change keeps elements by name (a prefix), clamps `len`, and reports the removed/added columns, a `converted` entry (lossless only if nothing was cut) and a warning. **Resources** (`src/resources.ts`): a field `seen:i32[8]` allocates one state slot per value, named like columns (`Log.seen.len`, `Log.seen.0`, ...), and its get/set ports move the whole array; it starts empty (no initial literal). `migrate.ts` matches those slots by name, and when a `.len` slot's array shrank (counted from the `.<k>` slots on each side) it clamps the length and reports it as for a column.
- **Faults.** `at`/`set`/`swap-remove` check `index <u len` and, if not, store a site id, the index and the length in three globals (exported as `fault.range`, `fault.index`, `fault.len`; the site table is `compile().ranges` and the `kiln.ranges` custom section) and trap. `fault(ex, contracts, ranges)` turns that into `{ error: "K204 out-of-range", word, op, index, len, at }`. The check is in every build, so debug and release compute the same state. Programs without arrays get no globals, exports or section. `push`/`pop` raise the built-in errors `Full`/`Empty` (numbered after the program's own errors; a user enum variant or record of that name wins).
- **Data tables.** `data name T[] ...` loads rows at compile time (paths relative to the `.kiln` file). The rows of every table, then a string table (`(address, bytes)` per handle, then the UTF-8 bytes) go in one data segment after the snapshot state block; a global holds its address, and the table name pushes `address + offset` (a `T[]`, one i32: `[len, rows...]`). Not in `memory.columns` or the state ranges: tables are code. `compile().data` lists `{ name, type, rows, path? }` (what to watch), `compile().strings` the strings by handle - 1. `bun run dev` rebuilds on `.json .csv .tmj` changes too, and `kiln_reload` re-reads them. A component may not hold a `T[]` or `Str` (an address/handle into one build's data): store a row index.
- **Formats.** Literal: the row leaves in field order (f32 with a dot, enums by variant name, `Str` as `"quoted"`). JSON: an array of rows; a row is an object keyed by field (nested objects for nested records; v2/v3 may be `[x, y]`), or a bare value for scalar rows. CSV: header of dotted leaf names in any order (`value` for scalar rows), `"..."` cells with `""` escapes. Tiled `.tmj`: tile layers (CSV encoding, finite maps; group layers are searched) give an `i32[]` of gids with flip bits cleared plus consts `<name>-width`/`<name>-height`; object layers fill a record by field name (`x y width height rotation id`, `pos`/`size` as v2, `name` and `type`/`class`/`kind` to an enum or `Str`, other names from custom properties). Errors are K114 with `data: { file, line }`, from a small line-tracking JSON parser.
- **Strings.** `Str` is a u32 handle into the program's string table, for dialogue and names carried by data; `text ( Str -- Text )` makes it a `Text` to show or build on (Runtime text, below).
- **Mutation.** Array literals are walked like any quotation (their numbers and variants get the usual mutants), `clear` is a drop-call candidate, and `data` tables are listed in `skipped` with the reason (constant data, not code).
- **Example.** `examples/collections/walker.kiln` with `levels/meadow.tmj` (12×8 tile layer, 5-object layer) and `levels/path.json`, written by `examples/collections/make-level.ts`. Its test in `test/collections.test.ts` runs it for 6000 ticks twice (identical hash sequences) and replays the second half from a snapshot.
- **Measured** (`scripts/bench-arrays.ts`, Bun on an M-series Mac; before = the compiler and std before lazy values): std/grid.kiln with tests 105,635 → 21,300 bytes and 15.5 → 5.4 ms to compile; examples/grid/chase.kiln 106,972 → 18,922 bytes, 18.2 → 8.0 ms; walker.kiln 5,707 → 5,685 bytes. A* corner to corner through a 16 × 16 serpentine maze 0.36 → 0.045 ms. `R.a k at` + `set R.set-a` per iteration: 4.9 / 48 / 220 ns at N = 8 / 64 / 256, now 2.2-3 ns at every N up to 4096; `sum` 0.94 / 2.45 / 3.47 → 0.94 / 0.62 / 0.79 ns per element; the same at/set on a local array threaded through `times` (a copy per iteration is inherent there): 3.8 / 30.5 / 133.5 → 4.1 / 15 / 59 ns. Cubes (`bench-sim.ts`) compiles to the same bytes and runs the same.
- **Identity.** `scripts/state-hashes.ts` also runs the fixtures in `test/arrays/` (resource arrays with every op, nested arrays and records holding arrays in a resource, values in locals and records, array components in systems), driven by random pointer input, against a baseline compiler: same memory after every tick, same test results and traces. `test/arrays.test.ts` checks the K204 record (word, op, index, len, line, col) in every storage kind and build (release, contracts, `opt: false`), the 4096-value fields, snapshots of in-place writes, and that indexing adds no memory.
- **Unsupported.** Props generating arrays (K100), arrays inside data rows, data tables in components, nested object records in Tiled other than `pos`/`size`, base64/compressed or infinite Tiled maps, CSV without a header, resource fields holding a `Str` or a table. In place: `pop` on a resource field (it copies; `R.f dup len 1 i- at` then `R.f k swap-remove R.set-f` doesn't), a write-back that isn't the very next word, a component's array indexed in its columns (a system gets it as a value), a view kept across a call to a word with any `+Device` (it is copied first, or K100 for a 4096-value field).

## Runtime text

`src/text.ts`, with hooks in `src/compile.ts` (literal and word dispatch, the cursor reset in exports and test/prop sides, the region's placement before the data tables), `src/ui.ts` (literals in any word) and `src/wasm.ts`/`src/opt.ts` (i64 locals). `skill/text.md` is the reference; `std/text.kiln` the formatting words.

- **A Text is `(ptr, len)`**, the UI's existing type. Built text goes to an **8 KB scratch** at the end of memory (after the snapshot state, before the data tables), written at a cursor global. The cursor resets when a UI frame begins (an export that needs `+Ui`; every export in a program without UI) and at each test/prop side. Why per frame and not state: text shown each frame is recomputed from state each frame, and bytes outside the snapshot ranges can't make two runs diverge or break hot reload; a `draw` export that runs after `tick` still finds the bytes (it doesn't reset). Why not a char-array value type: a `u8[64]` would be 65 wasm values copied at every word boundary, and the UI already reads text from memory.
- **Immutable, append in place.** Nothing writes below the cursor. `concat a b` copies only b when a ends at the cursor; `text-push` likewise. `text-slice` is a view. Full scratch: truncate, never trap (text is display, not a game condition; the UI's box and glyph limits behave the same way).
- **Numbers.** `fmt-int` and `fmt-fixed` share one digit routine over a 128-bit value in two i64 locals (divide by 10 through 32-bit halves). `fmt-fixed` decodes the f32's bits: an integer `m · 2^e` is printed whole (up to 39 digits) with d zeros; a fraction is `round(m · 10^d / 2^k)` with the remainder compared to `2^(k-1)` (ties away from zero, as `toFixed`; `m · 10^9 < 2^54` fits). `test/text.test.ts` checks 20,019 values against `toFixed` (raw bit patterns over every exponent, game-sized values, exact ties on a 1/2^k grid, the edge cases) plus scratch reset and truncation and a built label's width.
- **Tests.** A test or prop side that leaves a Text returns `(fnv1a(bytes), len)` instead, so expectations compare content.
- **Identity.** Text code, globals and memory exist only in programs that name a text word (not shadowed by a user word) or, without UI, write a string literal: every other program, example and SKILL.md block compiles to the same bytes (`scripts/wasm-hashes.ts`).
- **Generic arrays** (`src/generics.ts`, `src/combinators.ts`): `xs:T[*]` binds T and the capacity (`"*"` in the binding), a `T[]` table binds capacity `""`; an output `T[*]` substitutes both, instances are keyed by them (`reverse<i32,8>`). The body is checked once against an opaque array of capacity 1. A variable only named by a quotation's outputs is bound by compiling the caller's quotation once into a throwaway buffer. std.sort, std.array, `shuffle` and `point-in-polygon?` are written with them.
- **Not supported:** bytes outside ASCII 32..126 (drawn as `?`), Text in state, parsing text to numbers, exponent notation, locale formats, more than two `fmt-args` values.

## Tile maps

`src/tiles.ts` (compile time), `runtime/kinds/tiles.ts` (drawing), `std/tiles.kiln` (collision), with one-line hooks in `src/assets.ts` (the `tileset` form of `asset`), `src/data.ts` (the `tileset` data source), `runtime/assets.ts` (the tileset info rides on the loaded image) and `runtime/index.ts`. `skill/tiles.md` is the reference.

- **Tilesets.** `asset t tileset "tiles.png" 16 16`, or `"map.tmj"` / `"set.tsj"` (the map's first tileset, embedded or an external JSON one; image path made relative to the `.kiln` dir). The asset stays an image (same handle numbering); `compile().assets[k].tileset` is `{ tw, th, firstgid, margin, spacing, columns }` (columns 0: computed from the image width by the renderer). `data T[] tileset "map.tmj"` makes one row per gid, 0 to firstgid + tilecount - 1, each field the tile's custom property of that name (`class`/`type`/`kind` fall back to the tile's class), absent = 0. Nothing new reaches the wasm: a tileset adds no code, and existing programs compile to the same bytes.
- **Rendering.** One record kind for three port shapes, recognised by slot counts: a layer `( i32[] i32 Asset v2 v2 )` (the table's address: the renderer reads the gids straight from wasm memory), a chunk with the map inline `( i32[N] ... )`, and a single tile `( Pos u32 Asset )`; plus a 2D camera `( v2 f32 )`: centre and visible height. Per frame the CPU walks the records in draw-list order, culls each layer to the cells inside the view, and writes 28-byte instances (world xy, size, texel origin, flip bits); consecutive records with one tileset are one instanced triangle strip. The fragment shader applies Tiled's flips (diagonal, then horizontal, vertical) and reads the texel with `textureLoad` (WebGPU) / `texelFetch` (WebGL2): exact texels, nothing sampled across a tile edge, so no padding or half-texel inset. The camera centre is snapped to whole canvas pixels. Parallax is per layer and per axis: the layer is offset by `centre × (1 − p)`.
- **Mutable maps.** Kiln arrays are values capped at 256 slots (4096 in a resource field, used in place), and data tables are read-only, so a changing map is a constant table plus mutable chunks (arrays in resources or components), each drawn as a chunk record at its origin; the game's kind word reads the chunk where it covers the map. The demo's breakable bricks are a 6-cell chunk.
- **Collision.** Pure Kiln: the map is a quotation `kind ( c r -- TileKind )`, so `tile-move` never touches tables directly and the same code serves tables, chunks and computed maps. x then y; each axis sweeps every line of cells the leading edge enters (nearest first, `times` loops, at most `TILE-SWEEP` = 16 tiles per call), so there's no tunnelling up to that speed; cells already overlapped never block (no sticking inside walls); one-way tiles block only downward moves that start at or above their top; `TILE-EPS` = 1/64 keeps f32 rounding from turning a resting contact into an overlap. Its test blocks (33) cover corners, exact touching, one-way from below and inside, ceiling bumps, long moves both ways, walking out of a wall.
- **Eval check.** `eval/reference/alt/platformer-tiles.kiln` is the platformer reference with its hand-written tile collision replaced by a data table and one `tile-move` per tick: `kiln grade` against `eval/heldout/platformer` scores 100 (66/66 held-out checks), and `eval/crosscheck.ts` over 20 seeds matches the spec model on all 108,966 column checks.
- **Unsupported.** Flip bits in imported layers (src/data.ts clears them, as before; drawn gids you build may carry them), several tilesets per map, image-collection tilesets, animated tiles, slopes, isometric/hex/infinite maps, layer opacity/tint, carrying a box on a moving platform.
