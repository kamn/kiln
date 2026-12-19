// Every page on the shared runtime, headless (Playwright, Chromium), opened as a local file: it runs, its
// determinism check passes with the hashes it has always shown, its record/replay verifies, no page errors.
// Skipped when Playwright's browsers aren't installed (bunx playwright@1.55.1 install chromium).
import { describe, test, expect, beforeAll, afterAll, afterEach } from "bun:test";
import { existsSync } from "node:fs";

const pw = await import("playwright").catch(() => null);
const ready = !!pw && existsSync(pw.chromium.executablePath());
const docs = new URL("../../docs/", import.meta.url).pathname;

describe.skipIf(!ready)("pages (Playwright)", () => {
  let browser: any, current: any;
  beforeAll(async () => { browser = await pw!.chromium.launch(); });
  afterEach(async () => { await current?.close(); current = null; });   // one page at a time: each runs a frame loop
  afterAll(async () => { await browser?.close(); });

  test("resuming frames clears a timing warning but keeps real exceptions visible", async () => {
    const page = current = await browser.newPage();
    const bundle = await Bun.build({
      entrypoints: [new URL("../runtime/shell.ts", import.meta.url).pathname],
      target: "browser", format: "esm",
    });
    expect(bundle.success).toBe(true);
    const checks = await page.evaluate(async (src:string) => {
      const {loop} = await import(URL.createObjectURL(new Blob([src], {type: "text/javascript"})));
      let now = 0, fail = false, watch: () => void, frame: FrameRequestCallback;
      Object.defineProperty(performance, "now", {value: () => now});
      window.requestAnimationFrame = fn => { frame = fn; return 1; };
      window.setInterval = ((fn: () => void) => { watch = fn; return 1; }) as typeof window.setInterval;
      loop({ step: () => true, frame() { if (fail) throw Error("paint failed"); } });
      const notice = () => document.getElementById("kiln-error")?.textContent ?? "";
      now = 2400; watch!(); const waiting = notice();
      frame!(now); const resumed = notice();
      now += 3000; document.dispatchEvent(new Event("visibilitychange")); watch!();
      const shown = notice();
      fail = true; frame!(now); fail = false;
      now += 3100; watch!(); frame!(now);
      return {waiting, resumed, shown, error: notice()};
    }, await bundle.outputs[0].text());
    expect(checks.waiting).toContain("Waiting for a display frame");
    expect(checks.resumed).toBe("");
    expect(checks.shown).toBe("");
    expect(checks.error).toContain("paint failed");
  });

  async function open(name: string) {
    const page = current = await browser.newPage({ viewport: { width: 1280, height: 900 } }), errors: string[] = [];
    page.on("pageerror", (e: Error) => errors.push(e.message));
    page.on("console", (m: any) => { if (m.type() === "error") errors.push(m.text()); });
    await page.goto("file://" + docs + name);
    if (name !== "kiln-debugger.html" && name !== "kiln-examples.html")   // running: the tick counter moves
      await page.waitForFunction(() => Number((document.getElementById("s-ticks") ?? document.getElementById("s-tick"))!.textContent!.replace(/,/g, "")) > 5);
    return { page, errors };
  }
  const result = async (page: any, button: string, out = "#result") => {
    await page.click(button);
    await page.waitForFunction((sel: string) => /[✓✗]/.test(document.querySelector(sel)!.textContent!), out, { timeout: 30000 });
    return page.$eval(out, (e: Element) => e.textContent);
  };
  const recordReplay = async (page: any, key: string) => {
    // #rec is dispatched, not clicked: on Linux fonts the walk page's panels overlap it (a layout check belongs elsewhere)
    await page.click("#stage, .stage"); await page.keyboard.down(key); await page.dispatchEvent("#rec", "click");
    await page.waitForTimeout(600); await page.keyboard.up(key);
    await page.dispatchEvent("#rec", "click");
    await page.waitForFunction(() => /[✓✗]/.test(document.querySelector("#rec-out")!.textContent!), null, { timeout: 30000 });
    return page.$eval("#rec-out", (e: Element) => e.textContent);
  };

  test("cubes: headless check, parity with the hand-built module, record/replay", async () => {
    const { page, errors } = await open("kiln-cubes.html");
    expect(await result(page, "#headless")).toContain("hash 0x8fe9dd6f · second run matches");
    expect(await result(page, "#parity")).toMatch(/kiln build 0x95820d1d .*hand-built 0x95820d1d/);
    expect(await recordReplay(page, "KeyD")).toMatch(/^✓ .*identical/);
    expect(errors).toEqual([]);
  }, 60_000);

  test("asteroids: headless check and replay from reset; sound unlocks on a gesture, M mutes", async () => {
    const { page, errors } = await open("kiln-asteroids.html");
    // was "score 57, deaths 8 · hash 0x12a635eb": asteroids-events merged in (event queues in the state, readers a tick later)
    expect(await result(page, "#headless")).toContain("score 65, deaths 8 · hash 0x3290ce15 · second run matches");
    expect(await result(page, "#replay")).toMatch(/^✓ .*identical/);
    await page.waitForFunction(() => (window as any).kilnAsteroids.audio.context?.state === "running");   // the clicks above unlocked it
    await page.click(".stage"); await page.keyboard.press("KeyM");
    expect(await page.$eval("#mute", (e: any) => e.checked)).toBe(true);
    expect(await page.evaluate(() => (window as any).kilnAsteroids.audio.stats.errors)).toEqual([]);
    expect(errors).toEqual([]);
  }, 60_000);

  test("physics: Box3D linked, headless check, record/replay with the world in the snapshot", async () => {
    const { page, errors } = await open("kiln-physics.html");
    // world was 0xf9feb53a before kiln-physics2. The columns (every pose) are unchanged. The world hash moved twice:
    // Box3D's data segment grew by 4 KB (the new ports' code), which shifts the heap and its pointers, and the world
    // no longer includes Box3D's stack, which is dead between calls (src/physics.ts physicsRanges). It moved again
    // (0x901dff0b before kiln-physics3) for the same first reason: the new ports link Box3D functions that were left
    // out before (b3Body_SetTargetTransform, the joint setters and others), whose constant data grows the data segment, so the stack and
    // the heap start higher and every heap pointer stored in the world differs. Columns, so every pose, are unchanged.
    // It moved again (0x8ffb4916 before kiln-speed): Box3D now zeroes the memory it frees and the scratch a step used
    // (physics/box3d/kiln.c), so dead memory holds zeros instead of stale data and snapshots skip it. Same definition
    // (the raw bytes), same columns.
    expect(await result(page, "#headless")).toContain("columns 0xfaae6d12 · Box3D world 0xb03e25db");
    expect(await recordReplay(page, "KeyD")).toMatch(/^✓ .*identical/);
    expect(errors).toEqual([]);
  }, 90_000);

  test("physics2: shapes, determinism with rollback, no page errors", async () => {
    const { page, errors } = await open("kiln-physics2.html");
    // the same hashes as Bun (test/physics2.test.ts), Firefox 141 and WebKit 26: walker, laser, zaps, drops and pops included.
    // Was columns 0x0e80970a, world 0x9bef3490: the program changed (kiln-physics3): a pressure plate (one more static
    // body and entity, the Plate resource, Touch events), a kinematic lift with a crate and a kinematic gate, door limits, a motor-driven turnstile, a sprung bungee ball and a cut action, the walker's capsule as a body (rays see it), its tuning and a moon toggle, a half-pipe mesh collider from pipe.glb and three convex-hull rocks
    // world was 0x6efa28f7 before Box3D zeroed its freed memory and used scratch (kiln-speed, see the physics test above)
    expect(await result(page, "#headless")).toMatch(/^✓ 600 ticks .*columns 0xeeccfd8f · Box3D world 0x2d5bb66a · second run and rollback match/);
    expect(errors).toEqual([]);
  }, 90_000);

  test("walk: check, every bug replayed and restored on its build, record/replay", async () => {
    const { page, errors } = await open("kiln-walk.html");
    const check = await page.evaluate(() => (window as any).kilnWalk.check());
    expect(check.same).toBe(true);
    for (const b of await page.evaluate(() => (window as any).kilnWalk.bugs())) {
      expect(await page.evaluate((n: string) => (window as any).kilnWalk.replayBug(n, 400), b.name)).toMatchObject({ same: true, hash: b.hash, tick: b.tick });
      expect(await page.evaluate((n: string) => (window as any).kilnWalk.jumpBug(n), b.name)).toMatchObject({ same: true, hash: b.hash });
    }
    await page.click("#pause");
    expect(await recordReplay(page, "KeyW")).toMatch(/^✓ .*identical/);
    expect(errors).toEqual([]);
  }, 90_000);

  test("audio: runs locked, determinism check, a click unlocks and starts sources, captions, mute", async () => {
    const { page, errors } = await open("kiln-audio.html");
    expect(await page.evaluate(() => (window as any).kilnAudio.audio.context)).toBeNull();   // locked until a gesture
    expect(await page.evaluate(() => (window as any).kilnAudio.check())).toEqual({ ticks: 1200, hash: 0x1ade77ad, plays: 98, voices: 7166, same: true });
    const box = (await page.locator("#stage").boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);                    // a real gesture on the cover
    await page.waitForFunction(() => (window as any).kilnAudio.audio.context?.state === "running");
    await page.waitForTimeout(800);
    await page.keyboard.press("Space");
    await page.waitForTimeout(1500);
    const s = await page.evaluate(() => { const a = (window as any).kilnAudio.audio; return { ...a.stats, captions: document.querySelectorAll("#captions span").length }; });
    expect(s).toMatchObject({ errors: [], music: 1 });
    expect(s.sources).toBeGreaterThan(0); expect(s.plays).toBeGreaterThan(0); expect(s.voicesStarted).toBeGreaterThan(0); expect(s.captions).toBeGreaterThan(0);
    await page.keyboard.press("KeyM");                                                        // mute: the master bus goes to 0
    expect(await page.$eval("#mute", (e: any) => e.checked)).toBe(true);
    expect(await page.evaluate(() => (window as any).kilnAudio.session.tick)).toBeGreaterThan(100);
    expect(errors).toEqual([]);
  }, 60_000);

  test("assets: mesh, sprite, skinned and camera records; same hash with and without interpolation, and live vs headless", async () => {
    const { page, errors } = await open("kiln-assets.html");
    expect(await page.$eval("#s-recs", (e: Element) => e.textContent)).toBe("268 mesh · 61 sprite · 4 skinned · 24 light · 1 spot · 1 look");
    expect(await page.$eval("#s-cam", (e: Element) => e.textContent)).toBe("game record");
    expect(await page.$eval("#s-assets", (e: Element) => e.textContent)).toBe("5 loaded");
    expect(await result(page, "#check")).toMatch(/^✓ 900 ticks · with interpolation 0xbd69b3a3 · without 0xbd69b3a3 · identical/);
    // rendering never touches the sim: the live run (GPU-skinned, then bind pose) hashes as a headless replay
    for (const on of [true, false]) {
      await page.setChecked("#anim", on);
      await page.waitForTimeout(300);
      expect(await page.evaluate(() => (window as any).kilnAssets.verify())).toMatchObject({ same: true, animate: on, renderer: "WebGL2 (fallback)" });
    }
    // the pose changes with the clip time: same sim tick, two render-only time offsets, different pixels
    await page.setChecked("#anim", true); await page.setChecked("#pause", true); await page.setChecked("#interp", false);
    const shot = async (offset: number) => {
      await page.evaluate((o: number) => { (window as any).kilnAssets.animOffset = o; }, offset);
      await page.waitForTimeout(250);
      return page.locator("#gl").screenshot();
    };
    const a = await shot(0), again = await shot(0), later = await shot(0.3);
    expect(Buffer.compare(a, again)).toBe(0);         // paused: the frame is stable
    expect(Buffer.compare(a, later)).not.toBe(0);     // 0.3 s further into the clips: another pose
    await page.setChecked("#anim", false);            // bind pose: the offset changes nothing
    const b0 = await shot(0), b1 = await shot(0.3);
    expect(Buffer.compare(b0, b1)).toBe(0);
    // lighting is presentation: dusk (hemisphere ambient, a dim sun, the 8 nearest fireflies as point lights) changes pixels, not the sim
    const day = await shot(0);
    await page.selectOption("#light", "dusk"); await page.waitForTimeout(400);
    expect(await page.$eval("#s-lights", (e: Element) => e.textContent)).toBe("8");
    expect(Buffer.compare(day, await shot(0))).not.toBe(0);
    expect(await page.evaluate(() => (window as any).kilnAssets.verify())).toMatchObject({ same: true });
    // the lead fox's lantern (a Screen.spot record: spot light) and Blinn-Phong specular change pixels, not the sim
    const dusk = await shot(0);                                                              // lantern off by default
    await page.setChecked("#lantern", true);
    expect(Buffer.compare(dusk, await shot(0))).not.toBe(0);
    await page.setChecked("#spec", true);
    expect(Buffer.compare(dusk, await shot(0))).not.toBe(0);
    expect(await page.evaluate(() => (window as any).kilnAssets.verify())).toMatchObject({ same: true });
    await page.setChecked("#spec", false); await page.setChecked("#lantern", false);
    await page.selectOption("#light", "day"); await page.waitForTimeout(400);
    // the directional shadow map (runtime/shadow.ts): foxes and rocks darken the ground under them; the sim is the same
    const lit = await shot(0);
    await page.setChecked("#shadows", false);
    const flat = await shot(0);
    expect(Buffer.compare(lit, flat)).not.toBe(0);
    expect(await page.evaluate(() => (window as any).kilnAssets.verify())).toMatchObject({ same: true });
    expect(Number((await page.$eval("#s-culled", (e: Element) => e.textContent)).split(" ")[0])).toBeGreaterThan(50);   // shadows off: only the view counts
    // the post pass (runtime/post.ts): bloom, tone mapping and a vignette, on the canvas only
    await page.setChecked("#post", true);
    expect(Buffer.compare(flat, await shot(0))).not.toBe(0);
    expect(await page.evaluate(() => (window as any).kilnAssets.verify())).toMatchObject({ same: true });
    await page.setChecked("#post", false);
    await page.setChecked("#shadows", true);
    await page.setChecked("#interp", true); await page.waitForFunction(() => document.getElementById("s-alpha")!.textContent !== "off (1)");
    await page.click("#interp");                                                              // interpolation off: alpha 1, same sim
    await page.waitForFunction(() => document.getElementById("s-alpha")!.textContent === "off (1)");
    expect(errors).toEqual([]);
  }, 60_000);

  test("ui: keyboard down, down, Enter reaches Settings; the ARIA mirror follows the box tree and the focus", async () => {
    const { page, errors } = await open("kiln-ui.html");
    const ui = (f: string) => page.evaluate(`window.kilnUi.${f}`);
    expect(await ui("scene()")).toBe("Title");
    expect(await page.$$eval(".kiln-a11y > button", (es: HTMLButtonElement[]) => es.map(e => [e.textContent, e.disabled]))).toEqual([["Play", false], ["Settings", false], ["Quit", true]]);
    expect(await page.$eval(".kiln-a11y > h2", (e: Element) => e.textContent)).toBe("Kiln UI");
    await page.focus("#stage");
    await page.keyboard.press("ArrowDown");                                  // the first press focuses Play
    await page.waitForFunction(() => (window as any).kilnUi.focus() === "Play");
    await page.keyboard.press("ArrowDown");
    await page.waitForFunction(() => (window as any).kilnUi.focus() === "Settings");
    expect(await page.$eval("#stage", (e: Element) => document.getElementById(e.getAttribute("aria-activedescendant")!)!.textContent)).toBe("Settings");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => (window as any).kilnUi.scene() === "Settings");
    await page.waitForFunction(() => document.querySelectorAll(".kiln-a11y > [role=progressbar]").length === 3);
    expect(await page.$$eval(".kiln-a11y > [role=progressbar]", (es: Element[]) => es.map(e => [e.getAttribute("aria-label"), e.getAttribute("aria-valuenow")])))
      .toEqual([["Size", "40"], ["Speed", "30"], ["Orbit", "60"]]);
    expect(await page.$eval("#s-fired", (e: Element) => e.textContent)).toBe("Settings");
    expect(await ui("renderer()")).not.toBeNull();
    expect(errors).toEqual([]);
  }, 30_000);

  test("tiles: a Tiled map drawn as tile layers; headless check, replay, a screenshot with the tiles in it", async () => {
    const { page, errors } = await open("kiln-tiles.html");
    await page.setChecked("#pause", true);
    await page.waitForTimeout(200);
    expect(await page.evaluate(() => (window as any).kilnTiles.frame)).toMatchObject({ draws: 1 });   // every layer and tile: one tileset, one draw
    expect(await page.evaluate(() => (window as any).kilnTiles.frame.instances)).toBeGreaterThan(80);
    // the exact tileset colours land on the canvas (texel fetch, no filtering): coin, hero's cap, plank, grass edge
    const shot = await page.locator("#gl").screenshot();
    const counts = await page.evaluate(async (b64: string) => {
      const bmp = await createImageBitmap(await (await fetch("data:image/png;base64," + b64)).blob());
      const c = new OffscreenCanvas(bmp.width, bmp.height), g = c.getContext("2d")!;
      g.drawImage(bmp, 0, 0);
      const d = g.getImageData(0, 0, bmp.width, bmp.height).data, want: Record<string, number> = { coin: 0xffe066, cap: 0x2a47c9, plank: 0x6b4423, shade: 0x3f8f3a }, n: Record<string, number> = {};
      for (const k in want) n[k] = 0;
      for (let i = 0; i < d.length; i += 4) { const v = (d[i] << 16) | (d[i + 1] << 8) | d[i + 2]; for (const k in want) if (v === want[k]) n[k]++; }
      return n;
    }, shot.toString("base64"));
    for (const k of ["coin", "cap", "plank", "shade"]) expect(counts[k]).toBeGreaterThan(20);
    await page.setChecked("#pause", false);
    expect(await result(page, "#headless")).toContain("coins 7, deaths 6, bricks 3 · hash 0xe343549c · second run matches");
    await page.click(".stage"); await page.keyboard.down("KeyD"); await page.waitForTimeout(600); await page.keyboard.up("KeyD");
    expect(await result(page, "#replay")).toMatch(/^✓ .*identical/);
    expect(errors).toEqual([]);
  }, 60_000);

  test("tiles on WebGPU: the tile pipeline builds, no errors", async () => {
    const gpu = await pw!.chromium.launch({ args: ["--enable-unsafe-webgpu"] });
    try {
      const page = await gpu.newPage({ viewport: { width: 1280, height: 900 } }), errors: string[] = [];
      page.on("pageerror", (e: Error) => errors.push(e.message));
      page.on("console", (m: any) => { if (m.type() === "error" || m.type() === "warning") errors.push(m.text()); });
      await page.goto("file://" + docs + "kiln-tiles.html");
      await page.waitForFunction(() => Number(document.getElementById("s-ticks")!.textContent!.replace(/,/g, "")) > 5);
      const badge = await page.$eval("#badge", (e: Element) => e.textContent);
      if (badge !== "WebAssembly · WebGPU") return console.warn(`no WebGPU adapter here (${badge}); skipped`);
      await page.waitForTimeout(500);
      expect(await page.evaluate(() => (window as any).kilnTiles.frame)).toMatchObject({ draws: 1 });
      expect(errors).toEqual([]);
    } finally { await gpu.close(); }
  }, 60_000);

  // WebGPU behind Chromium's flag (a SwiftShader adapter headless): the pipelines build, no errors, same sim.
  // Headless WebGPU canvases screenshot blank, so the pixel checks above run on WebGL2 only.
  test("assets on WebGPU: skinned pipeline builds, live run matches headless", async () => {
    const gpu = await pw!.chromium.launch({ args: ["--enable-unsafe-webgpu"] });
    try {
      const page = await gpu.newPage({ viewport: { width: 1280, height: 900 } }), errors: string[] = [];
      page.on("pageerror", (e: Error) => errors.push(e.message));
      page.on("console", (m: any) => { if (m.type() === "error" || m.type() === "warning") errors.push(m.text()); });
      await page.goto("file://" + docs + "kiln-assets.html");
      await page.waitForFunction(() => Number(document.getElementById("s-tick")!.textContent!.replace(/,/g, "")) > 5);
      const badge = await page.$eval("#badge", (e: Element) => e.textContent);
      if (badge !== "Kiln · WebGPU") return console.warn(`no WebGPU adapter here (${badge}); skipped`);
      await page.waitForTimeout(500);
      expect(await page.evaluate(() => (window as any).kilnAssets.verify())).toMatchObject({ same: true, renderer: "WebGPU" });
      expect(errors).toEqual([]);
    } finally { await gpu.close(); }
  }, 60_000);

  // particles are presentation: a burst record each tick, animated on the GPU from seed and age (runtime/kinds/particles.ts)
  test("particles: cubes Burst throws sparks, asteroids thrust trails; pixels differ with particles off, sim untouched", async () => {
    const { page, errors } = await open("kiln-cubes.html");
    await page.$eval("#count", (e: any) => { e.value = 0; e.oninput({ target: e }); });           // 100 cubes: software GL fills slowly
    await page.click(".stage"); await page.keyboard.down("KeyB"); await page.waitForTimeout(60); await page.keyboard.up("KeyB");
    await page.waitForTimeout(150); await page.setChecked("#pause", true); await page.waitForTimeout(250);
    expect(await page.evaluate(() => (window as any).kilnCubes.fx.particles)).toBe(100 * 16);    // 16 sparks a cube
    const on = await page.locator("#gl").screenshot();
    await page.setChecked("#fx", false); await page.waitForTimeout(250);
    expect(Buffer.compare(on, await page.locator("#gl").screenshot())).not.toBe(0);
    await page.setChecked("#fx", true); await page.setChecked("#pause", false);
    expect(await recordReplay(page, "KeyB")).toMatch(/^✓ .*identical/);                          // live (with sparks) = headless replay
    expect(errors).toEqual([]);
    await current.close();
    const ast = await open("kiln-asteroids.html");
    await ast.page.click(".stage"); await ast.page.keyboard.down("KeyW"); await ast.page.waitForTimeout(400);
    await ast.page.setChecked("#pause", true); await ast.page.keyboard.up("KeyW"); await ast.page.waitForTimeout(200);
    expect(await ast.page.evaluate(() => (window as any).kilnAsteroids.fx.particles)).toBeGreaterThan(20);
    const a = await ast.page.locator("#gl").screenshot();
    await ast.page.setChecked("#fx", false); await ast.page.waitForTimeout(200);
    expect(Buffer.compare(a, await ast.page.locator("#gl").screenshot())).not.toBe(0);
    expect(await ast.page.$eval("#s-fx", (e: Element) => e.textContent)).toBe("off");
    const plain = await ast.page.locator("#gl").screenshot();
    await ast.page.setChecked("#post", true); await ast.page.waitForTimeout(200);                  // bloom on the vector lines
    expect(Buffer.compare(plain, await ast.page.locator("#gl").screenshot())).not.toBe(0);
    expect(ast.errors).toEqual([]);
  }, 60_000);

  // cubes and asteroids on WebGPU: the particle pipeline (a storage buffer read in the vertex shader) builds cleanly
  test("cubes and asteroids on WebGPU: particles, shadow and post pipelines build, no errors", async () => {
    const gpu = await pw!.chromium.launch({ args: ["--enable-unsafe-webgpu"] });
    try {
      for (const [name, key, win] of [["kiln-cubes.html", "KeyB", "kilnCubes"], ["kiln-asteroids.html", "KeyW", "kilnAsteroids"]]) {
        // cubes: the shadow pre-pass (cubes cast and receive) runs too
        const page = await gpu.newPage({ viewport: { width: 1280, height: 900 } }), errors: string[] = [];
        page.on("pageerror", (e: Error) => errors.push(e.message));
        page.on("console", (m: any) => { if ((m.type() === "error" || m.type() === "warning") && !/GPU stall due to ReadPixels/.test(m.text())) errors.push(m.text()); });
        await page.goto("file://" + docs + name);
        await page.waitForFunction(() => Number(document.getElementById("s-ticks")!.textContent!.replace(/,/g, "")) > 5);
        if (!/WebGPU/.test(await page.$eval("#badge", (e: Element) => e.textContent))) { console.warn(`no WebGPU adapter here; ${name} skipped`); await page.close(); continue; }
        if (name === "kiln-cubes.html") await page.setChecked("#shadows", true);
        await page.setChecked("#post", true);                                                       // and the post pass
        await page.click(".stage"); await page.keyboard.down(key); await page.waitForTimeout(300); await page.keyboard.up(key);
        expect(await page.evaluate((w: string) => (window as any)[w].fx.particles, win)).toBeGreaterThan(0);
        await page.waitForTimeout(300);
        expect(errors).toEqual([]);
        await page.close();
      }
    } finally { await gpu.close(); }
  }, 60_000);

  test("examples: every program listed, demo links point at pages that exist", async () => {
    const { page, errors } = await open("kiln-examples.html");
    expect(await page.$$eval(".item", (es: Element[]) => es.length)).toBe(await page.evaluate("EXAMPLES.length"));
    const demos: string[] = await page.evaluate("EXAMPLES.filter(e => e.demo).map(e => e.demo)");
    expect(demos.length).toBeGreaterThanOrEqual(7);
    for (const d of demos) expect(existsSync(docs + d)).toBe(true);
    expect(errors).toEqual([]);
  }, 30_000);

  test("debugger: loads cubes and scenes, bisects", async () => {
    const { page, errors } = await open("kiln-debugger.html");
    await page.waitForFunction(() => document.getElementById("end")!.textContent === "600");
    await page.click("#dobisect");
    // hashes were c0936f2e / 1c796890 on a debugger page built before kiln-uinav: its UI state (focus, previous
    // flags) is bigger and in the snapshot, so the hash moved; the first failing ticks (253, 1085) did not
    expect(JSON.parse(await page.$eval("#out", (e: Element) => e.textContent))).toMatchObject({ first: 253, hash: "78c8feca" });
    await page.selectOption("#game", "scenes");
    await page.waitForFunction(() => document.getElementById("end")!.textContent === "1500");
    await page.click("#dobisect");
    expect(JSON.parse(await page.$eval("#out", (e: Element) => e.textContent))).toMatchObject({ first: 1085, hash: "c489828c" });
    expect(errors).toEqual([]);
  }, 60_000);
});
