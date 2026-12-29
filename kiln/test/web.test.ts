// A small independent web page. The device owner creates a native button,
// handles its delegated click and keyboard events, then draws a response
// from the simulation. No listener or game logic lives in the page.
import { test, expect } from "bun:test";
import { existsSync } from "node:fs";
import { compile } from "../src/compile";
import { program } from "../src/modules";
import { meta } from "../runtime/meta";
import { toB64 } from "../runtime/load";
import type { KilnRuntime } from "../runtime";
import type { WebPackage, WebApp } from "../runtime/web";

const pw = await import("playwright").catch(() => null);
const ready = !!pw && existsSync(pw.chromium.executablePath());

function build(src: string) {
  const c = compile(src, { drawCursor: true });
  expect(c.errors).toEqual([]);
  return { wasm: toB64(c.bytes!), meta: meta(program(src), c) };
}
function makePackage(persist = false): WebPackage {
  const game = build(`
input Pad { add:pressed }
resource Sum ${persist ? "persist" : ""} { value:i32 }
: tick ( World -- World ) +Pad +Sum Pad.add-pressed? [ Sum.value 1 i+ Sum.set-value ] when ;
export tick`);
  const client = build(`
use std.web
use std.text
use std.session
device Tick { add ( -- ) }
record Total { value:i32 }
device State { Sum ( -- Total ) }
device Action { show ( label:Text -- ) again ( -- ) }
extern handler saveStep for Tick
extern handler readLive for State
layer Page Dom webDom Browser webInput Sim liveSession Tick saveStep State readLive Action draw-list ;
: mount ( -- ) +Browser +Dom
  "click" "#button" "increment" Browser.listen "keydown" "@window" "onKey" Browser.listen
  "#box" Dom.find "button" dom-tag "button" dom-id "span" "<+>" dom-label Dom.close ;
: start ( hash:Text -- bool ) +Dom "#value" hash dom-text false ;
: step ( -- bool ) +Tick Tick.add true ;
: add-reset ( -- ) +Tick +Sim Tick.add Sim.reset ;
: frame ( dt:f32 -- ) +State +Action
  Action.again "Count " State.Sum .value fmt-int concat Action.show ;
: increment ( -- ) +Tick +Action +State step drop 0.0 frame ;
: onKey ( code:Text repeat:bool -- ) +Tick +Action +State +Browser
  repeat not code "KeyI" text= and [ Browser.prevent increment ] when ;
: on-Action-show ( label:Text -- ) +Dom "#value" label dom-text ;
: on-Action-again ( -- ) +Action "inner" Action.show ;
expose mount start step add-reset frame increment onKey on-Action-show on-Action-again`);
  return { game, client, session: { per_tick: ["tick"] },
    archive: { images: {}, buffers: {}, models: {} }, shaders: {} };
}

test("the web package comprises a replayable game and opt-in browser client", () => {
  const { client, game } = makePackage();
  expect(game.meta.extern).toBeUndefined();
  expect(client.meta.extern?.ports["Browser.listen"].inputs).toEqual(["Text", "Text", "Text"]);
  expect(client.meta.calls?.onKey.inputs.map(p => p.name)).toEqual(["code", "repeat"]);
});

test.skipIf(!ready)("linked games retain persist resources through Sim.reset and reopening the page", async () => {
  const bundle = await Bun.build({ entrypoints: [new URL("../runtime/index.ts", import.meta.url).pathname],
    target: "browser", format: "iife", minify: true });
  const browser = await pw!.chromium.launch({ args: ["--enable-unsafe-swiftshader", "--enable-webgl"] });
  try {
    const page = await browser.newPage();
    await page.route("https://kiln.test/**", r => r.fulfill({
      contentType: "text/html", body: '<title>Page</title><canvas></canvas><main id="box"></main><p id="value"></p>',
    }));
    for (const before of [0, 2]) {
      await page.goto("https://kiln.test/");
      await page.addScriptTag({ content: await bundle.outputs[0].text() });
      const values = await page.evaluate(async data => {
        const { Kiln } = globalThis as unknown as { Kiln: KilnRuntime };
        const app = await Kiln.web(document.querySelector("canvas")!, data);
        app.start();
        const values = [app.k.resources["Sum.value"]];
        app.step();
        app.play.ports["Sim.reset"]();
        values.push(app.k.resources["Sum.value"], JSON.parse(localStorage["kiln.linked.Sum"]).value);
        app.run("add-reset");
        values.push(app.k.resources["Sum.value"], JSON.parse(localStorage["kiln.linked.Sum"]).value);
        app.dispose();
        return values;
      }, { name: "linked", ...makePackage(true) });
      expect(values).toEqual([before, before + 1, before + 1, before + 2, before + 2]);
    }
  } finally { await browser.close(); }
}, 30_000);

test.skipIf(!ready)("native buttons, queued draw records, keyboard facts and disposal in the linked web runtime", async () => {
  const bundle = await Bun.build({ entrypoints: [new URL("../runtime/index.ts", import.meta.url).pathname],
    target: "browser", format: "iife", minify: true });
  expect(bundle.success).toBe(true);
  const browser = await pw!.chromium.launch({ args: ["--enable-unsafe-swiftshader", "--enable-webgl"] });
  try {
    const page = await browser.newPage({ offline: true });
    await page.setContent('<canvas></canvas><main id="box"></main><p id="value"></p>');
    await page.addScriptTag({ content: await bundle.outputs[0].text() });
    const got = await page.evaluate(async data => {
      const { Kiln } = globalThis as unknown as { Kiln: KilnRuntime };
      const app: WebApp = await Kiln.web(document.querySelector("canvas")!, data);
      app.start("ready");
      const current = () => document.querySelector("#value")!.textContent;
      const values = [current()];
      const click = () => (document.querySelector("#button span") as HTMLElement).click();
      click();
      values.push(current());
      const key = (repeat: boolean) => window.dispatchEvent(new KeyboardEvent("keydown",
        { code: "KeyI", repeat, cancelable: true }));
      const consumed = !key(false);
      values.push(current());
      key(true);
      const ticks = app.session.tick;
      app.dispose();
      click();
      key(false);
      return { label: document.querySelector("button")!.textContent, consumed, ticks, values, after: current() };
    }, makePackage());
    expect(got).toEqual({ label: "<+>", consumed: true, ticks: 2, values: ["ready", "Count 1", "Count 2"], after: "Count 2" });
  } finally { await browser.close(); }
}, 30_000);
