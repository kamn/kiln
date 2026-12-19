// bun run scripts/bake-font.ts fonts/InstrumentSans.ttf
// Bakes ASCII 32–126 into a single-channel signed-distance atlas plus metrics, written next to the
// font as <name>.sdf.json. The compiler reads the metrics into the wasm module (so text is measured
// inside wasm); scripts/embed.ts puts the atlas into the pages as base64.
//
// opentype.js (dev dependency, pure JS) parses the outlines: cmap, glyf with composite glyphs, hmtx.
// The distance field itself is computed here (see sdf below).
import opentype from "opentype.js";

const SIZE = 32;   // px per em at bake time; the renderer scales the field to any size
const SPREAD = 4;  // px of distance encoded on each side of the edge
const ATLAS_W = 512;

const file = Bun.argv[2];
if (!file) { console.log(JSON.stringify({ error: "usage", fix: "bun run scripts/bake-font.ts fonts/Font.ttf" })); process.exit(2); }
const font = opentype.parse(await Bun.file(file).arrayBuffer());
const scale = SIZE / font.unitsPerEm;

type Seg = [number, number, number, number];
function segments(path: opentype.Path): Seg[] {
  const out: Seg[] = [];
  let x = 0, y = 0, sx = 0, sy = 0;
  const line = (nx: number, ny: number) => { if (nx !== x || ny !== y) out.push([x, y, nx, ny]); x = nx; y = ny; };
  for (const c of path.commands as any[]) {
    if (c.type === "M") { x = sx = c.x; y = sy = c.y; }
    else if (c.type === "L") line(c.x, c.y);
    else if (c.type === "Q") { const [x0, y0] = [x, y]; for (let t = 1; t <= 8; t++) { const s = t / 8, r = 1 - s; line(r * r * x0 + 2 * r * s * c.x1 + s * s * c.x, r * r * y0 + 2 * r * s * c.y1 + s * s * c.y); } }
    else if (c.type === "C") { const [x0, y0] = [x, y]; for (let t = 1; t <= 12; t++) { const s = t / 12, r = 1 - s; line(r * r * r * x0 + 3 * r * r * s * c.x1 + 3 * r * s * s * c.x2 + s * s * s * c.x, r * r * r * y0 + 3 * r * r * s * c.y1 + 3 * r * s * s * c.y2 + s * s * s * c.y); } }
    else if (c.type === "Z") line(sx, sy);
  }
  return out;
}

// Variable fonts keep overlapping contours, so the distance to the nearest outline segment would see
// edges inside the glyph. Instead: rasterize coverage at 4x with the nonzero rule (scanline crossings),
// then each texel's distance is to the nearest 4x sample of the opposite coverage.
const SS = 4;
function sdf(segs: Seg[], ox: number, oy: number, w: number, h: number) {
  const W = w * SS, H = h * SS, inside = new Uint8Array(W * H);
  for (let j = 0; j < H; j++) {
    const y = oy + (j + 0.5) / SS, xs: [number, number][] = [];
    for (const [ax, ay, bx, by] of segs)
      if ((ay <= y) !== (by <= y)) xs.push([ax + (y - ay) / (by - ay) * (bx - ax), by > ay ? 1 : -1]);
    xs.sort((a, b) => a[0] - b[0]);
    let wind = 0, k = 0;
    for (let i = 0; i < W; i++) {
      const x = ox + (i + 0.5) / SS;
      while (k < xs.length && xs[k][0] < x) wind += xs[k++][1];
      inside[j * W + i] = wind !== 0 ? 1 : 0;
    }
  }
  const px = new Uint8Array(w * h), R = SPREAD * SS;
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
    const cx = i * SS + SS / 2, cy = j * SS + SS / 2, me = inside[Math.min(H - 1, cy) * W + Math.min(W - 1, cx)];
    let best = R * R;
    for (let y = Math.max(0, cy - R); y < Math.min(H, cy + R); y++) for (let x = Math.max(0, cx - R); x < Math.min(W, cx + R); x++)
      if (inside[y * W + x] !== me) { const d = (x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2; if (d < best) best = d; }
    const d = Math.sqrt(best) / SS * (me ? 1 : -1); // inside positive, in px
    px[j * w + i] = Math.round(Math.max(0, Math.min(1, 0.5 + d / (2 * SPREAD))) * 255);
  }
  return px;
}

// shelf-pack every glyph cell into a 512-wide atlas
const cells: { adv: number; x: number; y: number; w: number; h: number; px?: Uint8Array; ax: number; ay: number }[] = [];
let penX = 1, penY = 1, rowH = 0;
for (let c = 32; c <= 126; c++) {
  const g = font.charToGlyph(String.fromCharCode(c));
  const path = g.getPath(0, 0, SIZE); // y down, baseline at 0
  const segs = segments(path), adv = (g.advanceWidth ?? 0) * scale;
  if (!segs.length) { cells.push({ adv, x: 0, y: 0, w: 0, h: 0, ax: 0, ay: 0 }); continue; }
  const bb = path.getBoundingBox();
  const x = Math.floor(bb.x1) - SPREAD, y = Math.floor(bb.y1) - SPREAD;
  const w = Math.ceil(bb.x2) + SPREAD - x, h = Math.ceil(bb.y2) + SPREAD - y;
  if (penX + w + 1 > ATLAS_W) { penX = 1; penY += rowH + 1; rowH = 0; }
  cells.push({ adv, x, y, w, h, px: sdf(segs, x, y, w, h), ax: penX, ay: penY });
  penX += w + 1; rowH = Math.max(rowH, h);
}
const H = Math.ceil((penY + rowH + 1) / 4) * 4;
const atlas = new Uint8Array(ATLAS_W * H);
for (const c of cells) if (c.px) for (let j = 0; j < c.h; j++) atlas.set(c.px.subarray(j * c.w, (j + 1) * c.w), (c.ay + j) * ATLAS_W + c.ax);

const r4 = (v: number) => Math.round(v * 1e4) / 1e4;
const out = {
  file: file.split("/").pop(), size: SIZE, spread: SPREAD,
  ascent: r4(font.ascender * scale), descent: r4(-font.descender * scale),
  // one row per char 32..126: advance, quad x/y/w/h relative to the pen on the baseline (px, y down), atlas u0 v0 u1 v1
  glyphs: cells.map(c => [r4(c.adv), c.x, c.y, c.w, c.h, r4(c.ax / ATLAS_W), r4(c.ay / H), r4((c.ax + c.w) / ATLAS_W), r4((c.ay + c.h) / H)]),
  atlas: { w: ATLAS_W, h: H, data: Buffer.from(atlas).toString("base64") },
};
const dest = file.replace(/\.ttf$/i, ".sdf.json");
await Bun.write(dest, JSON.stringify(out));
console.log(JSON.stringify({ ok: true, out: dest, atlas: `${ATLAS_W}x${H}`, bytes: atlas.length, ascent: out.ascent, descent: out.descent }));
