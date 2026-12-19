// Freeze the current walk.kiln as a named build, so saved bugs keep replaying after the game is fixed.
//
//   bun run examples/walk/freeze.ts [id=walk-v1]
//
// Writes bugs/builds/<id>/walk.kiln (the source), walk.wasm (the compiled module the bugs were found on)
// and build.json (sha256 of both). Every bug file without a "build" field is tagged with this id.
// A bug always replays on its own build: walk.test.ts, and the page's Bug replays menu.
import { mkdirSync, readdirSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { BUGS, BYTES, SRC } from "./hunt";

const id = Bun.argv[2] ?? "walk-v1";
const dir = BUGS + "builds/" + id + "/";
if (existsSync(dir)) throw new Error(`build ${id} already exists; frozen builds are never overwritten. Pick a new id.`);
mkdirSync(dir, { recursive: true });
const source = await Bun.file(SRC).text();
const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
await Bun.write(dir + "walk.kiln", source);
await Bun.write(dir + "walk.wasm", BYTES);
await Bun.write(dir + "build.json", JSON.stringify({ id, wasmSha256: sha(BYTES), sourceSha256: sha(source), frozenAt: new Date().toISOString() }, null, 2) + "\n");

const tagged: string[] = [];
for (const f of readdirSync(BUGS).filter(f => f.endsWith(".json"))) {
  const b = await Bun.file(BUGS + f).json();
  if (b.build) continue;
  await Bun.write(BUGS + f, JSON.stringify({ ...b, build: id }, null, 2) + "\n");
  tagged.push(b.name);
}
console.log(JSON.stringify({ ok: true, build: id, wasmBytes: BYTES.length, wasmSha256: sha(BYTES), tagged }));
