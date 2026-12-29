// Storage for custom hosts, Kiln.game slots and persistent resources. No canvas,
// event handlers or browser globals are required at construction time.
import type { Session } from "./session";
import { fnv } from "../src/snap";
import { fail } from "../src/snapshot";

export type Backend = Pick<Storage, "getItem" | "setItem" | "removeItem" | "length" | "key">;
type Options = { backend?: Backend; strict?: boolean };

// Use a stable prefix including its separator. With browser storage disabled,
// the default is a missing read or a failed write. The caller can keep playing.
export function createStorage(prefix: string, { backend, strict }: Options = {}) {
  function attempt<T>(f: (s: Backend) => T, fallback: T): T {
    try { return f(backend ?? globalThis.localStorage); }
    catch (e) { if (strict) throw e; return fallback; }
  }
  return {
    readText(key: string) { return attempt(s => s.getItem(prefix + key), null); },
    read<T = unknown>(key: string): T | null {
      return attempt(s => JSON.parse(s.getItem(prefix + key) ?? "null"), null);
    },
    write(key: string, value: unknown): boolean {
      return attempt(s => {
        const data = JSON.stringify(value);
        if (data === undefined) throw new TypeError("A storage entry must be JSON serializable");
        s.setItem(prefix + key, data);
        return true;
      }, false);
    },
    remove(key: string) {
      return attempt(s => { s.removeItem(prefix + key); return true; }, false);
    },
    keys() {
      return attempt(s => {
        const keys: string[] = [];
        for (let i = 0; i < s.length; i++) {
          const k = s.key(i);
          if (k?.startsWith(prefix)) keys.push(k.slice(prefix.length));
        }
        return keys;
      }, [] as string[]);
    },
  };
}

type Save = { v: number; layout: number; tick: number; at: number; data: string; checksum?: number };
// Detect accidental edits to the data or its tick. Older v1 slots lack a
// checksum and still go through the full snapshot and layout checks.
const checksum = (s: Save) => fnv(s.tick + ":" + s.data);

// The same versioned slots as Kiln.game. Custom renderers can use them directly.
// This API keeps the original throwing behavior on storage or layout errors.
export function saveSlots(session: Session, name: string, backend?: Backend) {
  const store = createStorage(`kiln:${name}:`, { backend, strict: true });
  const compatible = (v: Save) => v.v === 1 && v.layout === session.sim.layout.hash &&
    Number.isSafeInteger(v.tick) && v.tick >= 0 && typeof v.data === "string" &&
    (v.checksum === undefined || v.checksum === checksum(v));
  return {
    save(slot = "auto") {
      const v = { v: 1, layout: session.sim.layout.hash, tick: session.tick, at: Date.now(), data: session.save() };
      store.write(slot, { ...v, checksum: checksum(v) });
      return { slot, tick: v.tick, layout: v.layout };
    },
    load(slot = "auto") {
      const raw = store.readText(slot);
      if (raw === null) return false;
      let v: Save;
      try { v = JSON.parse(raw); }
      catch { return fail("K203 snapshot-mismatch", "this slot contains invalid JSON", { slot }); }
      if (!v || typeof v !== "object" || Array.isArray(v))
        return fail("K203 snapshot-mismatch", "this slot does not contain a save", { slot });
      if (v.v !== 1 || v.layout !== session.sim.layout.hash)
        return fail("K203 snapshot-mismatch", "this save is from another build of the game. Load it in that build.",
          { slot, expected: { layout: session.sim.layout.hash, v: 1 }, found: { layout: v.layout, v: v.v } });
      if (!compatible(v)) return fail("K203 snapshot-mismatch", "this slot has an invalid tick, payload or checksum", { slot });
      session.restore(v.data); session.tick = v.tick;
      if (session.rec) session.rec = [];
      return true;
    },
    saves() {
      const out: { slot: string; tick: number; at: number; compatible: boolean }[] = [];
      for (const slot of store.keys()) {
        try {
          const v = store.read<Save>(slot);
          if (v) out.push({ slot, tick: v.tick, at: v.at, compatible: compatible(v) });
        } catch { /* skip malformed entries */ }
      }
      return out;
    },
    deleteSave(slot = "auto") { store.remove(slot); },
  };
}

// The page keeps the currently selected document while the game validates
// or updates its metadata. A failed persistent write is still resumable in
// this tab. Never replace the live simulation with a corrupt checkpoint.
export class StoragePorts {
  private store = createStorage("");
  private recent = new Map<string, Record<string, any> | null>();
  document: Record<string, any> = Object.create(null);
  constructor(private session: Session, private group: (name: string) => Record<string, any>) {}
  private restore() {
    const { sim, hash } = this.document;
    if (typeof sim !== "string" || typeof hash !== "number") return false;
    const s = this.session, before = s.snapshot();
    try {
      s.restore(sim);
      if (s.liveHash() === hash) return true;
    } catch { /* Invalid JSON payload or incompatible layout. */ }
    s.restore(before);
    return false;
  }
  readonly ports = {
    "Storage.prefix": (prefix: string) => { this.store = createStorage(prefix); this.recent.clear(); },
    "Storage.load": (key: string) => {
      const v = this.recent.has(key) ? this.recent.get(key) : this.store.read<Record<string, any>>(key);
      const ok = !!v && typeof v === "object" && !Array.isArray(v);
      this.document = Object.assign(Object.create(null), ok ? v : {});
      return ok;
    },
    "Storage.empty": () => { this.document = Object.create(null); },
    "Storage.snapshot": () => { this.document = { sim: this.session.save(), hash: this.session.liveHash() }; },
    "Storage.restore": () => this.restore(),
    "Storage.save": (key: string) => {
      const data = { ...this.document };
      this.recent.set(key, data);
      return this.store.write(key, data);
    },
    "Storage.remove": (key: string) => { this.store.remove(key); this.recent.set(key, null); },
    "Storage.flag": (key: string, fallback: boolean) =>
      typeof this.document[key] === "boolean" ? this.document[key] : fallback,
    "Storage.number": (key: string, fallback: number) => finite(this.document[key]) ? this.document[key] : fallback,
    "Storage.numeric": (key: string) => finite(this.document[key]),
    "Storage.pair": (key: string) => {
      const v = this.document[key];
      return Array.isArray(v) && finite(v[0]) && finite(v[1]) ? [v[0], v[1], true] : [0, 0, false];
    },
    "Storage.put": (key: string, value: number) => { this.document[key] = value; },
    "Storage.putInt": (key: string, value: number) => { this.document[key] = value; },
    "Storage.putPair": (key: string, a: number, b: number) => { this.document[key] = [a, b]; },
    "Storage.group": (name: string) => { this.document = { ...this.group(name) }; },
  };
}
function finite(v: unknown) { return typeof v === "number" && Number.isFinite(Math.fround(v)); }
