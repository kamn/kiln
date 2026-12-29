# What the Kiln checks showed

[Recommendations](README.md) · [Engine comparison](engine.md) · 20 December 2026 UTC

I reproduced the following observations in isolated copies of `main` at `8ba7aea`, the Android branch at `a15ceb5`, and that branch with the local edits present during review. All 34 headless observations matched across the three copies. The three browser hosts and three native preference cases also behaved consistently across revisions. The examples use synthetic inputs and temporary saves.

## Persistence follow-up

The numbered findings below record the original behavior. The working tree now addresses **2 through 5**. The input recording issue is separate. The [language review](language.md) reflects the updated compiler.

| Check repeated after the fix | Result |
|---|---|
| [Marker and snapshot checks](../../../kiln/test/persistence.test.ts) | The tank keeps all three parts. Truncated snapshots fail with K203 on both paths. A changed HP type requires explicit migration, which keeps 37 even alongside an `Entity` column. Resource enum tags follow names. |
| [Native profile checks](../../../kiln/test/native-profile.test.ts) | The three original profiles each keep 37 points and save 38 after one increment. New fields keep starting values. Invalid or unsupported files stay untouched. Schema upgrades preserve the previous file. |
| [Packaged games](../../../kiln/test/persist-browser.test.ts) and [browser storage](../../../kiln/test/persist.test.ts) | 2D, WebGL2 and canvas all restored both counters on reload and restart. Invalid entries stay untouched. Unchanged values do not trigger another write. |
| [Physics reload](../../../kiln/test/physics.test.ts) | The restored world and its next tick have the same hashes. A damaged bitmap or incompatible binding is refused. |

For older raw snapshots and manual slots, see [compatibility](../../../kiln/README.md#snapshot-abi) before updating the game. For automatic saves, see [browser preferences](../../../kiln/skill/host-tools.md) and [SDL profiles](../../../kiln/native/README.md#saved-preferences).

The updated suite passed **718 tests across 78 files** in `kiln/` with `bun test --timeout 60000` and with `--isolate`. The macOS starter and replay checks passed, and the three spatial games matched their browser state and final frame. The Android clock APK passed signature and 16 KB alignment checks. No device run was performed.

## Original cross-build findings

### 1. A valid replay can move the player the wrong way

I recorded one left press with `input Pad { left:held right:held }`. The original and a second session on the same build ended at **−1**. Swapping only the two declarations gave **+1** on replay. Both records were eight bytes and both snapshots had the same layout identifier.

[Session recording and replay](../../../kiln/runtime/session.ts#L110-L117) store input bytes separately from the state. [Action positions](../../../kiln/runtime/meta.ts#L65-L81) follow declaration order. The [snapshot descriptor](../../../kiln/src/snap.ts#L49-L57) describes different information. Equal state layouts say nothing about which bit means left.

- **Today** keep raw recordings with their original build. For editable input scripts use [named scenario actions](../../../kiln/skill/testing.md) and explicit expected outcomes.
- **Change** give recordings their own version and ordered input description, including device, action, kind, bit or byte offset, record length and viewport. Record the rules build, tick configuration and start tick separately. Check the complete tape before restoring or stepping. Report the first mismatch and leave the live session unchanged. Test an unrelated key rebinding too. It should preserve a recording of logical actions.

### 2. Hot reload can change a complete tank even with identical code

I spawned the [tank](../../../kiln/examples/hierarchy/tank.kiln) with three available slots. Direct restore kept all three parts. [Hot swap](../../../kiln/src/reload.ts#L55-L59) using the **exact same compiled module** kept all three entities alive but cleared the `Muzzle` component on the third. The report said `identical: true` with no warnings. Code that selects muzzles can no longer find this one.

[Migration reconstructs the list of components from data columns](../../../kiln/src/migrate.ts#L135-L151). A marker such as `component Muzzle { }` has a presence bit and no data column. Its name is missing from that list.

**Today** restart from a known scenario when editing games with marker components. Compare the live component sets after any hot reload. **Change** store the complete ordered component list with the layout. Remap by that list, including empty markers. Require a no-change reload to preserve every presence bit and the complete snapshot. Test markers at the beginning, middle and end of the list.

### 3. Restore and migration disagree about valid saves

| Experiment | Observed | Required outcome |
|---|---|---|
| Remove the last four bytes of a 24-byte, one-entity snapshot | Direct restore refused it with `K203`. Migration followed by restore accepted it and returned **0 HP**. The intact control returned **37 HP**. | Run the same format, size, count and range checks on the source before either path copies state. Reject incomplete data. |
| Change `component Hp i32` to `component Hp f32` | Direct restore accepted the old bytes as **5.18 × 10⁻⁴⁴**. Explicit migration correctly returned **37.0**. | Include logical column types in the save schema. Direct restore should require compatibility and direct the caller to migration otherwise. |
| Make the same HP change during hot reload with an unrelated `component Target Entity` | Hot reload left **5.18 × 10⁻⁴⁴** and reported an identical layout. A control with `component Target i32` preserved **37.0**. | Resolve `Entity` and retain type information for each column independently. Refuse an unknown conversion with a diagnostic. |
| Reorder `Idle` and `Active` in a fieldless enum stored in a resource | The loaded mode changed from idle to active. Migration reported `identical: true` and no warnings. | Carry variant names in the resource schema and map by name. If a value has no destination, require an explicit fallback or refuse the load. |

[Restore](../../../kiln/src/snapshot.ts#L54-L68) checks the complete snapshot length. [Migration](../../../kiln/src/migrate.ts#L74-L89) checks a shorter header and [copies matching columns](../../../kiln/src/migrate.ts#L179-L185) from the available bytes. [Reload metadata](../../../kiln/src/reload.ts#L15-L43) drops the type list for **every** column when one type is unknown. A resource enum reaches the snapshot as an integer slot.

**Today** retain the original save and its reader. Migrate a copy, check game-level invariants and round-trip the result before replacing anything. Preserve the distinction between an incompatible version and a damaged file.

### 4. A native update can replace an older profile with fresh progress

I tested the [native preference reader and writer](../../../kiln/native/src/player.cpp#L10-L56) against three temporary profiles. The new game expects `resource Run persist { points:i32 lives:i32 }`. After reading, I added one point and called the same writer the player uses.

| Previous profile | Restored points and lives | Profile after adding one point |
|---|---|---|
| `points 37` followed by `lives 3` | 37 and 3 | 38 and 3 |
| Same fields in reverse order | 0 and 0 | 1 and 0 |
| Only `points 37`, from before adding lives | 0 and 0 | 1 and 0 |

The [native build](../../../kiln/native/abi.ts#L223-L256) supplies ordered names and memory offsets. The reader expects every key at its current position. When that fails, the next changed value can overwrite the older profile. The [unit check](native.ts) compiles the actual C++ class against a generated header. It substitutes a temporary directory, local file operations and a minimal memory buffer for the running app.

**Today** keep the persisted field list and order stable or use a separate profile for an incompatible build. **Change** distinguish a missing profile from a failed load. Read named values into a versioned schema, retain compatible fields, initialize new fields from declared defaults and keep a backup until conversion succeeds. Test that a failed load cannot overwrite the original.

### 5. Automatic browser persistence depends on the host and declaration shape

Both counters increment once per tick. I reopened the same packaged page in an isolated Chromium context and subtracted the ticks played since reload. Each first session had earned five points at the sample. The exact count can vary with frame timing.

| Browser host | `resource Run persist { points:i32 }` | `resource Bonus persist i32` | Explicit whole-session slot |
|---|---|---|---|
| Standard `2d` | 0 carried | 0 carried | Saved 5 and loaded 5 across reload |
| Standard `webgl2` | 0 carried | 0 carried | Saved 5 and loaded 5 across reload |
| `canvas` with `std.raster` and its platform shell | 5 carried | 0 carried | Separate API, untested here |

[The standard host](../../../kiln/runtime/game.ts#L124-L168) exposes save slots. The [canvas platform](../../../kiln/runtime/platform.ts#L92-L116) automatically stores fields whose names start with the resource name and a dot. The bare scalar is named `Bonus`, so the stored object was empty. This test covers automatic browser behavior and explicit slots. A custom linked client can implement its own policy.

**Today** call `save` and `load` explicitly on the standard host. Use a named field for automatic canvas persistence. **Change** share one resource serializer, report when a host requires manual saving, and run the same close/reopen tests on every supported host. Cover a bare scalar, a named field, unavailable storage and an older save.

## Fix within a single build

### 6. Button 33 also activates button 1

For each of `held`, `pressed` and `released` I activated only the last of 32 and then 33 actions. The 32-action control set only the last. With 33, **both the first and the last read true**. The [compiler](../../../kiln/src/compile.ts#L318-L340) and [input writer](../../../kiln/runtime/session.ts#L153-L167) use one 32-bit word for held buttons and another shared by pressed and released edges. Neither path reserves a second word in a group.

A separate case declared `P1.go` and `P2.go`. It compiled. `Session.step({go:true})` set only the second one because [the session map](../../../kiln/runtime/session.ts#L62) keys by the bare action name. [The native adapter](../../../kiln/native/abi.ts#L135-L146) already requires unique names.

**Today** keep each group within 32 actions per input device and use globally unique action names. **Change** diagnose the first out-of-range action and ambiguous names at compile time. Add a versioned wider record and qualified actions when needed. Test 31, 32 and 33 including a mixed pressed/released group.

### 7. A watch can stop one tick early

Starting at zero, the test adds 0.5 to a float resource each tick. `Run.speed >= 1` stopped on tick **1** while the debugger displayed **0.5**. The correct stop is tick **2**. [State display](../../../kiln/runtime/debugger.ts#L123-L131) decodes float slots. [Watch expressions](../../../kiln/runtime/debugger.ts#L198-L226) read resource slots through the integer view. Use one typed reader for display, conditions and bisection. Check negative floats, zero, threshold equality and an integer control. Until then, confirm stops against the displayed state or a scenario assertion.

## Documented limits with gameplay consequences

These examples record the original behavior. Plain `Entity` still names a reusable slot. The [checked reference example](target.kiln) now protects a stored target through despawn and reuse.

| Situation | What happened | Practical response |
|---|---|---|
| Target survives a despawn | A saved `Entity` read HP **7**, then raised `NoEntity` while absent, then read **99** from its replacement in slot 0. [Slots are reused](../../../kiln/src/life.ts#L13-L26) and [access checks presence](../../../kiln/src/entity.ts#L1-L12). | Today keep a separate spawn serial for long-lived targets. Add a checked reference containing slot and generation. Save the generations and invalidate references across world resets. |
| A draw export reads a gameplay event | Two ticks awarded **5** points. Inserting a draw call with `+Hit` between them awarded **0**. Of two events sent into capacity one, one was queued and one counted as dropped. [The next participating export advances the queue](../../../kiln/src/events.ts#L10-L22). | Keep gameplay queues off draw. Offer a read-only presentation view and checked overflow for critical events. Compare zero, one and several draws per tick. |
| A group runs out of room | The [tank example](../../../kiln/examples/hierarchy/tank.kiln#L32-L40) caught `PoolFull`. At capacities 1, 2 and 3 it left a hull, then a hull with turret, then a complete tank. A catch does not undo earlier commands. | Reserve entity and command capacity for the whole group before changing state. Test that a failed group leaves no entities, events or stored root ID. |
| The map grows by one column | On open maps, [`std.grid`](../../../kiln/std/grid.kiln#L1-L20) found a path across 16 × 16, then returned false for 17 × 16. The fixed search limit is 256 cells. | Distinguish an oversized search from an unreachable destination. Make capacity configurable and preserve deterministic tie-breaking. |

## Repeat the review

From the repository root with Bun dependencies installed in `kiln/`, run the following. The browser check uses the same [Playwright Chromium setup](../../../README.md) as Kiln's own browser tests. The optional native check uses a POSIX system with `c++` and C++17.

```sh
bun docs/reviews/2026-12-20/language.ts
bun docs/reviews/2026-12-20/probes.ts
bun docs/reviews/2026-12-20/persistence.ts
bun docs/reviews/2026-12-20/native.ts
```

[Headless probes](probes.ts) print one JSON object per observation, including the compiler results for the language examples. [Browser probes](persistence.ts) and [native preference probes](native.ts) create and remove temporary files. These scripts report behavior so future changes can be compared against the observations above. They do not require the defects to remain present.

### Verification before the persistence fix

- Bun 1.4.2 on Apple silicon macOS, Playwright 1.55.1 and Chromium 140. `bun test --timeout 60000` in `kiln/` passed **700 tests across 74 files**. The [VS Code extension](../../../editors/vscode/README.md) passed **13 tests** separately.
- `bun run native:test` passed the starter input test and a 7,461-tick Asteroids replay. `bun run spatial:test` matched browser and macOS state and final frame checks for Dropworks, Playground and Knockdown. These were same-build comparisons.
- The local clock example passed nine checks. I built the Android arm64 debug APK and verified its signature and alignment. I did not install or run the APK, test other desktop targets, or benchmark Godot or Unity.
