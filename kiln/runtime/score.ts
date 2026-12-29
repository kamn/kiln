// Decode the std.score draw-list into the same mixer that consumes audio-list.
// Bed definitions can arrive before user activation. Start them lazily once
// the device is running, and recreate them after a context is replaced.
import type { createAudio } from "./audio";
import type { createSynth } from "./synth";

type Synth = ReturnType<typeof createSynth>;
type Band = Parameters<Synth["bed"]>[0][number];
type Point = { x: number; y: number };

export function scorePorts(player: ReturnType<typeof createAudio>, assets: Record<string, number>) {
  const bands = new Map<number, Band[]>(), beds = new Map<number, ReturnType<Synth["bed"]>>();
  let synth: Synth | null = null;
  function handle(key: string) {
    if (!Object.hasOwn(assets, key)) throw new Error("Score: unknown asset " + key);
    return assets[key];
  }
  return {
    "Score.sweep"(wave: string, hz: number, to: Point, then: Point, duration: number,
                  volume: number, attack: number, delay: number, q: number, linearAttack: boolean) {
      if (wave !== "sine" && wave !== "square" && wave !== "triangle" && wave !== "sawtooth" && wave !== "noise")
        throw new Error("Score: unknown wave " + wave);
      const frequency: [number, number][] = [[0, hz]];
      for (const p of [to, then]) if (p.x > 0) frequency.push([p.x, p.y]);
      player.synth?.sweep({ wave, frequency, volume, duration, attack, delay, q, linearAttack });
    },
    "Score.sample"(key: string, gain: number, pitch: number, delay: number) {
      player.play(handle(key), gain, pitch, delay);
    },
    "Score.band"(id: number, hz: number, q: number, rate: number) {
      if (!bands.has(id)) bands.set(id, []);
      bands.get(id)!.push({ hz, q, rate });
    },
    "Score.bed"(id: number, gain: number, pan: number, ramp: number) {
      if (player.synth !== synth) { beds.clear(); synth = player.synth; }
      if (!synth) return;
      if (!beds.has(id) && bands.has(id)) beds.set(id, synth.bed(bands.get(id)!));
      beds.get(id)?.mix(gain, pan, ramp);
    },
    "Score.bus"(name: string, gain: number, ramp: number) {
      if (name !== "sfx" && name !== "music" && name !== "master") throw new Error("Score: unknown bus " + name);
      player.setBus(name, gain, ramp);
    },
    "Score.stem"(key: string, gain: number, ramp: number) { player.setStem(handle(key), gain, ramp); },
    "Score.mute"(muted: boolean) { player.setMuted(muted); },
  };
}
