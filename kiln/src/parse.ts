// Lexer and parser. Tokens are whitespace-separated, so lexing is a regex per line.
import { parseUiItem, type UiDecls } from "./ui";
import { parseScene, type SceneDecl } from "./scene";
import { parseClauses, type Clauses } from "./life";
import { parseProp, type PropDecl } from "./prop";
import { parseAsset, type AssetDecl } from "./assets";
import { parseData, type DataDecl } from "./data";
import { parseResource, type ResourceDecl } from "./resources";
import { litValue } from "./lang";
import { parseEvent, type EventDecl } from "./events";
import { parseEffects, type EffectsDecl } from "./infer";

export type Tok = { text: string; line: number; col: number; file?: string }; // file: set only on tokens of imported modules (src/modules.ts)
export type Node =
  | { kind: "word"; tok: Tok }
  | { kind: "quot"; tok: Tok; body: Node[] }
  | { kind: "bind"; tok: Tok; name: string }
  | { kind: "arms"; tok: Tok; arms: { tok: Tok; body: Node[] }[] }; // { Variant [ ... ] ... } before match
export type Param = { name?: string; type: string; tok: Tok };
export type Sig = { ins: Param[]; outs: Param[]; needs: Tok[]; fails: Tok[]; vars?: { name: string; kind: string; tok: Tok }[] }; // vars: N:num type variables (src/combinators.ts)
export type Contract = { kind: "requires" | "ensures" | "decreases" | "pattern"; tok: Tok; pred: Node; names?: true; refine?: string }; // pred: a word or a quotation (src/contracts.ts); decreases, pattern, names, refine: src/spec.ts
export type Word = { kind: "word" | "system" | "ui" | "pairs"; name: string; tok: Tok; sig: Sig; body: Node[]; life?: Clauses; contracts?: Contract[]; private?: boolean; ghost?: true; lemma?: true }; // life: where/near, pairs split (src/life.ts); private: src/infer.ts; ghost, lemma: src/spec.ts
export type Component = { name: string; tok: Tok; type?: string; fields?: { name: string; type: string }[]; interpolated?: boolean }; // interpolated: src/assets.ts
export type Device = { name: string; tok: Tok; ports: { name: string; tok: Tok; sig: Sig }[] };
export type Layer = { name: string; tok: Tok; entries: { device: Tok; args: Tok[]; handler: Tok }[] };
export type FieldDecl = { name: string; type: string };
export type TypeDecl =
  | { kind: "record"; name: string; tok: Tok; fields: FieldDecl[] }
  | { kind: "enum"; name: string; tok: Tok; variants: { name: string; tok: Tok; fields: FieldDecl[] }[] };
export type Handler = { name: string; tok: Tok; device: Tok; params: Param[]; state: { name: string; tok: Tok; type: string; init: Tok }[]; words: Word[] };
export type Extern = { name: string; tok: Tok; device: Tok; params: Param[] }; // extern handler name for Device (src/extern.ts)
export type Input = { name: string; tok: Tok; actions: { name: string; kind: string; tok: Tok }[] };
export type Test = { name: string; tok: Tok; input: Node[]; quot: Node[]; expect: Node[]; emits?: { device: Tok; toks: Tok[] } }; // emits: src/audio.ts
export type Asset = { name: string; tok: Tok; path: Tok }; // asset name "path": a u32 handle (src/audio.ts)
export type Program = {
  shader?: Tok; // vertex, fragment or library, compiled by shader.ts
  consts: Map<string, { tok: Tok; value: Tok }>;
  components: Component[];
  devices: Device[];
  errors: (Tok & { fields?: FieldDecl[] })[]; // fields: error OutOfAmmo { needed:i32 }, a payload
  words: Word[];
  layers: Layer[];
  inputs: Input[];
  exports: Tok[];
  exposed?: Tok[]; // typed calls for a custom host, separate from the world exports
  exportWith: Map<string, Tok>; // export name with Layer
  tests: Test[];
  typedefs: TypeDecl[]; // records and enums, in source order
  handlers: Handler[];
  ui: UiDecls;
  scenes: SceneDecl[];
  props: PropDecl[];
  externs: Extern[];
  assets: AssetDecl[]; // asset name "path" (src/assets.ts)
  data: DataDecl[]; // data name T[] ... (src/data.ts)
  uses: Use[];       // use "path.kiln" / use std.name, resolved by src/modules.ts
  privates: Tok[];   // name tokens of private words, records, enums and consts (src/modules.ts)
  resources: ResourceDecl[]; // resource Score { points:i32 } (src/resources.ts)
  events: EventDecl[]; // event Name { fields } [cap N] (src/events.ts)
  effects: EffectsDecl[]; // effects Name +A +B ; (src/infer.ts)
  invariants: Invariant[]; // invariant name [ ... -- bool ] (src/explore.ts, src/prove.ts)
  refines: Refine[]; // refine Name Base [ pred ] (src/spec.ts)
};
export type Refine = { name: string; tok: Tok; base: string; baseTok: Tok; pred: Node[] };
export type Invariant = { name: string; tok: Tok; body: Node[] };
// at: how many items of each list were declared before the use, so modules.ts can splice the module in there
export type Use = { tok: Tok; at: Record<string, number>; alias?: Tok };

export class ParseError {
  constructor(public tok: Tok, public message: string, public fix: string) {}
}

// rename: rewrites each token's text (an imported module's private names, src/modules.ts)
export function lex(src: string, file?: string, rename?: (text: string, line: number, col: number) => string): Tok[] {
  const toks: Tok[] = [];
  src.split("\n").forEach((line, i) => {
    for (const m of line.matchAll(/"[^"]*"|\S+/g)) {
      if (m[0].startsWith("#")) break; // comment to end of line
      toks.push({ text: rename ? rename(m[0], i + 1, m.index! + 1) : m[0], line: i + 1, col: m.index! + 1, ...(file ? { file } : {}) });
    }
  });
  return toks;
}

export const shaderPort = (s: string) => ["Inputs", "Outputs", "Uniforms", "Features"].includes(s);
const ITEMS = new Set(["shader", "const", "component", "device", "error", ":", "private", "system", "layer", "input", "export", "expose", "test", "use", "record", "enum", "handler", "ui", "font", "theme", "scene", "pairs", "prop", "extern", "asset", "resource", "event", "data", "effects", "invariant", "lemma", "ghost", "refine"]);

// onItem: called with the first token of each top-level item (src/fmt.ts)
export function parse(src: string, file?: string, onItem?: (t: Tok) => void, rename?: (text: string, line: number, col: number) => string): Program {
  const t = lex(src, file, rename);
  let i = 0;
  const p: Program = { consts: new Map(), components: [], devices: [], errors: [], words: [], layers: [], inputs: [], exports: [], exportWith: new Map(), tests: [], typedefs: [], handlers: [], ui: { fonts: [], themes: [] }, scenes: [], props: [], externs: [], assets: [], resources: [], events: [], data: [], uses: [], privates: [], effects: [], invariants: [], refines: [] };
  const eof = { text: "<eof>", line: (t.at(-1)?.line ?? 0) + 1, col: 1 };
  const peek = () => t[i] ?? eof;
  const next = () => {
    if (i >= t.length) throw new ParseError(eof, "unexpected end of file", "close the open definition with ;");
    return t[i++];
  };
  const expect = (s: string) => {
    const k = next();
    if (k.text !== s) throw new ParseError(k, `expected "${s}", found "${k.text}"`, `insert "${s}"`);
    return k;
  };
  const param = (k: Tok): Param => {
    const c = k.text.indexOf(":");
    return c > 0 ? { name: k.text.slice(0, c), type: k.text.slice(c + 1), tok: k } : { type: k.text, tok: k };
  };
  // a param; q:[ i32 -- i32 ] (a quotation type) spans tokens up to its ], canonically spaced (src/combinators.ts)
  const sigParam = (): Param => {
    const k = next(), p = param(k);
    if (p.type !== "[") return p;
    const ins: string[] = [], outs: string[] = [];
    let side = ins;
    for (let t = next(); t.text !== "]"; t = next()) {
      if (t.text === "--") side = outs;
      else if (/[[\]()]/.test(t.text)) throw new ParseError(t, `a quotation type holds only types, found "${t.text}"`, "write q:[ i32 -- i32 ] (no nested quotation types)");
      else side.push(t.text);
    }
    if (side !== outs) throw new ParseError(k, "a quotation type needs -- between its inputs and outputs", "write q:[ i32 -- i32 ] or q:[ -- ]");
    return { ...p, type: `[ ${[...ins, "--", ...outs].join(" ")} ]` };
  };
  const sig = (): Sig => {
    expect("(");
    const s: Sig = { ins: [], outs: [], needs: [], fails: [] };
    while (peek().text !== "--") s.ins.push(sigParam());
    next();
    while (peek().text !== ")") s.outs.push(sigParam());
    next();
    for (;;) {
      if (/^[+!]\w/.test(peek().text)) {
        const k = next();
        (k.text[0] === "+" ? s.needs : s.fails).push({ ...k, text: k.text.slice(1) });
      } else if (/^[A-Z][\w-]*:\w+$/.test(peek().text)) { // N:num declares a type variable
        const k = next(), [name, kind] = k.text.split(":");
        (s.vars ??= []).push({ name, kind, tok: k });
      } else return s;
    }
  };
  const fields = () => { // { name:type ... }
    const fs: FieldDecl[] = [], seen = new Set<string>();
    expect("{");
    while (peek().text !== "}") {
      const f = param(next());
      if (!f.name || f.name.includes(".") || seen.has(f.name))
        throw new ParseError(f.tok, `invalid or duplicate field "${f.tok.text}"`, "give each field a distinct name without dots, e.g. x:i32");
      seen.add(f.name);
      fs.push({ name: f.name, type: f.type });
    }
    next();
    return fs;
  };
  const nodes = (end: string): Node[] => {
    const out: Node[] = [];
    for (;;) {
      const k = next();
      if (k.text === end) return out;
      if (k.text === "[") out.push({ kind: "quot", tok: k, body: nodes("]") });
      else if (k.text === ":>") out.push({ kind: "bind", tok: k, name: next().text });
      else if (k.text === "{") {
        const arms = [];
        while (peek().text !== "}") { const v = next(); expect("["); arms.push({ tok: v, body: nodes("]") }); }
        next();
        out.push({ kind: "arms", tok: k, arms });
      } else if (["}", "]", ";"].includes(k.text))
        throw new ParseError(k, `unexpected "${k.text}"`, `expected "${end}" first`);
      else out.push({ kind: "word", tok: k });
    }
  };

  while (i < t.length) {
    let k = next();
    onItem?.(k);
    const ghost = k.text === "ghost";
    if (ghost) { k = next(); if (k.text !== ":") throw new ParseError(k, `ghost takes a word; found "${k.text}"`, "write ghost : name ( -- ) ... ; (a pure word only specs, asserts and lemmas may call)"); }
    const priv = k.text === "private";
    if (priv) {
      k = next();
      if (![":", "record", "enum", "const"].includes(k.text)) throw new ParseError(k, `private takes a word, record, enum or const; found "${k.text}"`, "write private : name ( -- ) ... ; or private record Name { ... }");
    }
    if (p.shader && !["use", "const", "record", ":"].includes(k.text))
      throw new ParseError(k, "invalid shader declaration", "a shader contains uses, constants, records and words");
    switch (k.text) {
      case "shader": {
        if (i !== 1) throw new ParseError(k, "misplaced shader declaration", "put the shader stage first");
        const stage = next();
        if (!["vertex", "fragment", "library"].includes(stage.text))
          throw new ParseError(stage, "unknown shader stage", "write shader vertex, shader fragment or shader library");
        p.shader = stage;
        break;
      }
      case "use": {
        const at: Record<string, number> = {};
        for (const [key, v] of Object.entries(p)) if (Array.isArray(v)) at[key] = v.length;
        at.fonts = p.ui.fonts.length; at.themes = p.ui.themes.length;
        const tok = next();
        let alias: Tok | undefined;
        if (peek().text === "as") {
          next();
          alias = next();
          if (!/^[A-Za-z_][\w-]*$/.test(alias.text) || ITEMS.has(alias.text) || alias.text === "as")
            throw new ParseError(alias, "invalid module alias", "write use std.math as Math and call Math.lerp");
        }
        p.uses.push({ tok, at, ...(alias && { alias }) });
        break;
      }
      case "font": case "theme": parseUiItem(k, next, peek, p.ui, (t, msg, fix) => new ParseError(t, msg, fix) as any); break;
      case "scene": p.scenes.push(parseScene(next, peek, (t, msg, fix) => new ParseError(t, msg, fix) as any)); break;
      case "data": p.data.push(parseData(next, peek, (t, msg, fix) => new ParseError(t, msg, fix) as any)); break;
      case "effects": p.effects.push(parseEffects(next, peek, (t, msg, fix) => new ParseError(t, msg, fix) as any)); break;
      case "event": p.events.push(parseEvent(next, peek, fields, (t, msg, fix) => new ParseError(t, msg, fix) as any)); break;
      case "asset": p.assets.push(parseAsset(next, (t, msg, fix) => new ParseError(t, msg, fix) as any)); break;
      case "const": { const n = next(); if (p.shader && p.consts.has(n.text)) throw new ParseError(n, "duplicate constant", "choose a unique shader constant name"); p.consts.set(n.text, { tok: n, value: next() }); break; }
      case "error": { const n = next(); p.errors.push(peek().text === "{" ? { ...n, fields: fields() } : n); break; }
      case "component": {
        const n = next();
        if (peek().text === "{") p.components.push({ name: n.text, tok: n, fields: fields() });
        else p.components.push({ name: n.text, tok: n, type: next().text });
        if (peek().text === "interpolated") { next(); p.components.at(-1)!.interpolated = true; }
        break;
      }
      case "device": {
        const n = next();
        const d: Device = { name: n.text, tok: n, ports: [] };
        expect("{");
        while (peek().text !== "}") { const pn = next(); d.ports.push({ name: pn.text, tok: pn, sig: sig() }); }
        next();
        p.devices.push(d);
        break;
      }
      case "lemma":
      case ":":
      case "ui":
      case "pairs":
      case "system": {
        const n = next(), kind = k.text === ":" || k.text === "lemma" ? "word" : k.text as "system" | "ui" | "pairs", s = sig(), contracts: Contract[] = [];
        const clauses = () => { while (kind !== "ui" && (peek().text === "requires" || peek().text === "ensures" || peek().text === "decreases" || peek().text === "pattern")) {
          const c = next(), q = next();
          if ((c.text === "decreases" || c.text === "pattern") && q.text !== "[") throw new ParseError(q, `${c.text} takes a quotation`, c.text === "pattern" ? `write pattern [ n f ] (a call of a ghost word on the lemma's inputs)` : `write decreases [ n ] (an i32 or int measure of the inputs, >= 0, smaller at every recursive call)`);
          contracts.push({ kind: c.text as Contract["kind"], tok: c, pred: q.text === "[" ? { kind: "quot" as const, tok: q, body: nodes("]") } : { kind: "word" as const, tok: q } });
        } };
        clauses();                                   // contracts may come before or after where/near
        const life = kind === "system" || kind === "pairs" ? parseClauses(kind, s, peek, next, (t, msg, fix) => new ParseError(t, msg, fix) as any, t => p.consts.get(t.text) && { ...t, text: p.consts.get(t.text)!.value.text }) : undefined;
        clauses();
        p.words.push({ kind, name: n.text, tok: n, sig: s, body: nodes(";"), life, ...(contracts.length ? { contracts } : {}), ...(ghost ? { ghost: true as const } : {}), ...(k.text === "lemma" ? { lemma: true as const } : {}) });
        break;
      }
      case "layer": {
        const n = next();
        const l: Layer = { name: n.text, tok: n, entries: [] };
        while (peek().text !== ";") { // Device {literal} handler
          const device = next(), args = [];
          while (/^(-?\d|0x|"|true$|false$)/.test(peek().text)) args.push(next());
          l.entries.push({ device, args, handler: next() });
        }
        next();
        p.layers.push(l);
        break;
      }
      case "input": {
        const n = next();
        const inp: Input = { name: n.text, tok: n, actions: [] };
        expect("{");
        while (peek().text !== "}") {
          const a = next(), [name, kind] = a.text.split(":");
          if (!["held", "pressed", "released", "axis", "point", "i32", "u32", "f32"].includes(kind))
            throw new ParseError(a, `bad input action "${a.text}"`, "write name:held, name:pressed, name:released, name:axis, name:point, or a value the page sets: name:i32, name:u32 or name:f32");
          inp.actions.push({ name, kind, tok: a });
        }
        next();
        p.inputs.push(inp);
        break;
      }
      case "expose": {
        if (i === t.length || ITEMS.has(peek().text)) throw new ParseError(k, "missing exposed word", "write expose followed by one or more word names");
        while (i < t.length && !ITEMS.has(peek().text)) (p.exposed ??= []).push(next());
        break;
      }
      case "export":
        while (i < t.length && !ITEMS.has(peek().text)) {
          const e = next();
          if (e.text === "with" && p.exports.length) p.exportWith.set(p.exports.at(-1)!.text, next());
          else p.exports.push(e);
        }
        break;
      case "record": {
        const n = next();
        p.typedefs.push({ kind: "record", name: n.text, tok: n, fields: fields() });
        break;
      }
      case "enum": { // enum Name { A | B { f:T } }
        const n = next(), variants = [];
        expect("{");
        for (;;) {
          const v = next();
          variants.push({ name: v.text, tok: v, fields: peek().text === "{" ? fields() : [] });
          const sep = next();
          if (sep.text === "}") break;
          if (sep.text !== "|") throw new ParseError(sep, `expected "|" or "}" in enum ${n.text}, found "${sep.text}"`, "separate variants with |, e.g. enum S { Alive | Dead { timer:i32 } }");
        }
        p.typedefs.push({ kind: "enum", name: n.text, tok: n, variants });
        break;
      }
      case "extern": { // extern handler name for Device [ ( params ) ]: no body, no terminator
        expect("handler");
        const n = next();
        expect("for");
        const x: Extern = { name: n.text, tok: n, device: next(), params: [] };
        if (peek().text === "(") { next(); while (peek().text !== ")") x.params.push(param(next())); next(); }
        p.externs.push(x);
        break;
      }
      case "handler": { // handler name for Device ( params ) { state name type init } { : word ... ; } ;
        const n = next();
        expect("for");
        const h: Handler = { name: n.text, tok: n, device: next(), params: [], state: [], words: [] };
        if (peek().text === "(") { next(); while (peek().text !== ")") h.params.push(param(next())); next(); }
        for (let k2 = next(); k2.text !== ";"; k2 = next()) {
          if (k2.text === "state") { const sn = next(); h.state.push({ name: sn.text, tok: sn, type: next().text, init: next() }); }
          else if (k2.text === ":") { const wn = next(); h.words.push({ kind: "word", name: wn.text, tok: wn, sig: sig(), body: nodes(";") }); }
          else throw new ParseError(k2, `unexpected "${k2.text}" in handler ${n.text}`, "a handler holds state lines (state s u32 seed) and : words, and ends with ;");
        }
        p.handlers.push(h);
        break;
      }
      case "test": {
        const n = next();
        expect("{");
        const input = nodes("}");
        expect("[");
        const quot = nodes("]");
        expect("=>");
        expect("{");
        const exp = nodes("}");
        let emits: Test["emits"];
        if (peek().text === "emits") { // emits Audio { play bounce _ _ _ 0.4 1.0 }: raw tokens, checked in src/audio.ts
          next();
          emits = { device: next(), toks: [] };
          expect("{");
          while (peek().text !== "}") emits.toks.push(next());
          next();
        }
        if (peek().text !== ";") throw new ParseError(peek(), `unexpected "${peek().text}" in test`, "tests take no with clause here; end the test with ; (after an optional emits Device { ... })");
        next();
        p.tests.push({ name: n.text, tok: n, input, quot, expect: exp, ...(emits ? { emits } : {}) });
        break;
      }
      case "invariant": { // invariant name [ body ]: a pure ( -- bool ) over the game state (compile.ts: invariant:<name> export)
        const n = next(), q = next();
        if (q.text !== "[") throw new ParseError(q, `expected "[" after invariant ${n.text}`, `write invariant ${n.text} [ Score.points 0 i>= ]`);
        p.invariants.push({ name: n.text, tok: n, body: nodes("]") });
        break;
      }
      case "refine": { // refine Name Base [ pred ]: Base values that satisfy pred ( Base -- bool ) (src/spec.ts)
        const n = next(), b = next(), q = next();
        if (q.text !== "[") throw new ParseError(q, `expected "[" after refine ${n.text} ${b.text}`, `write refine ${n.text} ${b.text} [ 0 i>= ] (the predicate sees the value on its stack)`);
        p.refines.push({ name: n.text, tok: n, base: b.text, baseTok: b, pred: nodes("]") });
        break;
      }
      case "resource":
        if (!rename && peek().text.includes(".")) throw new ParseError(peek(), "dots in resource names are reserved for imports and fields", "choose a resource name without dots");
        p.resources.push(parseResource(next, peek, (t, msg, fix) => new ParseError(t, msg, fix) as any));
        break;
      case "prop": p.props.push(parseProp(next, peek, nodes, (t, msg, fix) => new ParseError(t, msg, fix) as any)); break;
      default:
        throw new ParseError(k, `unknown top-level item "${k.text}"`, `start items with one of: ${[...ITEMS].join(" ")}`);
    }
    if (priv) { // a private enum's variants are private too
      const d = p.typedefs.at(-1)!;
      if (k.text === ":") p.words.at(-1)!.private = true;
      p.privates.push(...(k.text === ":" ? [p.words.at(-1)!.tok] : k.text === "const" ? [[...p.consts.values()].at(-1)!.tok] : [d.tok, ...(d.kind === "enum" ? d.variants.map(v => v.tok) : [])]));
    }
  }
  if (!file && !p.uses.length && !p.shader && /\S\[[^\]\s]*[^\d\]\s]/.test(src)) resolveCapacities(p);
  return p;
}

// Normalize named capacities after linking so types, stack literals, the
// verifier and host metadata all see exactly the same T[N] as a literal.
// Keep the source spelling on declaration tokens for diagnostics and fmt.
export function resolveCapacities(p: Program) {
  const resolve = (s: string, tok: Tok) => s.replace(/\[([^\[\]\s]+)\]/g, (part, name: string) => {
    if (name === "*" || /^\d+$/.test(name)) return part;
    const c = p.consts.get(name), lit = c && litValue(c.value.text);
    if (!lit || (lit.type !== "i32" && lit.type !== "u32") || !Number.isSafeInteger(lit.value) || lit.value < 1)
      throw new ParseError(tok, `invalid array capacity ${name}`, `${name} must name a positive integer constant, e.g. const LANES 4 and i32[LANES]`);
    return `[${lit.value}]`;
  });
  function visit(x: unknown, parent?: Tok) {
    if (!x || typeof x !== "object") return;
    if (Array.isArray(x)) { for (const item of x) visit(item, parent); return; }
    const node = x as { tok?: Tok; type?: string; kind?: string; name?: string };
    const at = node.tok ?? parent;
    if (at && typeof node.type === "string" && node.type.includes("[")) node.type = resolve(node.type, at);
    if (node.kind === "word" && !node.name && node.tok && !node.tok.text.startsWith('"') && node.tok.text.includes("["))
      node.tok.text = resolve(node.tok.text, node.tok);
    for (const item of Object.values(x)) visit(item, at);
  }
  visit(p);
}
