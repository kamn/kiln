// Audio: the audio-list handler's records, the host's pure logic (merging, voice diffing, cap, timing),
// determinism (state hash and replay), `emits` in Kiln tests, and the demo page under headless Chromium.
import { describe, test, expect } from "bun:test";
import { compile } from "../src/compile";
import { load, hash } from "../src/host";
import { runTests } from "../src/cli";
import { createAudio, readAudio, mergePlays, capLoudest, diffVoices, when, caption, type Play, type Voice } from "../runtime/audio";

const BALLS = new URL("../examples/audio/balls.kiln", import.meta.url).pathname;
const balls = await Bun.file(BALLS).text();
const build = (src: string) => { const c = compile(src); if (c.errors.length) throw new Error(JSON.stringify(c.errors[0])); return c; };
const play = (o: Partial<Play> = {}): Play => ({ kind: "play", tick: 1, asset: 0, x: 10, y: 10, z: 0, volume: 0.4, pitch: 1, ...o });
const voice = (o: Partial<Voice> = {}): Voice => ({ kind: "voice", entity: 0, asset: 1, x: 0, y: 0, z: 0, volume: 0.2, pitch: 1, ...o });

const RECORDS = `
const MAX-ENTITIES 512
asset bounce "sfx/bounce.wav"
asset hum "sfx/hum.ogg"
asset theme "music/theme.mp3"
asset ship "art/ship.png"
component Pos v3
device Audio { play ( Asset Pos f32 f32 -- ) voice ( Entity Asset Pos f32 f32 -- ) music ( Asset f32 -- ) }
layer Host Audio audio-list ;
system ping ( p:Pos -- ) +Audio  bounce p 0.5 1.25 Audio.play ;
system drone ( e:Entity p:Pos -- ) +Audio  e hum p 0.25 0.75 Audio.voice ;
: tick ( World -- World ) +Audio  [ ping ] each  [ drone ] each  theme 0.5 Audio.music ;
: quiet ( World -- World ) ;
export tick quiet
`;

describe("audio list", () => {
  test("records per tick: layout, fields, reset each tick, tick counter, assets", async () => {
    const c = build(RECORDS);
    expect(c.memory!.audio).toEqual({ at: expect.any(Number), cap: 4096, record: 32 });
    expect(c.assets).toEqual([
      { name: "bounce", path: "sfx/bounce.wav", kind: "audio", handle: 1 }, { name: "hum", path: "sfx/hum.ogg", kind: "audio", handle: 2 },
      { name: "theme", path: "music/theme.mp3", kind: "audio", handle: 3 }, { name: "ship", path: "art/ship.png", kind: "image", handle: 4 }]);
    const sim = await load(c.bytes!), L = c.memory!.audio!, f = new Float32Array(sim.memory.buffer);
    f.set([1, 2, 3], 0); f[512] = 4; f[1024] = 5; // Pos.x Pos.y Pos.z for entities 0 and 1: (1,4,5) and (2,0,0)
    sim.exports.tick(2);
    const a = readAudio(sim.memory, L);
    expect(a.tick).toBe(1);
    expect(a.records).toEqual([
      { kind: "play", tick: 1, asset: 1, x: 1, y: 4, z: 5, volume: 0.5, pitch: 1.25 },
      { kind: "play", tick: 1, asset: 1, x: 2, y: 0, z: 0, volume: 0.5, pitch: 1.25 },
      { kind: "voice", entity: 0, asset: 2, x: 1, y: 4, z: 5, volume: 0.25, pitch: 0.75 },
      { kind: "voice", entity: 1, asset: 2, x: 2, y: 0, z: 0, volume: 0.25, pitch: 0.75 },
      { kind: "music", asset: 3, x: 0, y: 0, z: 0, volume: 0.5, pitch: 1 },
    ]);
    sim.exports.tick(1); // the list holds one tick only
    const b = readAudio(sim.memory, L);
    expect([b.tick, b.records.length, b.plays[0].tick]).toEqual([2, 3, 2]);
    sim.exports.quiet(1); // an export that doesn't need Audio leaves the list alone
    expect(readAudio(sim.memory, L).records.length).toBe(3);
  });

  test("port shape errors and the asset name check", () => {
    const bad = compile(`component Pos v2\ndevice Audio { play ( Pos f32 -- ) }\nlayer Host Audio audio-list ;`);
    expect(bad.errors[0].error).toBe("K100 syntax");
    expect(bad.errors[0].fix).toContain("Audio.play must be shaped ( Asset Pos f32 f32 -- )");
    expect(compile(`device Audio { beep ( f32 -- ) }\nlayer Host Audio audio-list ;`).errors[0].fix).toContain("knows the ports play");
    expect(compile(`asset a "x.wav"\nasset a "y.wav"`).errors[0].fix).toContain("declared twice");
    expect(compile(`asset a x.wav`).errors[0].error).toBe("K100 syntax");
  });

  test("500 identical one-shots in one tick play once, louder", async () => {
    const c = build(RECORDS), sim = await load(c.bytes!);
    sim.exports.tick(500); // every entity at (0,0,0)
    const a = readAudio(sim.memory, c.memory!.audio!);
    expect(a.plays.length).toBe(500);
    const m = mergePlays(a.plays);
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ asset: 1, count: 500, x: 0, y: 0, z: 0, pitch: 1.25 });
    expect(m[0].volume).toBeGreaterThan(0.5);
    expect(m[0].volume).toBeLessThanOrEqual(2);
    // different regions, assets or ticks stay apart
    expect(mergePlays([play(), play({ x: 500 }), play({ asset: 3 }), play({ tick: 2 }), play({ x: 11 })], 64).map(p => p.count)).toEqual([2, 1, 1, 1]);
    expect(capLoudest([play({ volume: 0.1 }), play({ volume: 0.9 }), play({ volume: 0.5 })], 2).map(p => p.volume)).toEqual([0.9, 0.5]);
  });
});

describe("host logic", () => {
  test("voice diffing: start, update, stop", () => {
    let live = new Map<string, Voice>();
    let d = diffVoices(live, [voice({ entity: 1 }), voice({ entity: 2 })]);
    expect([d.start.length, d.update.length, d.stop.length]).toEqual([2, 0, 0]);
    live = d.next;
    d = diffVoices(live, [voice({ entity: 1 }), voice({ entity: 2, pitch: 1.5 })]);   // 1 unchanged, 2 changed
    expect([d.start.length, d.update.map(v => v.entity), d.stop.length]).toEqual([0, [2], 0]);
    live = d.next;
    d = diffVoices(live, [voice({ entity: 2, pitch: 1.5 }), voice({ entity: 3 })]);    // 1 not declared: stop
    expect([d.start.map(v => v.entity), d.update.length, d.stop.map(v => v.entity)]).toEqual([[3], 0, [1]]);
    d = diffVoices(d.next, []);
    expect(d.stop.map(v => v.entity).sort()).toEqual([2, 3]);
    expect(diffVoices(new Map(), [voice({ asset: 1 }), voice({ asset: 2 })]).start).toHaveLength(2); // keyed by entity + asset
  });

  test("voice cap keeps the loudest; a voice pushed out stops", () => {
    const vs = Array.from({ length: 10 }, (_, i) => voice({ entity: i, volume: i / 10 }));
    const d = diffVoices(new Map(), vs, 4);
    expect(d.start.map(v => v.entity).sort()).toEqual([6, 7, 8, 9]);
    const louder = diffVoices(d.next, [...vs, voice({ entity: 42, volume: 1 })], 4);
    expect([louder.start.map(v => v.entity), louder.stop.map(v => v.entity)]).toEqual([[42], [6]]);
    // a playing voice keeps its place against a slightly louder newcomer (no swapping every tick)
    expect(diffVoices(d.next, [...vs, voice({ entity: 43, volume: 0.65 })], 4).start).toEqual([]);
  });

  test("scheduling and captions", () => {
    expect(when(10, 10, 0.05)).toBeCloseTo(10.05);
    expect(when(10 - 2 / 60, 10, 0.05)).toBe(10.05 - 2 / 60); // catch-up ticks stay 16.7 ms apart
    expect(when(9, 10)).toBe(10);                              // never in the past
    expect(caption("bounce", { x: 10, y: 0 }, { x: 320, y: 0 }, 200)).toBe("[bounce, left]");
    expect(caption("bounce", { x: 330, y: 0 }, { x: 320, y: 0 }, 200, 3)).toBe("[bounce ×3, centre]");
    expect(caption("hum", { x: 600, y: 0 }, { x: 320, y: 0 }, 200)).toBe("[hum, right]");
  });
});

// the demo with a scripted kick every 4 s; returns per-tick hashes and audio records
async function run(src: string, ticks = 900) {
  const c = build(src), sim = await load(c.bytes!), u32 = new Uint32Array(sim.memory.buffer);
  sim.exports.reset(6);
  const hashes: number[] = [], stream: unknown[] = [];
  for (let t = 0; t < ticks; t++) {
    u32[c.memory!.input / 4 + 1] = t % 240 === 120 ? 1 : 0;
    sim.exports.tick(6, 1 / 60);
    hashes.push(hash(sim));
    if (c.memory!.audio) stream.push(readAudio(sim.memory, c.memory!.audio).records);
  }
  return { c, hashes, stream };
}

describe("determinism", () => {
  const MUTE = `handler mute for Audio
  : play ( a:Asset p:Pos v:f32 q:f32 -- ) ;
  : voice ( e:Entity a:Asset p:Pos v:f32 q:f32 -- ) ;
  : music ( a:Asset v:f32 -- ) ;
;
`;
  // the same game with a Kiln handler that drops every sound (its tests go: they emit Audio)
  const silent = balls.slice(0, balls.indexOf("\ntest ")).replace("layer Host  Time arg  Audio audio-list", MUTE + "layer Host  Time arg  Audio mute");

  test("the state hash is the same with and without audio emission", async () => {
    expect(silent).not.toBe(balls);
    const a = await run(balls), b = await run(silent);
    expect(b.c.memory!.audio).toBeUndefined();          // no audio region at all
    expect(a.c.memory!.snapshot.hash).toBe(b.c.memory!.snapshot.hash);
    expect(a.hashes).toEqual(b.hashes);
    expect(new Set(a.hashes).size).toBeGreaterThan(100); // the balls really move
  });

  test("a replay reproduces the same audio event stream", async () => {
    const a = await run(balls), b = await run(balls);
    expect(b.stream).toEqual(a.stream);
    const all = a.stream.flat() as { kind: string }[];
    const count = (k: string) => all.filter(r => r.kind === k).length;
    console.log(JSON.stringify({ ticks: 900, plays: count("play"), voices: count("voice"), music: count("music") }));
    expect(count("play")).toBeGreaterThan(10);
    expect(count("voice")).toBeGreaterThan(100);
    expect(count("music")).toBe(900);
  });
});

describe("emits", () => {
  test("the demo's own tests pass, emits included", async () => {
    const c = compile(balls, { tests: true });
    expect(c.errors).toEqual([]);
    expect(Object.keys(c.emits!).length).toBeGreaterThan(5);
    const rs = await runTests(c);
    expect(rs.filter(r => r.status !== "pass")).toEqual([]);
  });

  test("a wrong or missing sound fails the test; bad clauses are compile errors", async () => {
    const base = RECORDS.replace("const MAX-ENTITIES 512", "");
    const c = compile(base + `
test right  { 1.0 2.0 3.0 Pos }  [ ping ]  =>  { }  emits Audio { play bounce 1.0 2.0 3.0 0.5 1.25 } ;
test any    { 3 Entity 1.0 2.0 3.0 Pos }  [ drone ]  =>  { }  emits Audio { voice 3 hum _ _ _ _ _ } ;
test wrong  { 1.0 2.0 3.0 Pos }  [ ping ]  =>  { }  emits Audio { play hum _ _ _ _ _ } ;
test extra  { 1.0 2.0 3.0 Pos }  [ ping ]  =>  { }  emits Audio { } ;
test silent { }  [ ]  =>  { }  emits Audio { } ;
test none   { 1.0 2.0 3.0 Pos }  [ ping ]  =>  { } ;
`, { tests: true });
    expect(c.errors).toEqual([]);
    const rs = Object.fromEntries((await runTests(c)).map(r => [r.test, r]));
    expect([rs.right.status, rs.any.status, rs.silent.status, rs.none.status]).toEqual(["pass", "pass", "pass", "pass"]);
    expect(rs.wrong).toMatchObject({ status: "fail", error: "emits" });
    expect((rs.extra as any).message).toContain("but the test emitted { play 1 1 2 3 0.5 1.25 }");
    const err = (t: string) => compile(base + t, { tests: true }).errors[0];
    expect(err(`test a { } [ ] => { } emits Audio { play bounce 1.0 } ;`).error).toBe("K101 stack-mismatch");
    expect(err(`test a { } [ ] => { } emits Audio { play nope _ _ _ _ _ } ;`).error).toBe("K110 unknown-word");
    expect(err(`test a { } [ ] => { } emits Audio { bounce } ;`).error).toBe("K100 syntax");
    expect(err(`device Screen { dot ( f32 -- ) }\ntest a { } [ ] => { } emits Screen { } ;`).error).toBe("K102 missing-need");
  });
});
// the page (unlock on a click, sources started, captions, mute) is in test/pages.test.ts with the other pages

test("a suspended context keeps its looping voices: one copy after resume, and a voice dropped meanwhile stops", async () => {
  const param = () => ({ value: 0, setTargetAtTime() {} });
  const sounding = new Set<object>();
  class Node { gain = param(); playbackRate = param(); positionX = param(); positionY = param(); positionZ = param(); threshold = param(); ratio = param(); connect(n: unknown) { return n; } }
  class Source extends Node { constructor(_: unknown, readonly o: { loop: boolean }) { super(); } start() { if (this.o.loop) sounding.add(this); } stop() { sounding.delete(this); } }
  const context = { state: "running", currentTime: 0, sampleRate: 8, destination: {}, listener: { setPosition() {} },
    async decodeAudioData() { return { duration: 1 }; }, createBuffer: () => ({ getChannelData: () => new Float32Array(8) }), close() {} };
  const fakes = { GainNode: Node, PannerNode: Node, DynamicsCompressorNode: Node, AudioBufferSourceNode: Source } as Record<string, unknown>;
  const real = Object.fromEntries(Object.keys(fakes).map(k => [k, (globalThis as any)[k]]));
  Object.assign(globalThis, fakes);
  try {
    const c = build(RECORDS), sim = await load(c.bytes!), L = c.memory!.audio!;
    const a = createAudio(sim.memory, L, { context: () => context as any, assets: c.assets!.filter(x => x.kind === "audio").map(x => ({ handle: x.handle, name: x.name, data: new ArrayBuffer(1) })) });
    await a.unlock();
    const tick = (n: number) => { sim.exports.tick(n); a.tick(); };
    // One drone and the music.
    tick(1); const before = sounding.size;
    expect(a.stats.voicesStarted).toBe(1);
    context.state = "suspended"; tick(1); tick(1);
    context.state = "running"; tick(1);
    expect(a.stats.voicesStarted).toBe(1);
    expect(sounding.size).toBe(before);
    context.state = "suspended"; new DataView(sim.memory.buffer).setUint32(L.at, 0, true); a.tick(); // the game declares nothing now
    context.state = "running"; a.tick();
    expect(a.stats.voicesStopped).toBe(1);
    expect(sounding.size).toBe(0);
  } finally { Object.assign(globalThis, real); }
});
