# Kiln MCP server

A stdio MCP server that lets an agent (Claude Code or any MCP client) check, build, test, run, inspect and playtest Kiln games headlessly. Every session is a plain wasm instance inside the server process, so there is no browser, no GPU and no HTTP server. Kiln is deterministic, so a seed plus an input stream reproduces a run exactly.

```
bun run mcp                 # from kiln/; same as bun run mcp/server.ts
bun test test/mcp.test.ts   # drives the server over stdio with the SDK client
bun test test/debug.test.ts # the debugger core and the kiln_debug_* tools
```

## Register with Claude Code

```
claude mcp add kiln -- bun run /ABS/PATH/kiln/mcp/server.ts
```

This syntax was checked against `claude mcp add --help` (Claude Code CLI): `claude mcp add [options] <name> <commandOrUrl> [args...]`, with stdio as the default transport and `--` before the command. Add `-s project` to write it to `.mcp.json` for the whole repo, or `-s user` for every project. Relative `path` arguments resolve against the server's working directory, which is wherever Claude Code started it, so absolute paths are safest.

## Tools

Every tool returns one compact JSON text block. On error it sets `isError` and returns `{"error": "..."}`, or `{"error": "compile errors", "errors": [...]}` with the compiler's K-coded errors. The examples below are real responses, trimmed where marked with `…`.

### Static

**`kiln_check(path)`**: type-check only. Every tool that takes a `path` resolves its `use` imports (`kiln/skill/modules-std.md`); errors inside an imported file carry its `file`, and editing an imported file invalidates the `kiln_load` cache.
```
> {"path": ".../examples/cubes.kiln"}
< {"ok":true,"errors":[],"tests":8}
> {"path": "/tmp/bad.kiln"}            # ": bad ( -- f32 ) 1 ;"
< {"ok":false,"errors":[{"error":"K101 stack-mismatch","word":"bad",…,"fix":"…"}],"tests":0}
```

**`kiln_build(path, out?)`**: returns the size, memory layout, per-column kinds, export parameters and input actions. Writes the wasm when `out` is given.
```
> {"path": ".../asteroids/asteroids.kiln"}
< {"ok":true,"bytes":4363,"memory":{"columns":["Pos.x","Pos.y",…,"Game.respawns"],"draw":16777216,"input":23068672,"pages":353},
   "kinds":["f32",…,"i32"],"exports":{"reset":["n","Boot.seed"],"tick":["n","Time.dt"],"draw":["n"]},
   "inputs":[{"name":"Pad","at":23068672,"actions":["thrust:held","fire:pressed","turn:axis"]}]}
```

**`kiln_test(path)`**: runs the `test` blocks, then the scenario files next to the file (`skill/testing.md`).
```
< {"passed":15,"failed":0,"failures":[],"tests":["wrap-right","wrap-left",…]}
```

### Runtime sessions

Sessions are named (default `"main"`). Each one is a separate wasm instance, and `kiln_load` replaces a session that has the same name. Sessions run on the shared runtime (`runtime/session.ts`, loaded through `src/host.ts`), so a program with an `extern handler` for `Physics` gets Box3D linked over shared memory, and its snapshots carry Box3D's world.

**`kiln_load(path, session?, entities?, seed?, init?, per_tick?, viewport?, dt?)`**
- `entities` is `n`, passed to every export (default 100, or the program's capacity if smaller: `const MAX-ENTITIES` / `compile().memory.max`). More than the capacity is an error. Columns are read at the compiled capacity, so `examples/scenes/scenes.kiln` (16 entries per column) reads correctly.
- `init` runs once after instantiation:
  - default: `reset` if the program exports it, else `cubes` if the program has the cubes column layout, else `none`;
  - `"cubes"`: the seeded JS spawn from `runner/cubes.ts`, which the swarm also uses;
  - any export name: called once, as with `reset`.
- Export parameters come from the source. An export takes `(n, ...arg ports of the devices it needs)`. f32 ports such as `Time.dt` get `dt` (default 1/60), and i32 ports such as `Boot.seed` get `seed`.
- `per_tick` lists the exports called each tick. The default is `steer` first (the cubes host ABI), then the other exports in declaration order, minus the init export.

| Example | init | per tick | notes |
|---|---|---|---|
| `cubes.kiln` | `cubes` (JS spawn, seeded) | steer, tick, draw | UI HUD: `kiln_ui` shows the panel, labels, numbers and the Burst button |
| `asteroids/asteroids.kiln` | `reset(n, seed)` | tick, draw | use `entities: 32`, as its grading suite does. Score, deaths and rocks are the `Score` and `Field` resources, and `Field.ship` holds the ship's id (slot 0); bullets and rocks come and go through `Cmd` |
| `scenes/scenes.kiln` | none | tick, draw | `const MAX-ENTITIES 16`; press `start` to leave the title |
| `lang/*.kiln` | none | their exports | small language demos, mostly useful with `kiln_test` |

```
> {"path": ".../cubes.kiln","entities":200,"seed":1234}
< {"session":"main","entities":200,"tick":0,"hash":"8311b3f1","init":"cubes","per_tick":["steer","tick","draw"],
   "columns":["Pos.x",…,"Tint"],"inputs":["brake:held","burst:pressed","wind:axis","drift:axis","ui-point:point","ui-click:pressed"],"ui":true,"viewport":[960,540]}
```

**`kiln_step(session, inputs[], ticks?, query?)`**
- `inputs[i]` is the input record for tick `i`, keyed by action name. `_` and `-` are interchangeable: `{ "wind": 0.5, "burst": true, "ui_point": [x, y], "ui_click": true }`.
- `held`, `axis` and `point` values stay until changed. `pressed`/`released` last one tick.
- `ticks` defaults to `inputs.length` (minimum 1). Ticks past the end of `inputs` keep the sticky values.
- An unknown action name is an error that lists the program's actions.
- `query`: `{columns, range?: [a, b), indices?}`. A column is an exact name or a prefix (`"Pos"` gives Pos.x, Pos.y, Pos.z).
- Returns the tick, an FNV state hash over every column for entities `0..n`, the queried values (f32 shown to 7 significant digits, i32 as integers), and `nonFinite` (count plus the first 10) when any f32 column holds NaN or ±Inf.
```
> {"ticks":60,"query":{"columns":["Pos.y"],"indices":[0,1,2]}}
< {"tick":60,"hash":"a86d3ce6","state":{"entities":[0,1,2],"values":{"Pos.y":[23.87128,7.056408,23.44467]}}}
```

**`kiln_state(session, columns?, range?, indices?)`**: the same read without stepping. By default it reads every column for entities 0..8.
```
> {"session":"ast","columns":["Ship.tag","Pos","Game.rocks"],"range":[0,3]}
< {"tick":0,"hash":"72b6eeac","entities":[0,3],"values":{"Ship.tag":[0,0,0],"Pos.x":[0,160,0],"Pos.y":[0,90,0],"Game.rocks":[0,0,0]}}
```

**`kiln_ui(session)`**: the box tree laid out on the last tick, read from wasm memory with `runtime/ui-a11y.ts` `readUi` (offsets from `compile().memory.ui`). Each box has its role (`panel vbox hbox grid margin center label number button bar`), `style` when it is a theme variation (`heading`), its text (labels and buttons; the value for numbers), `value` for bars (0..1), its parent index, its stable id, `rect` [x, y, w, h] in CSS px, `center`, and `hovered`/`focused`/`disabled` for buttons. `focus` is the index of the focused box, or null. Move the focus with `kiln_step` inputs like `{ ui_down: true }` and fire it with `{ ui_accept: true }`; click with `{ ui_point: center }` then `{ ui_click: true }`. Everything the renderer shows is there, except colours and glyph positions.
```
< {"tick":60,"viewport":[960,540],"boxes":[{"i":0,"role":"panel","parent":null,"id":67918732,"rect":[16,16,101.9,99.24],…},
   {"i":2,"role":"label","text":"Cubes","parent":1,…},{"i":3,"role":"number","text":"200",…},
   {"i":7,"role":"button","text":"Burst","parent":0,"id":4000588317,"rect":[28,74.16,77.9,29.08],"center":[66.95,88.7],"hovered":false}]}
```
A click takes two ticks, because the button hit-tests against the previous tick's layout:
```
> kiln_step {"inputs":[{"ui_point":[66.95,88.7]},{"ui_click":true}],"query":{"columns":["Vel.y"],"indices":[0,1,2]}}
< {"tick":62,"hash":"183de56e","state":{"entities":[0,1,2],"values":{"Vel.y":[21.5,21.5,21.5]}}}     # burst: 22, minus one tick of gravity
```

**`kiln_snapshot(session)` / `kiln_restore(session, id)`**: in-memory snapshots taken with `src/host.ts` (the state block with `n`, the scene and Kiln handler state such as `Rng` seeds, the UI's last-tick boxes, and columns `0..n`), plus the tick and the sticky input state.
```
< {"id":"s1","tick":62,"hash":"98d8ea8d","bytes":14772}          # cubes, 200 entities (was 21 MB: the whole memory)
> kiln_restore {"id":"s1"}
< {"id":"s1","tick":62,"hash":"98d8ea8d"}
```

**`kiln_reload(session, path?)`**: hot reload. Re-reads the session's `.kiln` file (or switches to `path`), recompiles and swaps the new code into the running session, keeping its state: tick count, sticky input, `n`, every column whose name survives, handler state, the current scene. The rules are in `../README.md` (Hot reload): columns and state slots match by name, new columns start at zero, a changed column type is converted if every value converts exactly and zeroed otherwise, and a removed scene falls back to the first. On compile errors it returns them (`isError`, `{"error":"compile errors","errors":[…]}`) and the session keeps running the old code. Snapshots taken with `kiln_snapshot` are dropped, because they hold the old memory layout. Pairs well with editing the file: change a constant or a system, `kiln_reload`, then `kiln_step` from the same state.
```
> kiln_load {"path":"/tmp/kiln-hot-demo.kiln","session":"hot","entities":200,"seed":1234}   # then kiln_step 30 ticks
  (edit the file: const G 60.0, add component Heat f32)
> kiln_reload {"session":"hot"}
< {"session":"hot","path":"/tmp/kiln-hot-demo.kiln","tick":30,"hash":"1425ff71","summary":"kept 12 columns, +1 added",
   "report":{"kept":["Pos.x",…,"Tint"],"added":["Heat"],"removed":[],"converted":[],"warnings":[],"slots":{"kept":["n:i32"],"added":[],"removed":[]},"ui":"kept","n":200,"identical":false},
   "per_tick":["steer","tick","draw"]}
```

**`kiln_replay(session, records? | random?, every?)`**: applies `records` one per tick, or the seeded random stream `{seed, ticks}` that `kiln_critic` uses, and returns `tick:hash` every `every` ticks.
```
> {"random":{"seed":3,"ticks":40},"every":10}
< {"from":92,"tick":132,"every":10,"hashes":["102:e755a294","112:61dae111","122:197f01e2","132:baed2018"]}
```

**`kiln_prove(path, modes?, words?, strict?, depth?, states?, ms?, hold?, entities?, ignore?, save?)`**: `kiln prove` (`../skill/proofs.md`). `modes` picks `words` (Z3 over each word's wasm: ensures, callees' requires, array indices; K216 with a one-case `prop`), `explore` (breadth-first from reset over the declared actions: invariants, traps, soft-locks; K214 with a shortest scenario, K215) and `induct` (K217 with a counterexample to induction); default all three. Returns `{ failed, lines }`, the CLI's JSON lines.

Use `strict: true` to require every selected proof, including the dependencies of named words. The result sets `failed` for assumptions, unknowns, skipped or conditional proofs, incomplete exploration or failed induction. `ms` limits exploration time in milliseconds. For example, `kiln_prove {"path":"examples/proofs/glide.kiln","modes":["words","induct"],"strict":true}` checks contracts and induction. See [strict mode](../skill/proofs.md#strict-mode).

```
> kiln_prove {"path":"garden.kiln","modes":["explore","induct"],"entities":4,"depth":3}
< {"failed":false,"lines":[{"invariant":"moisture-ok","status":"holds","up_to":"depth 3","complete":false,"states":965},
   {"invariant":"moisture-ok","induction":"inductive","holds":"every reachable state","by":"reset establishes it and every tick keeps it"},{"summary":true,...}]}
```

**`kiln_sessions()`**: lists the open sessions and their snapshots.

### Debugger

The `kiln_debug_*` tools (`mcp/debug-tools.ts`) wrap the debugger core in `runtime/debugger.ts` (opened by `debug/session.ts`; physics programs open too). A debug session is separate from a `kiln_load` session. It holds one instance, an **input log** (the resolved record of every tick) and a **ring of snapshots** (every `every` ticks, the newest `capacity` kept, tick 0 always kept). The timeline works like a tape:
- `tick` is the cursor and `end` is the number of recorded ticks.
- **Rewinding** to any tick `0..end` restores the nearest snapshot at or before it, then re-simulates from the log. Kiln is deterministic, so the hash equals the original run's. `test/debug.test.ts` checks this for every tick of a cubes run and for 200 ticks of a scenes run with scene changes and an `Rng` handler.
- **Stepping without inputs** replays the log. Past `end`, it records with the sticky input.
- **Stepping with `inputs`** (even `[]`) branches: the recorded future after the cursor is dropped first.

The hash here is `host.ts`'s hash over the state block, UI boxes and columns, so it is not the same number as `kiln_step`'s column-only hash.

Conditions (`watch`, `bisect`) are expressions evaluated per entity:
- **Names:**
  - column names (`Pos.y`);
  - `i` (the entity), `n`, `tick`;
  - `scene` and the scene names (`scene == GameOver`);
  - state slots without their kind (`Game.s`).
- **Pseudo-column:** `nonfinite` (any f32 column of the entity is NaN or ±Inf).
- **Functions:** `finite`, `abs`, `min`, `max`, `sqrt`, `floor`.
- **Operators:** the JS ones: `< <= > >= == != && || ! + - * / %` and `? :`.

Every token is checked against these names before the expression is turned into a function, so nothing else runs. A component name without a field is an error that lists its columns.

These are real responses from a cubes session (200 entities, seed 1234):

**`kiln_debug_open(path, session?, entities?, seed?, init?, per_tick?, viewport?, dt?, every?, capacity?)`**: the load options are the same as `kiln_load`.
```
< {"session":"main","tick":0,"hash":"a0b824b7","entities":200,"init":"cubes","per_tick":["steer","tick","draw"],"every":10,"capacity":256,
   "columns":["Pos.x",…,"Tint"],"slots":["n:i32"],"inputs":["brake:held","burst:pressed","wind:axis","drift:axis","ui-point:point","ui-click:pressed"]}
```
For a game with scenes, the response also lists `scenes` (`["Title","Play","GameOver"]`), and `slots` holds `scene`, `scene.next` and `seeded@Game.s`.

**`kiln_debug_step(session?, ticks?, inputs?)`** and **`kiln_debug_rewind(session?, tick)`**
```
> kiln_debug_step {"ticks":120,"inputs":[{"wind":0.8}]}
< {"tick":120,"end":120,"hash":"37ac5545"}
> kiln_debug_rewind {"tick":37}
< {"tick":37,"end":120,"hash":"9f515ea1"}
> kiln_debug_step {"ticks":83}                     # replays the log: same hash as the first run
< {"tick":120,"end":120,"hash":"37ac5545","replayed":83}
```
`nonFinite` (count and the first 5) is added when any f32 column holds NaN or ±Inf.

**`kiln_debug_state(session?, columns?, range?, indices?, at?)`**: the state at the cursor, or at `at` after a rewind. It returns the slots, the scene name, the input record that produced this tick, and the columns (by name or prefix).
```
< {"tick":37,"end":120,"hash":"9f515ea1","slots":{"n":200},"input":{"brake":false,"burst":false,"wind":0.8,"drift":0,"ui-point":[-1,-1],"ui-click":false},
   "entities":[0,3],"values":{"Pos.y":[24.8923,15.35839,32.76181],"Vel.y":[3.336466,-15.65734,-18.3056]}}
```

**`kiln_debug_diff(session?, a, b, columns?, limit?)`**: returns the changed slots, a count of changed entities per column, and up to `limit` entities with `[before, after]` for each changed column. Words are compared bit for bit, so a NaN that stays NaN is not a change. The cursor is put back.
```
> {"a":37,"b":38,"columns":["Vel"],"limit":2}
< {"a":37,"b":38,"hash":["9f515ea1","26e6cf81"],"changed":{"entities":200,"columns":{"Vel.x":192,"Vel.y":200}},
   "entities":[{"entity":0,"Vel.x":[26.44374,26.97707],"Vel.y":[3.336466,2.836466]},{"entity":1,…}],"truncated":198}
# scenes, the tick the game starts:
< {"a":0,"b":1,…,"slots":{"scene":["Title","Play"],"scene.next":["Title","Play"]},"changed":{"entities":1,"columns":{"Rock.y":1}},"entities":[{"entity":0,"Rock.y":[0,10]}]}
```

**`kiln_debug_watch(session?, expr, max?)`**: runs forward until the condition **becomes** true for an entity it was false for, or, when no column is named, until it becomes true at all. `alreadyTrue` counts the entities that already matched at the start. By default it runs to the end of the log, or 600 ticks when the cursor is already at the end. The cursor stays on the hit.
```
> {"expr":"Pos.y < 0.5"}
< {"hit":true,"expr":"Pos.y < 0.5","from":37,"tick":42,"hash":"5ab21e47","entities":[99],"count":1,"values":{"Pos.y":[0.4437765]},"alreadyTrue":5}
> {"expr":"Pos < 0"}
< {"error":"watch: Pos has columns Pos.x Pos.y Pos.z; name one"}
```

**`kiln_debug_bisect(session?, expr, from?, to?)`**: binary-searches the first tick in `(from, to]` where the condition holds for any entity. The defaults are `0` and `end`. It checks that the condition is false at `from` and true at `to`, and it is exact when the condition stays true once it holds; otherwise it returns some false-to-true edge. The cursor is left on that tick.
```
> {"expr":"Vel.x >= 30"}
< {"first":35,"expr":"Vel.x >= 30","probes":9,"tick":35,"hash":"6ac53847","entities":[22,52,96],"count":3,"values":{"Vel.x":[30,30,30]}}
```

**`kiln_debug_history(session?, entity, columns, from, to)`**: returns one entity's values at every tick in `from..to`. Only recorded ticks can be read, and the cursor is put back.
```
< {"entity":4,"from":0,"to":8,"values":{"Vel.x":[-9.663757,-9.130424,-8.59709,-8.063756,-7.530423,-6.997089,-6.463756,-5.930423,-5.397089]}}
```

A typical hunt:
1. Record the failing run with `kiln_debug_step` (inputs from a critic replay recipe, or a script).
2. Bisect the symptom, for example `nonfinite` or `Game.lives < 0`.
3. Diff `first - 1` against `first`.
4. Read the culprit's `history`.
5. Rewind to just before the bad tick and try other inputs. Stepping with inputs branches the timeline.

### Testing

**`kiln_swarm(path, seeds?, ticks?, wild?, entities?)`**: compiles to a temp wasm and runs `runner/swarm.ts --wasm <it>`. The swarm runs every seed twice on parallel workers and checks the cube properties: finite, above the floor, inside the walls. `wild` adds NaN/Inf/huge axis values. Failures come with replay commands. It works only on cubes-layout programs, because the runner's spawn and properties are cube-specific; other programs get an error that points to `kiln_critic`.
```
< {"command":"cd …/kiln && bun run runner/swarm.ts --seeds 4 --ticks 300 --n 1000 --wasm /tmp/kiln-mcp/6bfe8b7b10eed843.wasm",
   "instances":8,"workers":8,…,"failedSeeds":0,"nondeterministicSeeds":0,"failures":[],"nondeterministic":[]}
```

**`kiln_critic(path, seeds?, ticks?, window?, …load options)`**: a game-agnostic critic driven only by compile metadata. For each seed it loads a fresh session, feeds it a seeded random record every tick, and runs the whole thing twice. The random record sets every declared action: held 30% of the time, pressed 5%, axes uniform in -1..1, points uniform over the viewport. It reports:
- `non-finite`: NaN or ±Inf in any f32 column (checked every 10 ticks).
- `frozen-state`: the state hash unchanged for `window` ticks (default 120) while the input kept changing, which may be a soft-lock.
- `nondeterminism`: the two runs of a seed diverge, at the first tick where they differ.

Each finding carries a replay recipe: the `kiln_load` arguments plus `kiln_replay {random: {seed, ticks}}`, which reaches the failing tick.
```
< {"path":"…/asteroids.kiln","seeds":4,"ticks":600,"entities":32,"checks":["non-finite","frozen-state (120 ticks)","nondeterminism (each seed run twice)"],"findings":[],"findingCount":0}
# a game that divides by zero once the stick moves:
< {…,"findings":[{"kind":"non-finite","seed":1,"tick":10,"detail":"4 non-finite values","first":[{"column":"X","entity":0,"value":"Infinity"},…],
   "replay":{"kiln_load":{"path":"…","session":"replay-1","entities":4,"seed":1},"kiln_replay":{"session":"replay-1","random":{"seed":1,"ticks":10},"every":1}}}]}
```

## How an agent should playtest a Kiln game

1. **`kiln_check`** after every edit. The errors are JSON with a `fix`. Then run **`kiln_test`**.
2. **`kiln_build`** once, to learn the shape of the game: its columns (with kinds), its input actions and its exports.
3. **`kiln_load`** a session with a seed, then **`kiln_step`** with a short scripted input and a `query` for the columns that matter (positions, health, score). Read the numbers. Don't assume.
4. If the game has a UI, use **`kiln_ui`** to find controls by role and text, and click a control's `center` with `[{ui_point: c}, {ui_click: true}]`. Then check the effect in state, and check the UI again (counters, `hovered`).
5. To find *when* something goes wrong, open a **debug session** (`kiln_debug_open`), record the run, and `kiln_debug_bisect` / `kiln_debug_watch` / `kiln_debug_diff` it (see Debugger above). Before you try something risky in a plain session, **`kiln_snapshot`**. Try several input strategies from the same point with **`kiln_restore`**, and compare hashes or columns. The same input from the same snapshot must give the same hash.
6. Run **`kiln_critic`** with a few seeds and a few hundred ticks. For each finding, reproduce it with its replay recipe, then use `kiln_state` to find the column and entity that went bad. Bisect the tick with `kiln_replay` (`every: 1`) or snapshots.
7. For cubes-style physics, also run **`kiln_swarm`**, with `wild: true` to feed it hostile input.
8. After a fix, re-run the exact replay and confirm that the finding is gone and the hash stream changed only where you expected.

## What is not supported yet

- **Debugger conditions** see columns, `n`, `tick`, the scene and state slots, but not the UI tree or the draw list. A column whose name contains `-` can't be written in an expression. Inputs can't be NaN over JSON, so planted NaN input works only through the core (`debug/session.ts`); compiled input ports turn NaN into 0 anyway.
- **Debug memory.** The log is kept whole. Snapshots are `16 + 4·slots + UI + 4·columns·n` bytes each (about 14 KB for 200 cubes), and up to `capacity` of them are kept. When old snapshots are evicted, rewinding to early ticks re-simulates from tick 0. That is still exact, just slower.
- **Hash scope.** The `kiln_step` hash covers the component columns for entities `0..n`, not UI state or the draw list. The `kiln_debug_*` hash (`host.ts`) also covers the state block and the UI boxes.
- **Spawning.** There is no generic spawn. Programs initialise through an exported word (`reset`), or through the cubes JS spawn when they have the cubes column layout. Anything else starts from zeroed memory, plus what the per-tick exports do.
- **Screenshots.** There are none. `kiln_ui` gives the UI geometry and text, and `kiln_state` gives the world. Draw-list records are not decoded.
- **`kiln_swarm`** works only on cubes-layout programs. `kiln_critic` is the generic one.
- **The UI box layout** (80-byte records, field offsets) is mirrored from `src/ui.ts`, where those constants are private. `test/mcp.test.ts` fails if they drift, because it finds the Burst button by role and text.
- **Snapshots** are not compressed or deduplicated.
