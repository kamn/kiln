// Optional Web Audio instruments on the session's effects bus. A game describes
// the envelope and the mix. The platform creates and schedules all audio nodes.
type Band = { hz: number; q: number; rate: number };
type Sweep = {
  wave: Exclude<OscillatorType, "custom"> | "noise";
  // Frequency targets [seconds since start, Hz], starting at zero.
  frequency: [number, number][];
  volume: number; duration: number; attack: number;
  delay?: number; q?: number; linearAttack?: boolean;
};

export function createSynth(ctx: AudioContext, bus: GainNode) {
  let noise: AudioBuffer | undefined;
  function noiseSource(hz: number, q: number, rate: number, loop: boolean) {
    if (!noise) {
      noise = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
      const data = noise.getChannelData(0);
      for (let i = 0; i < data.length; ++i) data[i] = Math.random() * 2 - 1;
    }
    const source = ctx.createBufferSource(), filter = ctx.createBiquadFilter();
    source.buffer = noise; source.loop = loop; source.playbackRate.value = rate;
    filter.type = "bandpass"; filter.frequency.value = hz; filter.Q.value = q;
    source.connect(filter);
    return { source, output: filter };
  }
  function oscillator(wave: Exclude<Sweep["wave"], "noise">) {
    const osc = ctx.createOscillator();
    osc.type = wave;
    return { source: osc, output: osc };
  }
  return {
    sweep(o: Sweep) {
      const { frequency, volume, wave, duration, attack } = o;
      if (!frequency.length || volume <= 0 || duration <= 0 || attack < 0 || attack > duration) return;
      const t = ctx.currentTime + (o.delay ?? 0), amp = ctx.createGain();
      const { source, output } = wave === "noise" ? noiseSource(frequency[0][1], o.q ?? 1, 1, duration > 1) :
        oscillator(wave);
      output.frequency.setValueAtTime(frequency[0][1], t);
      for (const [after, hz] of frequency.slice(1)) output.frequency.exponentialRampToValueAtTime(hz, t + after);
      const floor = o.linearAttack ? 0.00001 : 0.0001;
      amp.gain.setValueAtTime(floor, t);
      if (o.linearAttack) amp.gain.linearRampToValueAtTime(volume, t + attack);
      else amp.gain.exponentialRampToValueAtTime(volume, t + attack);
      amp.gain.exponentialRampToValueAtTime(floor, t + duration);
      output.connect(amp); amp.connect(bus);
      source.start(t); source.stop(t + duration + 0.02);
    },
    // A continuous filtered noise bed, e.g. rain, surf or an engine.
    bed(bands: Band[]) {
      const amp = ctx.createGain(), pan = ctx.createStereoPanner?.();
      amp.gain.value = 0;
      if (pan) amp.connect(pan).connect(bus); else amp.connect(bus);
      const sources = bands.map(({ hz, q, rate }) => {
        const { source, output } = noiseSource(hz, q, rate, true);
        output.connect(amp); source.start(); return source;
      });
      return {
        mix(gain: number, position = 0, ramp = 0.25) {
          amp.gain.setTargetAtTime(gain, ctx.currentTime, ramp);
          pan?.pan.setTargetAtTime(Math.max(-1, Math.min(1, position)), ctx.currentTime, ramp);
        },
        stop() {
          for (const s of sources.splice(0)) s.stop();
          amp.disconnect(); pan?.disconnect();
        },
      };
    },
  };
}
