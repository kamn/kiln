// std.geom, std.math's integer words, std.noise and std.grid's lines against JS references, on cases generated
// from a fixed seed (the same programs every run).
import { test, expect } from "bun:test";
import { compile } from "../src/compile";
import { runTests } from "../src/cli";

const root = new URL("../", import.meta.url).pathname;
let seed = 0x9e3779b9 | 0;
const rnd = (n: number) => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) % n; };
const run = async (src: string) => {
  const c = compile(src, { tests: true, dir: root });
  expect(c.errors).toEqual([]);
  const r = await runTests(c);
  expect(r.filter(x => x.status !== "pass")).toEqual([]);
  return r.length;
};
const f = (x: number) => x.toFixed(1);

test("point-in-polygon? against an even-odd reference (integer vertices, half-integer points)", async () => {
  let src = "use std.geom\n";
  for (let t = 0; t < 40; t++) {
    const poly = Array.from({ length: 3 + rnd(6) }, () => [rnd(12), rnd(12)]);
    for (let k = 0; k < 5; k++) {
      const p = [rnd(12) + 0.5, rnd(12) + 0.5];
      let inside = false;
      poly.forEach((a, i) => { const b = poly[(i + poly.length - 1) % poly.length]; if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside; });
      src += `test p${t}-${k} { ${f(p[0])} ${f(p[1])} v2  [ ${poly.map(v => `${f(v[0])} ${f(v[1])} v2`).join(" ")} ] v2[8] } [ point-in-polygon? ] => { ${inside} } ;\n`;
    }
  }
  expect(await run(src)).toBe(200);
});

test("div-floor and mod-floor match Math.floor; Bresenham stops where a JS walk does", async () => {
  let src = "use std.math\nuse std.grid\n";
  for (let t = 0; t < 60; t++) {
    const a = rnd(2001) - 1000, b = (rnd(40) + 1) * (rnd(2) ? 1 : -1);
    src += `test d${t} { ${a} ${b} } [ :> y :> x  x y div-floor  x y mod-floor ] => { ${Math.floor(a / b)} ${a - b * Math.floor(a / b)} } ;\n`;
  }
  for (let t = 0; t < 60; t++) {
    const [x0, y0, x1, y1, k] = [rnd(20), rnd(20), rnd(20), rnd(20), rnd(30)];
    let x = x0, y = y0, err = Math.abs(x1 - x0) - Math.abs(y1 - y0), out = [x1, y1, false] as [number, number, boolean];
    const dx = Math.abs(x1 - x0), dy = -Math.abs(y1 - y0), sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1;
    for (;;) {
      if (x + y === k) { out = [x, y, true]; break; }
      if (x === x1 && y === y1) break;
      const e2 = 2 * err;
      if (e2 >= dy) { err += dy; x += sx; }
      if (e2 <= dx) { err += dx; y += sy; }
    }
    src += `test l${t} { ${x0} ${y0} ${x1} ${y1} } [ [ i+ ${k} i= ] grid-line-until ] => { ${out.join(" ")} } ;\n`;
  }
  expect(await run(src)).toBe(120);
});

test("noise2 is the documented hash and fade, bit for bit, at many points", async () => {
  const F = Math.fround, m = (a: number, b: number) => Math.imul(a, b) >>> 0;
  const hash = (x: number, y: number, s: number) => { const h0 = (m(x >>> 0, 374761393) ^ m(y >>> 0, 668265263) ^ s) >>> 0, h1 = m((h0 ^ (h0 >>> 13)) >>> 0, 1274126177); return ((h1 ^ (h1 >>> 16)) >>> 8) / 2 ** 24; };
  const fade = (t: number) => F(F(t * t) * F(3 - F(2 * t)));
  const lerp = (a: number, b: number, t: number) => F(F(F(b - a) * t) + a);
  const noise = (x: number, y: number, s: number) => {
    const fx = Math.floor(x), fy = Math.floor(y), u = fade(F(x - fx)), v = fade(F(y - fy));
    return lerp(lerp(hash(fx, fy, s), hash(fx + 1, fy, s), u), lerp(hash(fx, fy + 1, s), hash(fx + 1, fy + 1, s), u), v);
  };
  const lit = (v: number) => { const t = Math.abs(v) < 1e-6 ? v.toFixed(30) : String(v); return t.includes(".") ? t : t + ".0"; }; // no exponent form
  let src = "use std.noise\n";
  for (let t = 0; t < 100; t++) {
    const x = F((rnd(200000) - 100000) / 997), y = F((rnd(200000) - 100000) / 991), s = rnd(1000);
    src += `test n${t} { ${lit(x)} ${lit(y)} ${s}u } [ noise2 ] => { ${lit(noise(x, y, s))} } ;\n`;
  }
  expect(await run(src)).toBe(100);
});
