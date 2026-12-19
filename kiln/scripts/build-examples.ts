// Builds docs/kiln-examples.html: every example program, its real source, compiled and tested at build time.
//   bun run examples
// The page is static and opens as a local file; the numbers on it (wasm bytes, tests passing) come from this run.
import { compile } from "../src/compile";
import { runTests } from "../src/cli";

const root = new URL("..", import.meta.url).pathname;
const EXAMPLES = [
  { file: "examples/lang/ship.kiln", title: "Enums and match", tags: ["enum", "match", "system"],
    blurb: "A ship that is Alive or Dead with a countdown. Exhaustive match: leaving out an arm is a compile error (K108)." },
  { file: "examples/lang/records.kiln", title: "Records", tags: ["record", "fields"],
    blurb: "Flat value records with field reads (.a), writes (>>a), nesting, and records as component columns." },
  { file: "examples/lang/rng.kiln", title: "Handlers, layers, provide", tags: ["handler", "layer", "provide"],
    blurb: "A seeded xorshift random generator written in Kiln. Its state lives in the snapshot, so replays reproduce it." },
  { file: "examples/cubes.kiln", title: "Bouncing cubes", demo: "kiln-cubes.html", tags: ["systems", "input", "UI", "contracts", "particles"],
    blurb: "The stress-test demo: falling and bouncing cubes, steering input, a GPU-drawn HUD with a Burst button that throws GPU particles, contracts and an invariants export." },
  { file: "examples/scenes/scenes.kiln", title: "Scenes and menus", tags: ["scene", "UI", "Rng"],
    blurb: "Title, play, game over and back. Each scene has its own tick and UI; the current scene is part of the hashed state." },
  { file: "examples/asteroids/asteroids.kiln", title: "Asteroids", demo: "kiln-asteroids.html", tags: ["spawn/despawn", "pairs", "event", "resource", "count", "audio", "particles"],
    blurb: "A playable game: ships, bullets and rocks that spawn, split and despawn. Collision pairs emit Hit and Crash events; readers score into resources, split rocks, play sounds and throw particle bursts; a count query caps the rocks." },
  { file: "examples/ui/menu.kiln", title: "UI menus and focus", demo: "kiln-ui.html", tags: ["UI", "focus", "grid", "bar"],
    blurb: "Title, settings and play screens driven entirely by keyboard or gamepad focus, with a grid of bars, disabled buttons and theme variations." },
  { file: "examples/physics/cubes-physics.kiln", title: "Physics with Box3D", demo: "kiln-physics.html", tags: ["extern handler", "Box3D"],
    blurb: "Cubes that pile and stack, simulated by Box3D in shared memory through an extern handler, plus a seeded random burst." },
  { file: "examples/physics/playground.kiln", title: "Physics playground", demo: "kiln-physics2.html", tags: ["Box3D", "shapes", "spawn/despawn"],
    blurb: "Boxes, spheres and capsules in one Box3D pile, a body per entity made at spawn." },
  { file: "examples/walk/walk.kiln", title: "Walking simulator", demo: "kiln-walk.html", tags: ["collision", "camera", "bug replay"],
    blurb: "First-person walking among rocks and trees. Two collision bugs were found headless, frozen on build walk-v1, then fixed here." },
  { file: "examples/grid/chase.kiln", title: "Modules and the std library", tags: ["use", "std.grid", "std.tween", "A*"],
    blurb: "An agent walks a maze corner to corner along A* paths from std.grid, gliding between cells with std.tween easing. Three imports, no copied code." },
  { file: "examples/audio/balls.kiln", title: "Audio", demo: "kiln-audio.html", tags: ["audio", "emits"],
    blurb: "Balls that bounce with sounds, hum voices whose pitch follows speed, and music; tests assert the sounds with emits." },
  { file: "examples/assets/assets.kiln", title: "Assets, camera, skeletal animation", demo: "kiln-assets.html", tags: ["asset", "mesh", "skinned", "bone-pos", "camera"],
    blurb: "A meadow with skinned glTF foxes that walk and run at speed-matched rates with a crossfade, a glow on a bone found with bone-pos, sprite trees and a chase camera, interpolated between ticks." },
  { file: "examples/hierarchy/tank.kiln", title: "Entity hierarchy", tags: ["Parent", "Local", "follow-parents"],
    blurb: "A tank whose turret swivels on its hull and whose muzzle rides the turret's barrel: Parent links, rotated Local offsets, parents updated before children, and a despawn of the hull that takes the whole tank with it." },
  { file: "examples/collections/walker.kiln", title: "Data-driven level", tags: ["arrays", "data tables", "Tiled"],
    blurb: "A walker follows waypoints from a JSON table, slows on the mud tiles of a Tiled map and collects the coins and slimes on its object layer into a fixed-capacity bag." },
  { file: "examples/text/hud.kiln", title: "Text: HUD and leaderboard", tags: ["Text", "std.text", "std.sort", "UI"],
    blurb: "A score HUD built from runtime text: the score with thousands separators, the time as mm:ss and the hit rate as a percentage, plus a leaderboard sorted by score with a stable tie order. Every string is formatted in wasm, the same bytes on every host." },
  { file: "examples/tiles/tiles.kiln", title: "Tile maps", demo: "kiln-tiles.html", tags: ["tileset", "std.tiles", "Tiled", "camera"],
    blurb: "A side-scrolling platformer on a Tiled map: tile layers drawn from the data tables with one instanced draw, a parallax background, tile-move collision with one-way planks, coins from an object layer, bricks that break, and a following camera." },
  { file: "../eval/results/2026-12-17-v2/garden-1/solution.kiln", title: "Garden (written by an agent)", tags: ["eval", "agent-written"],
    blurb: "Written by a fresh agent from SKILL.md and a behaviour spec only. It compiled first try and passed all 28 hidden checks." },
];

const items = [];
for (const e of EXAMPLES) {
  const path = root + e.file, dir = path.replace(/[^/]+$/, "");
  const source = await Bun.file(path).text();
  const build = compile(source, { dir });
  if (build.errors.length) throw new Error(`${e.file} does not compile: ${JSON.stringify(build.errors[0])}`);
  const withTests = compile(source, { dir, tests: true });
  const results = withTests.errors.length ? [] : await runTests(withTests);
  const passed = results.filter(r => r.status === "pass").length;
  if (passed !== results.length) throw new Error(`${e.file}: ${results.length - passed} Kiln tests fail`);
  items.push({ ...e, source: source.trimEnd(), lines: source.trimEnd().split("\n").length, wasmBytes: build.bytes!.length, tests: results.length });
  console.log(JSON.stringify({ file: e.file, lines: items.at(-1)!.lines, wasmBytes: build.bytes!.length, tests: `${passed}/${results.length}` }));
}

const page = root + "../docs/kiln-examples.html";
let html = await Bun.file(root + "../docs/kiln-examples.template.html").text();
html = html.replace("/* kiln:examples */[]", JSON.stringify(items).replace(/</g, "\\u003c"))
           .replace("<!-- kiln:built -->", new Date().toISOString().slice(0, 10));
await Bun.write(page, html);
console.log(JSON.stringify({ ok: true, page: "docs/kiln-examples.html", examples: items.length }));
