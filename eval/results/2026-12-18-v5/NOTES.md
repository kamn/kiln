# Eval v5 (2026-12-18): harder tasks, 4 × 3 fresh solver runs

Official (frozen compiler c1f4e9a): 10/12 pass, mean 99.9. Every run passed every held-out check (1059/1059 in total).
dungeon-1 and dungeon-2 failed only `critic/frozen-state`: they keep all state in resources, and the critic hashed
component columns only. That was a false positive. Fixed after the run (`Session.liveHash` = columns + resource
fields, used by `kiln grade` and the MCP critic); with it both grade 100, so 12/12.

Access audit: no solver read the repo, heldout, references or the frozen compiler (only the wrapper was run).
convoy-1 and convoy-2 drove their own built wasm from a Node script, finding the input layout by probing memory.

Friction the solvers reported (candidates for language/docs work):
- Tests can't run `tick` with a World, scripted input, UI words or Box3D ports; most solvers couldn't play their game.
- Input record layout isn't documented for headless driving.
- Docs don't say whether `Physics.remove` before despawn is safe (body ids reused LIFO).
- Private names still clash across modules (K122, `walk` vs std.grid); `i=` doesn't work on enums; `pick` is reserved.
