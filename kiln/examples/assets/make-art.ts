// Generates the demo's own art into examples/assets/art/: two sprites (PNG) and two meshes (.kmesh) made
// procedurally, so everything but the fox is ours to license. Deterministic: same bytes every run.
//   bun run examples/assets/make-art.ts
import { deflateSync } from "node:zlib";
import { encodeKmesh } from "../../scripts/bake-mesh";

const out = new URL("./art/", import.meta.url).pathname;
let seed = 0x2545f491;
const rnd = () => { seed ^= seed << 13; seed >>>= 0; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0; return seed / 2 ** 32; };

const CRC = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
const crc = (b: Uint8Array) => { let c = ~0; for (const x of b) c = CRC[(c ^ x) & 255] ^ (c >>> 8); return ~c >>> 0; };
// RGBA8 pixels -> PNG
export function png(w: number, h: number, px: (x: number, y: number) => number[]): Uint8Array {
  const raw = new Uint8Array(h * (w * 4 + 1));
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(px(x, y).map(v => Math.max(0, Math.min(255, Math.round(v)))), y * (w * 4 + 1) + 1 + x * 4);
  const chunk = (type: string, data: Uint8Array) => {
    const b = new Uint8Array(12 + data.length), dv = new DataView(b.buffer);
    dv.setUint32(0, data.length); b.set(new TextEncoder().encode(type), 4); b.set(data, 8);
    dv.setUint32(8 + data.length, crc(b.subarray(4, 8 + data.length)));
    return b;
  };
  const ihdr = new Uint8Array(13), dv = new DataView(ihdr.buffer);
  dv.setUint32(0, w); dv.setUint32(4, h); ihdr.set([8, 6, 0, 0, 0], 8);
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", new Uint8Array(0))];
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  parts.reduce((at, p) => (all.set(p, at), at + p.length), 0);
  return all;
}
const WHITE = 0xffffffff;

// a pine tree, 64 x 128, transparent around it
const tree = png(64, 128, (x, y) => {
  const fy = y / 127, cx = Math.abs(x - 31.5);
  if (fy > 0.8 && cx < 4) return [92 + rnd() * 20, 62, 38, 255];                     // trunk
  for (const [top, bot, half] of [[0.02, 0.4, 14], [0.22, 0.62, 21], [0.44, 0.84, 28]]) // three tiers
    if (fy >= top && fy <= bot && cx <= half * (fy - top) / (bot - top) + 1) {
      const edge = cx / (half * (fy - top) / (bot - top) + 1), g = 0.75 + 0.35 * rnd() - 0.25 * edge;
      return [46 * g, 110 * g, 52 * g, 255];
    }
  return [0, 0, 0, 0];
});
// a firefly: a bright disk with a soft rim, 32 x 32
const firefly = png(32, 32, (x, y) => {
  const d = Math.hypot(x - 15.5, y - 15.5) / 16;
  return d > 0.75 ? [0, 0, 0, 0] : [255, 255, 255 - 160 * d, 255 * Math.min(1, (0.75 - d) * 4)];
});
// a 1 x 1 ground tile: light speckled grass with a darker rim; the game tints it
const grass = png(64, 64, (x, y) => {
  const rim = Math.min(x, y, 63 - x, 63 - y) < 2 ? 0.82 : 1, v = (0.86 + 0.14 * rnd()) * rim * 255;
  return [v, v, v, 255];
});
const tile = encodeKmesh([[-0.5, 0, -0.5, 0, 1, 0, 0, 0], [0.5, 0, -0.5, 0, 1, 0, 1, 0], [0.5, 0, 0.5, 0, 1, 0, 1, 1], [-0.5, 0, 0.5, 0, 1, 0, 0, 1]]
  .map(v => [...v, WHITE]), [0, 2, 1, 0, 3, 2], grass);

// a rock: an icosahedron, subdivided once, corners pushed in and out, flat-shaded, no texture
function rock() {
  const t = (1 + Math.sqrt(5)) / 2, norm = (v: number[]) => { const l = Math.hypot(...v); return v.map(x => x / l); };
  const P = [[-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0], [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t], [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1]].map(norm);
  let F = [[0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11], [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8], [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9], [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1]];
  const mid = new Map<string, number>(), half = (a: number, b: number) => {
    const k = a < b ? `${a},${b}` : `${b},${a}`;
    if (!mid.has(k)) mid.set(k, P.push(norm(P[a].map((x, i) => x + P[b][i]))) - 1);
    return mid.get(k)!;
  };
  F = F.flatMap(([a, b, c]) => { const ab = half(a, b), bc = half(b, c), ca = half(c, a); return [[a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]]; });
  const Q = P.map(p => p.map(x => x * (0.78 + 0.32 * rnd())));
  const grey = (0x8c | 0x88 << 8 | 0x80 << 16 | 0xff << 24) >>> 0;
  const vs: number[][] = [];
  for (const [a, b, c] of F) {
    const u = Q[b].map((x, i) => x - Q[a][i]), w = Q[c].map((x, i) => x - Q[a][i]);
    const n = norm([u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]]);
    for (const p of [Q[a], Q[b], Q[c]]) vs.push([p[0], Math.max(p[1], -0.3), p[2], ...n, -1, -1, grey]);
  }
  return encodeKmesh(vs, vs.map((_, i) => i));
}

for (const [name, bytes] of [["tree.png", tree], ["firefly.png", firefly], ["tile.kmesh", tile], ["rock.kmesh", rock()]] as const) await Bun.write(out + name, bytes);
console.log(JSON.stringify({ ok: true, dir: "examples/assets/art", files: ["tree.png", "firefly.png", "tile.kmesh", "rock.kmesh"] }));
