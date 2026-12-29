// Modules: `use "lib/collide.kiln"` (relative to the importing file) and `use std.math` (kiln/std/math.kiln).
//
// Linking is textual inclusion at the program level: each imported module's items are spliced into every
// item list (words, components, devices, ...) at the position of its `use` line, depth first, each module
// once (a diamond import compiles once). An optional 'as Math' qualifies the imported public names.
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
import { shaderPath } from "./assets";
import { lex, parse, resolveCapacities, shaderPort, type Node, type Program, type Tok } from "./parse";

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
  // Include qualified names and every possible device/field head. A single
  // token can reference both a record and a constant (xs:Lib.Row[Lib.N]).
  for (let p of s.split(/[:\[\]\s]/)) {
    p = p.replace(/^[+!]/, "");
    while (p) {
      out.add(p); out.add(p.replace(/[@!]$/, ""));
      const i = p.lastIndexOf(".");
      if (i < 0) break;
      p = p.slice(0, i);
    }
  }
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

// Resolve the graph before binding names. An unqualified path always wins
// over an alias, then the first shortest path wins. A diamond therefore has
// one set of types and one copy of state however many spellings reach it.
type Unit = { src: string; p: Program; file?: string; tag: string; children: Unit[]; prefix: string };
type Binding = { name: string; tok: Tok; private?: boolean };
const clash = (name: string, a: Tok, b: Tok) => err("K122 name-clash", b,
  `${name} is already declared in ${a.file ?? "the entry file"} line ${a.line}. Use a distinct import alias, rename one of them or make a helper private`,
  { name, first: where(a), second: where(b) });
const hidden = (name: string, use: Tok, decl: Tok) => err("K123 private-name", use,
  `${name} is private to ${decl.file ?? "the entry file"} (line ${decl.line}). Use a public word of that module or remove private there`,
  { name, declared: where(decl) });

function graph(src: string, main: Program, dir: string, files: string[]) {
  const root: Unit = { src, p: main, tag: "", prefix: "", children: [] };
  const units = new Map<string, Unit>(), tags = new Set<string>();
  function scan(u: Unit, dir: string, stack: string[]) {
    for (const { tok } of u.p.uses) {
      const abs = target(tok, dir), at = stack.indexOf(abs);
      if (at >= 0) throw err("K121 import-cycle", tok, "modules may not import each other in a loop. Move shared declarations into a third module", { cycle: [...stack.slice(at), abs].map(display) });
      let child = units.get(abs);
      if (!child) {
        if (!existsSync(abs)) throw err("K120 unresolved-import", tok, tok.text.startsWith("std.")
          ? `no standard module ${tok.text}; the standard modules are: ${stdModules().join(" ")}`
          : `no file ${display(abs)}; a quoted use path is relative to the file that contains it`);
        files.push(abs);
        const src = readFileSync(abs, "utf8"), file = display(abs), p = parse(src, file);
        if (main.shader ? p.shader?.text !== "library" : p.shader)
          throw err("K120 unresolved-import", tok, main.shader ? "a shader can only use a shader library" : "use a shader as an asset, not as a Wasm module");
        const base = basename(abs, ".kiln").replace(/[^A-Za-z0-9-]/g, "-");
        let tag = base;
        for (let k = 2; tags.has(tag); k++) tag = `${base}${k}`;
        tags.add(tag);
        child = { src, p, file, tag, children: [], prefix: "" };
        units.set(abs, child);
        scan(child, dirname(abs), [...stack, abs]);
      }
      u.children.push(child);
    }
  }
  scan(root, dir, []);
  // Assign prefixes breadth first. Nested aliases are local to the importing
  // file. A nested alias in a bare import still needs a distinct namespace.
  const queue = [root], cost = new Map<Unit, number>([[root, 0]]);
  for (const u of queue) u.children.forEach((child, i) => {
    const alias = u.p.uses[i].alias, n = cost.get(u)! + (alias ? 1 : 0);
    if (n >= (cost.get(child) ?? Infinity)) return;
    child.prefix = alias ? (u.prefix || (u.file ? "Module_" + u.tag + "." : "")) + alias.text + "." : u.prefix;
    cost.set(child, n);
    queue.push(child);
  });
  return [root, ...units.values()];
}

// Local bindings, port names, handler state and quoted strings don't belong
// to the module namespace. Mark their original source positions before renaming.
const location = (t: Pick<Tok, "line" | "col">) => t.line + ":" + t.col;
function localTokens(p: Program, tokens: Tok[]) {
  const local = new Set<string>();
  const skip = (t: Tok) => local.add(location(t));
  function scoped(ns: Node[], names: Set<string>) {
    for (const n of ns) {
      if (n.kind === "bind") names.add(n.name);
      else if (n.kind === "quot") scoped(n.body, new Set(names));
      else if (n.kind === "arms") for (const arm of n.arms) scoped(arm.body, new Set(names));
      else if (n.kind === "word" && names.has(n.tok.text.split(".")[0])) skip(n.tok);
    }
  }
  for (const w of p.words) {
    const names = new Set(w.sig.ins.flatMap(a => a.name ? [a.name] : []));
    for (const c of w.contracts ?? []) scoped([c.pred], new Set([...names, ...w.sig.outs.flatMap(a => a.name ? [a.name] : [])]));
    scoped(w.body, names);
  }
  for (const h of p.handlers) {
    for (const s of h.state) skip(s.tok);
    for (const w of h.words) {
      skip(w.tok);
      scoped(w.body, new Set([...h.state.flatMap(s => [s.name, "set-" + s.name]), ...[...h.params, ...w.sig.ins].flatMap(a => a.name ? [a.name] : [])]));
    }
  }
  for (const t of [...p.tests, ...p.props]) {
    skip(t.tok);
    const names = new Set("gens" in t ? t.gens.map(g => g.name) : []);
    scoped(t.input, names); scoped(t.quot, names); scoped(t.expect ?? [], new Set(names));
  }
  for (const x of [...p.refines, ...p.invariants]) scoped("body" in x ? x.body : x.pred, new Set());
  for (const u of p.uses) { skip(u.tok); if (u.alias) skip(u.alias); }
  for (const d of p.devices) for (const port of d.ports) skip(port.tok);
  tokens.forEach((t, i) => {
    if (tokens[i - 1]?.text === ":>" || t.text.startsWith('"') || (t.text === "as" && tokens[i - 2]?.text === "use")) skip(t);
  });
  return local;
}

// Resolve the entry program's uses. Throws ModuleError (or ParseError from an imported file).
// files: absolute paths of every imported file, for watchers.
export function link(src: string, main: Program, dir: string, files: string[] = []): Program {
  const units = graph(src, main, dir, files);
  const owner = new Map<string, Tok>(), privates = new Map<string, Tok>();
  const privateNames = new Map<string, Tok>(), qualified = new Set<string>();
  const own = new Map<Unit, Map<string, Binding>>();
  for (const u of units) {
    const scope = new Map<string, Binding>(), local = new Set(u.p.privates.map(t => t.text));
    own.set(u, scope);
    for (const [n, tok] of declared(u.p)) {
      const priv = local.has(n), port = u.p.shader && shaderPort(n);
      const name = port ? n : priv && u.file ? n + "~" + u.tag : u.prefix + n;
      scope.set(n, { name, tok, private: priv });
      if (priv) { privates.set(n, tok); privateNames.set(name, tok); }
      else if (u.prefix && !port) qualified.add(name);
      if (port) continue;
      const first = owner.get(name);
      if (first && first.file !== tok.file) throw clash(name, first, tok);
      owner.set(name, tok);
    }
  }
  // Bare imports are transitive, exactly as before. Only public declarations
  // cross a file boundary. An alias is visible only in the file declaring it.
  const publicNames = new Map<Unit, Map<string, Binding>>();
  function exported(u: Unit): Map<string, Binding> {
    if (publicNames.has(u)) return publicNames.get(u)!;
    const names = new Map([...own.get(u)!].filter(([, b]) => !b.private));
    u.children.forEach((child, i) => {
      if (u.p.uses[i].alias) return;
      for (const [k, v] of exported(child)) {
        const prev = names.get(k);
        if (prev && prev.tok.file !== v.tok.file && !(main.shader && shaderPort(k))) throw clash(k, prev.tok, v.tok);
        names.set(k, v);
      }
    });
    publicNames.set(u, names);
    return names;
  }
  function bind(u: Unit): Program {
    const p = u.p, names = new Map([...exported(u), ...own.get(u)!]), aliases = new Map<string, Tok>();
    u.children.forEach((child, i) => {
      const a = p.uses[i].alias;
      if (!a) return;
      const prev = aliases.get(a.text) ?? names.get(a.text)?.tok;
      if (prev) throw clash(a.text, prev, a);
      aliases.set(a.text, a);
      for (const [n, b] of [...own.get(child)!, ...exported(child)]) names.set(a.text + "." + n, b);
    });
    const tokens = lex(u.src, u.file), local = localTokens(p, tokens);
    const rewrite = (name: string, t: Tok): string => {
      // Prefer an exact word (v2.lerp, save!) to interpreting a suffix.
      let head = name;
      for (;;) {
        const b = names.get(head);
        if (b) {
          if (b.private && b.tok.file !== u.file) throw hidden(head, t, b.tok);
          return b.name + name.slice(head.length);
        }
        // Internal linker names must not bypass file privacy or make
        // another file's alias visible without an import here.
        const privateName = privateNames.get(head);
        if (privateName && privateName.file !== u.file) throw hidden(head, t, privateName);
        if (qualified.has(head)) throw err("K110 unknown-word", t, `${head} needs a local import alias in this file`);
        const dot = head.lastIndexOf(".");
        if (head.endsWith("@") || head.endsWith("!")) head = head.slice(0, -1);
        else if (dot > 0) head = head.slice(0, dot);
        else break;
      }
      const secret = privates.get(head);
      if (secret && secret.file !== u.file && !owner.has(head)) throw hidden(head, t, secret);
      const alias = aliases.get(head);
      if (alias && name !== head)
        throw err("K110 unknown-word", t, `${head} has no public name ${name.slice(head.length + 1)}. Check the imported module and its spelling`);
      return name;
    };
    const replacements = new Map<string, string>();
    for (const t of tokens) {
      const loc = location(t), x = t.text;
      if (local.has(loc)) continue;
      const colon = x.lastIndexOf(":"), at = colon >= 0 ? colon + 1 : /^[+!]\w/.test(x) ? 1 : 0;
      const body = x.slice(at), bracket = body.indexOf("[");
      const type = bracket > 0 && body.endsWith("]") ? body.slice(0, bracket) : body;
      const suffix = body.slice(type.length).replace(/\[([^\[\]]+)\]/g, (_, n) => `[${rewrite(n, t)}]`);
      const next = x.slice(0, at) + rewrite(type, t) + suffix;
      if (next !== x) replacements.set(loc, next);
    }
    return replacements.size ? parse(u.src, u.file, undefined, (s, line, col) => replacements.get(line + ":" + col) ?? s) : p;
  }
  const done = new Set<Unit>();
  const expand = (u: Unit): Program | null => {
    if (done.has(u)) return null;
    done.add(u);
    const p = bind(u);
    if (!p.uses.length) return p;
    const subs = p.uses.map((use, i) => ({ at: use.at, m: expand(u.children[i]) }));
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

  const prog = expand(units[0])!;

  // Shader interface records name bindings used by the host, even without a record reference.
  if (main.shader) { resolveCapacities(prog); return prog; }

  // drop unreferenced imported items: keep what the entry file (and everything kept) refers to
  const refs = new Set<string>(), pending: { names: string[]; item: unknown }[] = [], kept = new Set<unknown>();
  const keep = (item: unknown) => { kept.add(item); strings(item, refs); };
  for (const key of Object.keys(DECLS)) for (const x of (prog as any)[key]) DECLS[key](x).tok.file ? pending.push({ names: DECLS[key](x).names, item: x }) : keep(x);
  for (const [n, c] of prog.consts) c.tok.file ? pending.push({ names: [n], item: c }) : keep(c);
  for (const key of ["inputs", "scenes", "externs", "assets", "tests", "props", "exports", "invariants"]) strings((prog as any)[key], refs);
  strings([prog.ui, prog.exposed ?? [], [...prog.exportWith.values()]], refs);
  for (let changed = true; changed;) {
    changed = false;
    for (const p of pending) if (!kept.has(p.item) && p.names.some(n => refs.has(n))) { keep(p.item); changed = true; }
  }
  for (const key of Object.keys(DECLS)) (prog as any)[key] = (prog as any)[key].filter((x: unknown) => kept.has(x));
  prog.consts = new Map([...prog.consts].filter(([, c]) => kept.has(c)));
  prog.layers = [...prog.layers.filter(l => !l.tok.file), ...prog.layers.filter(l => l.tok.file)]; // the entry file's first layer is the default
  resolveCapacities(prog);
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
  const scan = (path: string) => {
    const src = readFileSync(path, "utf8"), p = parse(src);
    return p.uses.length ? link(src, p, dirname(resolve(path)), files) : p;
  };
  try {
    const p = scan(file);
    for (const a of p.assets) {
      const target = shaderPath(a, dirname(resolve(file)));
      if (target && !files.includes(target) && existsSync(target)) {
        files.push(target);
        scan(target);
      }
    }
  } catch { /* keep the dependencies reached before the error for hot reload */ }
  return [...new Set(files)];
}
