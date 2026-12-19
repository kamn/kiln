// Modules: `use "lib/collide.kiln"` (relative to the importing file) and `use std.math` (kiln/std/math.kiln).
//
// Linking is textual inclusion at the program level: each imported module's items are spliced into every
// item list (words, components, devices, ...) at the position of its `use` line, depth first, each module
// once (a diamond import compiles once). Imported names are unqualified. On top of that:
//   - a public name declared in two files is K122 name-clash, with both locations (no shadowing, ever);
//   - a `private` word, record, enum or const is visible only in its own file (K123 private), and an imported
//     module's private names are renamed name~module, so they never clash with another file's names;
//   - an imported word, type, component, device, error, const, layer, handler, resource or event that nothing in the program
//     refers to is left out, so a module costs only what is used and adding an import changes no bytes;
//   - an imported module's tests, props and exports are dropped: run them with `kiln test <module>`;
//   - the entry file's layers come first, so its first layer stays the default; imported layers are used by name.
// Errors in an imported file carry "file" (its path relative to the working directory, else absolute).
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { lex, parse, type Program, type Tok } from "./parse";

export const STD = resolve(import.meta.dir, "../std");
export const isStd = (file: string) => resolve(file).startsWith(STD + "/");
const display = (abs: string) => { const r = relative(process.cwd(), abs); return r.startsWith("..") ? abs : r; };

type KilnError = { error: string; fix: string; [k: string]: unknown };
export class ModuleError { constructor(public e: KilnError) {} }
const err = (code: string, tok: Tok, fix: string, extra: object = {}): ModuleError =>
  new ModuleError({ ...(tok.file ? { file: tok.file } : {}), error: code, word: null, at: { line: tok.line, col: tok.col, token: tok.text }, stack: [], ...extra, fix });
const where = (t: Tok) => ({ file: t.file ?? "(entry file)", line: t.line, col: t.col });

// the lists that are spliced; tests, props, exports and exportWith come from the entry file only
const LISTS = ["components", "devices", "errors", "words", "layers", "inputs", "typedefs", "handlers", "scenes", "externs", "assets", "resources", "events", "data", "effects", "refines"] as const;
// lists whose imported items are dropped when unreferenced, with the names each item declares
const DECLS: Record<string, (x: any) => { tok: Tok; names: string[] }> = {
  data: d => ({ tok: d.tok, names: [d.name] }), refines: d => ({ tok: d.tok, names: [d.name] }), effects: g => ({ tok: g.tok, names: [g.name] }),
  components: c => ({ tok: c.tok, names: [c.name] }), devices: d => ({ tok: d.tok, names: [d.name] }), errors: e => ({ tok: e, names: [e.text] }),
  words: w => ({ tok: w.tok, names: [w.name] }), resources: r => ({ tok: r.tok, names: [r.name] }), events: e => ({ tok: e.tok, names: [e.name] }), layers: l => ({ tok: l.tok, names: [l.name] }), handlers: h => ({ tok: h.tok, names: [h.name] }),
  typedefs: d => ({ tok: d.tok, names: [d.name, ...(d.kind === "enum" ? d.variants.map((v: any) => v.name) : [])] }),
};

function target(tok: Tok, dir: string): string {
  const x = tok.text;
  if (/^".+\.kiln"$/.test(x)) return resolve(dir, x.slice(1, -1));
  if (/^std\.[a-z][a-z0-9-]*$/.test(x)) return join(STD, x.slice(4) + ".kiln");
  throw err("K120 unresolved-import", tok, `use takes a quoted path relative to this file ending in .kiln, or a standard module: use "lib/collide.kiln" or use std.math`);
}
export const stdModules = () => readdirSync(STD).filter(f => f.endsWith(".kiln")).map(f => "std." + f.slice(0, -5)).sort();

// piece names a token can refer to: Rng.unit -> Rng, x:Foo -> Foo, Pos@ -> Pos
function pieces(s: string, out: Set<string>) {
  out.add(s);
  for (const p of s.split(/[.:]/)) { out.add(p); out.add(p.replace(/(?:[@!]|\[\d*\])$/, "")); }
}
function strings(x: unknown, out: Set<string>) {
  if (typeof x === "string") pieces(x, out);
  else if (Array.isArray(x)) for (const v of x) strings(v, out);
  else if (x instanceof Map) for (const [k, v] of x) { strings(k, out); strings(v, out); }
  else if (x && typeof x === "object") for (const v of Object.values(x)) strings(v, out);
}

// every name a file declares, with its token
function declared(p: Program): [string, Tok][] {
  const out: [string, Tok][] = [];
  for (const key of Object.keys(DECLS)) for (const x of (p as any)[key]) for (const n of DECLS[key](x).names) out.push([n, DECLS[key](x).tok]);
  for (const [n, c] of p.consts) out.push([n, c.tok]);
  for (const x of [...p.inputs, ...p.scenes, ...p.externs, ...p.assets] as { name: string; tok: Tok }[]) out.push([x.name, x.tok]);
  return out;
}

// An imported module's private names are renamed name~tag in its own tokens, so they never clash with another file's
// names. A token refers to a name as x, x:T (the type), T.port / T.field (the head), T@ / T! / T[] / T[4].
// A name the module also uses as a local (x:T before the colon, :> x) keeps its spelling: renaming the reads would
// turn them into calls; such a private name still occupies the one namespace (K122 on a clash).
function privateRenamer(text: string, p: Program, tag: string): ((s: string) => string) | undefined {
  const raw = lex(text), names = new Set(declared(p).map(([n]) => n)), ren = new Map<string, string>();
  for (const t of p.privates) if (!raw.some((r, i) => r.text.startsWith(t.text + ":") || (r.text === t.text && raw[i - 1]?.text === ":>"))) ren.set(t.text, `${t.text}~${tag}`);
  if (!ren.size) return undefined;
  return s => {
    if (s.startsWith('"')) return s;
    const c = s.lastIndexOf(":"), pre = s.slice(0, c + 1), rest = s.slice(c + 1);
    if (ren.has(rest)) return pre + ren.get(rest);
    if (names.has(rest)) return s; // another declared name that only looks suffixed (a word foo! next to a private foo)
    const m = /^([^.]+)(\..*)$/.exec(rest) ?? /^(.+?)([@!]|\[\d*\])$/.exec(rest);
    return m && ren.has(m[1]) ? pre + ren.get(m[1]) + m[2] : s;
  };
}

// Resolve the entry program's uses. Throws ModuleError (or ParseError from an imported file).
// files: absolute paths of every imported file, for watchers.
export function link(src: string, main: Program, dir: string, files: string[] = []): Program {
  const done = new Set<string>(), owner = new Map<string, Tok>(), privates = new Map<string, Tok[]>(), privTok = new Set<Tok>(), tags = new Set<string>();
  const toks: Tok[][] = [lex(src)];

  const declare = (p: Program) => { // K122: one name, two files
    for (const [name, tok] of declared(p)) {
      const o = owner.get(name);
      if (o && o.file !== tok.file)
        throw err("K122 name-clash", tok, `${name} is already declared in ${o.file ?? "the entry file"} line ${o.line}; rename one of them (imported public names are unqualified and never shadow; make a helper private to keep it out of the way)`, { name, first: where(o), second: where(tok) });
      if (!o) owner.set(name, tok);
    }
  };
  const remember = (p: Program) => { for (const t of p.privates) privates.set(t.text, [...(privates.get(t.text) ?? []), t]); }; // raw names, for K123
  main.privates.forEach(t => privTok.add(t));
  remember(main);

  const load = (abs: string, from: Tok, stack: string[]): Program | null => {
    const at = stack.indexOf(abs);
    if (at >= 0) throw err("K121 import-cycle", from, `modules may not import each other in a loop; move what both need into a third module that imports neither`, { cycle: [...stack.slice(at), abs].map(display) });
    if (done.has(abs)) return null; // diamond: already linked at its first use
    if (!existsSync(abs)) throw err("K120 unresolved-import", from, from.text.startsWith("std.")
      ? `no standard module ${from.text}; the standard modules are: ${stdModules().join(" ")}`
      : `no file ${display(abs)}; a quoted use path is relative to the file that contains it`);
    done.add(abs);
    files.push(abs);
    const text = readFileSync(abs, "utf8"), name = display(abs);
    toks.push(lex(text, name));
    const p0 = parse(text, name);
    const base = basename(abs, ".kiln").replace(/[^A-Za-z0-9-]/g, "-");
    let tag = base;
    for (let k = 2; tags.has(tag); k++) tag = `${base}${k}`;
    tags.add(tag);
    const ren = privateRenamer(text, p0, tag), p = ren ? parse(text, name, undefined, ren) : p0;
    remember(p0);
    p.privates.forEach(t => privTok.add(t));
    declare(p);
    return expand(p, dirname(abs), [...stack, abs]);
  };

  const expand = (p: Program, d: string, stack: string[]): Program => {
    if (!p.uses.length) return p;
    const subs = p.uses.map(u => ({ at: u.at, m: load(target(u.tok, d), u.tok, stack) }));
    const splice = <T>(own: T[], key: string, get: (m: Program) => T[]) => {
      const out: T[] = [];
      let prev = 0;
      for (const s of subs) { out.push(...own.slice(prev, s.at[key])); if (s.m) out.push(...get(s.m)); prev = s.at[key]; }
      return [...out, ...own.slice(prev)];
    };
    const q: Program = { ...p, ui: { ...p.ui }, consts: new Map([...subs.flatMap(s => s.m ? [...s.m.consts] : []), ...p.consts]) };
    for (const key of LISTS) (q as any)[key] = splice((p as any)[key], key, m => (m as any)[key]);
    q.ui.fonts = splice(p.ui.fonts, "fonts", m => m.ui.fonts);
    q.ui.themes = splice(p.ui.themes, "themes", m => m.ui.themes);
    return q;
  };

  declare(main);
  const prog = expand(main, dir, []);
  if (!files.length) return prog;

  // K123: a private name used in another file: as a word, as the type in x:T, as T.port / r.field's head, or T@ / T!
  for (const ts of toks) ts.forEach((t, i) => {
    if (ts[i - 1]?.text === ":>") return;
    const x = t.text, ps = new Set([x, x.slice(x.lastIndexOf(":") + 1), x.split(".")[0], x.replace(/[@!]$/, "")]);
    for (const p of ps) {
      const d = owner.get(p);
      if (d && !(privTok.has(d) && d.file !== t.file)) continue; // a public name, or this file's own private one
      const ds = privates.get(p) ?? [], o = ds.find(o => o.file !== t.file);
      if (o && !ds.some(o => o.file === t.file))
        throw err("K123 private-name", t, `${p} is private to ${o.file ?? "the entry file"} (line ${o.line}); use a public word of that module, or remove private there`, { name: p, declared: where(o) });
    }
  });

  // drop unreferenced imported items: keep what the entry file (and everything kept) refers to
  const refs = new Set<string>(), pending: { names: string[]; item: unknown }[] = [], kept = new Set<unknown>();
  const keep = (item: unknown) => { kept.add(item); strings(item, refs); };
  for (const key of Object.keys(DECLS)) for (const x of (prog as any)[key]) DECLS[key](x).tok.file ? pending.push({ names: DECLS[key](x).names, item: x }) : keep(x);
  for (const [n, c] of prog.consts) c.tok.file ? pending.push({ names: [n], item: c }) : keep(c);
  for (const key of ["inputs", "scenes", "externs", "assets", "tests", "props", "exports"]) strings((prog as any)[key], refs);
  strings([prog.ui, [...prog.exportWith.values()]], refs);
  for (let changed = true; changed;) {
    changed = false;
    for (const p of pending) if (!kept.has(p.item) && p.names.some(n => refs.has(n))) { keep(p.item); changed = true; }
  }
  for (const key of Object.keys(DECLS)) (prog as any)[key] = (prog as any)[key].filter((x: unknown) => kept.has(x));
  prog.consts = new Map([...prog.consts].filter(([, c]) => kept.has(c)));
  prog.layers = [...prog.layers.filter(l => !l.tok.file), ...prog.layers.filter(l => l.tok.file)]; // the entry file's first layer is the default
  return prog;
}

// parse + link, for tools that need the linked Program next to a successful compile (columns, inputs, scenes)
export function program(src: string, dir = process.cwd()): Program {
  const p = parse(src);
  return p.uses.length ? link(src, p, dir) : p;
}

// every file the program at `file` imports, transitively (absolute paths); [] when it doesn't parse or link
export function imports(file: string): string[] {
  const files: string[] = [];
  try { const src = readFileSync(file, "utf8"), p = parse(src); if (p.uses.length) link(src, p, dirname(resolve(file)), files); } catch {}
  return files;
}
