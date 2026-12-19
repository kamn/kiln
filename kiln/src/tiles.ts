// Tilesets: what the tile renderer (runtime/kinds/tiles.ts) needs to turn a gid into a tile of an image, and the
// per-gid rows a game reads its tile properties from. The collision words are Kiln (std/tiles.kiln).
//
//   asset terrain tileset "art/tiles.png" 16 16       # an image cut into 16 x 16 tiles, row by row; gid 1 is tile 0
//   asset terrain tileset "levels/one.tmj"            # the map's first tileset (embedded, or an external .tsj)
//   asset terrain tileset "levels/terrain.tsj"        # a Tiled tileset file
//   data info TileInfo[] tileset "levels/one.tmj"     # one row per gid (row 0 = empty), fields from tile properties
//
// A tileset asset is an image asset (same handle numbering, the host loads the image) whose compile().assets entry
// also has tileset: { tw, th, firstgid, margin, spacing, columns }; columns 0 means "as many as fit the image".
// One tileset per map: gids from a second tileset of the same map are not drawn (their tile index is past the image).
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize, relative, resolve } from "node:path";

export type TilesetInfo = { tw: number; th: number; firstgid: number; margin: number; spacing: number; columns: number };
export type TileProps = Map<string, unknown>; // property name -> value; "class" is the tile's class (or type)
type Bad = (msg: string, fix: string) => never;

const abs = (dir: string | undefined, file: string) => [dir, process.cwd()].filter(Boolean).map(x => resolve(x!, file)).find(existsSync);
const json = (path: string, bad: Bad) => { try { return JSON.parse(readFileSync(path, "utf8")); } catch (e: any) { return bad(`${path}: ${e.message}`, "save the file again from Tiled as JSON (.tmj / .tsj)"); } };

// the first tileset of a .tmj (embedded, or its external .tsj), or a .tsj itself; image: relative to the .kiln dir
export function readTileset(dir: string | undefined, file: string, bad: Bad) {
  const path = abs(dir, file) ?? bad(`no file ${file}`, `put it at ${resolve(dir ?? process.cwd(), file)} (paths are relative to the .kiln file)`);
  let t = json(path, bad), at = path, firstgid = 1;
  if (/\.tmj$/i.test(file)) {
    const ts = t.tilesets?.[0] ?? bad(`${file} has no tileset`, "add a tileset to the map in Tiled");
    firstgid = ts.firstgid ?? 1;
    if (ts.source) {
      if (!/\.(tsj|json)$/i.test(ts.source)) bad(`${file} uses the external tileset ${ts.source}, which is not JSON`, "in Tiled, export the tileset as .tsj (JSON), or embed it in the map");
      at = abs(dirname(path), ts.source) ?? bad(`${file} uses ${ts.source}, which is missing`, "put the .tsj next to the map, or embed the tileset");
      t = json(at, bad);
    } else t = ts;
  }
  if (!t.image) bad(`the tileset in ${file} has no single image (an image-collection tileset)`, "use a tileset based on one image");
  if (!(t.tilewidth > 0 && t.tileheight > 0)) bad(`the tileset in ${file} has no tilewidth/tileheight`, "set the tile size in Tiled");
  const base = dir ? resolve(dir) : process.cwd();
  const image = relative(base, normalize(join(dirname(at), t.image))).split("\\").join("/");
  const props = new Map<number, TileProps>(); // tile id -> its properties
  for (const tile of t.tiles ?? []) {
    const p: TileProps = new Map((tile.properties ?? []).map((x: any) => [x.name, x.value]));
    if (tile.type ?? tile.class) p.set("class", tile.type ?? tile.class);
    props.set(tile.id, p);
  }
  const info: TilesetInfo = { tw: t.tilewidth, th: t.tileheight, firstgid, margin: t.margin ?? 0, spacing: t.spacing ?? 0, columns: t.columns ?? 0 };
  return { image, info, count: t.tilecount ?? 0, props };
}

// asset name tileset "image.png" W H, or asset name tileset "map.tmj" / "set.tsj": the image to load and its grid
export function tilesetAsset(dir: string | undefined, a: { path: string; tileset?: { tw: number; th: number } }, bad: Bad): { path: string; info: TilesetInfo } {
  if (a.tileset) return { path: a.path, info: { ...a.tileset, firstgid: 1, margin: 0, spacing: 0, columns: 0 } };
  const t = readTileset(dir, a.path, bad);
  return { path: t.image, info: t.info };
}

// rows for data T[] tileset "map.tmj": gid 0 .. firstgid + tilecount - 1, each the tile's properties by field name
export function tilesetRows(dir: string | undefined, file: string, bad: Bad): TileProps[] {
  const t = readTileset(dir, file, bad);
  if (!t.count) bad(`the tileset in ${file} has no tilecount`, "save the tileset again from Tiled");
  return Array.from({ length: t.info.firstgid + t.count }, (_, gid) => t.props.get(gid - t.info.firstgid) ?? new Map());
}
