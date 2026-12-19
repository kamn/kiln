// The SDL player consumes a fixed set of device operations. Their numeric
// tags, field offsets, previous values and ordering belong to each module.
// Use positional arguments (names in .kiln are optional) and check the wire
// format before invoking a C++ compiler.
import type { Meta } from "../runtime/meta";
import type { RecordLayout } from "../runtime/records";
import { isSpatial } from "../src/spatial";

export function requireNative(ok: unknown, fix: string): asserts ok {
  if (!ok) throw Object.assign(new Error(fix), { report: { error: "native-project", fix } });
}

const ports: Record<string, string> = {
  "Screen.clear": "color:u32",
  "Screen.box": "pos:v2 size:v2 color:u32",
  "Canvas.size": "size:v2",
  "Canvas.rect": "at:v2 size:v2 ink:u32",
  "Canvas.oval": "center:v2 radius:v2 ink:u32",
  "Canvas.line": "start:v2 end:v2 weight:f32 ink:u32",
  "Canvas.triangle": "a:v2 b:v2 c:v2 ink:u32",
  "Canvas.arc": "center:v2 radius:v2 start:f32 end:f32 weight:f32 ink:u32",
  "Canvas.radial": "center:v2 scale:v2 inner:f32 outer:f32 stop:f32 a:u32 b:u32 c:u32 alpha:f32 additive:bool",
  "Canvas.fade": "at:v2 size:v2 a:u32 b:u32 c:u32 horizontal:bool",
  "Canvas.alpha": "opacity:f32",
  "Canvas.move": "offset:v2",
  "Canvas.image": "id:Asset at:v2 size:v2",
  "Canvas.tile": "id:Asset src:v2 crop:v2 at:v2 size:v2 ink:u32",
  "Canvas.stack": "id:Asset frame:i32 angle:f32 at:v2 scale:f32 pitch:f32 detail:i32 flash:bool clip:f32",
  "Canvas.glyph": "code:i32 at:v2 scale:f32 ink:u32 bold:i32",
  "Canvas.button": "id:i32 key:Str name:Str at:v2 size:v2 value:i32",
  "Canvas.group": "position:v2 current:v2 scale:v2",
  "Canvas.flush": "",
  "Shell.live": "on:bool",
  "Shell.clear-input": "",
  "Shell.rebind": "",
  "Shell.toggle-fullscreen": "",
  "Shell.lock-landscape": "",
  "Shell.exit": "",
  "Shell.cursor": "style:i32",
  "Shell.announce": "text:Text",
  "Shell.mix": "muted:bool master:f32 music:f32 sfx:f32",
  "Shell.listener": "at:v2",
  "Keymap.bind": "code:Str action:Str id:i32",
  "Keymap.play": "code:Str action:Str",
  "Keymap.trigger-only": "enabled:bool",
  "Keymap.left-stick": "",
  "Keymap.right-stick": "",
  "Keymap.hide-pointer": "",
  "Keymap.focus": "index:i32",
  "Keymap.confirm": "index:i32",
  "Keymap.activate": "action:Str",
  "Keymap.click": "action:Str",
  "Keymap.tilt": "direction:i32",
};

const cpp: Record<string, string> = {
  v2: "V",
  f32: "float",
  i32: "i32",
  u32: "u32",
  Asset: "u32",
  bool: "u32",
  Str: "u32",
  Text: "Text",
};
const rasterOnly = new Set([
  "Canvas.triangle",
  "Canvas.oval",
  "Canvas.arc",
  "Canvas.stack",
  "Canvas.glyph",
  "Canvas.group",
  "Canvas.flush",
]);

function typeOf(m: Meta, type: string): string {
  for (let i = 0; i < 16 && !cpp[type] && m.types?.[type]?.alias; i++) type = m.types[type].alias!;
  return type;
}

export function recordTypes(m: Meta, raster: boolean) {
  const records = new Map<string, RecordLayout>();
  const sizes = [0];
  for (const p of m.records ?? []) {
    const key = p.device + "." + p.port;
    requireNative(
      Object.hasOwn(ports, key) || isSpatial(key),
      `No native 2D or 3D handler for ${key}. Emit Canvas or Screen commands, or build --target web for custom JS hooks.`,
    );
    requireNative(!rasterOnly.has(key) || raster, `${key} requires a Kiln raster module. Set "raster" in kiln.json.`);
    requireNative(p.tag === sizes.length && !records.has(key) && p.bytes > 0, `Invalid native record ${key}`);
    sizes.push(p.bytes);
    records.set(key, p);
  }
  const decls = [`constexpr u32 sizes[]={${sizes.join(",")}};`, `constexpr bool tagged=${!!m.tagged};`];
  for (const [i, [name, sig]] of Object.entries(ports).entries()) {
    const p = records.get(name);
    const id = name.replace(/[.-]/g, "_");
    const fields = sig ? sig.split(" ") : [];
    const error = `${name} expects (${sig} --)`;
    requireNative(!p || p.fields.length === fields.length, error);
    // Unused operations get distinct unreachable switch labels. The reader
    // accepts only the real module's [1, sizes.length) range.
    const body = [`static constexpr u32 id_tag=${p?.tag ?? 0x10000 + i};`];
    let offset = m.tagged ? 4 : 0;
    if (m.tagged) body.push("u32 tag;");
    for (const [index, field] of fields.entries()) {
      const [key, type] = field.split(":"),
        f = p?.fields[index];
      const bytes = type === "v2" || type === "Text" ? 8 : 4;
      if (f?.prev !== undefined) {
        requireNative(f.prev === offset, error);
        body.push(`${cpp[type]} prev_${key};`);
        offset += bytes;
      }
      requireNative(!f || (typeOf(m, f.type) === type && f.slots * 4 === bytes && f.at === offset), error);
      body.push(`${cpp[type]} ${key};`);
      offset += bytes;
    }
    decls.push(`struct ${id} { ${body.join(" ")} };`);
    if (p) {
      requireNative(p.bytes === offset, error);
      decls.push(`static_assert(sizeof(${id})==${offset});`);
    }
  }
  decls.push(`#define KILN_GROUP_PREV ${+(records.get("Canvas.group")?.fields[0].prev !== undefined)}`);
  decls.push(`#define KILN_TRIANGLE ${+records.has("Canvas.triangle")}`);
  return decls.join("\n");
}
