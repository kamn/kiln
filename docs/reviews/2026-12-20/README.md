# What Kiln should add next

20 December 2026 UTC · Kiln 0.1.0 · [Godot 4.8](https://godotengine.org/download/archive/4.8-stable/) · [Unity 6.7 LTS](https://unity.com/blog/unity-6.7-lts-is-now-available)

[Language changes and example](language.md) · [20 engine and editor workflows](engine.md) · [Findings and checks](findings.md)

**Make it safe to change a game that already has players. Then make it easy to build a second level from the first.** Kiln can already simulate, draw, test and replay a game. Its two biggest gaps are preserving the meaning of saved data across builds and letting authors reuse a complete game object with predictable overrides.

| Priority | What to build | How to tell it works |
|---|---|---|
| **1. Protect progress and input** | Preserve component identity on reload, check snapshot types, validate migrations, version recorded inputs, catch overlapping controls and document each host's save policy. | Reloading unchanged code preserves the entire tank. An incompatible recording stops before tick one. An old save upgrades correctly or stays untouched. |
| **2. Strengthen the language** | Support structured resource fields, constants in array capacities, qualified imports and safe long-lived entity references. | Store the hit from the physics demo as one typed value. Import two libraries that both export `lerp`. A recycled enemy slot cannot inherit an earlier target lock. |
| **3. Make reusable objects easy** | Build typed templates from existing data tables, spawn commands and parent links. Add an inspector and scene lifecycle hooks. | Place two variants of one three-part tank. Edit a shared default, preserve the override and spawn either the complete group or nothing. |

**Persistence follow-up.** The working tree now reads old native profiles by field name. Adding `lives` to a 37-point profile keeps 37 and the next point saves 38. The browser and snapshot fixes are detailed in [the follow-up](findings.md#persistence-follow-up). Input recordings still have their original limitations. [The language follow-up](language.md) includes the five implemented changes and a runnable example.

**Scope.** The review includes the Android branch and local browser and clock work. All 700 Kiln tests passed. I repeated the [targeted checks](findings.md) on `main`, the Android branch commit and the working tree. They exposed additional failures including a recorded left move playing back as right and a 33rd button triggering the first one. The Godot and Unity comparison uses official documentation. Only Kiln was run.

## What to keep

Kiln's [typed stack language](../../../kiln/SKILL.md) checks each function, called a word, against the values it consumes and produces, the devices it can use and the errors callers must handle. Game code controls system order. The compiler emits WebAssembly. [Contracts and properties](../../../kiln/skill/testing.md), [proofs for supported operations](../../../kiln/skill/proofs.md), snapshots and the [rewindable debugger](../../../kiln/mcp/README.md) let a developer or agent turn a failing run into a repeatable test.

Godot can [run scripts headlessly](https://docs.godotengine.org/en/stable/tutorials/editor/command_line_tutorial.html). Unity has [Edit Mode and Play Mode tests](https://docs.unity.com/en-us/engine/6000.7/manual/programming-environment/test-framework-introduction). Kiln's particular advantage is how its type checker, recorded inputs, state comparisons and counterexamples work together. Keep gameplay decisions on fixed ticks. Let hosts handle devices, storage and rendering.

## What Godot and Unity make easier

**Godot** lets a developer save a [tree of nodes](https://docs.godotengine.org/en/stable/getting_started/step_by_step/nodes_and_scenes.html) as a scene, then [instantiate it with local overrides](https://docs.godotengine.org/en/stable/getting_started/step_by_step/instancing.html). A scene might represent one door, a player or an entire level. [Resources](https://docs.godotengine.org/en/stable/tutorials/scripting/resources.html) hold shared data. [Exported properties](https://docs.godotengine.org/en/stable/tutorials/scripting/gdscript/gdscript_exports.html) expose tuning knobs to an author in the inspector.

**Unity** combines [GameObjects and components](https://docs.unity.com/en-us/engine/6000.7/manual/working-with-gameobjects/unity-components/components) with [C# scripts](https://docs.unity.com/en-us/engine/6000.7/manual/scripting/get-started/intro-to). [Nested Prefabs](https://docs.unity.com/en-us/engine/6000.7/manual/working-with-gameobjects/prefabs/nested) keep reusable parts linked. [Overrides](https://docs.unity.com/en-us/engine/6000.7/manual/working-with-gameobjects/prefabs/override/prefab-instance-overrides) let a specific instance differ. [ScriptableObjects](https://docs.unity.com/en-us/engine/6000.7/manual/scripting/get-started/fundamental-unity-types/scriptable-object) let many instances share one data asset.

**Kiln** uses [`scene`](../../../kiln/src/scene.ts) for mode dispatch such as Title, Play and Game Over. [`resource`](../../../kiln/src/resources.ts) means one mutable piece of simulation state. The closer equivalents to reusable content are immutable [`data` tables](../../../kiln/skill/arrays-data.md), ordinary words, `Cmd` and [`Parent`](../../../kiln/skill/world.md). The local browser [stage](../../../kiln/runtime/stage.ts) already has a visual hierarchy. Keep these meanings distinct.

### How an author writes the same moving object

| Task | Godot with GDScript | Unity with C# | Kiln today |
|---|---|---|---|
| Give it a speed | Declare a variable with an [optional static type](https://docs.godotengine.org/en/stable/tutorials/scripting/gdscript/static_typing.html). | Declare a field on a [script component](https://docs.unity.com/en-us/engine/6000.7/manual/scripting/get-started/inspecting-scripts). | Declare a field on a component such as `Hull`. A system names the inputs and outputs it needs. |
| Expose speed for tuning | Add [`@export`](https://docs.godotengine.org/en/stable/tutorials/scripting/gdscript/gdscript_exports.html). | Use a serializable field, including a private field marked [`[SerializeField]`](https://docs.unity.com/en-us/engine/6000.7/script-reference/unityengine/serializefield). | Edit a typed data row or spawn argument. A shared inspector for defaults and instance overrides is the missing step. |
| Move on a fixed step | Implement [`_physics_process`](https://docs.godotengine.org/en/stable/tutorials/scripting/idle_and_physics_processing.html). | Implement [`FixedUpdate`](https://docs.unity.com/en-us/engine/6000.7/script-reference/unityengine/monobehaviour/fixedupdate). | The host calls `tick`. The tank runs `[ drive ] each`, then `[ swivel ] each`, then `follow-parents`. The order is visible in one place. |

### A small test of the idea

This compiles today. The heavy tank changes its speed and inherits the scout's turn rate. All three tests passed. Together they caught all three changes that `kiln mutate` introduced deliberately.

```kiln
record HullSpec { speed:f32 turn:f32 }
data defaults HullSpec[] { 30.0 0.5 }
: scout ( -- HullSpec ) defaults 0 at ;
: heavy ( -- HullSpec ) scout 15.0 >>speed ;

test heavy-turns { } [ heavy .turn ] => { 0.5 } ;
test heavy-slower { } [ heavy .speed ] => { 15.0 } ;
test scout-unchanged { } [ scout .speed ] => { 30.0 } ;
```

The harder case is [the existing tank](../../../kiln/examples/hierarchy/tank.kiln). It assembles a hull, turret and muzzle with three spawn calls. At capacity two it leaves a tank without its muzzle. Catching `PoolFull` leaves earlier commands queued. Even at capacity three, [hot-reloading unchanged code](findings.md) clears the `Muzzle` marker while keeping the entity alive.

**First authoring project.** Give a template a stable content ID, typed defaults and named children. Generate ordinary Kiln spawn words and a list of editable fields. Validate missing parents, cycles, types and overrides at build time. Reserve capacity for the whole group before issuing commands. Preview a selected instance with the existing renderer and show which values came from the template. Keep changes in text so a person and an agent can review the same diff.

Test two variants, a level reload, an undersized pool, a removed child, and a save after a target despawns. Vary the number of rendered frames between ticks and compare the resulting simulation. This exercise tests the value of the proposed editor before committing to a full visual workspace.

## Language changes in order

The list below records the original recommendations. The [language follow-up](language.md) covers structured resources, named array capacities, persistence for records and arrays, checked references and import aliases. The proposals about events, library collections and general authoring tools remain separate.

1. **Allow structured state.** [The physics example](../../../kiln/examples/physics/playground.kiln#L61) splits a hit position into `x`, `y` and `z`. A resource field accepts `Point[2]` and rejects a single `Point` or `v2`. The fieldless enum passed. The payload enum failed. Start with vectors and records. Give their fields stable names, type metadata and reset values. Then add tagged payloads. Extend persistent storage only after old saves have a tested migration path.
2. **Make module and collection sizes easier to maintain.** `i32[8]` passes and `i32[SLOTS]` fails even with `const SLOTS 8`. Resolve positive integer constants at compile time and keep the [existing size checks](../../../kiln/src/arrays.ts#L1-L25). Add optional import aliases while preserving [private helpers and public collision errors](../../../kiln/skill/modules-std.md). Use named fields or editor hints for long constructors with repeated types.
3. **Give long-lived references an identity.** Keep `Entity` as the fast slot index for a system. Add a checked slot and generation pair for quest targets, delayed attacks and attachments. [Godot checks object validity](https://docs.godotengine.org/en/stable/classes/class_object.html). Unity's optional [Entities package](https://docs.unity3d.com/Packages/com.unity.entities@1.4/api/Unity.Entities.Entity.html) uses an index and a version. Add deferred component changes only when a real game needs them. The current [world mask](../../../kiln/src/life.ts#L138) supports 31 component types.
4. **Make timing explicit.** [Godot signals](https://docs.godotengine.org/en/stable/getting_started/step_by_step/signals.html) and [UnityEvents](https://docs.unity.com/en-us/engine/6000.7/script-reference/unityengine/events/unityevent1) connect producers to callbacks. Kiln's [event queues](../../../kiln/skill/events-queries.md) advance on the next export that needs them. Protect gameplay events from draw calls. Add read-only observation and a checked overflow option. Model delays as tick counters and explicit states that survive rewind. [GDScript `await`](https://docs.godotengine.org/en/stable/tutorials/scripting/gdscript/gdscript_basics.html) and [Unity coroutines](https://docs.unity.com/en-us/engine/6000.7/manual/scripting/coroutines-section/coroutines) illustrate the authoring need.
5. **Grow the library around real workloads.** [GDScript typed dictionaries](https://docs.godotengine.org/en/stable/tutorials/scripting/gdscript/gdscript_basics.html#typed-dictionaries) and [Unity dictionary serialization](https://docs.unity.com/en-us/engine/6000.7/manual/programming-environment/code-reload-serialization/script-serialization/dictionaries) make keyed data convenient. Start with bounded maps and sets with specified iteration order, full-capacity errors and snapshot tests. Add array generators to `prop` so inventories can be tested at zero, one and full capacity. Try a timer library and an enum-based state machine before adding general coroutine syntax.

## Improvements for people and coding agents

**Show the stack at the cursor.** The [language server](../../../kiln/src/lsp.ts#L1-L4) currently publishes diagnostics. For a token such as `>>speed`, show `HullSpec f32 → HullSpec`, the definition, and any device access or error it adds. Offer the same data as JSON to the CLI and MCP. [Inline quotations](../../../kiln/skill/quotations-generics.md) already [propagate effects to the caller](../../../kiln/src/combinators.ts#L10-L13). Show where each effect originated, especially inside library calls.

**Correct the feature list before designing more syntax.** The [authoring guide's missing features](../../../kiln/SKILL.md#L772) include enum resources and float proofs. A fieldless enum worked in the probe, and `kiln prove` proved that doubling a non-NaN float by multiplication agrees with adding it to itself. The [proof guide](../../../kiln/skill/proofs.md#L139-L156) covers limits. The [website roadmap](../../kiln-guide.template.html#L928-L942) also proposes a typed loader. [Typed bindings](../../../kiln/src/bindings.ts) already generate columns and resource interfaces for the tank. Distinguish the remaining loader and layer-selection work from what ships today.

**Measure a realistic edit.** Extend the [agent evaluation](../../../eval/README.md) with a two-stage task. Build the tank, save a run, then add the heavy variant while keeping the first variant and its save valid. Record incorrect first attempts, compiler retries and whether hidden checks catch a lost child, an unintended override and a changed replay. Use the result to decide whether a larger scene editor would save more work than improving text tools.
