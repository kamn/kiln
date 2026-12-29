import { expect, test } from "bun:test";
import { compile } from "../src/compile";
import { parse } from "../src/parse";
import { meta } from "../runtime/meta";
import { Session } from "../runtime/session";
import { createStorage, saveSlots, StoragePorts } from "../runtime/storage";

function memory() {
  const entries = new Map<string, string>();
  return {
    get length() { return entries.size; },
    key(i: number) { return [...entries.keys()][i] ?? null; },
    getItem(k: string) { return entries.get(k) ?? null; },
    setItem(k: string, data: string) { entries.set(k, data); },
    removeItem(k: string) { entries.delete(k); },
  };
}

test("namespaced JSON works without a canvas, a browser or an input loop", () => {
  const backend = memory(), store = createStorage("demo.", { backend });
  backend.setItem("outside", "4");
  expect(store.read("outside")).toBeNull();
  expect(store.write("v1", { settings: [false, 0] })).toBe(true);
  expect(backend.getItem("demo.v1")).toBe('{"settings":[false,0]}');
  expect(store.read("v1")).toEqual({ settings: [false, 0] });
  expect(store.keys()).toEqual(["v1"]);
  backend.setItem("demo.v1", "{");
  expect(store.read("v1")).toBeNull();
  expect(store.remove("v1")).toBe(true);
  expect(backend.length).toBe(1);
});

test("private storage can fail softly, strict callers get the error", () => {
  const denied = () => { throw Error("denied"); };
  const backend = { ...memory(), getItem: denied, setItem: denied, removeItem: denied };
  const store = createStorage("demo.", { backend });
  expect(store.read("options")).toBeNull();
  expect(store.write("options", {})).toBe(false);
  expect(store.remove("options")).toBe(false);
  expect(() => createStorage("demo.", { backend, strict: true }).write("slot", 1)).toThrow("denied");
});

test("custom hosts share Kiln.game slots, tick restoration and layout checks", async () => {
  const src = `
resource Run { clock:i32 }
: tick ( World -- World ) +Run Run.clock 1 i+ Run.set-clock ;
export tick
`;
  const c = compile(src);
  expect(c.errors).toEqual([]);
  const s = await Session.open(c.bytes!, meta(parse(src), c));
  const backend = memory(), slots = saveSlots(s, "demo", backend);
  expect(slots.load()).toBe(false);
  s.step();
  const first = s.hash();
  expect(slots.save()).toMatchObject({ slot: "auto", tick: 1 });
  const saved = JSON.parse(backend.getItem("kiln:demo:auto")!);
  expect(saved).toMatchObject({ tick: 1, v: 1, data: s.save(), layout: s.sim.layout.hash });
  s.rec = [];
  s.step();
  expect(s.hash()).not.toBe(first);
  const second = s.hash();
  backend.setItem("kiln:demo:old", JSON.stringify({ ...saved, layout: saved.layout ^ 1 }));
  backend.setItem("kiln:demo:bad", "{");
  expect(slots.saves()).toMatchObject([{ slot: "auto", compatible: true }, { slot: "old", compatible: false }]);
  expect(() => slots.load("old")).toThrow("K203");
  backend.setItem("kiln:demo:invalid", JSON.stringify({ ...saved, tick: -1 }));
  expect(() => slots.load("invalid")).toThrow("K203");
  expect(s.hash()).toBe(second);
  expect(s.tick).toBe(2);
  expect(slots.load()).toBe(true);
  expect(s.hash()).toBe(first);
  expect(s.tick).toBe(1);
  expect(s.rec).toEqual([]);
  slots.deleteSave();
  expect(slots.load()).toBe(false);
});

test("a linked client can resume an in-tab save and a bad hash never changes the running world", async () => {
  const src = "resource Count { n:i32 } : tick ( World -- World ) +Count Count.n 1 i+ Count.set-n ; export tick";
  const c = compile(src), s = await Session.open(c.bytes!, meta(parse(src), c));
  const store = new StoragePorts(s, () => ({})), p = store.ports;
  p["Storage.snapshot"]();
  p["Storage.putPair"]("zoom", .5, 1);
  p["Storage.save"]("session");
  s.step();
  const active = s.snapshot();
  store.document.hash ^= 1;
  expect(p["Storage.restore"]()).toBe(false);
  expect(s.snapshot()).toEqual(active);
  expect(p["Storage.load"]("session")).toBe(true);
  expect(p["Storage.pair"]("zoom")).toEqual([.5, 1, true]);
  expect(p["Storage.restore"]()).toBe(true);
  expect(s.liveHash()).toBe(store.document.hash);
  p["Storage.remove"]("session");
  expect(p["Storage.load"]("session")).toBe(false);
});
