// The page shell: what every game page around a Session shares, apart from the game itself.
//   loop()        fixed 60 Hz ticks (at most 4 a frame), one render a frame, a fresh clock after a hidden tab
//   stats()       the stats panel: FPS, frame / sim / draw / upload times, ticks, ticks per frame, the bar
//   dpr           the device-pixel-ratio cap: 2, 1.75 on touch screens, lowered in steps while frames stay slow
//   mobile()      touch class, play mode (full screen inside the safe area), ?play and installed starts
//   desktop()     the Electron shell's Save / Load / Restart hook (window.kilnShell, desktop/src/preload.ts)
//   dev           `bun run dev` hot reload (window.kilnDev, scripts/dev-client.ts)
//   verdict()     a determinism or replay result line;  twice(): run a headless check twice
//   highlight()   syntax colouring for the page's Kiln source block
export const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
export const fmt = (x: number) => x.toLocaleString("en-US");
export { hex } from "./hash";

// the stage message (#msg): text, or "" to hide it
export const showMsg = (text: string, id = "msg") => { const m = $(id); if (m) { m.hidden = !text; m.textContent = text || ""; } };
export const verdict = (el: HTMLElement, ok: boolean, text: string) => { el.className = "result " + (ok ? "ok" : "bad"); el.textContent = (ok ? "✓ " : "✗ ") + text; };
export const note = (el: HTMLElement, text: string) => { el.className = "result"; el.textContent = text; };
export async function twice<T extends { hash: unknown }>(run: () => Promise<T>) { const a = await run(), b = await run(); return { a, b, same: a.hash === b.hash }; }

// ---------------------------------------------------------------- device pixel ratio
const coarse = () => !!globalThis.matchMedia?.("(pointer: coarse)").matches;
export const dpr = {
  cap: coarse() ? 1.75 : 2, t: 0,
  of() { return Math.min(globalThis.devicePixelRatio || 1, this.cap); },
  // frames that stay slow (EMA over 24 ms) lower the cap by 0.25 every 2 s, to 1 at least
  adapt(emaFrameMs: number, now: number) {
    if (now - this.t < 2000) return;
    this.t = now;
    if (emaFrameMs > 24 && this.cap > 1) this.cap = Math.max(1, this.cap - 0.25);
  },
};

// ---------------------------------------------------------------- frame loop
// step(first, late) runs one tick and says whether it did (false: paused; "stop": stop this frame's ticks);
// late: how many seconds ago that tick was due (a slow frame's catch-up ticks are spread back in time, so
// audio scheduled from them keeps their spacing). frame() renders; it gets the time the ticks took, how
// many ran, and alpha: how far the display is between the last tick and the next (0..1, for interpolation).
// STEP: seconds per tick, or a function read every frame (a rate menu). onHidden: release input on a hidden tab.
export type FrameInfo = { dtMs: number; ran: number; simMs: number; alpha: number };
export function loop(o: { step(first: boolean, late: number): boolean | "stop"; frame(now: number, t: FrameInfo): void; onHidden?(): void; STEP?: number | (() => number) }) {
  const stepOf = () => typeof o.STEP === "function" ? o.STEP() : o.STEP ?? 1 / 60;
  let last = performance.now(), acc = 0;
  // a hidden tab gets no frames: on return, start the clock afresh instead of catching up, with nothing held
  const reset = () => { o.onHidden?.(); lastFrame = last = performance.now(); acc = 0; dpr.t = last; };
  document.addEventListener("visibilitychange", reset);
  // the next frame is booked first: an exception in step or frame used to end the loop for good (the page froze
  // silently). Now it is shown on the page and logged, and the loop keeps going.
  let errors = 0, lastFrame = performance.now(), stalls = 0, stalled = false;
  let waiting: HTMLElement | undefined;
  // watchdog outside requestAnimationFrame: if a visible page gets no frame for 2 s, the browser has stopped
  // handing out frames (usually the GPU queue is stuck), which no try/catch can see. Say so on the page.
  const watchdog = setInterval(() => {
    const gap = performance.now() - lastFrame;
    if (document.visibilityState === "visible" && gap > 2000) {
      if (!stalled) dispatchEvent(new Event("kiln-stall"));   // render.ts rebuilds the renderer on WebGL2
      stalled = true; stalls++; console.warn(`Kiln: no animation frame for ${Math.round(gap)} ms (GPU stall?)`);
      // Canvas games have no WebGL failover. Keep this message transient
      // and never replace a real frame exception with a timing warning.
      if (!errors) waiting = showError(`Waiting for a display frame after ${(gap / 1000).toFixed(1)} s.`, stalls);
    }
  }, 1000);
  function frame(now: number) {
    if (waiting) { waiting.remove(); waiting = undefined; }
    stalled = false;
    next = requestAnimationFrame(frame);
    try { run(now); } catch (e) {
      if (errors++ < 3) console.error("Kiln frame error:", e);
      showError(e, errors);
    }
    // Only count time waiting for the next callback, excluding a slow first paint.
    lastFrame = performance.now();
  }
  function run(now: number) {
    const dtMs = now - last, STEP = stepOf(); last = now;
    acc += Math.min(dtMs / 1000, 0.25);
    let ticks = 0, ran = 0;
    const t0 = performance.now(), due = Math.min(Math.floor(acc / STEP), 4);
    while (acc >= STEP && ticks < 4) {
      const r = o.step(ran === 0, Math.max(0, due - 1 - ticks) * STEP);
      if (r === "stop") break;
      if (r) ran++;
      acc -= STEP; ticks++;
    }
    if (ticks === 4) acc = 0;
    o.frame(now, { dtMs, ran, simMs: performance.now() - t0, alpha: Math.min(acc / STEP, 1) });
  }
  let next = requestAnimationFrame(frame);
  return () => {
    cancelAnimationFrame(next);
    clearInterval(watchdog);
    document.removeEventListener("visibilitychange", reset);
    waiting?.remove();
  };
}

// a small fixed banner with the first error and a running count; the same element is reused
function showError(e: unknown, n: number) {
  let el = document.getElementById("kiln-error");
  if (!el) {
    el = document.createElement("pre"); el.id = "kiln-error"; el.setAttribute("role", "alert");
    el.style.cssText = "position:fixed;left:12px;bottom:12px;max-width:min(720px,calc(100vw - 24px));margin:0;padding:10px 12px;"
      + "background:#3b0d0d;color:#ffd7d7;font:12px/1.4 ui-monospace,monospace;border-radius:6px;z-index:9999;white-space:pre-wrap;";
    el.dataset.first = String((e as Error)?.stack ?? e).split("\n").slice(0, 4).join("\n");
    document.body.appendChild(el);
  }
  el.textContent = `Kiln frame error (${n}×, the loop keeps running):\n${el.dataset.first}`;
  return el;
}

// ---------------------------------------------------------------- stats panel
// Fills whichever of these exist: s-fps s-frame s-sim s-draw s-gpu s-ticks s-tpf and the bar b-s b-d b-g.
// sim and draw are cost per call (only frames that ran one); simF / drawF are per frame, for the bar.
export function stats(o: { every?: number; simDigits?: number; adapt?: boolean } = {}) {
  const k = 0.08, ema = { frame: 16.7, sim: 0, draw: 0, gpu: 0, tpf: 1, simF: 0, drawF: 0 };
  let lastUi = 0, ticks = 0;
  const set = (id: string, t: string) => { const e = $(id); if (e) e.textContent = t; };
  return {
    ema, get ticks() { return ticks; },
    // per frame: the loop's FrameInfo, and the draw-list and upload times (ms) when rendered
    update(now: number, t: FrameInfo, draw?: { ms: number; stale: boolean }, gpuMs = 0) {
      ticks += t.ran;
      ema.frame += (t.dtMs - ema.frame) * k;
      if (o.adapt) dpr.adapt(ema.frame, now);
      if (t.ran) ema.sim += (t.simMs / t.ran - ema.sim) * k;
      if (draw?.stale) ema.draw += (draw.ms - ema.draw) * k;
      ema.gpu += (gpuMs - ema.gpu) * k;
      ema.tpf += (t.ran - ema.tpf) * k;
      ema.simF += (t.simMs - ema.simF) * k;
      ema.drawF += ((draw?.ms ?? 0) - ema.drawF) * k;
      if (now - lastUi < (o.every ?? 250)) return false;
      lastUi = now;
      set("s-fps", String(Math.round(1000 / ema.frame)));
      set("s-frame", ema.frame.toFixed(1) + " ms");
      set("s-sim", ema.sim.toFixed(o.simDigits ?? 2) + " ms");
      set("s-draw", ema.draw.toFixed(2) + " ms");
      set("s-gpu", ema.gpu.toFixed(2) + " ms");
      set("s-ticks", fmt(ticks));
      set("s-tpf", ema.tpf.toFixed(2));
      const pct = (x: number) => Math.min(100, x / 16.7 * 100) + "%", bar = (id: string, x: number) => { const e = $(id); if (e) e.style.width = pct(x); };
      bar("b-s", ema.simF); bar("b-d", ema.drawF); bar("b-g", ema.gpu);
      return true;                                       // the panel was refreshed: refresh page-specific numbers too
    },
    reset() { ticks = 0; },
  };
}

// the input record's bytes as hex words, for the page's record view
export const hexWords = (b: Uint8Array) => { const g: string[] = []; for (let j = 0; j < b.length; j += 4) g.push([...b.subarray(j, j + 4)].map(x => x.toString(16).padStart(2, "0")).join(" ")); return g.join("  │  "); };

// ---------------------------------------------------------------- phones
// touch: the html element gets .touch on a coarse pointer or the first touch. Play mode (.play) fills the
// viewport inside the safe area (page CSS) and asks for full screen; ?play and installed apps start in it.
// tapToPlay: a touch on the small embedded stage opens play mode.
export function mobile(o: { stage: HTMLElement; play?: HTMLElement | null; exit?: HTMLElement | null; tapToPlay?: boolean }) {
  const root = document.documentElement, mq = (q: string) => matchMedia(q).matches;
  if (coarse()) root.classList.add("touch");
  addEventListener("pointerdown", e => { if (e.pointerType === "touch") root.classList.add("touch"); }, { capture: true, passive: true });
  const enter = () => {
    root.classList.add("play"); o.stage.focus();
    if (root.requestFullscreen && !document.fullscreenElement) root.requestFullscreen({ navigationUI: "hide" }).catch(() => {});
  };
  const exit = () => { root.classList.remove("play"); if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); };
  document.addEventListener("fullscreenchange", () => { if (!document.fullscreenElement) root.classList.remove("play"); });
  if (o.play) o.play.onclick = enter;
  if (o.exit) o.exit.onclick = exit;
  if (o.tapToPlay) o.stage.addEventListener("pointerdown", e => { if (e.pointerType === "touch" && !root.classList.contains("play")) { e.preventDefault(); enter(); } });
  if (new URLSearchParams(location.search).has("play") || mq("(display-mode: standalone)") || mq("(display-mode: fullscreen)") || (navigator as any).standalone) root.classList.add("play");
  return { enter, exit };
}

// ---------------------------------------------------------------- desktop shell and dev server
// desktop/ only (a no-op in a browser): its menu's Save / Load / Restart. n: the live entity count when the
// page keeps it in JS; loaded(n) resyncs the page after a load; restart() starts a new game.
export type ShellHook = { memory(): WebAssembly.Memory; wasm(): Uint8Array; n?(): number; loaded?(n: number): void; restart?(): void };
export const desktop = (hook: ShellHook) => (globalThis as any).kilnShell?.attach(hook);

// `bun run dev` only: ready is the dev server's first build (null elsewhere: run the embedded one),
// attach() hands over what a hot reload rebinds, frame() swaps a pending reload in between frames
export const dev = {
  ready: async (): Promise<{ wasm: Uint8Array; layout: any } | null> => (globalThis as any).kilnDev ? await (globalThis as any).kilnDev.ready : null,
  attach: (hot: object) => (globalThis as any).kilnDev?.attach(hot),
  frame: () => (globalThis as any).kilnDev?.frame(),
};

// ---------------------------------------------------------------- the Kiln source block
const KW = new Set([":", ";", ":>", "system", "pairs", "component", "const", "if", "when", "unless", "each", "each-pair", "where", "with", "without", "near",
  "match", "enum", "handler", "state", "provide", "input", "device", "layer", "export", "test", "=>", "ui", "font", "theme", "extern", "for",
  "asset", "interpolated", "emits"]);
export function highlight(sel = "code[data-k]") {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const re = /(#[^\n]*)|(\+[A-Z]\w*)|(\([^()\n]*--[^()\n]*\))|(\[|\]|\{|\})|(-?\d+(?:\.\d+)?(?:\/\d+)?(?![\w-]))|([^\s\[\]{}()#]+)|(\s+)/g;
  document.querySelectorAll<HTMLElement>(sel).forEach(el => {
    let out = "";
    el.textContent!.replace(re, (m, com, need, sig, q, num, word, ws) => {
      if (com) out += `<span class="k-com">${esc(com)}</span>`;
      else if (need) out += `<span class="k-need">${esc(need)}</span>`;
      else if (sig) out += `<span class="k-sig">${esc(sig)}</span>`;
      else if (q) out += `<span class="k-q">${esc(q)}</span>`;
      else if (num) out += `<span class="k-num">${esc(num)}</span>`;
      else if (word) out += KW.has(word) ? `<span class="k-kw">${esc(word)}</span>` : esc(word);
      else out += esc(ws || m);
      return m;
    });
    el.innerHTML = out;
  });
}
