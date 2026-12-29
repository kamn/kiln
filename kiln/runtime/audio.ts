// Kiln audio host: plays the audio list a Kiln module writes each tick (layout and record format in
// src/audio.ts). Browser-safe. Two halves:
//   - pure logic (readAudio, mergePlays, capLoudest, diffVoices, when, caption): no Web Audio, unit-tested in Bun
//   - createAudio(): the Web Audio graph (unlock, buses, PannerNode, decodeAudioData) driven by the pure half
//
// Use: const audio = createAudio(memory, layout.audio, { assets })
//      on the first click/key: audio.unlock()
//      after every sim tick that needs Audio: audio.tick(timeOfThatTick)   (AudioContext seconds; default now)
//      when the camera moves: audio.setListener({ x, y, z })
//      settings: audio.setBus("music", 0.5), audio.setMuted(true); captions: opts.onCaption

import { createSynth } from "./synth";

export type AudioLayout = { at: number; cap: number; record: number };
export type Play = { kind: "play"; tick: number; asset: number; x: number; y: number; z: number; volume: number; pitch: number };
export type Voice = { kind: "voice"; entity: number; asset: number; x: number; y: number; z: number; volume: number; pitch: number };
export type Music = { kind: "music"; asset: number; volume: number; x: number; y: number; z: number; pitch: number };
export type AudioRecord = Play | Voice | Music;
export type AudioList = { tick: number; records: AudioRecord[]; plays: Play[]; voices: Voice[]; music: Music | null };
export type Merged = { asset: number; x: number; y: number; z: number; volume: number; pitch: number; count: number; tick: number };
export type Vec = { x: number; y: number; z?: number };

// ---------- pure ----------

// the list the last tick wrote
export function readAudio(memory: WebAssembly.Memory, L: AudioLayout): AudioList {
  const d = new DataView(memory.buffer), n = Math.min(d.getUint32(L.at, true), L.cap), tick = d.getUint32(L.at + 4, true);
  const records: AudioRecord[] = [];
  for (let i = 0; i < n; i++) {
    const r = L.at + 16 + i * L.record, kind = d.getUint32(r, true), a = d.getUint32(r + 4, true);
    const f = { asset: d.getUint32(r + 8, true), x: d.getFloat32(r + 12, true), y: d.getFloat32(r + 16, true), z: d.getFloat32(r + 20, true), volume: d.getFloat32(r + 24, true), pitch: d.getFloat32(r + 28, true) };
    records.push(kind === 1 ? { kind: "play", tick: a, ...f } : kind === 2 ? { kind: "voice", entity: a, ...f } : { kind: "music", ...f });
  }
  const plays = records.filter((r): r is Play => r.kind === "play"), voices = records.filter((r): r is Voice => r.kind === "voice");
  return { tick, records, plays, voices, music: (records.filter(r => r.kind === "music").at(-1) as Music | undefined) ?? null };
}

// one-shots with the same tick, asset and region (a cube of side `region` world units) become one:
// mean position, the loudest one's pitch, volume = loudest * (1 + log2(count) / 4), at most 2
export function mergePlays(plays: Play[], region = 64): Merged[] {
  const groups = new Map<string, Play[]>();
  for (const p of plays) {
    const k = `${p.tick}:${p.asset}:${Math.floor(p.x / region)}:${Math.floor(p.y / region)}:${Math.floor(p.z / region)}`;
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(p);
  }
  return [...groups.values()].map(g => {
    const loud = g.reduce((a, b) => (b.volume > a.volume ? b : a)), mean = (f: "x" | "y" | "z") => g.reduce((s, p) => s + p[f], 0) / g.length;
    return { asset: loud.asset, tick: loud.tick, x: mean("x"), y: mean("y"), z: mean("z"), pitch: loud.pitch, count: g.length,
      volume: Math.min(loud.volume * (1 + Math.log2(g.length) / 4), 2) };
  });
}

// keep the `cap` loudest, in their original order
export const capLoudest = <T extends { volume: number }>(xs: T[], cap: number): T[] => {
  if (xs.length <= cap) return xs;
  const keep = new Set([...xs].sort((a, b) => b.volume - a.volume).slice(0, cap));
  return xs.filter(x => keep.has(x));
};

export const voiceKey = (v: Voice) => `${v.entity}:${v.asset}`;

// what changed between last tick's live voices and this tick's declarations. Over the cap the loudest
// survive; a playing voice counts 1.5x as loud, so near-equal voices don't swap places every tick
export function diffVoices(prev: Map<string, Voice>, declared: Voice[], cap = 16) {
  const byKey = new Map<string, Voice>();
  for (const v of declared) byKey.set(voiceKey(v), v); // declared twice in one tick: the last wins
  const ranked = [...byKey].map(([k, v]) => ({ v, volume: prev.has(k) ? v.volume * 1.5 : v.volume }));
  const next = new Map(capLoudest(ranked, cap).map(r => [voiceKey(r.v), r.v]));
  const start: Voice[] = [], update: Voice[] = [], stop: Voice[] = [];
  for (const [k, v] of next) {
    const p = prev.get(k);
    if (!p) start.push(v);
    else if (p.x !== v.x || p.y !== v.y || p.z !== v.z || p.volume !== v.volume || p.pitch !== v.pitch) update.push(v);
  }
  for (const [k, p] of prev) if (!next.has(k)) stop.push(p);
  return { start, update, stop, next };
}

// when a one-shot from a tick at `tickTime` starts: lookahead later, never in the past
export const when = (tickTime: number, now: number, lookahead = 0.05) => Math.max(now, tickTime + lookahead);

// "[bounce, left]": direction from the listener along x; `width` is how far counts as fully left/right
export function caption(name: string, at: Vec, listener: Vec, width: number, count = 1) {
  const dx = at.x - listener.x, side = Math.abs(dx) < width * 0.15 ? "centre" : dx < 0 ? "left" : "right";
  return `[${name}${count > 1 ? ` ×${count}` : ""}, ${side}]`;
}

// ---------- Web Audio ----------

export type AudioOptions = {
  assets?: { handle: number; name: string; data: ArrayBuffer | string }[]; // bytes, or a URL to fetch
  region?: number;      // merge one-shots within this many world units (default 64)
  maxVoices?: number;   // continuous voices playing at once (default 16)
  maxPlays?: number;    // one-shots started per tick after merging (default 8)
  lookahead?: number;   // seconds (default 0.05)
  scale?: number;       // metres per world unit for the panner (default 1)
  flipY?: boolean;      // world y grows downwards (screen coordinates)
  captionWidth?: number;// world units counted as fully left/right in captions (default 200)
  onCaption?: (text: string, asset: number) => void; // called for every merged one-shot and voice start
  // Optional synchronized music layers, distinct from the audio-list music port.
  stems?: number[];
  compressor?: { threshold: number; ratio: number };
  muteWhenHidden?: boolean;
  // Applied once per merged one-shot before scheduling it on the effects bus.
  playback?: (play: Merged) => { volume?: number; delay?: number; spatial?: boolean };
  context?: () => AudioContext; // for tests; default new AudioContext()
};
export type Bus = "master" | "sfx" | "music";

export function createAudio(memory: WebAssembly.Memory, layout: AudioLayout, o: AudioOptions = {}) {
  const region = o.region ?? 64, maxVoices = o.maxVoices ?? 16, maxPlays = o.maxPlays ?? 8, la = o.lookahead ?? 0.05, s = o.scale ?? 1;
  const names = new Map((o.assets ?? []).map(a => [a.handle, a.name]));
  const buffers = new Map<number, AudioBuffer>();
  const stats = { plays: 0, merged: 0, voicesStarted: 0, voicesStopped: 0, music: 0, sources: 0, errors: [] as string[] };
  let ctx: AudioContext | null = null, buses: Record<Bus, GainNode> | null = null, muted = false;
  const gains: Record<Bus, number> = { master: 1, sfx: 1, music: 0.7 };
  let output: DynamicsCompressorNode | null = null, synth: ReturnType<typeof createSynth> | null = null;
  let loading: Promise<void> | null = null, ready = false;
  const ramps = { master: 0.02, sfx: 0.02, music: 0.02 };
  const stems = new Map<number, { src: AudioBufferSourceNode; gain: GainNode }>();
  const levels = new Map<number, number>();
  const page = o.muteWhenHidden && typeof document !== "undefined" ? document : undefined;
  let listener: Vec = { x: 0, y: 0, z: 0 };
  let live = new Map<string, Voice>();
  const playing = new Map<string, { src: AudioBufferSourceNode; gain: GainNode; pan: PannerNode }>();
  let music: { asset: number; src: AudioBufferSourceNode; gain: GainNode } | null = null;

  const pos = (v: Vec) => [v.x * s, (o.flipY ? -v.y : v.y) * s, (v.z ?? 0) * s] as const;
  const panner = (v: Vec) => {
    const p = new PannerNode(ctx!, { panningModel: "equalpower", distanceModel: "inverse", refDistance: 1, rolloffFactor: 0.5 });
    [p.positionX.value, p.positionY.value, p.positionZ.value] = pos(v);
    return p;
  };
  const source = (asset: number, loop: boolean) => {
    const b = buffers.get(asset);
    if (!b) return null; // not loaded (yet): stay silent rather than late
    const src = new AudioBufferSourceNode(ctx!, { buffer: b, loop });
    stats.sources++;
    return src;
  };
  const applyGains = () => {
    if (!buses || !ctx) return;
    for (const b of ["sfx", "music"] as const) buses[b].gain.setTargetAtTime(gains[b], ctx.currentTime, ramps[b]);
    buses.master.gain.setTargetAtTime(muted || page?.hidden ? 0 : gains.master, ctx.currentTime, ramps.master);
  };

  async function load(a: { handle: number; data: ArrayBuffer | string }, owner: AudioContext) {
    try {
      const bytes = typeof a.data === "string" ? await (await fetch(a.data)).arrayBuffer() : a.data.slice(0);
      if (ctx !== owner) return;
      const decoded = await owner.decodeAudioData(bytes);
      if (ctx === owner) buffers.set(a.handle, decoded);
    } catch (e) { if (ctx === owner) stats.errors.push(`asset ${a.handle}: ${(e as Error).message}`); }
  }

  const voiceStart = (v: Voice) => {
    const src = source(v.asset, true);
    if (!src) { live.delete(voiceKey(v)); return; } // retried next tick, once the buffer is decoded
    const gain = new GainNode(ctx!, { gain: v.volume }), pan = panner(v);
    src.playbackRate.value = v.pitch;
    src.connect(gain).connect(pan).connect(buses!.sfx);
    src.start();
    playing.set(voiceKey(v), { src, gain, pan });
    stats.voicesStarted++;
  };
  const voiceUpdate = (v: Voice) => {
    const p = playing.get(voiceKey(v)), t = ctx!.currentTime;
    if (!p) return;
    const [x, y, z] = pos(v);
    p.gain.gain.setTargetAtTime(v.volume, t, 0.03);
    p.src.playbackRate.setTargetAtTime(v.pitch, t, 0.03);
    p.pan.positionX.setTargetAtTime(x, t, 0.03); p.pan.positionY.setTargetAtTime(y, t, 0.03); p.pan.positionZ.setTargetAtTime(z, t, 0.03);
  };
  const voiceStop = (k: string) => {
    const p = playing.get(k);
    if (!p) return;
    p.gain.gain.setTargetAtTime(0, ctx!.currentTime, 0.03); // short fade, no click
    p.src.stop(ctx!.currentTime + 0.2);
    playing.delete(k);
    stats.voicesStopped++;
  };
  const setMusic = (m: Music | null) => {
    if (music && (!m || m.asset !== music.asset)) {
      music.gain.gain.setTargetAtTime(0, ctx!.currentTime, 0.3);
      music.src.stop(ctx!.currentTime + 1.5);
      music = null;
    }
    if (m && !music) {
      const src = source(m.asset, true);
      if (!src) return;
      const gain = new GainNode(ctx!, { gain: m.volume });
      src.connect(gain).connect(buses!.music);
      src.start();
      music = { asset: m.asset, src, gain };
      stats.music++;
    } else if (m && music) music.gain.gain.setTargetAtTime(m.volume, ctx!.currentTime, 0.1);
  };

  // Schedule the whole set only after every layer has decoded. A single loop
  // boundary prevents drift when the source files have different trailing pads.
  function startStems() {
    const ids = [...new Set(o.stems ?? [])];
    if (!ctx || !buses || !ids.length) return;
    if (ids.some(id => !buffers.has(id))) { stats.errors.push("missing music stem"); return; }
    const end = Math.min(...ids.map(id => buffers.get(id)!.duration)), start = ctx.currentTime + 0.04;
    for (const id of ids) {
      const src = source(id, true)!, gain = new GainNode(ctx, { gain: levels.get(id) ?? 0 });
      src.loopEnd = end;
      src.connect(gain).connect(buses.music);
      src.start(start);
      stems.set(id, { src, gain });
    }
  }

  return {
    stats,
    get context() { return ctx; },
    get output() { return output; }, // post-compressor tap for recording and metering
    get synth() { return synth; },
    get ready() { return ready; },
    get time() { return ctx?.currentTime ?? 0; },
    get running() { return ctx?.state === "running"; },
    // Call on a gesture. Concurrent unlocks share decoding and one graph.
    async unlock() {
      if (!ctx) {
        if (!o.context && typeof AudioContext === "undefined") {
          if (!stats.errors.length) stats.errors.push("Web Audio unavailable");
          return;
        }
        ctx = o.context ? o.context() : new AudioContext();
        output = new DynamicsCompressorNode(ctx);
        if (o.compressor) {
          output.threshold.value = o.compressor.threshold;
          output.ratio.value = o.compressor.ratio;
        }
        buses = { master: new GainNode(ctx), sfx: new GainNode(ctx), music: new GainNode(ctx) };
        buses.sfx.connect(buses.master); buses.music.connect(buses.master);
        buses.master.connect(output).connect(ctx.destination);
        synth = createSynth(ctx, buses.sfx);
        page?.addEventListener("visibilitychange", applyGains);
        applyGains();
        this.setListener(listener);
        const owner = ctx;
        loading = Promise.all((o.assets ?? []).map(a => load(a, owner))).then(() => {
          if (ctx !== owner) return; // disposed during decode
          startStems();
          ready = true;
        });
      }
      if (ctx.state === "suspended") await ctx.resume();
      await loading;
    },
    setStem(asset: number, level: number, ramp = 0.25) {
      levels.set(asset, level);
      if (ctx) stems.get(asset)?.gain.gain.setTargetAtTime(level, ctx.currentTime, ramp);
    },
    // Menu and other host one-shots use the same decoded assets and bus as tick().
    play(asset: number, volume = 1, pitch = 1, delay = 0, position?: Vec, time?: number) {
      if (!ctx || !buses || ctx.state !== "running") return false;
      const src = source(asset, false);
      if (!src) return false;
      const gain = new GainNode(ctx, { gain: volume });
      src.playbackRate.value = pitch;
      src.connect(gain);
      if (position) gain.connect(panner(position)).connect(buses.sfx);
      else gain.connect(buses.sfx);
      src.start(when(time ?? ctx.currentTime, ctx.currentTime, delay));
      stats.plays++;
      return true;
    },
    // after every sim tick: read its list, schedule one-shots at time + lookahead, diff voices, set music
    tick(time?: number) {
      const list = readAudio(memory, layout);
      const merged = capLoudest(mergePlays(list.plays, region), maxPlays);
      const d = diffVoices(live, list.voices, maxVoices);
      if (o.onCaption) {
        for (const m of merged) o.onCaption(caption(names.get(m.asset) ?? `sound ${m.asset}`, m, listener, o.captionWidth ?? 200, m.count), m.asset);
        for (const v of d.start) o.onCaption(caption(names.get(v.asset) ?? `sound ${v.asset}`, v, listener, o.captionWidth ?? 200), v.asset);
      }
      // Locked or suspended: nothing starts or stops, so keep the voices that really play. The next running tick compares against them.
      if (!ctx || !buses || ctx.state !== "running") return list;
      live = d.next;
      const tickTime = time ?? ctx.currentTime;
      for (const m of merged) {
        const opts = o.playback?.(m);
        if (this.play(m.asset, opts?.volume ?? m.volume, m.pitch, la + (opts?.delay ?? 0),
          opts?.spatial === false ? undefined : m, tickTime)) stats.merged += m.count;
      }
      for (const v of d.stop) voiceStop(voiceKey(v));
      for (const v of d.update) voiceUpdate(v);
      for (const v of d.start) voiceStart(v);
      setMusic(list.music);
      return list;
    },
    setListener(v: Vec) {
      listener = v;
      if (!ctx) return;
      const [x, y, z] = pos(v), L = ctx.listener;
      if (L.positionX) { L.positionX.value = x; L.positionY.value = y; L.positionZ.value = z + 3; } // 3 m in front of the sound plane, facing -z
      else L.setPosition(x, y, z + 3);
    },
    setBus(bus: Bus, gain: number, ramp = 0.02) { gains[bus] = gain; ramps[bus] = ramp; applyGains(); },
    setMuted(m: boolean) { muted = m; applyGains(); },
    dispose() {
      for (const k of [...playing.keys()]) voiceStop(k);
      music?.src.stop();
      page?.removeEventListener("visibilitychange", applyGains);
      for (const stem of stems.values()) stem.src.stop();
      stems.clear(); buffers.clear();
      output = null; synth = null; ready = false; loading = null;
      ctx?.close();
      ctx = null; buses = null; music = null; live = new Map();
    },
  };
}
