// Writes the tile demo's art and level, no external files needed:
//   bun run examples/tiles/make-level.ts
//   levels/tiles.png   a 128 x 32 tileset of 16 x 16 pixel-art tiles, drawn here pixel by pixel
//   levels/level.tmj   a Tiled map (open it in Tiled to edit): an embedded tileset whose tiles carry a "kind"
//                      property (Solid, OneWay), a parallax "back" layer, the "ground" layer, and a "things"
//                      object layer (coins, the start and the goal, by class)
// tiles.kiln reads the map at compile time (src/data.ts, src/tiles.ts); the page embeds the PNG.
import { deflateSync } from "node:zlib";

const T = 16, COLS = 8, ROWS = 2, W = 64, H = 14;
// ---- the tileset: one painter per tile id (gid = id + 1) ----
const px = new Uint8Array(COLS * T * ROWS * T * 4);
type Paint = (x: number, y: number) => number | null; // 0xRRGGBB, or null for transparent
const hash = (x: number, y: number, k: number) => ((x * 73856093) ^ (y * 19349663) ^ (k * 83492791)) >>> 0;
const noise = (x: number, y: number, k: number) => (hash(x, y, k) % 100) / 100;
const shade = (c: number, f: number) => [16, 8, 0].reduce((o, s) => o | (Math.min(255, Math.round(((c >> s) & 255) * f)) << s), 0);
const disc = (x: number, y: number, cx: number, cy: number, r: number) => (x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2 <= r * r;
const hero = (frame: number): Paint => (x, y) => {
  if (y >= 2 && y < 7 && x >= 5 && x < 11) return y === 4 && (x === 9) ? 0x1b1d22 : 0xf2c39b;           // head, an eye looking right
  if (y >= 1 && y < 3 && x >= 4 && x < 12) return 0x2a47c9;                                              // cap
  if (y >= 7 && y < 12 && x >= 4 && x < 12) return y === 10 ? 0x1b1d22 : 0xc2410c;                       // shirt, belt
  const legs = frame === 0 ? [[5, 7], [9, 11]] : frame === 1 ? [[3, 5], [10, 12]] : [[4, 6], [8, 10]];
  if (y >= 12 && y < 16 && legs.some(([a, b]) => x >= a && x < b)) return y === 15 ? 0x1b1d22 : 0x34495e;
  return null;
};
const tiles: Paint[] = [
  (x, y) => y < 4 ? (y === 3 && noise(x, 0, 1) < 0.4 ? 0x3f8f3a : shade(0x5fb84a, 0.9 + noise(x, y, 2) * 0.2)) : shade(0x8a5a3b, 0.85 + noise(x, y, 3) * 0.3), // 1 grass
  (x, y) => shade(0x8a5a3b, 0.8 + noise(x, y, 4) * 0.35),                                                // 2 dirt
  (x, y) => (y % 8 === 7 || (x + (y >> 3) * 8) % 16 === 15) ? 0x5c6168 : shade(0x9aa1a8, 0.9 + noise(x, y, 5) * 0.2), // 3 stone
  (x, y) => y < 5 ? (y === 0 || y === 4 ? 0x6b4423 : shade(0xb07a45, 0.92 + noise(x, y, 6) * 0.16)) : (y < 9 && (x === 2 || x === 13) ? 0x6b4423 : null), // 4 one-way plank
  (x, y) => disc(x, y, 8, 8, 5.5) ? (disc(x, y, 7, 7, 3.2) ? 0xffe066 : 0xe0a800) : null,              // 5 coin
  hero(0), hero(1), hero(2),                                                                             // 6 7 8 hero: stand, run a, run b
  (x, y) => (x === 3 && y >= 1) ? 0xe4e6e1 : (x > 3 && x < 13 && y >= 1 && y < 8 && x - 4 < 9 - Math.abs(y - 4.5) * 1.6) ? 0x217a4b : null, // 9 goal flag
  (x, y) => shade(0x4f7f63, 0.92 + noise(x >> 1, y >> 1, 7) * 0.12),                                    // 10 hill
  (x, y) => disc(x, y, 8, 16, 14) ? shade(0x4f7f63, 0.92 + noise(x >> 1, y >> 1, 7) * 0.12) : null,    // 11 hill top
  (x, y) => (disc(x, y, 5, 10, 4.5) || disc(x, y, 10, 8, 5.5) || (y >= 10 && y < 14 && x > 1 && x < 15)) ? (y > 11 ? 0xd9e2ea : 0xf4f7fa) : null, // 12 cloud
  (x, y) => (y % 8 === 0 || (x + (y >> 3) * 8) % 16 === 0) ? 0x7a2e0e : shade(0xd8692a, 0.9 + noise(x, y, 8) * 0.2), // 13 brick (breakable)
  (x, y) => disc(x, y, 5, 13, 4) || disc(x, y, 11, 13, 4) || disc(x, y, 8, 10, 4.5) ? shade(0x3f8f3a, 0.85 + noise(x, y, 9) * 0.3) : null, // 14 bush
];
tiles.forEach((paint, id) => {
  for (let y = 0; y < T; y++) for (let x = 0; x < T; x++) {
    const c = paint(x, y), o = (((id >> 3) * T + y) * COLS * T + (id & 7) * T + x) * 4;
    if (c !== null) px.set([c >> 16, (c >> 8) & 255, c & 255, 255], o);
  }
});
// ---- PNG: RGBA, one deflate stream ----
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (b: Uint8Array) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type: string, data: Uint8Array) => {
  const out = new Uint8Array(12 + data.length), dv = new DataView(out.buffer);
  dv.setUint32(0, data.length); out.set(new TextEncoder().encode(type), 4); out.set(data, 8);
  dv.setUint32(8 + data.length, crc(out.subarray(4, 8 + data.length)));
  return out;
};
const iw = COLS * T, ih = ROWS * T, ihdr = new Uint8Array(13), raw = new Uint8Array(ih * (iw * 4 + 1));
new DataView(ihdr.buffer).setUint32(0, iw); new DataView(ihdr.buffer).setUint32(4, ih); ihdr.set([8, 6, 0, 0, 0], 8);
for (let y = 0; y < ih; y++) raw.set(px.subarray(y * iw * 4, (y + 1) * iw * 4), y * (iw * 4 + 1) + 1);
const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", new Uint8Array())]);

// ---- the level: ground (x = column, y = row; # grass, = plank, S stone), back (hills, clouds, bushes) ----
const G = { grass: 1, dirt: 2, stone: 3, plank: 4, hill: 10, hilltop: 11, cloud: 12, bush: 14 };
const ground = new Array(W * H).fill(0), back = new Array(W * H).fill(0);
const set = (a: number[], x: number, y: number, g: number) => { if (x >= 0 && x < W && y >= 0 && y < H) a[y * W + x] = g; };
const floor = (x0: number, x1: number, top: number) => { for (let x = x0; x <= x1; x++) for (let y = top; y < H; y++) set(ground, x, y, y === top ? G.grass : G.dirt); };
floor(0, 13, 11); floor(17, 30, 10); floor(36, 45, 11); floor(48, 63, 9);    // three pits between them
for (let y = 0; y < H; y++) { set(ground, 0, y, G.stone); set(ground, W - 1, y, G.stone); }
for (let x = 24; x <= 27; x++) for (let y = 7; y < 10; y++) set(ground, x, y, G.stone);   // a stone block to jump on
for (const [x0, x1, y] of [[8, 11, 8], [14, 17, 7], [31, 34, 7], [41, 44, 7], [46, 48, 6]]) for (let x = x0; x <= x1; x++) set(ground, x, y, G.plank);
for (let x = 52; x <= 55; x++) set(ground, x, 5, G.stone);                   // a ledge under the brick row's end
for (const [x, w] of [[3, 5], [20, 6], [38, 4], [55, 7]]) for (let k = 0; k < w; k++) { set(back, x + k, 9, G.hilltop); for (let y = 10; y < H; y++) set(back, x + k, y, G.hill); }
for (const [x, y] of [[4, 5], [13, 6], [22, 4], [33, 6], [44, 5], [57, 4]]) { set(back, x, y, G.cloud); set(back, x + 1, y, G.cloud); }
for (const x of [2, 19, 29, 39, 50, 60]) set(back, x, x < 17 ? 10 : x < 36 ? 9 : x < 48 ? 10 : 8, G.bush);

const things = [
  ...[[9, 6], [10, 6], [15, 5], [16, 5], [25, 5], [32, 5], [33, 5], [42, 5], [43, 5], [53, 3]].map(([x, y]) => ({ type: "Coin", x: x * T, y: y * T })),
  { type: "Start", x: 2 * T, y: 9 * T }, { type: "Goal", x: 61 * T, y: 8 * T },
].map((o, k) => ({ id: k + 1, name: o.type.toLowerCase(), width: 0, height: 0, rotation: 0, visible: true, point: true, ...o }));
const kind = (id: number, k: string) => ({ id, properties: [{ name: "kind", type: "string", value: k }] });
const map = {
  type: "map", version: "1.10", tiledversion: "1.10.2", orientation: "orthogonal", renderorder: "right-down",
  width: W, height: H, tilewidth: T, tileheight: T, infinite: false, nextlayerid: 4, nextobjectid: things.length + 1,
  layers: [
    { id: 1, name: "back", type: "tilelayer", width: W, height: H, x: 0, y: 0, opacity: 1, visible: true, parallaxx: 0.5, data: back },
    { id: 2, name: "ground", type: "tilelayer", width: W, height: H, x: 0, y: 0, opacity: 1, visible: true, data: ground },
    { id: 3, name: "things", type: "objectgroup", draworder: "topdown", x: 0, y: 0, opacity: 1, visible: true, objects: things },
  ],
  tilesets: [{ firstgid: 1, name: "tiles", tilewidth: T, tileheight: T, tilecount: COLS * ROWS, columns: COLS, image: "tiles.png", imagewidth: iw, imageheight: ih, margin: 0, spacing: 0,
    tiles: [kind(0, "Solid"), kind(1, "Solid"), kind(2, "Solid"), kind(3, "OneWay"), kind(12, "Solid")] }],
};
const dir = new URL("levels/", import.meta.url).pathname;
const rows = (a: number[]) => Array.from({ length: H }, (_, y) => "    " + a.slice(y * W, y * W + W).join(",")).join(",\n");
const grids = [back, ground];
const text = JSON.stringify(map, null, 1).replace(/"data": \[[^\]]*\]/g, () => `"data": [\n${rows(grids.shift()!)}\n   ]`);
await Bun.write(dir + "level.tmj", text + "\n");
await Bun.write(dir + "tiles.png", png);
console.log(JSON.stringify({ wrote: ["levels/level.tmj", "levels/tiles.png"], map: `${W}x${H}`, tiles: tiles.length, things: things.length, pngBytes: png.length }));
