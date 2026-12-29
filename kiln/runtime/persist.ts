// Automatic preferences belong to a live host. A headless Session, replay or
// game.open() must never read or write the player's browser profile.
import { persistentFields, type Meta } from "./meta";
import { checked, isRow, valueShape, type ValueShape } from "./values";
import { createStorage, type Backend } from "./storage";
import type { Opts, Session } from "./session";

type Field = ReturnType<typeof persistentFields>[number] & { shape: ValueShape };
type Values = Record<string, unknown>;
type Options = { backend?: Backend; warn?: (message: string) => void };

// Decoding a record produces a new object every frame. Compare the actual
// values, keeping fields unknown to this build when the player next saves.
function unchanged(before: unknown, now: unknown): boolean {
  if (before === now) return true;
  if (Array.isArray(now)) return Array.isArray(before) && before.length === now.length && now.every((v, i) => unchanged(before[i], v));
  return isRow(now) && isRow(before) && Object.keys(now).every(k => unchanged(before[k], now[k]));
}
function overlay(before: unknown, now: unknown): unknown {
  if (Array.isArray(now)) return now.map((v, i) => overlay(Array.isArray(before) ? before[i] : undefined, v));
  if (!isRow(now) || !isRow(before)) return now;
  return { ...before, ...Object.fromEntries(Object.entries(now).map(([k, v]) => [k, overlay(before[k], v)])) };
}

// Beside the values, a row keeps each array's capacity by path, to tell a full
// table from a short list when a later build makes it longer.
// ponytail: arrays inside array elements aren't recorded; they keep their saved length.
const CAPS = "$caps";
const capacities = (path: string, s: ValueShape): [string, number][] =>
  s.array ? [[path, s.array.cap]] : (s.fields ?? []).flatMap(f => capacities(path + "." + f.name, f.shape));

// Keep the original kiln.<game>.<resource> keys. Named fields can move, and
// a bare scalar uses "value". Older canvas hosts saved bare scalars as {}.
export function resourceStore(resources: Values, m: Meta, name: string, { backend, warn = console.warn }: Options = {}) {
  const store = createStorage(`kiln.${name}.`, { backend, strict: true });
  const groups = new Map<string, Field[]>();
  for (const f of persistentFields(m)) {
    if (!groups.has(f.name)) groups.set(f.name, []);
    groups.get(f.name)!.push({ ...f, shape: valueShape(m, f.type) });
  }
  // Only a successful read (including a missing key) enables writes. A bad
  // field disables its whole resource, independently of the other resources.
  const loaded = new Map<string, { fields: Field[]; previous: Values; backup?: Values; warned: boolean }>();
  function load() {
    loaded.clear();
    let saved = false;
    for (const [key, fields] of groups) {
      try {
        const raw = store.readText(key);
        const row = raw === null ? {} : JSON.parse(raw);
        if (!isRow(row)) throw Error("expected an object");
        const known = fields.filter(f => Object.hasOwn(row, f.field));
        if (!known.length && Object.keys(row).length) throw Error("no matching fields");
        let backup: Values | undefined;
        const caps = isRow(row[CAPS]) ? row[CAPS] : undefined;
        const values = known.map(f => {
          const upgrade = { initial: resources[f.key], trimmed: false, caps };
          const value = checked(f.shape, row[f.field], f.key, upgrade);
          if (upgrade.trimmed) backup = row;
          return { key: f.key, value };
        });
        for (const v of values) resources[v.key] = v.value;
        if (known.length) saved = true;
        const current = Object.fromEntries(fields.map(f => [f.field, resources[f.key]]));
        loaded.set(key, { fields, previous: overlay(row, current) as Values, backup, warned: false });
      } catch (e) {
        warn(`Kiln: could not load ${key}, leaving it untouched (${e})`);
      }
    }
    return saved;
  }
  function flush() {
    for (const [key, entry] of loaded) {
      const { fields, previous } = entry;
      if (fields.every(f => unchanged(previous[f.field], resources[f.key]))) continue;
      try {
        const current = Object.fromEntries(fields.map(f => [f.field, checked(f.shape, resources[f.key], f.key)]));
        const row = overlay(previous, current) as Values, caps = fields.flatMap(f => capacities(f.key, f.shape));
        if (caps.length) row[CAPS] = Object.fromEntries(caps);
        // On a capacity decrease, don't overwrite the longer array until
        // the old data is backed up and the player has changed something.
        if (entry.backup) { store.write(key + ".bak", entry.backup); delete entry.backup; }
        store.write(key, row);
        entry.previous = row;
        entry.warned = false;
      } catch (e) {
        if (!entry.warned) warn(`Kiln: could not save ${key} (${e})`);
        entry.warned = true; // Keep the old baseline so the next flush retries.
      }
    }
  }
  return { load, flush };
}

// Reserve configure for after load, even when the default tick list would
// otherwise call every export. Keep page facts out of the caller's options.
export function liveOptions(m: Meta, o: Opts = {}): Opts {
  if (!m.persist?.length) return o;
  const opts = { ...o, args: { ...o.args } };
  if (m.exports.configure) {
    if (opts.init === "configure") opts.init = "none";
    const init = opts.init ?? "reset";
    opts.per_tick ??= Object.keys(m.exports)
      .filter(k => k !== init && k !== "configure")
      .sort((a, b) => +(b === "steer") - +(a === "steer"));
  }
  return opts;
}

// The Canvas Platform supplies its own page facts, commands and configure call.
export function livePreferences(s: Session, resources: Values, name: string, warn?: Options["warn"]) {
  const store = resourceStore(resources, s.m, name, { warn });
  function start() {
    if (!s.m.persist?.length) return;
    const saved = store.load();
    for (const port of s.m.facts ?? []) {
      if (port.endsWith(".saved")) s.args[port] = +saved;
      if (port.endsWith(".reduced-motion")) s.args[port] = +matchMedia("(prefers-reduced-motion: reduce)").matches;
    }
    if (s.m.exports.configure && s.init !== "configure") s.call("configure");
    store.flush();
  }
  return { start, flush: store.flush };
}
