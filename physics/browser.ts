// Serves physics/ and runs determinism.html headless in Chromium, Firefox and WebKit via Playwright.
// `bun browser.ts` prints JSON. `bun browser.ts --serve` only serves (open http://localhost:8787/determinism.html yourself).
const dir = import.meta.dir;
const server = Bun.serve({
  port: 8787,
  hostname: "127.0.0.1",
  fetch(req) {
    const path = decodeURIComponent(new URL(req.url).pathname);
    return path.includes("..") ? new Response("no", { status: 403 }) : new Response(Bun.file(dir + path));
  },
});
const url = `http://localhost:${server.port}/determinism.html`;
if (Bun.argv[2] === "--serve") { console.log(url); await new Promise(() => {}); }

const pw = await import("playwright");
const out: Record<string, any> = {};
for (const name of ["chromium", "firefox", "webkit"] as const) {
  try {
    const browser = await pw[name].launch();
    const page = await browser.newPage();
    await page.goto(url);
    await page.waitForFunction(() => (window as any).__results, null, { timeout: 600_000 });
    out[name] = { version: browser.version(), results: await page.evaluate(() => (window as any).__results) };
    await browser.close();
  } catch (e) { out[name] = { error: String(e).split("\n")[0] }; }
  console.error(`${name} done`);
}
console.log(JSON.stringify(out, null, 2));
server.stop();
