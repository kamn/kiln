import { test, expect } from "bun:test";
import { compile } from "../src/compile";
import { readUi } from "../runtime/ui-a11y";
import { load, snapshot, restore, hash } from "../src/host";
import { checkUi } from "../src/cli";

const root = new URL("../", import.meta.url).pathname;
const font = await Bun.file(root + "fonts/InstrumentSans.sdf.json").json();
const html = await Bun.file(root + "../docs/kiln-cubes.html").text();
const ref = new Function(`${html.slice(html.indexOf("// <emitter>"), html.indexOf("// </emitter>"))}; return { buildSimModule, instantiate, makeRng, spawn, stateHash };`)();

// width of ASCII text at `size` px, straight from the baked advances (f32 sums, as wasm does them)
const textWidth = (s: string, size: number) => {
  let w = 0;
  for (const c of s) w = Math.fround(w + font.glyphs[c.charCodeAt(0) - 32][0]);
  return Math.fround(w * Math.fround(size / font.size));
};

const MENU = `
font body "fonts/InstrumentSans.ttf" 16
theme T
  panel   bg 0x101214e6  radius 6  pad 12  gap 8
  label   fg 0xe4e6e1ff  font body
  button  bg 0x2a47c9ff  fg 0xffffffff  radius 4  pad 8 14  font body
;
component Hits f32
device Screen { dot ( f32 -- ) }
input Pad { ui-point:point  ui-click:pressed }
layer Host  Screen draw-list ;
system bump ( h:Hits -- Hits )  h 1.0 f+ ;
system show ( h:Hits -- ) +Screen  h Screen.dot ;
ui menu ( -- bool ) +Ui
  [ "Score" label  12345 number  "Go" button ] panel
  top-right 16.0 place ;
: tick ( World -- World ) +Ui  menu [ [ bump ] each ] when ;
: draw ( World -- World ) +Screen  [ show ] each ;
export tick draw
`;

async function menu() {
  const c = compile(MENU);
  expect(c.errors).toEqual([]);
  const { instance } = await WebAssembly.instantiate(c.bytes!);
  const ex = instance.exports as any, mem = ex.memory as WebAssembly.Memory;
  const f32 = new Float32Array(mem.buffer), u32 = new Uint32Array(mem.buffer), ui = c.memory!.ui!, IN = c.memory!.input / 4;
  f32[ui.viewport / 4] = 1280; f32[ui.viewport / 4 + 1] = 720;
  // Pad record: held bits, edge bits (ui-click is bit 0), ui-point x y
  const pad = (x: number, y: number, click: boolean) => { u32[IN + 1] = click ? 1 : 0; f32[IN + 2] = x; f32[IN + 3] = y; };
  // last tick's boxes, the table button hit-tests against: (id, x, y, w, h) in tree order
  const boxes = () => Array.from({ length: u32[ui.prev / 4] }, (_, i) => {
    const o = (ui.prev + 16) / 4 + i * 5;
    return { id: u32[o], x: f32[o + 1], y: f32[o + 2], w: f32[o + 3], h: f32[o + 4] };
  });
  return { c, ex, f32, u32, ui, pad, boxes, hits: () => f32[0] };
}

test("layout: measure up, arrange down, anchored top-right at 1280x720", async () => {
  const { ex, boxes } = await menu();
  ex.tick(1);
  const [panel, label, number, button, ...rest] = boxes();
  expect(rest).toEqual([]);
  const lineH = Math.fround((font.ascent + font.descent) * 0.5);
  const inner = Math.max(textWidth("Score", 16), textWidth("12345", 16), textWidth("Go", 16) + 28);
  const pw = inner + 24, ph = lineH + 8 + lineH + 8 + (lineH + 16) + 24;
  const close = (b: { x: number; y: number; w: number; h: number }, x: number, y: number, w: number, h: number) =>
    [b.x, b.y, b.w, b.h].forEach((v, i) => expect(v).toBeCloseTo([x, y, w, h][i], 3));
  close(panel, 1280 - 16 - pw, 16, pw, ph);
  close(label, panel.x + 12, 28, inner, lineH);             // vbox children fill the width
  close(number, panel.x + 12, 28 + lineH + 8, inner, lineH);
  close(button, panel.x + 12, 28 + 2 * (lineH + 8), inner, lineH + 16);
  expect(new Set([panel.id, label.id, number.id, button.id]).size).toBe(4);
});

test("text width comes from the baked advances, measured inside wasm", async () => {
  const { ex, boxes, f32, ui } = await menu();
  ex.tick(1);
  // the button is the widest child, so the panel's width is its text plus padding
  expect(boxes()[0].w).toBeCloseTo(textWidth("Go", 16) + 28 + 24, 4);
  ex.draw(1);
  // glyph records: "Score" starts at the label's x plus the first glyph's left bearing; "12345" follows with its own advances
  const G = ui.glyphs / 4, scale = 16 / font.size;
  const label = boxes()[1];
  expect(f32[G]).toBeCloseTo(label.x + font.glyphs["S".charCodeAt(0) - 32][1] * scale, 3);
  const x5 = f32[G + 5 * 9] - font.glyphs["1".charCodeAt(0) - 32][1] * scale; // pen position at "1"
  const x6 = f32[G + 6 * 9] - font.glyphs["2".charCodeAt(0) - 32][1] * scale; // pen position at "2"
  expect(x6 - x5).toBeCloseTo(font.glyphs["1".charCodeAt(0) - 32][0] * scale, 3);
  expect(textWidth("12345", 16)).not.toBe(textWidth("11111", 16)); // proportional font: real advances
});

test("draw appends rect and glyph runs with a header", async () => {
  const { ex, u32, f32, ui, boxes } = await menu();
  ex.tick(1);
  ex.draw(1);
  const h = ui.draw / 4;
  expect([u32[h], u32[h + 1], u32[h + 2], u32[h + 3]]).toEqual([2, 5 + 5 + 2, ui.rects, ui.glyphs]); // panel+button; Score 12345 Go
  const R = ui.rects / 4, [panel, , , button] = boxes();
  expect([...f32.subarray(R, R + 4)]).toEqual([panel.x, panel.y, panel.w, panel.h]);
  expect([u32[R + 4], f32[R + 5]]).toEqual([0x101214e6, 6]);
  expect([...f32.subarray(R + 8, R + 12)]).toEqual([button.x, button.y, button.w, button.h]);
  expect(u32[R + 12]).toBe(0x2a47c9ff);
  expect(u32[ui.glyphs / 4 + 8]).toBe(0xe4e6e1ff); // label color; glyph uv inside the atlas
  for (let k = 4; k < 8; k++) expect(f32[ui.glyphs / 4 + k]).toBeGreaterThanOrEqual(0);
});

test("a click answers from the previous tick's boxes: two ticks, then the effect", async () => {
  const fresh = await menu();
  fresh.ex.tick(1);
  const b = fresh.boxes()[3], cx = b.x + b.w / 2, cy = b.y + b.h / 2;

  const { ex, pad, hits } = await menu();
  pad(cx, cy, true); ex.tick(1);   // first tick: no boxes yet from a previous tick, so nothing is hit
  expect(hits()).toBe(0);
  pad(cx, cy, false); ex.tick(1);  // pointer over the button, no click
  expect(hits()).toBe(0);
  pad(cx, cy, true); ex.tick(1);   // click: button returns true this tick
  expect(hits()).toBe(1);
  pad(cx, cy, false); ex.tick(1);  // edges last one tick
  pad(cx + b.w, cy, true); ex.tick(1); // a click outside misses
  expect(hits()).toBe(1);
});

test("cubes: the HUD leaves the simulation bit-identical, and Burst equals the B key", async () => {
  const c = compile(await Bun.file(root + "examples/cubes.kiln").text());
  expect(c.errors).toEqual([]);
  const refMod = ref.buildSimModule(), ui = c.memory!.ui!, n = 3000, STEP = 1 / 60;
  const mk = async (bytes: Uint8Array) => { const s = await ref.instantiate({ ...refMod, bytes }); ref.spawn(s, 0, n, ref.makeRng(1234), refMod.B); return s; };
  const a = await mk(refMod.bytes), b = await mk(c.bytes!);
  // random Pad input plus a viewport and a moving pointer (hover only, no clicks): columns must not change
  b.f32[ui.viewport / 4] = 960; b.f32[ui.viewport / 4 + 1] = 540;
  const rng = ref.makeRng(7), at = refMod.INPUT / 4;
  for (let t = 0; t < 600; t++) {
    const rec = [rng() < 0.2 ? 1 : 0, rng() < 0.02 ? 1 : 0, rng() * 2 - 1, rng() * 2 - 1];
    for (const s of [a, b]) { s.u32[at] = rec[0]; s.u32[at + 1] = rec[1]; s.f32[at + 2] = rec[2]; s.f32[at + 3] = rec[3]; }
    b.f32[at + 4] = rng() * 960; b.f32[at + 5] = rng() * 540;
    for (const s of [a, b]) { s.steer(n, STEP); s.tick(n, STEP); }
  }
  expect(ref.stateHash(b, n)).toBe(ref.stateHash(a, n));

  // twin runs: one presses B on tick 30, the other clicks the HUD's Burst button on tick 30
  const key = await mk(c.bytes!), click = await mk(c.bytes!);
  for (const s of [key, click]) { s.f32[ui.viewport / 4] = 960; s.f32[ui.viewport / 4 + 1] = 540; }
  const prev = (s: any, i: number) => { const o = (ui.prev + 16) / 4 + i * 5; return [1, 2, 3, 4].map(k => s.f32[o + k]); };
  let bursts = 0;
  for (let t = 0; t < 60; t++) {
    if (t === 30) {
      const [x, y, w, h] = prev(click, 7); // panel, hbox, label, number, hbox, label, number, button
      click.f32[at + 4] = x + w / 2; click.f32[at + 5] = y + h / 2; click.u32[at + 1] = 2; // ui-click is edge bit 1
      key.u32[at + 1] = 1;                                                                   // burst is edge bit 0
    }
    for (const s of [key, click]) { s.steer(n, STEP); s.tick(n, STEP); s.u32[at + 1] = 0; }
    if (t === 30) for (let i = 0; i < n; i++) if (click.f32[4 * refMod.MAX + i] > 20) bursts++;
  }
  expect(bursts).toBe(n); // every cube was launched upward
  expect(ref.stateHash(click, n)).toBe(ref.stateHash(key, n));
  expect(click.u32[ui.frame / 4]).toBe(60); // the HUD's "Tick" number
});

test("a string literal is a Text in any word (src/text.ts); button needs ui-point and ui-click", () => {
  expect(compile(`: hi ( -- Text ) "hi" ;`).errors).toEqual([]);
  expect(compile(`font body "fonts/InstrumentSans.ttf" 16  : hi ( -- Text ) "hi" ;  ui m ( -- ) +Ui  hi label ;`).errors).toEqual([]);
  const noPad = compile(`font body "fonts/InstrumentSans.ttf" 16  ui m ( -- bool ) +Ui  "Go" button ;`).errors[0];
  expect(noPad).toMatchObject({ error: "K110 unknown-word", at: { token: "button" } });
  const noUi = compile(`font body "fonts/InstrumentSans.ttf" 16  ui m ( -- ) "Go" label ;`).errors[0];
  expect(noUi).toMatchObject({ error: "K102 missing-need", fix: "add +Ui to the signature of m" });
});

// ---------------------------------------------------------------- focus and navigation
// Pad record: held bits (short = bit 0), edge bits (ui-click 0, ui-up 1, ui-down 2, ui-left 3, ui-right 4, ui-accept 5), ui-point x y
const NAV = `
font body "fonts/InstrumentSans.ttf" 16
component Fired i32
input Pad { ui-point:point  ui-click:pressed  ui-up:pressed  ui-down:pressed  ui-left:pressed  ui-right:pressed  ui-accept:pressed  short:held }
ui menu ( short:bool -- i32 ) +Ui
  [ "Play" button  "Settings" button  short [ false ] [ "Quit" button ] if ] panel  center 0.0 place
  :> q :> s :> p  p [ 1 ] [ s [ 2 ] [ q [ 3 ] [ 0 ] if ] if ] if ;
system run ( f:Fired -- Fired ) +Ui +Pad  Pad.short? menu :> k  k 0 i> [ k Fired ] [ f ] if ;
: tick ( World -- World ) +Ui +Pad  [ run ] each ;
export tick
`;
const EDGE = { click: 1, up: 2, down: 4, left: 8, right: 16, accept: 32 };

async function nav(src = NAV) {
  const c = compile(src, { dir: root });
  expect(c.errors).toEqual([]);
  const { instance } = await WebAssembly.instantiate(c.bytes!);
  const ex = instance.exports as any, buf = (ex.memory as WebAssembly.Memory).buffer;
  const f32 = new Float32Array(buf), u32 = new Uint32Array(buf), ui = c.memory!.ui!, IN = c.memory!.input / 4;
  f32[ui.viewport / 4] = 800; f32[ui.viewport / 4 + 1] = 600;
  f32[IN + 2] = -1; f32[IN + 3] = -1;
  // one tick with these edges (and held bits); returns what fired (0 = nothing) and the focused button's text
  const step = (edges = 0, held = 0) => {
    u32[IN] = held; u32[IN + 1] = edges; ex.tick(1);
    return { fired: u32[0], focus: readUi(buf, ui).find(b => b.focused)?.text ?? null };
  };
  return { c, ex, buf, f32, u32, ui, IN, step };
}

test("focus: ui-down walks the menu without wrapping, ui-accept fires the focused button on that tick", async () => {
  const { step, u32, ui } = await nav();
  expect(step()).toEqual({ fired: 0, focus: null });              // nothing is focused until a nav press
  expect(step(EDGE.accept)).toEqual({ fired: 0, focus: null });   // accept with no focus does nothing
  expect(step(EDGE.down)).toEqual({ fired: 0, focus: "Play" });   // the first press focuses the first button
  expect(step(EDGE.down).focus).toBe("Settings");
  expect(step(EDGE.down).focus).toBe("Quit");
  expect(step(EDGE.down).focus).toBe("Quit");                     // no wrap: focus stays at the edge
  expect(step(EDGE.left | EDGE.right).focus).toBe("Quit");        // nothing beside it
  expect(step(EDGE.accept)).toEqual({ fired: 3, focus: "Quit" }); // same tick as the press, like a click
  expect(step(EDGE.up).focus).toBe("Settings");
  expect(step(EDGE.up | EDGE.accept)).toEqual({ fired: 1, focus: "Play" }); // the move happens first, then accept
  expect(u32[ui.focus / 4]).toBe(readUi(u32.buffer as ArrayBuffer, ui).find(b => b.text === "Play")!.id); // the id lives in UI state
});

test("focus: a focused box that disappears hands focus to the nearest remaining one", async () => {
  const { step } = await nav();
  step(); step(EDGE.down); step(EDGE.down); step(EDGE.down);
  expect(step().focus).toBe("Quit");
  const gone = step(0, 1);                       // short: Quit is not built this tick
  expect(gone.focus).toBe("Settings");           // nearest to Quit's last centre
  expect(step(EDGE.accept, 1).fired).toBe(2);
  expect(step(0, 0).focus).toBe("Settings");     // Quit is back, focus stays where it moved
});

test("focus: hover and focus show together; a fired button shows :pressed for 8 frames", async () => {
  const { step, f32, IN, buf, ui } = await nav();
  step(); step(EDGE.down);
  const play = readUi(buf, ui).find(b => b.text === "Play")!;
  f32[IN + 2] = play.rect[0] + 4; f32[IN + 3] = play.rect[1] + 4;
  expect(step(EDGE.click).fired).toBe(1);        // pointer over Play since last tick: the click fires
  const b = readUi(buf, ui).find(b => b.text === "Play")!;
  expect([b.hovered, b.focused, b.pressed]).toEqual([true, true, true]);
  for (let k = 0; k < 7; k++) step();
  expect(readUi(buf, ui).find(b => b.text === "Play")!.pressed).toBe(true);
  step();
  expect(readUi(buf, ui).find(b => b.text === "Play")!.pressed).toBe(false);
});

test("focus is UI state: snapshot, restore and the hash carry it", async () => {
  const sim = await load(compile(NAV, { dir: root }).bytes!);
  const ui = compile(NAV, { dir: root }).memory!.ui!, IN = compile(NAV, { dir: root }).memory!.input / 4;
  const f32 = new Float32Array(sim.memory.buffer), u32 = new Uint32Array(sim.memory.buffer);
  f32[ui.viewport / 4] = 800; f32[ui.viewport / 4 + 1] = 600;
  const tick = (e = 0) => { u32[IN + 1] = e; sim.exports.tick(1); };
  tick(); tick(EDGE.down);
  const snap = snapshot(sim), h1 = hash(sim);
  tick(EDGE.down);
  expect(hash(sim)).not.toBe(h1);
  restore(sim, snap);
  expect(hash(sim)).toBe(h1);
  tick(EDGE.accept);
  expect(u32[0]).toBe(1); // restored focus was on Play
});

test("focus moves by rect geometry in a grid: nearest in the direction, ties in tree order", async () => {
  const src = NAV.replace(/ui menu[\s\S]*?;\nsystem run[^\n]*\n/, `ui menu ( -- i32 ) +Ui
  3 [ "A" button "B" button "C" button "D" button "E" button "F" button ] grid  top-left 0.0 place
  :> f :> e :> d :> c :> b :> a  a [ 1 ] [ b [ 2 ] [ c [ 3 ] [ d [ 4 ] [ e [ 5 ] [ f [ 6 ] [ 0 ] if ] if ] if ] if ] if ] if ;
system run ( f:Fired -- Fired ) +Ui  menu :> k  k 0 i> [ k Fired ] [ f ] if ;
`).replace("+Ui +Pad  [ run ]", "+Ui  [ run ]");
  const { step } = await nav(src);
  step();
  expect(step(EDGE.right).focus).toBe("A");
  expect(step(EDGE.right).focus).toBe("B");
  expect(step(EDGE.down).focus).toBe("E");
  expect(step(EDGE.right).focus).toBe("F");
  expect(step(EDGE.right).focus).toBe("F");
  expect(step(EDGE.up).focus).toBe("C");
  expect(step(EDGE.left).focus).toBe("B");
  expect(step(EDGE.down | EDGE.right).focus).toBe("E"); // a diagonal press moves vertically
  expect(step(EDGE.accept).fired).toBe(5);
});

test("a disabled button never fires, can't take focus and draws :disabled", async () => {
  const src = NAV.replace(`"Settings" button`, `"Settings" false button-if`);
  const { step, ex, ui, buf, u32 } = await nav(src);
  step(); step(EDGE.down);
  expect(step(EDGE.down).focus).toBe("Quit");   // skips Settings
  const s = readUi(buf, ui).find(b => b.text === "Settings")!;
  expect([s.disabled, s.focusable]).toEqual([true, false]);
  ex.tick(1);
  expect(compile(src, { dir: root }).errors).toEqual([]);
  // keyboard-only programs: ui-accept alone is enough for button
  const keys = NAV.replace("ui-point:point  ui-click:pressed  ", "");
  expect(compile(keys, { dir: root }).errors).toEqual([]);
  expect(u32[0]).toBe(0);
});

// ---------------------------------------------------------------- containers and widgets
async function frame(body: string, theme = "", w = 800, h = 600) {
  const src = `font body "fonts/InstrumentSans.ttf" 16
font big "fonts/InstrumentSans.ttf" 24
theme T
${theme}
;
device Screen { dot ( f32 -- ) }
input Pad { ui-point:point  ui-click:pressed }
layer Host  Screen draw-list ;
ui view ( -- ) +Ui  ${body} ;
: tick ( World -- World ) +Ui  view ;
: draw ( World -- World ) +Screen  0.0 Screen.dot ;
export tick draw
`;
  const c = compile(src, { dir: root });
  expect(c.errors).toEqual([]);
  const { instance } = await WebAssembly.instantiate(c.bytes!);
  const ex = instance.exports as any, buf = (ex.memory as WebAssembly.Memory).buffer, ui = c.memory!.ui!;
  const f32 = new Float32Array(buf), u32 = new Uint32Array(buf);
  f32[ui.viewport / 4] = w; f32[ui.viewport / 4 + 1] = h;
  ex.tick(0); ex.draw(0);
  const rects = Array.from({ length: u32[ui.draw / 4] }, (_, i) => {
    const o = ui.rects / 4 + i * 8;
    return { x: f32[o], y: f32[o + 1], w: f32[o + 2], h: f32[o + 3], fill: u32[o + 4], radius: f32[o + 5], border: f32[o + 6], bcol: u32[o + 7] };
  });
  return { boxes: readUi(buf, ui), rects, c };
}
const lineH = (size: number) => Math.fround((font.ascent + font.descent) * Math.fround(size / font.size));

test("grid: N columns of uniform cells, sized by the largest child", async () => {
  const { boxes } = await frame(`3 [ "a" label "bbbbbb" label "c" label "d" label "e" label ] grid  top-left 10.0 place`, "grid gap 4");
  const [g, ...cells] = boxes;
  const cw = textWidth("bbbbbb", 16), ch = lineH(16);
  expect(g.rect[2]).toBeCloseTo(3 * cw + 2 * 4, 3);
  expect(g.rect[3]).toBeCloseTo(2 * ch + 4, 3);
  cells.forEach((b, k) => {
    expect(b.rect[0]).toBeCloseTo(10 + (k % 3) * (cw + 4), 3);
    expect(b.rect[1]).toBeCloseTo(10 + Math.floor(k / 3) * (ch + 4), 3);
    expect(b.rect[2]).toBeCloseTo(cw, 3);
  });
});

test("margin pads its child; center centres its children; fill takes the viewport", async () => {
  const m = (await frame(`[ "x" label ] margin  top-left 0.0 place`)).boxes;
  expect(m[1].rect.slice(0, 2)).toEqual([8, 8]);  // default margin pad 8
  const c = (await frame(`[ "Hi" label  "Wider line" label ] center fill  top-left 0.0 place`, "center gap 10")).boxes;
  expect(c[0].rect).toEqual([0, 0, 800, 600]);
  const tw = textWidth("Wider line", 16), stack = 2 * lineH(16) + 10;
  expect(c[2].rect[0]).toBeCloseTo((800 - tw) / 2, 3);           // children keep their width, centred across
  expect(c[1].rect[0]).toBeCloseTo((800 - textWidth("Hi", 16)) / 2, 3);
  expect(c[1].rect[1]).toBeCloseTo((600 - stack) / 2, 3);         // and the stack is centred down
  const pad = (await frame(`[ "x" label ] panel fill  top-left 20.0 place`)).boxes;
  expect(pad[0].rect).toEqual([20, 20, 760, 560]);                // fill leaves the place margin
});

test("expand shares the leftover main-axis space between the boxes that ask for it", async () => {
  const { boxes } = await frame(`[ "a" label  "b" label expand  "c" label expand ] hbox fill  top-left 0.0 place`, "hbox gap 0");
  const [, a, b, c] = boxes, left = 800 - textWidth("a", 16) - textWidth("b", 16) - textWidth("c", 16);
  expect(a.rect[2]).toBeCloseTo(textWidth("a", 16), 3);
  expect(b.rect[2]).toBeCloseTo(textWidth("b", 16) + left / 2, 3);
  expect(c.rect[0]).toBeCloseTo(b.rect[0] + b.rect[2], 3);
  expect(c.rect[0] + c.rect[2]).toBeCloseTo(800, 3);
});

test("bar: track and fill rects, clamped, sized by the theme", async () => {
  const { boxes, rects } = await frame(`[ 0.25 bar  1.5 bar  -1.0 bar ] vbox  top-left 0.0 place`, "bar  bg 0x111111ff  fg 0x22cc66ff  size 200 10  radius 3");
  expect(boxes.slice(1).map(b => b.value)).toEqual([0.25, 1, 0]);
  expect(boxes[1].rect).toEqual([0, 0, 200, 10]);
  expect(rects.map(r => [r.w, r.fill])).toEqual([[200, 0x111111ff], [50, 0x22cc66ff], [200, 0x111111ff], [200, 0x22cc66ff], [200, 0x111111ff]]);
  expect(rects[1].radius).toBe(3);
});

test("theme border, button states and variations (heading is label)", async () => {
  const { boxes, rects } = await frame(`[ "Title" heading  "Go" danger drop  "Off" false button-if drop ] panel  top-left 0.0 place`, `
  panel           border 2 0xff0000ff
  heading is label  font big  fg 0xffffffff
  danger is button  bg 0xaa2222ff
  button:disabled bg 0x333333ff`);
  expect([rects[0].border, rects[0].bcol]).toEqual([2, 0xff0000ff]);
  expect(boxes[1].style).toBe("heading");
  expect(boxes[1].rect[3]).toBeCloseTo(lineH(24), 3);              // the variation's font
  expect([boxes[2].kind, boxes[2].style]).toEqual(["button", "danger"]);
  expect(rects[1].fill).toBe(0xaa2222ff);
  expect(rects[2].fill).toBe(0x333333ff);
  const bad = compile(`font body "fonts/InstrumentSans.ttf" 16\ntheme T label:focus bg 0 ;`, { dir: root }).errors[0];
  expect(bad).toMatchObject({ error: "K100 syntax" });
});

test("kiln check --ui: K205 when text outgrows a filled box, K206 when a box leaves the viewport", async () => {
  const prog = (body: string) => compile(`font body "fonts/InstrumentSans.ttf" 16
ui view ( -- ) +Ui  ${body} ;
: tick ( World -- World ) +Ui  view ;
export tick`, { dir: root });
  const long = `[ "A line of text far too wide for a phone screen" label ] panel fill  top-left 8.0 place`;
  expect(await checkUi(prog(long), { viewports: [[1280, 720]] })).toEqual([]);
  const small = await checkUi(prog(long), { viewports: [[360, 640]] });
  expect(small).toMatchObject([{ error: "K205 ui-overflow", viewport: [360, 640], box: { role: "label", text: "A line of text far too wide for a phone screen" } }]);
  const off = await checkUi(prog(`[ "Score" label ] panel  top-right -40.0 place`), { viewports: [[800, 600]] });
  expect(off).toMatchObject([{ error: "K206 ui-offscreen", box: { i: 0, role: "panel" } }]); // the panel only, not each child
  expect(await checkUi(compile(await Bun.file(root + "examples/scenes/scenes.kiln").text(), { dir: root + "examples/scenes" }))).toEqual([]);
});

test("examples/ui/menu.kiln: Title -> Settings -> Play by keyboard alone", async () => {
  const dir = root + "examples/ui/", c = compile(await Bun.file(dir + "menu.kiln").text(), { dir });
  expect(c.errors).toEqual([]);
  const sim = await load(c.bytes!), ex = sim.exports, buf = sim.memory.buffer, ui = c.memory!.ui!, IN = c.memory!.input / 4;
  const f32 = new Float32Array(buf), u32 = new Uint32Array(buf);
  f32[ui.viewport / 4] = 960; f32[ui.viewport / 4 + 1] = 540; f32[IN + 2] = -1; f32[IN + 3] = -1;
  ex.reset(1);
  const scene = () => u32[c.memory!.snapshot.state.at / 4 + c.memory!.snapshot.state.slots.indexOf("scene:i32")];
  const step = (e = 0) => { u32[IN + 1] = e; ex.tick(1); ex.draw(1); const b = readUi(buf, ui); return { focus: b.find(x => x.focused)?.text, b }; };
  step();
  expect(step(EDGE.down).focus).toBe("Play");
  expect(step(EDGE.down).focus).toBe("Settings");
  expect(step(EDGE.down).focus).toBe("Settings");     // Quit is disabled: not focusable
  step(EDGE.accept);
  expect(scene()).toBe(1);                            // Settings
  const settings = step();                            // focus moved to the nearest focusable box of the new tree
  expect(settings.focus).toBeDefined();
  const sizeBar = () => readUi(buf, ui).filter(b => b.kind === "bar")[0].value;
  const before = sizeBar();
  // to the size column's "+": left until the edge, then down until the edge
  for (let k = 0; k < 3; k++) step(EDGE.left);
  for (let k = 0; k < 4; k++) step(EDGE.down);
  expect(step().focus).toBe("Back");
  step(EDGE.up);
  expect(step().focus).toBe("+");
  step(EDGE.accept); step();
  expect(sizeBar()).toBeCloseTo(before! + 0.1, 5);
  step(EDGE.down); step(EDGE.accept);
  expect(scene()).toBe(0);                            // Back to Title
  step(); step(EDGE.up); step(EDGE.up);
  expect(step().focus).toBe("Play");
  step(EDGE.accept);
  expect(scene()).toBe(2);                            // Play: the HUD has one button
  expect(step().b.filter(b => b.kind === "button").map(b => b.text)).toEqual(["Menu"]);
  expect(c.memory!.ui!.styles).toContain("heading");
});
