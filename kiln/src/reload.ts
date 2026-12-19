// Headless hot reload: recompile a running game's source and swap the new code in, keeping its state.
//
//   const s = await open(source, { dir });     // a session: one instance plus what migration needs
//   const r = await reload(s, newSource);      // { ok: true, report } or { ok: false, errors }
//
// On compile errors the session is untouched. Otherwise: snapshot the old instance, migrate the snapshot
// to the new layout (src/migrate.ts), instantiate the new module, restore. describe() and swap() are
// shared with the MCP server's kiln_reload and the dev server (scripts/dev.ts).
import { compile, type Compiled } from "./compile";
import { type Program } from "./parse";
import { program } from "./modules";
import { load, snapshot, restore, type Sim, type State } from "./host";
import { fnv } from "./snap";
import { migrate, type Meta, type Report } from "./migrate";

// per-column types, flattened the way compile.ts/lang.ts name columns (Pos.x, Spin.axis.x, Ship.tag, Ship.i0 ...)
function colTypes(prog: Program, t: string): string[] {
  if (["f32", "i32", "u32", "bool"].includes(t)) return [t];
  if (t === "v2" || t === "v3") return Array(+t[1]).fill("f32");
  const arr = /^(.+)\[(\d+)\]$/.exec(t); // T[N]: the length ("len:N", clamped on a capacity change), then the elements
  if (arr) return [`len:${arr[2]}`, ...Array.from({ length: +arr[2] }, () => colTypes(prog, arr[1])).flat()];
  const td = prog.typedefs.find(d => d.name === t);
  if (td?.kind === "record") return td.fields.flatMap(f => colTypes(prog, f.type));
  if (td?.kind === "enum") {
    const per = td.variants.map(v => v.fields.flatMap(f => colTypes(prog, f.type)));
    const ni = Math.max(0, ...per.map(s => s.filter(k => k !== "f32").length)), nf = Math.max(0, ...per.map(s => s.filter(k => k === "f32").length));
    return ["enum:" + td.variants.map(v => v.name).join("|"), ...Array(ni).fill("i32"), ...Array(nf).fill("f32")];
  }
  const comp = prog.components.find(c => c.name === t);
  if (comp) return comp.fields ? comp.fields.flatMap(f => colTypes(prog, f.type)) : colTypes(prog, comp.type!);
  return ["?"];
}

// what migration needs beyond the kiln.snapshot section: column types, scene names, a UI signature
export function describe(prog: Program, c: Compiled): Meta {
  const layout = c.memory!.snapshot;
  let types = prog.components.flatMap(comp => colTypes(prog, comp.name));
  if (types.length !== layout.columns.length || types.includes("?")) types = layout.columns.map(() => ""); // unknown: match by name only
  const strip = (k: string, v: unknown) => k === "line" || k === "col" ? undefined : v instanceof Map ? [...v] : v;
  const ui = layout.ui ? fnv(JSON.stringify([prog.ui, prog.words.filter(w => w.kind === "ui")], strip)) : 0;
  return { layout, types, scenes: prog.scenes.map(s => s.name), ui };
}

export type Build = { compiled: Compiled; meta: Meta };
export type BuildOpts = { dir?: string; maxEntities?: number };

// compile and describe; null + errors on failure
export function build(source: string, opts: BuildOpts = {}): { build?: Build; errors: Compiled["errors"] } {
  const compiled = compile(source, opts);
  if (compiled.errors.length) return { errors: compiled.errors };
  return { build: { compiled, meta: describe(program(source, opts.dir), compiled) }, errors: [] };
}

// move the state of `old` into a new instance of `next`
export async function swap(old: State, oldMeta: Meta, next: Build): Promise<{ sim: Sim; report: Report }> {
  const sim = await load(next.compiled.bytes!);
  const { snapshot: bytes, report } = migrate(snapshot(old), oldMeta, next.meta, snapshot(sim));
  restore(sim, bytes);
  return { sim, report };
}

export type Session = { sim: Sim; source: string; opts: BuildOpts; build: Build };

export async function open(source: string, opts: BuildOpts = {}): Promise<Session> {
  const r = build(source, opts);
  if (!r.build) throw new Error(JSON.stringify(r.errors[0]));
  return { sim: await load(r.build.compiled.bytes!), source, opts, build: r.build };
}

export async function reload(s: Session, source: string): Promise<{ ok: true; report: Report } | { ok: false; errors: Compiled["errors"] }> {
  const r = build(source, s.opts);
  if (!r.build) return { ok: false, errors: r.errors };
  const { sim, report } = await swap(s.sim, s.build.meta, r.build);
  Object.assign(s, { sim, source, build: r.build });
  return { ok: true, report };
}
