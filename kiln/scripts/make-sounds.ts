// Writes the example games' sounds as 16-bit mono WAVs, made from sine waves and a seeded noise source,
// so they are original and free of licences: examples/audio/sounds/{bounce,hum,music}.wav and
// examples/asteroids/sounds/{bang,boom}.wav.
// Deterministic: the same bytes on every run.
import { mkdirSync } from "node:fs";

const RATE = 22050, examples = new URL("../examples/", import.meta.url).pathname;

function wav(samples: Float32Array) {
  const b = new DataView(new ArrayBuffer(44 + samples.length * 2)), str = (at: number, s: string) => [...s].forEach((c, i) => b.setUint8(at + i, c.charCodeAt(0)));
  str(0, "RIFF"); b.setUint32(4, 36 + samples.length * 2, true); str(8, "WAVE");
  str(12, "fmt "); b.setUint32(16, 16, true); b.setUint16(20, 1, true); b.setUint16(22, 1, true);
  b.setUint32(24, RATE, true); b.setUint32(28, RATE * 2, true); b.setUint16(32, 2, true); b.setUint16(34, 16, true);
  str(36, "data"); b.setUint32(40, samples.length * 2, true);
  samples.forEach((x, i) => b.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, x)) * 32767), true));
  return new Uint8Array(b.buffer);
}
const make = (seconds: number, f: (t: number) => number) => Float32Array.from({ length: Math.round(seconds * RATE) }, (_, i) => f(i / RATE));
let seed = 0x9e3779b9;
const noise = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) / 2 ** 31 - 1; };
const TAU = 2 * Math.PI;

// bounce: a falling-pitch thump with a short noise click on top
let phase = 0;
const bounce = make(0.3, t => {
  phase += TAU * (70 + 170 * Math.exp(-t * 25)) / RATE;
  return 0.9 * Math.sin(phase) * Math.exp(-t * 14) + 0.25 * noise() * Math.exp(-t * 120);
});

// hum: 1 s loop; whole-number frequencies, so the loop point is seamless
const hum = make(1, t => 0.35 * Math.sin(TAU * 110 * t) + 0.18 * Math.sin(TAU * 220 * t + 0.4) + 0.08 * Math.sin(TAU * 331 * t) + 0.05 * Math.sin(TAU * 3 * t) * Math.sin(TAU * 110 * t));

// music: 8 s loop at 120 bpm, Am F C G, a plucked arpeggio over a soft bass; every note dies out before the loop point
const note = (m: number) => 440 * 2 ** ((m - 69) / 12);
const chords = [[57, 60, 64], [53, 57, 60], [48, 52, 55], [55, 59, 62]];
const music = make(8, t => {
  const bar = Math.floor(t / 2), c = chords[bar], step = Math.floor(t / 0.25), tn = t - step * 0.25, tb = t - bar * 2;
  const m = c[[0, 1, 2, 1][step % 4]] + 12;
  const pluck = 0.22 * Math.sin(TAU * note(m) * tn) * Math.exp(-tn * 9) * (1 + 0.3 * Math.sin(TAU * note(m) * 2 * tn));
  const bass = 0.28 * Math.sin(TAU * note(c[0] - 12) * tb) * Math.min(1, tb * 40) * Math.exp(-tb * 1.2) * Math.min(1, (2 - tb) * 20);
  return pluck + bass;
});

// asteroids bang: a rock breaking, a noise crack over a quick falling tone
let bp = 0;
const bang = make(0.25, t => {
  bp += TAU * (90 + 260 * Math.exp(-t * 30)) / RATE;
  return 0.55 * noise() * Math.exp(-t * 28) + 0.5 * Math.sin(bp) * Math.exp(-t * 18);
});

// asteroids boom: the ship lost, a long low rumble (noise through a one-pole low-pass) under a sinking tone
let lp = 0, op = 0;
const boom = make(1.2, t => {
  lp += 0.06 * (noise() - lp);
  op += TAU * (38 + 60 * Math.exp(-t * 4)) / RATE;
  return (2.4 * lp + 0.45 * Math.sin(op)) * Math.exp(-t * 3.2) * Math.min(1, t * 200);
});

for (const [dir, name, s] of [["audio", "bounce", bounce], ["audio", "hum", hum], ["audio", "music", music], ["asteroids", "bang", bang], ["asteroids", "boom", boom]] as const) {
  mkdirSync(`${examples}${dir}/sounds`, { recursive: true });
  await Bun.write(`${examples}${dir}/sounds/${name}.wav`, wav(s));
  console.log(JSON.stringify({ wrote: `examples/${dir}/sounds/${name}.wav`, seconds: s.length / RATE, bytes: 44 + s.length * 2 }));
}
