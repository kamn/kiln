// Generate a small, checked adapter for one game. Everything after this
// boundary is shared between projects and compiled into the executable.
import { FACTS } from "../src/platform";
import { defaultKeys } from "../runtime/game";
import { persistentFields, type Meta } from "../runtime/meta";
import { valueShape, type ValueShape } from "../runtime/values";
import { artworkSize, type Project } from "../src/project";
import type { Session } from "../runtime/session";
import { recordTypes, requireNative } from "./ports";
import { spatialLayout, wants3D, STRIDE } from "../src/spatial";

export type NativeConfig = {
  width: number;
  height: number;
  scale: number;
  deck: boolean;
  fullscreen: boolean;
  profile: string;
  executable: string;
  folder: string;
  package: string; // Android application id
  orientation: "landscape" | "portrait";
};

export function settings(p: Project, session?: Session): NativeConfig {
  const opts = p.config.native ?? {};
  const size = artworkSize(p, session);
  const num = (key: string, fallback: number, max: number) => {
    const v = opts[key] ?? fallback;
    requireNative(Number.isInteger(v) && v > 0 && v <= max, `native.${key} must be an integer in 1..${max}`);
    return v;
  };
  const safe = (v: string) => typeof v === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(v) && !v.endsWith(".");
  requireNative(safe(p.name), "Choose a project name made of letters, digits, hyphens, underscores or dots");
  const { profile = p.name, executable = p.name, folder = p.name, deck = false, fullscreen = false } = opts;
  requireNative(safe(executable) && safe(folder), "Set native.executable and native.folder to simple filenames");
  requireNative(
    typeof profile === "string" && /^[\w .-]+$/.test(profile) && !/[. ]$/.test(profile),
    "Choose a plain native.profile name",
  );
  requireNative(
    typeof p.title === "string" && p.title.length > 0 && !/[\0\r\n]/.test(p.title),
    "Set a valid project title",
  );
  requireNative(
    typeof deck === "boolean" && typeof fullscreen === "boolean",
    "native.deck and native.fullscreen are booleans",
  );
  // Android application id: two or more dot-separated Java identifiers
  const pkg = opts.package ?? "local.kiln." + p.name.replace(/[-.]/g, "_").replace(/^(?=\d)/, "g");
  requireNative(
    typeof pkg === "string" && /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/.test(pkg),
    "Set native.package to an Android application id such as com.example.game",
  );
  const width = num("width", size.width, 4096),
    height = num("height", size.height, 4096);
  return {
    width,
    height,
    package: pkg,
    orientation: width >= height ? "landscape" : "portrait",
    scale: num("scale", 2, 8),
    profile,
    executable,
    folder,
    deck,
    fullscreen,
  };
}

// C++ string literals. Octal escapes avoid control sequences extending into
// the next byte, and don't require a particular compiler source encoding.
const str = (s: string) =>
  '"' +
  Array.from(Buffer.from(s), (b) =>
    b >= 32 && b < 127 && b !== 34 && b !== 92 ? String.fromCharCode(b) : "\\" + b.toString(8).padStart(3, "0"),
  ).join("") +
  '"';
const array = (type: string, name: string, items: string[]) =>
  `inline constexpr std::array<${type},${items.length}> ${name}={{${items.join(",")}}};`;
const id = (s: string) => s.replaceAll("-", "_");

// Profile keys follow the source fields. Track the enclosing array length so
// unused elements don't go into the file or reappear on a schema change.
function profileSlots(m: Meta) {
  const slots: { key: string; type: string; at: number; variants?: string[]; parent: number; index: number }[] = [];
  function add(key: string, s: ValueShape, at: number, parent = -1, index = 0) {
    if (s.fields) {
      for (const f of s.fields) {
        add(key + "." + f.name, f.shape, at, parent, index);
        at += 4 * f.shape.size;
      }
    } else if (s.array) {
      const { elem, cap } = s.array, length = slots.length;
      slots.push({ key: key + ".len", type: "len:" + cap, at, parent, index });
      for (let i = 0; i < cap; i++) add(key + "." + i, elem, at + 4 + i * elem.size * 4, length, i);
    } else slots.push({ key, type: s.type, variants: s.variants, at, parent, index });
  }
  for (const f of persistentFields(m)) add(f.key, valueShape(m, f.type), f.at);
  return slots;
}
const fields = (schema: Record<string, string>) =>
  Object.entries(schema)
    .map(([key, slot]) => `${slot === "f32" ? "float" : "i32"} ${id(key)}{};`)
    .join(" ");
const focus = {
  deck: "i32",
  key: "i32",
  count: "i32",
  index: "i32",
  live: "i32",
  touch: "i32",
  x: "f32",
  "stick-x": "f32",
  "stick-y": "f32",
  tilt: "i32",
};

function adapters(s: Session, draw: string) {
  const m = s.m;
  const keymap = m.records?.some((r) => r.device === "Keymap");
  const call = (entry: string, role?: "View" | "Visit" | "Focus") => {
    requireNative(
      /^[a-zA-Z][a-zA-Z0-9_-]*$/.test(entry) && Object.hasOwn(m.exports, entry),
      `Missing or invalid native export ${entry}`,
    );
    const args = m.exports[entry].args.map(({ port, slot }) => {
      const dot = port.lastIndexOf("."), device = port.slice(0, dot), key = port.slice(dot + 1);
      if (role && role === device) {
        const schema: Record<string, string> = role === "Focus" ? focus : FACTS;
        requireNative(schema[key] === slot, `Unsupported native fact ${port} (${slot})`);
        return "v." + id(key);
      }
      const value = s.args[port] ?? (slot === "f32" ? s.dt : s.seed);
      requireNative(Number.isFinite(value), `Set session.args["${port}"] to a finite number`);
      return slot === "f32" ? `float(${value})` : `${value >>> 0}u`;
    });
    const symbol = entry.replaceAll("-", "0x2D");
    return `w2c_game_${symbol}(game,capacity${args.length ? "," + args.join(",") : ""});`;
  };
  const adapter = (name: string, role: "View" | "Visit" | "Focus", entry = name, use = true) =>
    `inline void ${name}(w2c_game* game,const ${role}& v){(void)game;(void)v;${use && m.exports[entry] ? call(entry, role) : ""}}`;
  return [
    "#ifdef KILN_AOT",
    `inline void init(w2c_game* game){(void)game;${s.init === "none" ? "" : call(s.init)}}`,
    `inline void step(w2c_game* game){(void)game;${s.perTick.map((f) => call(f)).join("")}}`,
    adapter("paint", "View", draw),
    adapter("configure", "Visit", "configure", !!m.host || !!m.persist?.length),
    ...["bindings", "navigate", "steer"].map((k) => adapter(k, "Focus", k, !!keymap)),
    `inline void report(w2c_game* game){(void)game;${m.host && m.exports.report ? call("report") : ""}}`,
    "#endif",
  ].join("\n");
}

function input(p: Project, m: Meta, dynamic: boolean) {
  const keys = p.config.keys ?? defaultKeys(m);
  const actions = m.inputs.flatMap((i) => i.actions);
  const names = new Set(actions.map((a) => a.name));
  requireNative(names.size === actions.length, "Native actions must have unique names across input devices");
  for (const key of Object.keys(keys)) requireNative(names.has(key), `Unknown input action "${key}" in kiln.json keys`);
  const bindings: string[] = [];
  const table = actions.map((a, i) => {
    requireNative(
      ["axis", "point", "held", "pressed", "released"].includes(a.kind),
      `Unsupported input kind ${a.kind}`,
    );
    let axis = -1;
    const add = (codes: string[], sign: number) => {
      requireNative(Array.isArray(codes) && codes.every((c) => typeof c === "string"), `Invalid keys for ${a.name}`);
      for (const key of codes) {
        if (key.startsWith("touch:") || key.startsWith("a11y:")) continue;
        requireNative(
          !key.startsWith("pad:") || /^pad:(?:[0-9]|1[0-6])$/.test(key),
          `Use pad:0 through pad:16 for ${a.name}`,
        );
        bindings.push(`{${str(key)},${i},${sign}}`);
      }
    };
    const b = keys[a.name];
    if (!dynamic && b !== undefined) {
      if (a.kind === "axis") {
        requireNative(
          b && typeof b === "object" && !Array.isArray(b),
          `Use neg, pos and an optional stick axis for ${a.name}`,
        );
        axis = b.axis ?? -1;
        requireNative(Number.isInteger(axis) && axis >= -1 && axis <= 3, `Invalid gamepad axis for ${a.name}`);
        add(b.neg, -1);
        add(b.pos, 1);
      } else add(b, 1);
    }
    return `{${str(a.name)},${a.kind},${a.at - m.input},${a.bit === undefined ? 0 : 2 ** a.bit}u,${axis}}`;
  });
  return [
    "enum Kind { held, pressed, released, axis, point };",
    "struct Input {const char* name; Kind kind; u32 offset,mask; int stick;};",
    array("Input", "actions", table),
    "struct Key {const char* code; u32 index; int sign;};",
    array("Key", "defaultBindings", bindings),
  ].join("\n");
}

export function header(
  p: Project,
  s: Session,
  rasterPages: number,
  paths: Record<string, string> = {},
  n = settings(p, s),
) {
  const m = s.m,
    l = s.sim.layout,
    state = l.state;
  const draw = p.config.draw ?? "draw";
  requireNative(
    typeof draw === "string" && Object.hasOwn(m.exports, draw),
    'The native player needs a draw export. Set "draw" in kiln.json.',
  );
  requireNative(!l.ui, "Native 2D and 3D support Canvas overlays. Use --target web for retained UI.");
  const binding = s.sim.physics?.binding;
  const spatial = wants3D(m) ? spatialLayout(m) : null;
  requireNative(
    s.init !== "cubes" && !s.perTick.includes(draw),
    "Set session.init and session.per_tick to simulation exports only",
  );
  requireNative(Number.isInteger(s.n) && Number.isInteger(s.seed), "Set integer session.entities and session.seed");
  requireNative(Number.isFinite(s.dt) && s.dt >= 0.001 && s.dt <= 1, "Set session.dt to a number in [0.001, 1]");
  const scale = p.config.audio?.scale ?? 1;
  requireNative(Number.isFinite(scale) && scale >= 0, "Set a nonnegative audio.scale");
  const maxVoices = p.config.audio?.maxVoices ?? 16;
  requireNative(
    Number.isInteger(maxVoices) && maxVoices >= 0 && maxVoices <= 256,
    "Set audio.maxVoices to a whole number from 0 to 256",
  );
  const scene = state.slots.findIndex((x) => x.split(":")[0] === "scene");
  const ranges = [[state.at, state.at + state.bytes]];
  if (l.life) ranges.push(l.life);
  if (l.events) ranges.push(l.events.range);
  for (let i = 0; i < l.columns.length; i++) {
    const start = i * l.max * 4;
    const last = ranges.at(-1)!;
    if (last[1] === start) last[1] += s.n * 4;
    else ranges.push([start, start + s.n * 4]);
  }
  const persisted = profileSlots(m);
  const dynamic = !!m.exports.bindings && m.records?.some((r) => r.device === "Keymap") === true;
  const list = (m.assets ?? []).map((a) => `{${a.handle},${str(paths[a.path] ?? a.path)}}`);
  return [
    "#pragma once",
    "#include <array>",
    "#include <cstdint>",
    `#define KILN_RASTER ${+(rasterPages > 0)}`,
    `#define KILN_PHYSICS ${+!!binding}`,
    `#define KILN_3D ${+!!spatial}`,
    `#define KILN_SHELL ${+!!m.host}`,
    "namespace abi {",
    "using u32=uint32_t; using i32=int32_t; struct V {float x,y;}; struct Text {u32 at,bytes;};",
    spatial ? array("u32", "sceneFormat", Array.from(spatial, String)) : "",
    spatial ? `constexpr bool isSpatial(u32 tag) { return sceneFormat[tag * ${STRIDE} + 1] != 0; }` : "",
    binding
      ? `constexpr u32 posAt=${binding.pos}, rotAt=${binding.rot}, bodyAt=${binding.body}, maxBodies=${binding.max};
constexpr bool extended=${binding.alive !== undefined}; constexpr u32 alive=${binding.alive ?? 0};`
      : "",
    `constexpr const char *title=${str(p.title)}, *profile=${str(n.profile)};`,
    `constexpr int width=${n.width}, height=${n.height}, scale=${n.scale};`,
    `constexpr bool deck=${n.deck}, fullscreen=${n.fullscreen}, keymap=${dynamic};`,
    `constexpr double dt=${s.dt}; constexpr float audioScale=float(${scale}); constexpr u32 maxVoices=${maxVoices};`,
    `constexpr u32 shell=${m.host?.at ?? 0}, shellBytes=${m.host?.cap ?? 0}, sceneSlot=${scene < 0 ? 0 : state.at + 4 * scene};`,
    array("const char*", "persistNames", persisted.map(f => str(f.key))),
    array("const char*", "persistTypes", persisted.map(f => str(f.type))),
    array("const char*", "persistVariants", persisted.map(f => str(f.variants?.join(" ") ?? ""))),
    array("i32", "persistParent", persisted.map(f => String(f.parent))),
    array("i32", "persistIndex", persisted.map(f => String(f.index))),
    array("u32", "persistent", persisted.map(f => String(f.at))),
    `constexpr u32 capacity=${s.n}, seed=${s.seed >>> 0}u, input=${m.input}, record=${m.record}, draw=${m.draw}, stateAt=${state.at};`,
    `constexpr u32 audio=${m.audio?.at ?? 0},audioCap=${m.audio?.cap ?? 0},audioRecord=${m.audio?.record ?? 32};`,
    `constexpr u32 fx=${m.fx?.at ?? 0},fxCap=${m.fx?.cap ?? 0},fxRecord=${m.fx?.record ?? 64};`,
    `constexpr u32 layout=${l.hash >>> 0}u, pages=${rasterPages}, ram=${s.sim.memory.buffer.byteLength};`,
    `constexpr u32 ranges[][2]={${ranges.map(([a, b]) => `{${a},${b}}`).join(",")}};`,
    array("const char*", "strings", ['""', ...(m.strings ?? []).map(str)]),
    array("const char*", "scenes", m.scenes.map(str)),
    "struct Asset {u32 id; const char* path;};",
    array("Asset", "assets", list),
    input(p, m, dynamic),
    recordTypes(m, rasterPages > 0),
    `struct View { ${fields(FACTS)} };`,
    `struct Focus { ${fields(focus)} };`,
    "struct Visit {i32 saved{}, reduced_motion{};};",
    adapters(s, draw),
    "}",
    "",
  ].join("\n");
}
