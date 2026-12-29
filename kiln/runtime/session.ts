// One running game: a Sim (runtime/load.ts), its Meta (runtime/meta.ts), the entity count n, and the
// per-tick loop every host runs: write the input record, call the per-tick exports, count the tick.
// The pages, the MCP server, kiln grade and the debugger (runtime/debugger.ts) all drive games through this.
//
//   const s = await Session.open(bytes, meta, { entities: 128, seed: 7, per_tick: ["tick"] }, { box3d });
//   s.step({ thrust: true, turn: -0.5 });        // a whole record: unlisted actions are off / 0 / (-1, -1)
//   s.hash(); s.snapshot(); s.restore(bytes);    // src/snapshot.ts over the session's state
//   s.attachAudio({ sounds });                    // a program with an audio-list device: play it after every tick
//
// Records are keyed by action name (ui_point works for ui-point). resolve() turns a partial record into a
// whole one the way the MCP step tools do: held, axis, point and value (i32/u32/f32) entries stay until changed;
// pressed/released last one tick. Scenario and kiln play script segments don't resolve: each segment's input is
// the whole record (skill/testing.md).
import { fail, hash, restore, snapshot } from "../src/snapshot";
import { load, toB64, fromSave, SAVE, type Sim } from "./load";
import { columnsHash } from "./hash";
import { createAudio, type AudioOptions } from "./audio";
import { inputLayout, isValue, type Action, type Meta } from "./meta";
import { rng, spawn, MAX as CUBES_MAX } from "../runner/cubes";

export type Rec = Record<string, unknown>;
// raw record bytes per tick, with what they mean (Session.inputLayout): bytes alone can't tell left from right
export type Recording = { snap?: Uint8Array; input: string[]; ticks: Uint8Array[] };
export type Opts = {
  entities?: number;          // n passed to every export (default 100, or the capacity if smaller)
  seed?: number;              // i32 arg ports (e.g. Boot.seed of reset) and the cubes spawn; default 1
  dt?: number;                // f32 arg ports (e.g. Time.dt); default 1/60
  args?: Record<string, number>; // explicit arg port values by name ("Time.dt"), before the defaults above
  init?: string;              // "reset" (or any export, called once), "cubes" (runner/cubes.ts spawn) or "none"
  per_tick?: string[];        // default: steer, then the other exports except init
  viewport?: [number, number]; // the UI viewport written with every record; default [960, 540]
};

const CUBE_COLUMNS = ["Pos.x", "Pos.y", "Pos.z", "Vel.x", "Vel.y", "Vel.z", "Spin.angle", "Spin.rate", "Spin.axis.x", "Spin.axis.y", "Spin.axis.z", "Tint"];
export const isCubes = (columns: string[]) => CUBE_COLUMNS.every((c, i) => columns[i] === c);

export class Session {
  n: number; seed: number; dt: number; args: Record<string, number>; viewport: [number, number];
  tick = 0; init: string; perTick: string[]; actions = new Map<string, Action>();
  rec: Uint8Array[] | null = null; recLimit = Infinity; // recording: each tick's record bytes, while rec is set
  audio: ReturnType<typeof createAudio> | null = null;   // attachAudio(): runtime/audio.ts, ticked after every tick

  constructor(public sim: Sim, public m: Meta, o: Opts = {}) {
    this.n = o.entities ?? Math.min(100, sim.layout.max); this.seed = o.seed ?? 1; this.dt = o.dt ?? 1 / 60;
    this.args = o.args ?? {}; this.viewport = o.viewport ?? [960, 540];
    if (this.n < 0 || this.n > sim.layout.max) throw new Error(`entities must be 0..${sim.layout.max}`);
    this.bind(m);
    const names = Object.keys(m.exports);
    for (const f of o.per_tick ?? []) if (!names.includes(f)) throw new Error(`per_tick: ${f} is not exported; exports: ${names.join(" ")}`);
    this.init = o.init ?? (names.includes("reset") ? "reset" : isCubes(m.columns) ? "cubes" : "none");
    if (this.init === "cubes") {
      if (!isCubes(m.columns) || sim.layout.max !== CUBES_MAX) throw new Error("init cubes needs the cubes column layout at the default capacity");
      spawn(sim.f32, this.n, rng(this.seed));
    } else if (this.init !== "none") { if (!names.includes(this.init)) throw new Error(`init: ${this.init} is not exported`); this.call(this.init); }
    this.perTick = o.per_tick ?? [...names.filter(x => x === "steer"), ...names.filter(x => x !== "steer" && x !== this.init)];
    this.setN(this.n); // n is in the state block once an export runs; snapshots before that need it too
  }

  static async open(bytes: Uint8Array | ArrayBuffer | WebAssembly.Module, m: Meta, o: Opts = {}, link: Parameters<typeof load>[1] = {}) {
    return new Session(await load(bytes, link), m, o);
  }

  private bind(m: Meta) { this.m = m; this.actions = new Map(m.inputs.flatMap(i => i.actions.map(a => [a.name, a] as const))); }
  // hot reload: the same session on a new instance (state already migrated into it) and a new layout
  // a recording ends here if the input record changed: its later ticks would mean something else
  rebind(sim: Sim, m: Meta) {
    if (inputLayout(m).join() !== this.inputLayout.join()) this.rec = null;
    this.sim = sim; this.bind(m); this.perTick = this.perTick.filter(f => f in m.exports);
  }
  get inputLayout() { return inputLayout(this.m); }

  get cap() { return this.sim.layout.max; }
  setN(n: number) { this.n = n; this.sim.u32[this.sim.layout.state.at / 4] = n; }

  // arg ports: args by name, else dt for an f32 port and seed for an i32 one
  call(fn: string) {
    const args = this.m.exports[fn].args.map(a => this.args[a.port] ?? (a.slot === "f32" ? this.dt : this.seed));
    return this.sim.exports[fn](this.n, ...args);
  }

  action(key: string) {
    const a = this.actions.get(key) ?? this.actions.get(key.replaceAll("_", "-"));
    if (!a) throw new Error(`unknown input action "${key}"; this program has: ${[...this.actions.values()].map(a => `${a.name}:${a.kind}`).join(" ") || "(no input)"}`);
    return a;
  }

  // a whole record into memory; edges false drops pressed/released (a held key's later ticks)
  write(rec: Rec = {}, edges = true) {
    for (const k in rec) this.action(k);
    writeInput(this.sim, this.m, this.actions.values(), rec, edges);
    this.writeViewport();
  }
  writeViewport() { const ui = this.m.ui; if (ui) { this.sim.f32[ui.viewport / 4] = this.viewport[0]; this.sim.f32[ui.viewport / 4 + 1] = this.viewport[1]; } }

  // late: seconds since this tick was due (shell.loop's catch-up ticks), so its sounds keep their spacing
  run(late = 0) {
    if (this.rec && this.rec.length < this.recLimit) this.rec.push(this.record());
    for (const f of this.perTick) this.call(f);
    this.tick++;
    // the audio list this tick wrote, played (or, locked, just read): what a page shows next to the sound
    if (this.audio) { const c = this.audio.context; return this.audio.tick(c ? c.currentTime - late : undefined); }
  }
  step(rec?: Rec, edges = true, late = 0) { this.write(rec, edges); return this.run(late); }

  // the audio host for a program with an audio-list device (layout.audio), played after every tick from now on.
  // sounds: each audio asset's bytes by its path (layout.assets), or o.assets as createAudio takes them.
  // Unlock it from a gesture (audio.unlock()); until then ticks run silent. Not state: snapshots never see it.
  attachAudio(o: AudioOptions & { sounds?: Record<string, ArrayBuffer | Uint8Array | string> } = {}) {
    if (!this.m.audio) throw new Error("this program has no audio-list device (layout.audio)");
    const { sounds, ...rest } = o, data = (d: ArrayBuffer | Uint8Array | string) => d instanceof Uint8Array ? d.slice().buffer : d;
    const assets = rest.assets ?? (this.m.assets ?? []).filter(a => a.kind === "audio" && sounds?.[a.path] !== undefined)
      .map(a => ({ handle: a.handle, name: a.name, data: data(sounds![a.path]) }));
    this.audio?.dispose();
    return this.audio = createAudio(this.sim.memory, this.m.audio, { ...rest, assets });
  }
  // the bytes of this tick's record (input records, then the UI viewport), as recorded and replayed
  record() { return this.sim.u8.slice(this.m.input, this.m.input + this.m.record); }
  stepBytes(bytes: Uint8Array) { this.sim.u8.set(bytes, this.m.input); this.run(); }

  // record from here: a snapshot now, then every tick's record bytes; replay() runs one in another session
  startRecording() { const r = { snap: this.snapshot(), n: this.n, input: this.inputLayout, ticks: [] as Uint8Array[] }; this.rec = r.ticks; return r; }
  stopRecording() { this.rec = null; }
  // the whole recording is checked before anything runs; on K203 the session is untouched
  replay(r: Recording) {
    const want = this.inputLayout, k = "K203 snapshot-mismatch";
    if (!r.input) fail(k, "this recording doesn't say what its input bytes mean. If this same build made it, pass { input: session.inputLayout, ticks }");
    const at = Array.from({ length: Math.max(want.length, r.input.length) }, (_, i) => i).find(i => want[i] !== r.input[i]);
    if (at !== undefined) fail(k, "this recording is from a build with other input actions; replay it in that build, or record it again", { expected: want[at] ?? "no more actions", found: r.input[at] ?? "no more actions" });
    const bad = r.ticks.findIndex(b => b.length !== this.m.record);
    if (bad >= 0) fail(k, "the recording is truncated or corrupt", { tick: bad, expected: this.m.record, found: r.ticks[bad].length });
    if (r.snap) this.restore(r.snap);
    for (const b of r.ticks) this.stepBytes(b);
    return this;
  }

  hash() { return hash(this.sim); }
  columnsHash(ncols = this.m.columns.length) { return columnsHash(this.sim.u32, this.cap, ncols, this.n); }
  // columns plus resource fields, for frozen-state checks (hash() also covers the UI frame counter, which ticks every frame)
  liveHash() {
    const st = this.sim.layout.state, base = st.at / 4;
    let h = this.columnsHash();
    for (let k = 1; k < st.slots.length; k++) if (!st.slots[k].includes("@")) { h ^= this.sim.u32[base + k]; h = Math.imul(h, 0x01000193); }
    return h >>> 0;
  }
  snapshot() { this.setN(this.n); return snapshot(this.sim); }
  restore(data: Uint8Array | string) {
    restore(this.sim, typeof data === "string" ? fromSave(data) : data);
    this.n = this.sim.u32[this.sim.layout.state.at / 4];
  }
  save() { return SAVE + toB64(this.snapshot()); }

  column(name: string) {
    const k = this.m.columns.indexOf(name);
    if (k < 0) throw new Error(`unknown column ${name}; columns: ${this.m.columns.join(" ")}`);
    const base = k * this.cap, f = this.m.kinds[k] === "f32";
    return (i: number) => f ? this.sim.f32[base + i] : this.sim.i32[base + i];
  }
  nonFinite(limit = 10) {
    const first: { column: string; entity: number; value: string }[] = [];
    let count = 0;
    this.m.kinds.forEach((k, c) => {
      if (k !== "f32") return;
      for (let i = 0; i < this.n; i++) { const v = this.sim.f32[c * this.cap + i]; if (!Number.isFinite(v) && count++ < limit) first.push({ column: this.m.columns[c], entity: i, value: String(v) }); }
    });
    return { count, first };
  }
}

// a whole record into memory (Session.write, runtime/bind.ts): unlisted actions off / 0 / (-1, -1); edges false drops pressed/released
export function writeInput(sim: Sim, m: Meta, actions: Iterable<Action>, rec: Rec, edges = true) {
  const { u32, i32, f32 } = sim;
  for (const inp of m.inputs) { u32[inp.base / 4] = 0; u32[inp.base / 4 + 1] = 0; }
  for (const a of actions) {
    const v = rec[a.name] ?? rec[a.name.replaceAll("-", "_")];
    if (a.kind === "axis" || a.kind === "f32") f32[a.at / 4] = Number(v ?? 0);
    else if (a.kind === "i32") i32[a.at / 4] = Number(v ?? 0) | 0;
    else if (a.kind === "u32") u32[a.at / 4] = Number(v ?? 0) >>> 0;
    else if (a.kind === "point") { const [x, y] = (v as number[]) ?? [-1, -1]; f32[a.at / 4] = x; f32[a.at / 4 + 1] = y; }
    else if (v && (a.kind === "held" || edges)) u32[a.at / 4] |= 1 << a.bit!;
  }
}

// a whole record from a partial one: held/axis/point keep prev's value, pressed/released clear
export function resolve(actions: Iterable<Action>, prev: Rec, partial: Rec = {}, find?: (k: string) => Action): Rec {
  const r: Rec = {};
  for (const a of actions) r[a.name] = a.kind === "pressed" || a.kind === "released" ? false : prev[a.name] ?? (a.kind === "held" ? false : a.kind === "axis" || isValue(a.kind) ? 0 : [-1, -1]);
  for (const [k, v] of Object.entries(partial)) {
    const a = find ? find(k) : { name: k, kind: "" } as Action;
    if (a.kind === "axis" || isValue(a.kind)) r[a.name] = Number(v);
    else if (a.kind === "point") { if (!Array.isArray(v) || v.length !== 2) throw new Error(`${k} is a point: pass [x, y]`); r[a.name] = [Number(v[0]), Number(v[1])]; }
    else r[a.name] = !!v;
  }
  return r;
}

// a seeded random record for every declared action (kiln_critic, kiln grade's critic, the debugger page)
export function randomInput(actions: Iterable<Action>, r: () => number, viewport: [number, number] = [960, 540]): Rec {
  const rec: Rec = {};
  for (const a of actions)
    rec[a.name] = a.kind === "held" ? r() < 0.3 : a.kind === "axis" ? r() * 2 - 1
      : a.kind === "f32" ? r() * 200 - 100 : a.kind === "i32" ? Math.floor(r() * 201) - 100 : a.kind === "u32" ? Math.floor(r() * 2 ** 32) : a.kind === "point" ? [r() * viewport[0], r() * viewport[1]] : r() < 0.05;
  return rec;
}
