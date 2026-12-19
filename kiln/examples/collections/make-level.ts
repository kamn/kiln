// Writes levels/meadow.tmj, a tiny Tiled map (the JSON format Tiled saves as .tmj), and levels/path.json:
//   bun run examples/collections/make-level.ts
// ground: a 12 x 8 tile layer (1 grass, 2 mud, 3 stone path); spawns: an object layer of coins and slimes.
// Open the .tmj in Tiled to edit it by hand; walker.kiln reads both files at compile time (src/data.ts).
const W = 12, H = 8, TILE = 16;
const ground = Array.from({ length: W * H }, (_, i) => {
  const x = i % W, y = Math.floor(i / W);
  return y === 2 || x === 9 ? 3 : (x + y) % 5 === 0 ? 2 : 1;
});
const objects = [
  { name: "copper", type: "Coin", x: 40, y: 40 },
  { name: "silver", type: "Coin", x: 152, y: 40 },
  { name: "gold", type: "Coin", x: 152, y: 104 },
  { name: "blue slime", type: "Slime", x: 88, y: 120, properties: [{ name: "hp", type: "int", value: 3 }] },
  { name: "green slime", type: "Slime", x: 24, y: 104, properties: [{ name: "hp", type: "int", value: 5 }] },
].map((o, k) => ({ id: k + 1, width: 0, height: 0, rotation: 0, visible: true, point: true, properties: [{ name: "hp", type: "int", value: 0 }], ...o }));
const map = {
  type: "map", version: "1.10", tiledversion: "1.10.2", orientation: "orthogonal", renderorder: "right-down",
  width: W, height: H, tilewidth: TILE, tileheight: TILE, infinite: false, nextlayerid: 3, nextobjectid: objects.length + 1,
  layers: [
    { id: 1, name: "ground", type: "tilelayer", width: W, height: H, x: 0, y: 0, opacity: 1, visible: true, data: ground },
    { id: 2, name: "spawns", type: "objectgroup", draworder: "topdown", x: 0, y: 0, opacity: 1, visible: true, objects },
  ],
  tilesets: [{ firstgid: 1, name: "meadow", tilewidth: TILE, tileheight: TILE, tilecount: 3, columns: 3, image: "meadow.png", imagewidth: 48, imageheight: 16, margin: 0, spacing: 0 }],
};
// a loop along the stone path: row 2 and column 9, in pixels (tile centres)
const path = [[8, 40], [152, 40], [152, 120], [24, 120], [24, 40]].map(([x, y]) => ({ x, y }));
const dir = new URL("levels/", import.meta.url).pathname;
const rows = Array.from({ length: H }, (_, y) => "    " + ground.slice(y * W, y * W + W).join(", ")).join(",\n");
await Bun.write(dir + "meadow.tmj", JSON.stringify(map, null, 1).replace(/"data": \[[^\]]*\]/, `"data": [\n${rows}\n   ]`) + "\n");
await Bun.write(dir + "path.json", "[\n" + path.map(p => "  " + JSON.stringify(p)).join(",\n") + "\n]\n");
console.log(JSON.stringify({ wrote: ["levels/meadow.tmj", "levels/path.json"], tiles: W * H, objects: objects.length, waypoints: path.length }));
