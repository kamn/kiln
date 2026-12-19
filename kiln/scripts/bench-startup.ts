// Time to first frame of every game page, headless Chromium (Playwright, WebGL2 on SwiftShader), each run in a
// fresh context: DOMContentLoaded and the end of the first requestAnimationFrame callback (the page's first tick
// and draw), both from navigation start. Median of `runs` per page, as one JSON line each.
//   bun run scripts/bench-startup.ts [--http] [--runs 5] [page ...]     (--http: served by Bun.serve, else file://)
import { chromium } from "playwright";

const args = process.argv.slice(2), http = args.includes("--http"), runs = +(args[args.indexOf("--runs") + 1] || 5);
const docs = new URL("../../docs/", import.meta.url).pathname;
const all = ["cubes", "asteroids", "physics", "physics2", "walk", "assets", "tiles", "audio", "ui"];
const pages = args.filter(a => all.includes(a)).length ? args.filter(a => all.includes(a)) : all;
const server = http ? Bun.serve({ port: 0, fetch: req => new Response(Bun.file(docs + new URL(req.url).pathname.slice(1))) }) : null;
const base = server ? `http://localhost:${server.port}/` : "file://" + docs;

// first rAF callback's end, from navigation start
const probe = () => {
  const raf = window.requestAnimationFrame.bind(window);
  (window as any).__first = 0;
  window.requestAnimationFrame = cb => raf(t => { cb(t); if (!(window as any).__first) (window as any).__first = performance.now(); });
};
const browser = await chromium.launch({ headless: true });
for (const p of pages) {
  const dcl: number[] = [], first: number[] = [], errors: string[] = [];
  for (let r = 0; r < runs; r++) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } }), page = await ctx.newPage();
    page.on("pageerror", e => errors.push(e.message));
    await page.addInitScript(probe);
    await page.goto(base + `kiln-${p}.html`);
    await page.waitForFunction(() => (window as any).__first > 0, null, { timeout: 30000 });
    const t = await page.evaluate(() => ({ first: (window as any).__first, dcl: (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming).domContentLoadedEventEnd }));
    dcl.push(t.dcl); first.push(t.first);
    await ctx.close();
  }
  const med = (a: number[]) => Math.round(a.sort((x, y) => x - y)[a.length >> 1]);
  console.log(JSON.stringify({ page: p, mode: http ? "http" : "file", dclMs: med(dcl), firstFrameMs: med(first), runs, ...(errors.length && { errors: [...new Set(errors)] }) }));
}
await browser.close();
server?.stop();
