# Physics bake-off: Box3D vs Rapier (WebAssembly)

Box3D and Rapier were measured on the same falling-cube pile for Kiln. The criteria, in priority order, were determinism, the cost of syncing transforms into SoA columns, step speed, then size and maturity.

**Recommendation: Box3D, SIMD build (`box3d-simd.wasm`), linked into Kiln's sim module.** Details are [at the end](#recommendation).

## Environment and versions

| Thing | Version |
|---|---|
| Machine | Apple M1 Pro, macOS 15.7.3 |
| Bun | 1.4.2 |
| Box3D | `erincatto/box3d` commit `804557eb957ae77454c33f09b34a23bd4ffb0708` (2026-12-15), cloned to `vendor/box3d/` (git-ignored, 18 MB) |
| Emscripten | 7.0.5 (`brew install emscripten`) |
| Rapier | `@dimforge/rapier3d-compat`, `-simd-compat` and `-deterministic-compat`, all 0.21.0, gitHead `b716d375` |
| Playwright | 1.55.1, pinned because its browsers were already cached: Chromium 140.0.7339.186, Firefox 141.0, WebKit 26.0 |

These npm packages exist at 0.21.0: `rapier3d-compat`, `rapier3d-simd-compat`, `rapier3d-deterministic` and `rapier3d-deterministic-compat`. The bake-off uses the `-compat` builds, which have the wasm embedded and need only `await init()`.

## Reproduce

```sh
cd physics
bun install
git clone https://github.com/erincatto/box3d vendor/box3d && git -C vendor/box3d checkout 804557eb957ae77454c33f09b34a23bd4ffb0708
./box3d/build.sh          # needs emcc; the built .wasm files are committed, so skip this to reuse them
bun bench.ts > results-bun.json            # all N; or: bun bench.ts 1000
bun browser.ts > results-browser.json      # headless Chromium, Firefox, WebKit at N=1000
bun browser.ts --serve                     # or open http://localhost:8787/determinism.html in any browser by hand
```

## In Kiln: `device Physics`

The recommendation is now built: `kiln/examples/physics/cubes-physics.kiln` and `docs/kiln-physics.html` (`bun run physics` in `kiln/`). Box3D is not compiled into Kiln's module. It stays its own module, `box3d/box3d-kiln.wasm`, built by `box3d/build-kiln.sh` from `box3d/kiln.c` with the same flags as the bake-off plus `-sIMPORTED_MEMORY -sGLOBAL_BASE=16MB` and a fixed 160 MB memory. Both modules import one shared `WebAssembly.Memory`; Kiln's `extern handler box3d for Physics` turns each port into a wasm import that the host fills with Box3D's export of the same name. So the sync is still the bake-off's C loop writing into columns in the same linear memory: 0.015 ms for 1,000 bodies. Box3D's whole world is the memory range from 16 MB to its heap top, less its stack (dead between calls), which is what Kiln snapshots (as its nonzero 1 KB pages) and restores. `box3d/kiln.c` also has spheres, capsules, static and kinematic boxes, convex hulls, static triangle meshes, removal, raycasts and overlaps, contact events, hinge and distance joints with limits, motors and springs, and a tunable character mover; `box3d/kiln_mv.c` holds the exports that return several values (built with clang's multivalue ABI). See `kiln/README.md`, "Physics beyond boxes". Details: `kiln/README.md`, "Extern handlers and physics".

To rebuild after a Box3D bump: clone the pinned commit into `vendor/box3d` (see Reproduce), then `./box3d/build-kiln.sh`.

## Files

- `box3d/shim.c` is the C shim. It exports `world_create(n)`, `world_step(dt, substeps)`, `world_sync(cols)` (7 f32 SoA columns: px py pz qx qy qz qw), `world_resting()`, `world_destroy()` and `cols_alloc()`.
- `box3d/kiln.c` and `box3d/build-kiln.sh` build `box3d/box3d-kiln.wasm`, the Kiln extern handler (see above).
- `box3d/build.sh` runs plain `emcc`, not CMake. The flags mirror Box3D's CMake: C17, `-ffp-contract=off`, and `-msimd128 -msse2` for the SIMD path. Pthreads are left out, so the output is a single-threaded `-sSTANDALONE_WASM` module whose only imports are `fd_write`, `clock_time_get` and `emscripten_notify_memory_growth`, all stubbed in JS. I went with emcc over zig because the Box3D README documents emcc and emcc builds the SIMD variant directly. Both variants compiled on the first try with no source changes.
- `scene.js` holds the scene, both engine adapters, the FNV-1a hash and the run loop. It is shared by Bun and the browser.
- `bench.ts` runs each (variant, N) twice, each time as a fresh `bun` child process, so each run gets a fresh wasm instance.
- `determinism.html` and `browser.ts` run the browser check.
- `results-bun.json` and `results-browser.json` are the raw results behind the tables below.

## Scene and settings

The scene is identical in both engines:

- The ground is a static box, 0.5 m half-height with its top at y = 0.
- N unit cubes (half-extent 0.5, density 1, friction 0.6, restitution 0) are placed on a W×W grid with W = ceil(sqrt(N/10)). That gives 10 layers at 1.5 m spacing, starting at y = 1, with odd layers shifted by 0.5 m in x and z so cubes overhang and topple into a pile.
- Gravity is −9.81 and dt is 1/60.

Engine settings:

- **Box3D:** `b3World_Step(dt, 4)`, i.e. 4 sub-steps, with `workerCount = 1`. Everything else is `b3DefaultWorldDef`, so sleeping is on.
- **Rapier:** `world.step()` with default `IntegrationParameters`: `numSolverIterations = 4`, `numInternalPgsIterations = 1` and sleeping on. Rapier's four solver iterations are its sub-step equivalent.

How the steps are measured:

- **Timing:** 60 warmup steps, then 600 timed steps. Step and sync are timed separately with `performance.now()`. Medians include the settling phase and the later mostly-asleep phase, so the p95 reflects the busy part.
- **Sync, Box3D:** a C loop of `b3Body_GetTransform` writing into columns in the same linear memory. In Kiln, Box3D would be linked into the sim module, so this is the real cost.
- **Sync, Rapier:** a JS loop of `body.translation()` / `body.rotation()` per body into a `Float32Array`. Rapier's memory is a separate wasm instance from Kiln's, so the transforms always have to be copied across.
- **Hash:** FNV-1a over the u32 bits of all 7×N column floats, the same scheme as `stateHash` in `docs/kiln-cubes.html`. It is computed every tick. The tables report the hashes at ticks 60, 300 and 600, plus `chain600`, a hash over every per-tick hash from 1 to 600, which catches any divergence along the way.
- **Sanity:** "Resting" means |v| < 0.1 m/s and |ω| < 0.1 rad/s. Min y is the lowest cube *centre*; a cube lying on the floor reads about 0.499.

## Results

### Bun timings, sizes and sanity

| Variant | N | Step ms median / p95 | Sync ms median / p95 | Deterministic in Bun (2 fresh runs) | Bun = browsers (N=1k) | wasm raw / gzip | Resting / N at tick 660 | Min cube y at tick 660 |
|---|---|---|---|---|---|---|---|---|
| box3d-simd | 1,000 | **1.01** / 1.48 | **0.008** / 0.011 | yes | yes (Chromium, Firefox, WebKit) | **484,074 / 192,546** | 1000/1000 | 0.499 |
| box3d-scalar | 1,000 | 5.06 / 5.73 | 0.010 / 0.015 | yes | yes | 500,191 / 215,705 | 1000/1000 | 0.499 |
| rapier-compat | 1,000 | 4.71 / 5.42 | 0.069 / 0.090 | yes | yes | 3,082,103 / 1,170,526 | 1000/1000 | 0.499 |
| rapier-simd-compat | 1,000 | 2.29 / 3.08 | 0.069 / 0.088 | yes | yes | 3,292,228 / 1,147,471 | 993/1000 | 0.499 |
| rapier-deterministic-compat | 1,000 | 4.98 / 6.05 | 0.067 / 0.090 | yes | yes | 3,105,893 / 1,174,800 | 1000/1000 | 0.499 |
| box3d-simd | 5,000 | **7.39** / 12.14 | **0.047** / 0.075 | yes | not run (N=1k only) | – | 4995/5000 | 0.499 |
| box3d-scalar | 5,000 | 32.80 / 36.39 | 0.051 / 0.064 | yes | – | – | 4995/5000 | 0.499 |
| rapier-compat | 5,000 | 32.71 / 35.32 | 0.368 / 0.529 | yes | – | – | 5000/5000 | 0.499 |
| rapier-simd-compat | 5,000 | 18.15 / 20.94 | 0.372 / 0.590 | yes | – | – | 5000/5000 | 0.499 |
| rapier-deterministic-compat | 5,000 | 34.81 / 53.57 | 0.439 / 1.188 | yes | – | – | 5000/5000 | 0.499 |
| box3d-simd | 20,000 | **39.49** / 63.66 | **0.225** / 0.349 | yes | – | – | 19981/20000 | 0.499 |
| box3d-scalar | 20,000 | 156.10 / 175.95 | 0.228 / 0.350 | yes | – | – | 19981/20000 | 0.499 |
| rapier-compat | 20,000 | 164.22 / 200.85 | 3.286 / 7.332 | yes | – | – | 19972/20000 | 0.499 |
| rapier-simd-compat | 20,000 | 85.34 / 113.63 | 2.460 / 5.104 | yes | – | – | 19951/20000 | **−209.16 (one cube fell through the floor)** |
| rapier-deterministic-compat | 20,000 | 151.95 / 162.90 | 2.140 / 4.345 | yes | – | – | 19972/20000 | 0.499 |

The N=20,000 runs were practical but are far over a 16.7 ms frame for every variant. Means are in `results-bun.json`.

The sanity columns are taken after the full 60 + 600 run, which is tick 660. The browser runs stop at tick 600. At N=1k their sanity reads: Box3D 996/1000 resting, Rapier 1000/1000, rapier-simd 992/1000, and min y 0.499 for all.

### Hashes (N = 1,000)

The hashes were identical in Bun and in headless Chromium, Firefox and WebKit:

| Variant | Tick 60 | Tick 300 | Tick 600 | chain600 |
|---|---|---|---|---|
| box3d-simd | 12b6db8d | 01ba0a01 | 7e6ef0bd | 8384c223 |
| box3d-scalar | 12b6db8d | 01ba0a01 | 7e6ef0bd | 8384c223 |
| rapier-compat | 76495363 | f3987827 | d9aad595 | f921103e |
| rapier-deterministic-compat | 76495363 | f3987827 | d9aad595 | f921103e |
| rapier-simd-compat | cc4393d1 | e18ae223 | 78ffd642 | 6b8722be |

### Checks that ran and checks that did not

- **Ran:** the Bun determinism check (two fresh processes per variant and N, all 15 pairs identical) and the cross-host check in headless Chromium (V8), Firefox (SpiderMonkey) and WebKit (JavaScriptCore) via Playwright. All matched Bun.
- **Not run: wasmtime.** It is not installed on this machine. The shim also has no `main`, so a wasmtime run needs a small C driver that calls `world_create` / `world_step` / `world_sync` and prints the same FNV-1a hashes. To do it: `brew install wasmtime`, add that driver, build it with `emcc -sSTANDALONE_WASM` and run `wasmtime driver.wasm`. Compare the output with the hash table above.
- **Not run:** cross-host checks at N = 5,000 or 20,000. A different CPU architecture (x86-64) was not tested either.

## Surprises

1. **Box3D's SIMD build did not break determinism.** The SIMD and scalar builds give bit-identical hashes at every N, and the SIMD build is about 4–5× faster. It is also the smaller binary.
2. **Rapier's deterministic build produced exactly the same hashes as the plain `rapier3d-compat`** at all three N values on this host, at about the same speed: ±10%, faster at 20k and slower at 1k and 5k. So the deterministic build was *not* much slower. Its value is a guarantee across hosts and architectures that this test can't distinguish from the default build. Both Rapier builds also matched across V8, SpiderMonkey and JSC.
3. **rapier3d-simd-compat let one cube tunnel through the ground at N = 20,000.** It first went below y = 0 at tick 296 and was at y = −209 by tick 660. The run is deterministic: both runs and a separate re-run showed the same thing. The SIMD build also gives different hashes from the scalar Rapier builds, so it is effectively a different simulation.
4. **Every build worked.** Box3D compiled on the first attempt with emcc, without its CMake and without pthreads.

## Recommendation

**Box3D, SIMD build, compiled into Kiln's sim wasm.**

1. **Determinism.** Both engines were bit-identical across fresh instances and across Bun, Chromium, Firefox and WebKit, so neither loses on the core property. Box3D has two extra points in its favour. Its CMake disables FP contraction on purpose, and its SIMD build matched its scalar build bit for bit, so Kiln doesn't have to give up speed to stay deterministic. Rapier's fast SIMD build diverges from its own deterministic build, and it is the only variant that failed the sanity check.
2. **Sync cost.** Box3D runs in the same linear memory as Kiln's columns, so the sync is a C loop: 0.23 ms for 20k bodies. Rapier lives in its own wasm instance and is reached through per-body JS calls that allocate, costing 2.1–3.3 ms median and up to 7.3 ms p95 for 20k bodies, about 8–15× more. That spends 13–44% of a 16.7 ms frame before any physics runs, and it scales with N. There is no Rapier bulk-transform API in 0.21's JS bindings; adding one would mean writing Rust.
3. **Step speed.** box3d-simd is the fastest at every N: 1.0 / 7.4 / 39 ms, against Rapier's best (simd) at 2.3 / 18 / 85 ms and the deterministic Rapier build at 5.0 / 35 / 152 ms. Against the deterministic Rapier build, the like-for-like comparison, Box3D is about 3.8–4.9× faster.
4. **Size and maturity.** Box3D is about 0.48 MB raw / 0.19 MB gzip, against about 3.1 MB / 1.17 MB for Rapier, roughly 6× smaller. Maturity is Rapier's one advantage: Box3D is alpha (v0.1.0), first released in June 2026, and its API will change. Pin the commit and keep `shim.c` as the only place that touches the Box3D API.

Caveats: these results come from one machine (Apple Silicon). Kiln should add an x86-64 host to the replay-hash CI before relying on cross-architecture determinism. The wasmtime run and cross-host checks at higher N are still to do.
