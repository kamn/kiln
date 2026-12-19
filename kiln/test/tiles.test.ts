// Tile maps at compile time (src/tiles.ts): the three tileset asset forms, per-gid rows from tile properties,
// and the tile demo running deterministically. Drawing is checked on the page (test/pages.test.ts).
import { test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compile } from "../src/compile";
import { runTests } from "../src/cli";

test("tileset assets: an image with a size, a map's embedded tileset, an external .tsj; rows per gid", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kiln-tiles-"));
  const set = { tilewidth: 8, tileheight: 8, tilecount: 4, columns: 2, image: "../art/t.png", margin: 1, spacing: 2,
    tiles: [{ id: 0, properties: [{ name: "kind", type: "string", value: "Solid" }, { name: "hp", type: "int", value: 3 }] }, { id: 2, type: "OneWay" }] };
  mkdirSync(join(dir, "sets"));
  writeFileSync(join(dir, "sets/set.tsj"), JSON.stringify(set));
  writeFileSync(join(dir, "ext.tmj"), JSON.stringify({ tilesets: [{ firstgid: 5, source: "sets/set.tsj" }] }));
  writeFileSync(join(dir, "emb.tmj"), JSON.stringify({ tilesets: [{ firstgid: 1, ...set, image: "t.png" }] }));
  const src = `use std.tiles
asset a tileset "art/t.png" 16 16
asset b tileset "emb.tmj"
asset c tileset "ext.tmj"
record Info { kind:TileKind hp:i32 }
data info Info[] tileset "ext.tmj"
test rows { }  [ info len  info 5 at .hp  info 7 at .kind  info 0 at .kind ]  =>  { 9 3 OneWay Open } ;
test kinds { }  [ info 5 at .kind ]  =>  { Solid } ;
`;
  const c = compile(src, { dir, tests: true });
  expect(c.errors).toEqual([]);
  expect(c.assets!.map(a => [a.path, a.kind, a.tileset])).toEqual([
    ["art/t.png", "image", { tw: 16, th: 16, firstgid: 1, margin: 0, spacing: 0, columns: 0 }],
    ["t.png", "image", { tw: 8, th: 8, firstgid: 1, margin: 1, spacing: 2, columns: 2 }],
    ["art/t.png", "image", { tw: 8, th: 8, firstgid: 5, margin: 1, spacing: 2, columns: 2 }],   // the .tsj's image, relative to the .kiln
  ]);
  expect((await runTests(c)).filter(r => r.status !== "pass")).toEqual([]);
  expect(compile(`asset a tileset "art/t.png" 16 0\n`, { dir }).errors[0].error).toBe("K100 syntax");
  expect(compile(`asset a tileset "set.wav" 16 16\n`, { dir }).errors[0].error).toBe("K100 syntax");
});
