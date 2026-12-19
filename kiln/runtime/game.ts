// Kiln.game(opts): the standard game runtime. One call wires what every page around a Session does by hand:
// the session, the renderer with the built-in record kinds the game names, input (keys, gamepad, pointer and
// touch buttons, from the program's input actions), audio, assets, the UI pass and its ARIA mirror, particles,
// the stats panel, DPR and resizing, the fixed-step loop with its frame watchdog (shell.ts), input release and
// mute on a hidden tab, saves in localStorage (refused with K203 on another layout), and custom draw hooks that
// get decoded records (runtime/bind.ts) for the record kinds a game draws itself.
//
//   const g = await Kiln.game({ canvas: "gl", wasm: KILN_WASM, meta: LAYOUT, files: KILN_FILES,
//     session: { entities: 32, init: "reset", per_tick: ["tick"] },
//     kinds: { tiles: { ports: ["Screen.layer", "Screen.tile"], camera: "Camera.view" } } });
//   g.save(); g.load(); g.restart(); g.bind.resources["Score.bricks"];
//
// A game drawn on a 2D canvas: renderer "2d" and `on` handlers, one per draw-list port; g.ctx2d is the context,
// cleared and sized to the canvas (CSS px × DPR, scaled so handlers draw in CSS px) before every frame:
//   Kiln.game({ ..., renderer: "2d", on: g => ({ "Screen.box"(pos, size, color) { g.ctx2d.fillRect(...) } }) })
// A game drawn through a `Canvas` draw-list device with a Kiln raster module, whose page policy is its own (the host
// handler, persist, system events): renderer "canvas" and raster { wasm, pages } (canvasGame below).
import { b64, toB64 } from "./load";
import { Session, type Opts } from "./session";
import { isValue, type Meta } from "./meta";
import { bind, type Bindings } from "./bind";
import { makeInput, bindKeys, bindHold, bindPointer, type Bind } from "./input";
import { pick, kinds, type Frame, type Renderer } from "./render";
import { scene } from "./records";
import { loadAssets } from "./assets";
import { createUiA11y } from "./ui-a11y";
import { pool, sparks } from "./kinds/particles";
import type { AudioOptions } from "./audio";
import * as shell from "./shell";
import { Canvas2D, Raster } from "./canvas2d";
import { Spatial, type ScenePackage } from "./spatial";
import { Platform } from "./platform";

type Handlers = Record<string, ((...args: any[]) => void) | undefined>;
export type GameOpts = {
  canvas: string;                                    // the canvas element's id (a renderer swap clones it)
  wasm: Uint8Array | ArrayBuffer | string | WebAssembly.Module; // a string is base64
  meta: Meta;
  name?: string;                                     // the save key's program name (default: document.title)
  files?: Record<string, string | Uint8Array>;       // asset files by path (base64 or bytes)
  box3d?: Uint8Array | ArrayBuffer | string;         // for a program with extern Physics ports
  session?: Opts;                                    // Session.open options: entities, seed, init, per_tick, dt
  renderer?: string;                                 // auto (default) | webgpu | webgl2 | 2d | 3d | canvas | none
  spatial?: ScenePackage;
  raster?: { wasm: Uint8Array | ArrayBuffer | string; pages: number }; // the Kiln raster module (runtime/canvas2d.ts)
  kinds?: Record<string, object>;                    // built-in record kinds by name with their options; layout, records, assets, atlas and max are filled in
  camera?: string;                                   // the draw-list port of a 3D camera record ( Eye Pos f32 -- ), e.g. "Camera.look"
  draw?: string | false;                             // the export called before every frame (default "draw" when exported)
  on?: Handlers | ((g: Game) => Handlers);           // custom draw hooks by port, typed by kiln bindings' Draw
  keys?: Bind;                                       // input bindings (makeInput); default: defaultKeys(meta)
  stage?: HTMLElement;                               // where keys and the pointer are read (default: the canvas's parent)
  atlas?: object;                                    // the SDF font atlas, for a program with a UI
  clear?: [number, number, number];
  audio?: AudioOptions;
  interpolate?: () => boolean;                       // default on: alpha between ticks
  paused?: () => boolean;                            // read every tick
  record?: boolean;                                  // keep every tick's input record (session.rec) for a replay
  frame?: (f: Frame, g: Game) => void;               // before submit: add what the passes need (fxView, post, lines)
  after?: (now: number, t: shell.FrameInfo, refreshed: boolean, g: Game) => void; // after the frame (refreshed: the stats panel was)
  onMsg?: (text: string) => void;
  onRenderer?: (name: string | null) => void;
};
export type Game = Awaited<ReturnType<typeof standard>>;

// keyboard, gamepad and touch codes for common action names; every action also answers to "touch:<name>"
const KEYS: Record<string, string[]> = {
  left: ["ArrowLeft", "KeyA", "pad:14"], right: ["ArrowRight", "KeyD", "pad:15"], up: ["ArrowUp", "KeyW", "pad:12"], down: ["ArrowDown", "KeyS", "pad:13"],
  jump: ["Space", "ArrowUp", "KeyW", "pad:0"], fire: ["Space", "KeyJ", "pad:1", "pad:2"], shoot: ["Space", "KeyJ", "pad:1", "pad:2"],
  thrust: ["ArrowUp", "KeyW", "pad:0"], dash: ["ShiftLeft", "KeyK", "pad:5"], start: ["Enter", "pad:9"], pause: ["Escape", "KeyP", "pad:9"],
  "ui-up": ["ArrowUp", "KeyW", "pad:12"], "ui-down": ["ArrowDown", "KeyS", "pad:13"], "ui-left": ["ArrowLeft", "KeyA", "pad:14"], "ui-right": ["ArrowRight", "KeyD", "pad:15"],
  "ui-accept": ["Enter", "Space", "NumpadEnter", "pad:0", "a11y:accept"], accept: ["Enter", "Space", "pad:0", "a11y:accept"], back: ["Escape", "Backspace", "pad:1"],
};
export function defaultKeys(m: Meta): Bind {
  const out: Bind = {};
  for (const a of m.inputs.flatMap(i => i.actions)) {
    if (a.kind === "point" || isValue(a.kind)) continue;   // values are set by page code, not keys
    const base = a.name.replace(/^(p\d|player\d?)-/, ""), touch = "touch:" + a.name;
    if (a.kind === "axis") out[a.name] = /(^|-)(y|vertical|throttle|climb)$/.test(base)
      ? { neg: ["ArrowDown", "KeyS"], pos: ["ArrowUp", "KeyW", touch], axis: 1 }
      : { neg: ["ArrowLeft", "KeyA", "touch:left"], pos: ["ArrowRight", "KeyD", "touch:right"], axis: 0 };
    else out[a.name] = [...(KEYS[base] ?? []), touch];
  }
  return out;
}

export async function game(o: GameOpts) { return o.renderer === "canvas" ? canvasGame(o) : standard(o); }

async function standard(o: GameOpts) {
  const m = o.meta, bytesOf = (v: string | Uint8Array | ArrayBuffer) => typeof v === "string" ? b64(v) : v;
  const module = o.wasm instanceof WebAssembly.Module ? o.wasm : await WebAssembly.compile(bytesOf(o.wasm) as BufferSource);
  const canvas = () => document.getElementById(o.canvas) as HTMLCanvasElement;
  if (!canvas()) throw new Error(`Kiln.game: no canvas with id "${o.canvas}"`);
  const stage = o.stage ?? canvas().parentElement!;
  if (!stage.hasAttribute("tabindex")) stage.tabIndex = 0;
  const file = (p: string) => { const v = o.files?.[p]; if (v === undefined) throw new Error(`Kiln.game: no file ${p} (asset); pass it in files`); return bytesOf(v) as Uint8Array; };
  if (o.renderer === "3d" && !o.spatial) throw Error("Kiln.game: renderer 3d needs std.raster3d");
  const spatial = o.spatial && new Spatial(m, o.spatial);
  const frame3 = spatial && o.spatial && new ImageData(spatial.pixels, o.spatial.width, o.spatial.height);
  if (frame3) {
    canvas().width = frame3.width; canvas().height = frame3.height;
    canvas().style.objectFit = "contain"; canvas().style.imageRendering = "pixelated";
  }
  const art = (o.renderer === "2d" || spatial) && o.raster && !o.on
    ? await artSurface(canvas(), o.raster, m, file) : null;
  const assets = await loadAssets(art || spatial ? [] : (m.assets ?? []).filter(a => a.kind !== "audio"), file);
  const sounds = Object.fromEntries((m.assets ?? []).filter(a => a.kind === "audio" && o.files?.[a.path] !== undefined).map(a => [a.path, file(a.path)]));
  const open = () => Session.open(module, m, { ...(m.exports.reset && { init: "reset" }), ...o.session }, o.box3d ? { box3d: bytesOf(o.box3d) } : {});

  // input: the program's actions; edges for pressed/released; the pointer for a point action (and a click action)
  const actions = m.inputs.flatMap(i => i.actions), keys = o.keys ?? defaultKeys(m);
  const point = actions.find(a => a.kind === "point")?.name, click = actions.find(a => a.kind === "pressed" && /click/.test(a.name))?.name;
  const input = makeInput(keys, { edges: actions.filter(a => a.kind === "pressed" || a.kind === "released").map(a => a.name).filter(n => n !== click && keys[n]), point, click,
    values: actions.filter(a => isValue(a.kind)).map(a => a.name) });
  bindKeys(stage, input); bindHold(document, input);
  if (point) bindPointer(stage, canvas, input);

  const fx = m.fx ? pool({ step: o.session?.dt }) : null, accept = Object.keys(keys).find(k => (keys[k] as string[]).includes?.("a11y:accept"));
  const a11y = m.ui ? createUiA11y({ root: stage, activate(node) {
    if (node.focused && accept) { input.press("a11y:accept"); input.release("a11y:accept"); }
    else { input.pointer(...node.center); input.click(); input.pointer(-1, -1); }
  } }) : null;

  let session = await open(), bound = bind(session.sim, m), renderer: Renderer | null = null, ctx2d: CanvasRenderingContext2D | null = null;
  let unlocked = false, muted = false, on: Handlers | null = null;
  const start = (s: Session) => {
    if (o.record) s.rec = [];
    if (m.audio) { const a = s.attachAudio({ sounds, ...o.audio }); a.setMuted(muted); if (unlocked) a.unlock(); }
  };
  start(session);
  const unlock = () => { unlocked = true; session.audio?.unlock(); removeEventListener("pointerdown", unlock, true); removeEventListener("keydown", unlock, true); };
  if (m.audio) { addEventListener("pointerdown", unlock, true); addEventListener("keydown", unlock, true); }

  const passes = () => {
    const ps = Object.entries(o.kinds ?? {}).map(([k, opts]) => {
      if (!kinds[k]) throw new Error(`Kiln.game: no record kind ${k}; kinds: ${Object.keys(kinds).join(" ")}`);
      return kinds[k]({ layout: m, records: m.records, assets, atlas: o.atlas, max: m.max, ...opts });
    });
    if (fx && !o.kinds?.particles) ps.push(kinds.particles({ pool: fx }));
    if (m.ui && o.atlas && !o.kinds?.ui) ps.push(kinds.ui({ layout: m, atlas: o.atlas }));
    return ps;
  };
  const g = {
    get session() { return session; }, get bind(): Bindings { return bound; }, get renderer() { return renderer; }, get ctx2d() { return ctx2d; },
    meta: m, input, assets, fx, a11y, stage, frame: null as Frame | null, paused: false,
    stats: shell.stats({ every: 200, simDigits: 3, adapt: true }),
    get audio() { return session.audio; },
    open,                                              // a fresh session with the same options (a headless check, a replay)
    async restart() { session.audio?.dispose(); session = await open(); bound = bind(session.sim, m); fx?.clear(); start(session); g.stats.reset(); },
    async useRenderer(kind = "auto") {
      renderer?.destroy(); renderer = null; ctx2d = null;
      if (kind === "2d" || kind === "3d") { const c = canvas(); ctx2d = c.getContext("2d"); }
      else if (kind !== "none") renderer = await pick(kind, o.canvas, passes(), { clear: o.clear, dpr: () => shell.dpr.of(), onMsg: o.onMsg,
        onLost: msg => { renderer = null; o.onRenderer?.(null); o.onMsg?.(`The GPU device was lost (${msg}). Pick a renderer again.`); } });
      o.onRenderer?.(ctx2d ? (spatial ? "Kiln 3D" : "Canvas 2D") : renderer?.name ?? null);
    },
    mute(on = !muted) { muted = on; session.audio?.setMuted(muted || document.hidden); },
    fullscreen() { if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); else stage.requestFullscreen?.({ navigationUI: "hide" }).catch(() => {}); },
    // saves: localStorage "kiln:<name>:<slot>" = { v: 1, layout, tick, at, data }. Another layout (the game was rebuilt
    // with different components, state or UI) is refused with K203 before anything is restored.
    save(slot = "auto") {
      const v = { v: 1, layout: session.sim.layout.hash, tick: session.tick, at: Date.now(), data: session.save() };
      localStorage.setItem(saveKey(slot), JSON.stringify(v));
      return { slot, tick: v.tick, layout: v.layout };
    },
    load(slot = "auto") {
      const raw = localStorage.getItem(saveKey(slot));
      if (raw === null) return false;
      const v = JSON.parse(raw);
      if (v.v !== 1 || v.layout !== session.sim.layout.hash)
        throw new Error(JSON.stringify({ error: "K203 snapshot-mismatch", slot, expected: { layout: session.sim.layout.hash, v: 1 }, found: { layout: v.layout, v: v.v },
          fix: "this save is from another build of the game (different components, state or UI): load it in that build, or delete it (g.deleteSave)" }));
      session.restore(v.data); session.tick = v.tick; fx?.clear(); if (session.rec) session.rec = [];
      return true;
    },
    saves() {
      const pre = saveKey(""), out: { slot: string; tick: number; at: number; compatible: boolean }[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i)!;
        if (!k.startsWith(pre)) continue;
        try { const v = JSON.parse(localStorage.getItem(k)!); out.push({ slot: k.slice(pre.length), tick: v.tick, at: v.at, compatible: v.v === 1 && v.layout === session.sim.layout.hash }); } catch {}
      }
      return out;
    },
    deleteSave(slot = "auto") { localStorage.removeItem(saveKey(slot)); },
  };
  const saveKey = (slot: string) => `kiln:${o.name ?? document.title}:${slot}`;
  on = typeof o.on === "function" ? o.on(g as Game) : o.on ?? null;
  await g.useRenderer(o.renderer ?? "auto");
  shell.desktop({ memory: () => session.sim.memory, wasm: () => new Uint8Array(0), n: () => session.n, loaded: n => { session.setN(n); fx?.clear(); }, restart: () => g.restart() });

  const drawFn = o.draw === false ? null : o.draw ?? (m.exports.draw ? "draw" : null);
  let pad: Record<string, unknown> = {};
  shell.loop({
    STEP: session.dt,
    onHidden() { input.releaseAll(); session.audio?.setMuted(muted || document.hidden); },
    step(first) {
      if (g.paused || o.paused?.()) return false;
      if (first) pad = input.take();
      if (m.ui) { const c = canvas(); session.viewport = [c.clientWidth, c.clientHeight]; }
      session.step(pad);
      fx?.feed(session);
      input.clearEdges(pad);   // an edge reaches the frame's first tick only
      return true;
    },
    frame(now, t) {
      if (t.ran && a11y && m.ui) a11y.update(session.sim.memory.buffer, m.ui);
      const t0 = performance.now(), sim = session.sim;
      if (drawFn) session.call(drawFn);
      const alpha = o.interpolate && !o.interpolate() ? 1 : t.alpha, f: Frame = { sim, n: session.n, alpha };
      if (m.tagged && !spatial) { f.scene = scene(sim, m, { alpha, camera: o.camera }); if (f.scene.camera) f.camera = f.scene.camera; }
      if (fx) fx.frame(session.tick + alpha);
      if (spatial && frame3 && ctx2d) {
        spatial.render(sim, alpha);
        ctx2d.putImageData(frame3, 0, 0);
      }
      if (art && ctx2d) {
        // The draw export above has already populated the command list.
        art.render({ submit: (_, handlers) => bound.draw.each(handlers, { alpha }) }, alpha);
        if (fx) { ctx2d.save(); sparks(ctx2d, fx); ctx2d.restore(); }
      } else if (ctx2d && !spatial) {
        const c = ctx2d.canvas, dpr = shell.dpr.of(), w = Math.max(1, Math.round(c.clientWidth * dpr)), h = Math.max(1, Math.round(c.clientHeight * dpr));
        if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
        ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0); ctx2d.clearRect(0, 0, c.clientWidth, c.clientHeight);
      }
      if (on) bound.draw.each(on, { alpha });
      o.frame?.(f, g as Game);
      renderer?.submit(f);
      g.frame = f;
      const refreshed = g.stats.update(now, t, { ms: performance.now() - t0, stale: true });
      o.after?.(now, t, refreshed, g as Game);
    },
  });
  return g;
}

async function artSurface(canvas: HTMLCanvasElement, raster: NonNullable<GameOpts["raster"]>, m: Meta,
                          file: (path: string) => Uint8Array) {
  const bytecode = typeof raster.wasm === "string" ? b64(raster.wasm) : raster.wasm;
  const art = new Canvas2D(canvas, new Raster(await WebAssembly.compile(bytecode as BufferSource), raster.pages));
  canvas.style.objectFit = "contain";
  canvas.style.imageRendering = "pixelated";
  await Promise.all((m.assets ?? []).filter(a => a.kind === "image")
    .map(a => art.load(a.handle, a.path, toB64(file(a.path)), b64)));
  return art;
}

// renderer "canvas": a program that draws through a `Canvas` draw-list device (runtime/canvas2d.ts, painted with its
// Kiln raster module) and decides the page's policy itself through the `host` handler, persist resources and system
// events (runtime/platform.ts: input, buttons, facts, commands). The page provides canvas#<canvas>, nav#actions for
// the on-screen buttons, and optionally #safe (the safe area), #status (the live region) and #loading (hidden after
// the first frame). ?seed=N in the URL overrides the session's seed.
async function canvasGame(o: GameOpts) {
  const m = o.meta, el = (id: string) => document.getElementById(id) ?? undefined;
  const bytesOf = (v: string | Uint8Array | ArrayBuffer) => typeof v === "string" ? b64(v) : new Uint8Array(v);
  if (!o.raster) throw new Error("Kiln.game: renderer canvas needs the raster module (kiln.json raster)");
  const canvas = document.getElementById(o.canvas) as HTMLCanvasElement, buttons = el("actions");
  if (!canvas || !buttons) throw new Error(`Kiln.game: renderer canvas needs canvas#${o.canvas} and nav#actions in the page`);
  const wasm = o.wasm instanceof WebAssembly.Module ? o.wasm : bytesOf(o.wasm);
  const url = new URLSearchParams(location.search).get("seed"), seed = url === null ? o.session?.seed : Number(url) | 0;
  const session = await Session.open(wasm, m, { ...(m.exports.reset && { init: "reset" }), ...o.session, seed });
  const renderer = new Canvas2D(canvas, new Raster(await WebAssembly.compile(bytesOf(o.raster.wasm) as BufferSource), o.raster.pages));
  const sounds: Record<string, Uint8Array> = {}, file = (p: string) => o.files?.[p] ?? "";
  await Promise.all((m.assets ?? []).map(a => a.kind === "audio" ? void (sounds[a.path] = bytesOf(file(a.path)))
    : renderer.load(a.handle, a.path, typeof file(a.path) === "string" ? file(a.path) as string : toB64(file(a.path) as Uint8Array), b64)));
  const audio = m.audio ? session.attachAudio({ sounds, ...o.audio }) : undefined;
  const platform = new Platform({ s: session, name: o.name ?? document.title, canvas, buttons, audio, safe: el("safe"), status: el("status") });
  platform.start();
  platform.desktop(wasm instanceof Uint8Array ? wasm : new Uint8Array(0));
  const slot = session.sim.layout.state.slots.findIndex(x => x.startsWith("scene:"));
  const g = {
    session, platform, renderer, meta: m, bind: platform.k,
    get scene() { return slot < 0 ? null : m.scenes[session.sim.u32[session.sim.layout.state.at / 4 + slot]]; },
    // for tests and agents: the scene, the tick, every resource field and the audio host's state
    status: () => ({ scene: g.scene, seed: session.seed, tick: session.tick, resources: { ...platform.k.resources },
      audio: audio && { ...audio.stats, errors: [...audio.stats.errors], state: audio.context?.state ?? "locked" } }),
  };
  shell.loop({
    step: (_, late) => platform.step(late),
    frame(now, info) {
      platform.frame(now, () => renderer.render(platform, platform.live ? info.alpha : 1));
      const loading = el("loading");
      if (loading) loading.hidden = true;
    },
  });
  return g;
}
