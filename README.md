# Kiln

A typed stack language for game simulation, built for AI agents to write. It compiles to WebAssembly and runs headless by default. Every word declares its stack effect, the devices it needs (`+Time`) and the errors it can raise (`!NoEntity`), and the compiler checks all three. Simulations are deterministic, so tests, property tests, replays and state hashes reproduce exactly.

**[Play the demos and read the guide →](https://kamn.github.io/kiln/)**

```kiln
system fall ( p:Pos v:Vel -- Pos Vel ) +Time
  ensures [ drop above-floor ]
  v.y  G Time.dt f*  f-  :> vy
  p.y  vy Time.dt f* f+  vy  bounce-floor  :> vy2 :> y
  p y >>y   v vy2 >>y ;
```

## Status

Version 0.x. Expect breaking changes. The meanings of the error codes (K-codes) stay fixed.

| Target | Status |
|---|---|
| Headless (Bun) | supported: tests, props, replays, `play`, `critic`, `prove` |
| Web (one HTML file, WebGPU with WebGL2 fallback) | supported |
| Native desktop (Linux, macOS, Windows via SDL3) | preview |
| Android (arm64 APK via SDL3, no Gradle) | preview |

The code in this repository is written by AI agents and reviewed by the owner.

## Quickstart

Needs [Bun](https://bun.sh) 1.2 or later.

```sh
git clone https://github.com/kamn/kiln && cd kiln/kiln
bun install
bun link                                   # optional: puts `kiln` on your PATH

kiln new mygame --2d                       # or: bun src/cli.ts new mygame --2d
kiln test mygame/game.kiln                 # type-check and run its tests headless
kiln build mygame --target web             # mygame/build/mygame.html, one self-contained file
```

`kiln --help` lists every command. Every command prints one JSON object per line.

## For agents

Load [`kiln/SKILL.md`](kiln/SKILL.md). It teaches the language and links one file per topic in [`kiln/skill/`](kiln/skill/). Every code block in those files is compiled and tested. For editing inside this repository, [`.claude/settings.json`](.claude/settings.json) registers a hook that checks and tests every `.kiln` file after it is saved. [`kiln/mcp/`](kiln/mcp/) provides an MCP server for headless play sessions, snapshots and the debugger.

## Repository

| Path | What |
|---|---|
| [`kiln/`](kiln/) | compiler (`src/`), standard library (`std/`), engine runtime (`runtime/`), native player (`native/`), MCP server, tests. [`kiln/README.md`](kiln/README.md) documents the internals |
| [`physics/`](physics/) | Box3D compiled to WebAssembly for 3D physics |
| [`editors/vscode/`](editors/vscode/) | VS Code extension: syntax highlighting, format on save, diagnostics |
| [`docs/`](docs/) | the website: guide, examples and playable demos |
| [`eval/`](eval/) | the agent eval: tasks, held-out suites, planted-bug variants, results |

Run the tests with `cd kiln && bun test`. The browser tests are skipped unless Chromium is installed (`bunx playwright@1.55.1 install chromium`).

## License

[MIT](LICENSE). Games you make with Kiln are yours, under any license you choose. The runtime embedded in a built game is covered by the MIT license, so keep its notice.
