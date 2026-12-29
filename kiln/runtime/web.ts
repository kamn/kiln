// A web page combines a replayable Session with a linked Kiln client.
// The client owns UI, controls and scene construction. The browser host
// decodes assets, supplies the devices and drives fixed and display clocks.
import { b64 } from "./load";
import { Session, type Opts } from "./session";
import { bind } from "./bind";
import { linkClient, type Ports } from "./client";
import { glContext } from "./render";
import { Surfaces } from "./surfaces";
import { loadAssets } from "./assets";
import { Library, type Archive } from "./library";
import { SurfacePorts } from "./surface-ports";
import { WebPorts, MixerPorts, MetricPorts } from "./web-ports";
import { SessionPorts } from "./session-ports";
import { StoragePorts } from "./storage";
import { liveOptions, livePreferences } from "./persist";
import { domPorts } from "./dom";
import { BrowserInput } from "./browser";
import { loop } from "./shell";
import type { Meta } from "./meta";

type Program = { wasm: string; meta: Meta };
export type WebPackage = {
  name?: string; // stable name for the game's persist resources
  game: Program; session: Opts; client: Program; archive: Archive;
  shaders: Record<string, string>; sound?: Record<string, string>; images?: Record<string, string>;
};
export type WebApp = Awaited<ReturnType<typeof web>>;

export async function web(canvas: HTMLCanvasElement, data: WebPackage) {
  const gl = canvas.getContext("webgl2", { antialias: false, alpha: false, powerPreference: "high-performance" });
  if (!gl) throw Error("WebGL2 is required");
  const gpu = new Surfaces(glContext(gl));
  const s = await Session.open(b64(data.game.wasm), data.game.meta, liveOptions(data.game.meta, data.session));
  const k = bind(s.sim, s.m);
  const persist = livePreferences(s, k.resources, data.name ?? document.title);
  const utf8 = new TextEncoder();
  const shaders = await loadAssets((data.client.meta.assets ?? []).filter(a => a.kind === "shader"),
    path => utf8.encode(data.shaders[path]));
  let scene!: SurfacePorts, metrics!: MetricPorts, play!: SessionPorts, browser!: BrowserInput;
  let storage!: StoragePorts, mixer!: MixerPorts;
  const later: (() => void)[] = [];
  let active = 0, disposed = false, mounted = false, lost = false;
  let stop: (() => void) | undefined;
  // Decode a list completely before dispatch. An action may render a
  // second menu, which immediately reuses both the list and text storage.
  function flush() {
    if (!client.meta.records?.length) return;
    for (const { port, args } of client.binding.draw.take()) {
      const host = mixer.score[port];
      if (host) host(...args);
      else run("on-" + port.replace(".", "-"), ...args);
    }
  }
  function dispatch(fn: () => any) {
    if (disposed) throw new Error("Kiln: web client disposed");
    if (active >= 64) throw new Error("Kiln: recursive page actions");
    active++;
    try {
      const result = fn();
      flush();
      return result;
    } finally {
      if (--active === 0) {
        while (later.length) later.shift()!();
        persist.flush();
      }
    }
  }
  function run(word: string, ...args: any[]) {
    const fn = client.binding.call[word];
    if (!fn) throw Error("Missing web client word " + word);
    return dispatch(() => fn(...args));
  }
  function notify(word: string, facts: Record<string, any> = {}) {
    if (disposed) return;
    const invoke = () => dispatch(() => client.binding.invoke(word, facts));
    if (active) later.push(invoke);
    else invoke();
  }
  const client = await linkClient(b64(data.client.wasm), data.client.meta, ({ binding, meta }) => {
    const library = new Library(data.archive, binding.buffers);
    scene = new SurfacePorts(gpu, canvas, library, shaders, binding);
    const dom = domPorts(document, data.images, binding.buffers);
    browser = new BrowserInput({ invoke: notify }, () => {}, () => binding.call.eventState?.() ?? {});
    storage = new StoragePorts(s, binding.group);
    mixer = new MixerPorts(s, k, data.sound ?? {}, notify);
    metrics = new MetricPorts(gl, gpu, binding, notify);
    play = new SessionPorts(s, k, meta, dom, metrics, persist);
    const ports: Ports = {
      ...play.ports, ...library.ports, ...scene.ports, ...new WebPorts(binding).ports,
      ...storage.ports, ...mixer.ports, ...metrics.ports, ...dom, ...browser.ports,
    };
    return ports;
  });
  function contextLost(event: Event) {
    event.preventDefault();
    lost = true;
  }
  function restored() {
    scene.restore();
    lost = false;
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    later.length = 0;
    stop?.();
    canvas.removeEventListener("webglcontextlost", contextLost);
    canvas.removeEventListener("webglcontextrestored", restored);
    metrics.dispose();
    browser.dispose();
    s.audio?.dispose();
    gpu.destroy();
  }
  canvas.addEventListener("webglcontextlost", contextLost);
  canvas.addEventListener("webglcontextrestored", restored);
  try { await scene.library.load(gpu.maxAnisotropy); persist.start(); }
  catch (error) { dispose(); throw error; }
  function step(late = 0) {
    if (lost || disposed) return false;
    const start = metrics.enabled ? performance.now() : 0;
    play.late = late;
    try {
      browser.poll();
      return run("step");
    } finally {
      play.late = 0;
      if (start) metrics.logic += performance.now() - start;
    }
  }
  function frame(dt: number) {
    if (lost || disposed) return;
    if (metrics.enabled) metrics.begin();
    run("frame", dt);
    if (metrics.enabled) metrics.end();
  }
  function start(hash = location.hash) {
    if (mounted || disposed) throw new Error("Kiln: web client can only be started once");
    mounted = true;
    try {
      run("mount");
      if (run("start", hash)) stop = loop({ step: (_, late) => step(late), frame: (_, t) => frame(t.dtMs / 1000) });
    } catch (error) { dispose(); throw error; }
  }
  return { session: s, k, client, display: client.binding, canvas, gl, gpu, scene, play,
    browser, storage, mixer, metrics, run, step, frame, start, dispose };
}
