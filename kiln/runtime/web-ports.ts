// Native browser services for std.web. The UI is supplied by the client
// using std.dom, std.browser and std.paths. No command contains raw HTML.
import type { Session } from "./session";
import type { Bindings } from "./bind";
import type { Ports } from "./client";
import { b64 } from "./load";
import { imageSurface, pathPorts } from "./canvas2d";
import { scorePorts } from "./score";
import { FrameTimes } from "./timing";
import type { Surfaces } from "./surfaces";

export class WebPorts {
  private images: Record<number, CanvasImageSource> = {};
  private canvas?: CanvasRenderingContext2D;
  constructor(private display: Bindings) {}
  readonly ports: Ports = {
    "Web.width": () => innerWidth, "Web.height": () => innerHeight, "Web.ratio": () => devicePixelRatio,
    "Web.coarse": () => matchMedia("(pointer:coarse)").matches,
    "Web.active": () => !!navigator.userActivation?.hasBeenActive,
    "Web.canFull": () => !!document.fullscreenEnabled, "Web.full": () => !!document.fullscreenElement,
    "Web.clearHash": () => history.replaceState(null, "", location.href.split("#")[0]),
    "Web.image": (id, w, h, slot) => { this.images[id] = imageSurface(w, h, this.display.buffers.bytes(slot)); },
    "Web.canvas": selector => {
      const el = document.querySelector(selector);
      if (!(el instanceof HTMLCanvasElement)) throw Error("Missing canvas " + selector);
      const context = el.getContext("2d");
      if (!context) throw Error("Canvas has no 2D context: " + selector);
      this.canvas = context;
      return el.width;
    },
    ...pathPorts(() => {
      if (!this.canvas) throw Error("Select a canvas with Web.canvas before drawing paths");
      return this.canvas;
    }, this.images),
  };
}

export class MixerPorts {
  private stems: number[] = [];
  private ready = "";
  private unlocking: Promise<void> | null = null;
  readonly score: Ports = Object.create(null);
  constructor(private session: Session, private k: Bindings, private sound: Record<string, string>,
              private notify: (name: string) => void) {}
  get live() { return !!(this.session.audio?.running && this.session.audio.ready); }
  unlock() {
    if (this.unlocking) return this.unlocking;
    const audio = this.session.audio;
    if (!audio || this.live) return Promise.resolve();
    // Request the context synchronously during the event that triggered us.
    this.unlocking = audio.unlock().then(() => {
      if (audio === this.session.audio && audio.ready && this.ready) this.notify(this.ready);
    }, e => { console.warn("Kiln: audio unavailable", e); }).finally(() => { this.unlocking = null; });
    return this.unlocking;
  }
  readonly ports: Ports = {
    "Mixer.stem": key => {
      if (!Object.hasOwn(this.k.assets, key)) throw Error("Unknown sound asset " + key);
      this.stems.push(this.k.assets[key]);
    },
    "Mixer.start": (threshold, ratio, lookahead, muteWhenHidden, playback, onReady) => {
      this.ready = onReady;
      if (playback && !this.k.call[playback]) throw Error("Unknown playback word " + playback);
      const player = this.session.attachAudio({
        sounds: Object.fromEntries(Object.entries(this.sound).map(([path, data]) => [path, b64(data)])),
        compressor: { threshold, ratio }, muteWhenHidden, lookahead, stems: this.stems.splice(0),
        maxPlays: this.session.m.audio!.cap,
        playback: playback ? p => this.k.call[playback](p.x, p.y, p.volume) : undefined,
      });
      Object.assign(this.score, scorePorts(player, this.k.assets));
    },
    "Mixer.time": () => this.session.audio?.time ?? 0,
    "Mixer.running": () => this.live,
    "Mixer.unlock": () => { void this.unlock(); },
  };
}

export class MetricPorts extends FrameTimes {
  private slot = -1;
  private device = "";
  private sample = "";
  private passes: number[] = [];
  constructor(gl: WebGL2RenderingContext, private gpu: Surfaces, private k: Bindings,
              private notify: (word: string, facts: Record<string, any>) => void) { super(gl); }
  protected connect() {
    super.connect();
    if (this.device) this.notify(this.device, {
      name: this.rendererName, threads: navigator.hardwareConcurrency ?? 0, timer: !!this.ext,
    });
  }
  protected paint() {
    const { passes, ...timing } = this.report(this.slot >= 0 ? this.k.buffers.floats(this.slot) : undefined);
    this.passes = passes;
    if (this.sample) this.notify(this.sample, { ...timing, ...this.gpu.stats, ...this.gpu.memory,
      heap: (performance as any).memory?.usedJSHeapSize ?? 0 });
  }
  readonly ports: Ports = {
    "Metrics.watch": (slot, device, report) => { this.slot = slot; this.device = device; this.sample = report; },
    "Metrics.enable": on => this.set(on),
    "Metrics.begin": () => { this.gpu.reset(); if (this.enabled) this.beginDraw(); },
    "Metrics.next": () => { if (this.enabled) this.nextPass(); },
    "Metrics.end": () => { if (this.enabled) this.endDraw(); },
    "Metrics.pass": i => this.passes[i] ?? 0,
  };
}
