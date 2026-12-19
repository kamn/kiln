// The page around a Kiln game that decides its own host policy: the browser side of the `host` handler
// (src/platform.ts), persist resources and system events. Written once; a game's choices stay in Kiln.
//
//   const p = new Platform({ s, name: "mygame", canvas, buttons: $("actions"), audio, safe: $("safe"), status: $("status") });
//   p.start();                                   // load persist resources, configure, report; the opening snapshot
//   loop({ step: (_, late) => p.step(late), frame(now, info) { p.frame(now, () => renderer.render(p, info.alpha)); } });
//
// Facts: before every frame the program's host fact ports (meta.facts) are set from the page, runtime/controls.ts
//   and the audio host. Commands: taken after every export this page calls, and carried out:
//     live(on)            tick every frame (on) or only on input (menus); the controls route input by it
//     toggle-fullscreen   lock-landscape (with it: lock the orientation once full screen)   exit (close the window;
//     during a back-button event: let the platform go back)   clear-input (release everything held, drop queued
//     actions)   rebind (reload the bindings export)   cursor(style) 0 default 1 none 2 crosshair 3 pointer, declared
//     every frame like music: a frame without one shows the default   announce(text) the live region   mix(muted
//     master music sfx) and listener(at): runtime/audio.ts
// Exports by name, when the program has them: configure after the persist resources load (and after a restart),
//   report after every tick (and after anything that replaces the state): the place for live, announce and mix.
// Persist: each persist resource is JSON in localStorage under kiln.<name>.<Resource>, loaded over the initial values
//   by start() and restart(), saved after any call that changed it. The fact `saved` is 1 when any was found.
// System events reach the program as one-tick input actions, when its input declares them (pressed): focus-lost
//   (blur, pagehide, a hidden tab), back-button (a cancelable "kiln-back" window event, sent by mobile wrappers),
//   rotated (a touch screen turned), pad-lost (the active gamepad disconnected), pointer-unlocked (pointer lock
//   left the canvas). Each ticks at once, so a paused game stops before the next frame.
import { Controls } from "./controls";
import { bind, type Bindings } from "./bind";
import { desktop } from "./shell";
import type { Session, Rec } from "./session";
import { isValue } from "./meta";
import type { createAudio } from "./audio";

type On = Record<string, (...args: any[]) => void>;
const CURSORS = ["default", "none", "crosshair", "pointer"];

export class Platform {
  readonly s: Session;
  readonly k: Bindings;
  readonly controls: Controls;
  live = true;
  private pending: Rec = {};
  private opening?: Uint8Array;
  private stored: Record<string, string> = {};
  private saved = 0;
  private quiet = false;
  private unlocking = false;
  private cursor?: number;
  private said = "";
  private mixed = { muted: false, master: 1, music: 0.7, sfx: 1 };
  private backing = false;
  private leaving = false;
  private turned: boolean;
  private readonly portrait = matchMedia("(orientation: portrait)");

  constructor(readonly o: { s: Session; name: string; canvas: HTMLCanvasElement; buttons: HTMLElement;
    audio?: ReturnType<typeof createAudio>; safe?: HTMLElement; status?: HTMLElement }) {
    this.s = o.s; this.k = bind(o.s.sim, o.s.m);
    this.controls = new Controls(o.canvas, o.buttons, this, key => this.action(key), () => this.unlock());
    this.turned = this.portrait.matches;
    const focus = () => this.event("focus-lost");
    addEventListener("blur", focus);
    addEventListener("pagehide", focus);
    document.addEventListener("visibilitychange", () => { if (document.hidden) focus(); this.applyMix(); });
    addEventListener("kiln-back", e => {
      this.backing = true; this.leaving = false;
      this.event("back-button");
      this.backing = false;
      if (!this.leaving && this.s.actions.has("back-button")) e.preventDefault();
    });
    addEventListener("gamepaddisconnected", e => { if (this.controls.disconnect(e.gamepad)) this.event("pad-lost"); });
    let locked = false;
    document.addEventListener("pointerlockchange", () => {
      const now = document.pointerLockElement === o.canvas;
      if (locked && !now) this.event("pointer-unlocked");
      locked = now;
    });
  }

  // ControlsHost (runtime/controls.ts) and Canvas2D's Submit: call an export, walk its draw list, take its commands
  submit(fn: string, on: On, alpha = 1) {
    this.s.call(fn);
    const end = this.s.sim.exports.draw_end?.value;
    if (end !== undefined && end > this.s.m.input) throw Error("Draw list overflow");
    const n = this.k.draw.each(on, { alpha });
    this.take();
    return n;
  }
  private has = (fn: string) => fn in this.s.m.exports;
  private call(fn: string) { if (this.has(fn)) { this.s.call(fn); this.take(); } }

  // ---- persist resources ----
  private fields = (r: string) => Object.keys(this.s.m.resources ?? {}).filter(k => k.startsWith(r + "."));
  private key = (r: string) => `kiln.${this.o.name}.${r}`;
  private load() {
    this.saved = 0;
    for (const r of this.s.m.persist ?? []) {
      let v: Record<string, unknown> | null = null;
      try { v = JSON.parse(localStorage.getItem(this.key(r)) ?? "null"); } catch { /* no storage, or not ours */ }
      if (!v || typeof v !== "object") continue;
      this.saved = 1;
      for (const f of this.fields(r)) {
        const x = v[f.slice(r.length + 1)];
        if (typeof x === "number" || typeof x === "boolean") this.k.resources[f] = x;
      }
    }
  }
  private store() {
    for (const r of this.s.m.persist ?? []) {
      const json = JSON.stringify(Object.fromEntries(this.fields(r).map(f => [f.slice(r.length + 1), this.k.resources[f]])));
      if (json === this.stored[r]) continue;
      this.stored[r] = json;
      try { localStorage.setItem(this.key(r), json); } catch { /* private mode: keep playing */ }
    }
  }
  // the bindings export may read loaded state (a saved controller layout), so reload them after it
  private configure() { this.load(); this.facts(); this.call("configure"); this.controls.rebind(); this.store(); }

  // ---- the program's ticks ----
  start() { this.configure(); this.opening = this.s.snapshot(); this.sync(); }
  restart() { this.s.restore(this.opening!); this.configure(); this.sync(); }
  sync() { this.call("report"); this.store(); }
  // an i32/u32/f32 input action: page data (a peer count, a clock), written with every tick until set again
  private values: Rec = {};
  set(name: string, v: number) {
    if (!this.s.m.inputs.some(i => i.actions.some(a => a.name === name && isValue(a.kind))))
      throw new Error(`Platform.set: no value action named ${name}; declare it in the program's input as ${name}:i32, ${name}:u32 or ${name}:f32`);
    this.values[name] = v;
  }
  tick(rec: Rec, late = 0) {
    rec = { ...this.values, ...rec };
    const known: Rec = {};
    for (const k in rec) if (this.s.actions.has(k) && rec[k] !== undefined) known[k] = rec[k];
    this.s.step(known, true, late);
    this.take();
    this.sync();
  }
  // a pressed button or menu key: with the next tick while live, else a tick now
  action(key: string) {
    this.unlock();
    if (!this.s.actions.has(key)) return;
    if (this.live) this.pending[key] = true;
    else this.tick({ [key]: true });
  }
  private event(name: string) { if (this.s.actions.has(name)) this.tick({ [name]: true }); }
  // shell.loop's step: one tick of the live game
  step(late: number) {
    this.rotation();
    const pad = this.controls.poll();
    if (!this.live) return false;
    const rec = { ...this.controls.record(pad), ...this.pending };
    this.pending = {};
    this.tick(rec, late);
    return true;
  }
  // shell.loop's frame: facts, then the program's draw (render), then its cursor
  frame(now: number, render: () => import("./ui-a11y").Button[]) {
    this.rotation();
    this.facts(now);
    this.controls.sync(render());
    const style = CURSORS[this.cursor ?? 0] ?? "default";
    if (this.o.canvas.style.cursor !== style) this.o.canvas.style.cursor = style;
    this.cursor = undefined;
  }
  // the Electron shell's Save / Load / Restart (runtime/shell.ts desktop); restart: what follows a restart
  desktop(wasm: Uint8Array, restart?: () => void) {
    desktop({ memory: () => this.s.sim.memory, wasm: () => wasm, n: () => this.s.n,
      loaded: n => { this.s.setN(n); this.sync(); this.controls.clear(); },
      restart: () => { this.restart(); restart?.(); } });
  }

  // a touch screen turned between portrait and landscape: sampled before input, so a late change event can't
  // reach the program just after it resumed
  private rotation() {
    if (this.turned === this.portrait.matches) return;
    this.turned = this.portrait.matches;
    if (this.controls.touch) this.event("rotated");
  }

  // ---- facts ----
  private facts(now = performance.now()) {
    const names = this.s.m.facts;
    if (!names) return;
    const c = this.o.canvas, box = this.o.safe, root = document.documentElement;
    const page: Record<string, number> = {
      ...this.controls.facts(), width: c.clientWidth, height: c.clientHeight, seconds: (now / 1000) % 3600,
      "inset-left": box ? box.offsetLeft : 0, "inset-top": box ? box.offsetTop : 0,
      "inset-right": box ? c.clientWidth - box.offsetLeft - box.offsetWidth : 0,
      "inset-bottom": box ? c.clientHeight - box.offsetTop - box.offsetHeight : 0,
      // an installed app (<html data-installed>) has no full-screen toggle
      fullscreen: document.fullscreenEnabled && !root.hasAttribute("data-installed") ? +!!document.fullscreenElement : -1,
      "reduced-motion": +matchMedia("(prefers-reduced-motion: reduce)").matches, saved: this.saved, "audio-blocked": +this.quiet,
    };
    for (const port of names) this.s.args[port] = page[port.slice(port.indexOf(".") + 1)] ?? 0;
  }

  // ---- commands ----
  private take() {
    let full = false, landscape = false;
    for (const { port, args: a } of this.k.host()) {
      switch (port.slice(port.indexOf(".") + 1)) {
        case "live": this.live = a[0] as boolean; break;
        case "toggle-fullscreen": full = true; break;
        case "lock-landscape": landscape = true; break;
        case "exit": if (this.backing) this.leaving = true; else window.close(); break;
        case "clear-input": this.controls.clear(); this.pending = {}; break;
        case "rebind": this.controls.rebind(); break;
        case "cursor": this.cursor = a[0] as number; break;
        case "announce":
          if (a[0] !== this.said && this.o.status) this.o.status.textContent = this.said = a[0] as string;
          break;
        case "mix": [this.mixed.muted, this.mixed.master, this.mixed.music, this.mixed.sfx] = a as [boolean, number, number, number]; this.applyMix(); break;
        case "listener": this.o.audio?.setListener(a[0] as { x: number; y: number }); break;
      }
    }
    if (!full) return;
    const root = document.documentElement;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else root.requestFullscreen?.({ navigationUI: "hide" }).then(() => {
      if (landscape) (screen.orientation as any)?.lock?.("landscape").catch(() => {});
    }).catch(() => {});
  }
  private applyMix() {
    const a = this.o.audio, m = this.mixed;
    if (!a) return;
    a.setMuted(m.muted || document.hidden);
    a.setBus("music", m.music); a.setBus("sfx", m.sfx); a.setBus("master", m.master);
  }
  // the first gesture starts sound; a tick that ran while it was locked replays its list once
  unlock() {
    const a = this.o.audio;
    if (!a || this.unlocking || a.context?.state === "running") return;
    this.unlocking = true;
    const first = this.s.tick;
    a.unlock().then(() => {
      this.quiet = !!a.stats.errors.length;
      if (this.s.tick > first && a.stats.sources === 0) a.tick();
    }).catch(() => { this.quiet = true; }).finally(() => { this.unlocking = false; });
  }
}
