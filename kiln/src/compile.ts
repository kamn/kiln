// Type checker and code generator in one walk: every token is checked against the stack types
// and emitted as wasm in the same step, so the checker and the emitter can never disagree.
import { parse, ParseError, type Device, type Node, type Tok, type Word } from "./parse";
import { Module, op, u, type Func, type Slot } from "./wasm";
import { makeLang, U32_OPS, type Env } from "./lang";
import { entityAccess } from "./entity";
import { memberDot } from "./names";
import { makeUi, type UiHelpers, type UiLayout } from "./ui";
import { makeSnap, type SnapLayout } from "./snap";
import { desugarScenes, sceneRuntime } from "./scene";
import { makeLife } from "./life";
import { makeMath } from "./math";
import { desugarContracts, contractRuntime, contractErrors, type ContractInfo } from "./contracts";
import { compileProps, type PropInfo } from "./prop";
import { makeExtern } from "./extern";
import { makeBuffers } from "./buffers";
import { makeAudio, type AudioLayout, type Expected } from "./audio";
import { makeFx, type FxLayout } from "./fx";
import { makePlatform, type HostLayout } from "./platform";
import { ShaderError } from "./shader-types";
import { compileShader, shaderAsset, type Shader } from "./shader";
import { makeAssets, type AssetInfo, type RecordLayout } from "./assets";
import { makeArrays, bigFix, OPS as ARRAY_OPS, COMBINATORS as ARRAY_COMBS, type RangeSite, type Lazy } from "./arrays";
import { makeData, type DataInfo } from "./data";
import { link, isStd, ModuleError } from "./modules";
import { makeResources } from "./resources";
import { makeEvents, type EventExpect, type EventLayout } from "./events";
import { makeQuery, QUERIES } from "./query";
import { makeCombinators, isQuotType } from "./combinators";
import { makeHierarchy } from "./hierarchy";
import { makeAnim } from "./anim";
import { optimize, type Site } from "./opt";
import { prepare, advance, annotate, effective, inferState, unusedGroups, inheritEligible } from "./infer";
import { makeText } from "./text";
import { desugarSpecs, specWord, SCALARS, MARK_LOOP, MARK_LOOP_END, INT_OPS, INT, intLit, intWords, isInt, specOps } from "./spec";

export const MAX = 262144; // default entities per column, as in the reference module; set with const MAX-ENTITIES or opts.maxEntities

const CODES: Record<string, string> = {
  K004: "not-formatted", K100: "syntax", K101: "stack-mismatch", K102: "missing-need", K103: "unhandled-fail",
  K104: "unused-effect", K105: "deep-shuffle", K108: "non-exhaustive-match", K110: "unknown-word", K111: "escape-hatch", K113: "impure-contract", K226: "ghost-in-code", K114: "bad-data", K124: "bad-asset", K125: "type-constraint",
};
const SHUFFLES = new Set(["rot", "-rot", "over", "pick", "nip", "tuck", "roll", "2dup", "2drop", "2swap", "2over"]);
const F = "f32", I = "i32", B = "bool";
// name: [inputs, output, opcode]. An output equal to the first input's type keeps the caller's type (Pos stays Pos).
const OPS: Record<string, [string[], string, number[]]> = {
  "f+": [[F, F], F, [0x92]], "f-": [[F, F], F, [0x93]], "f*": [[F, F], F, [0x94]], "f/": [[F, F], F, [0x95]],
  fmin: [[F, F], F, [0x96]], fmax: [[F, F], F, [0x97]], fcopysign: [[F, F], F, [0x98]],
  fabs: [[F], F, [0x8b]], fneg: [[F], F, [0x8c]], fsqrt: [[F], F, [0x91]], ffloor: [[F], F, [0x8e]],
  "f=": [[F, F], B, [0x5b]], "f<": [[F, F], B, [0x5d]], "f>": [[F, F], B, [0x5e]], "f<=": [[F, F], B, [0x5f]], "f>=": [[F, F], B, [0x60]],
  "i+": [[I, I], I, [0x6a]], "i-": [[I, I], I, [0x6b]], "i*": [[I, I], I, [0x6c]], "i/": [[I, I], I, [0x6d]], imod: [[I, I], I, [0x6f]],
  "i=": [[I, I], B, [0x46]], "i<": [[I, I], B, [0x48]], "i>": [[I, I], B, [0x4a]], "i<=": [[I, I], B, [0x4c]], "i>=": [[I, I], B, [0x4e]],
  and: [[B, B], B, [0x71]], or: [[B, B], B, [0x72]], not: [[B], B, [0x45]],
  "i>f": [[I], F, [0xb2]], "f>i": [[F], I, [0xfc, 0x00]],
  ...U32_OPS,
};
// signed opcodes: a u32 is also accepted as an i32, so these would misread one from 2^31 up. x: the unsigned way to write it
const SIGNED: Record<string, string> = { ...Object.fromEntries(["<", ">", "<=", ">=", "/"].map(x => ["i" + x, `n${x} (unsigned when both inputs are u32: write 5u, or convert with u32)`])),
  imod: "a  a b n/ b n*  n- (n/ is unsigned when both inputs are u32: write 5u, or convert with u32)", "i>f": "u>f" };
// built-in words looked up before user words (word() below): a word of yours can't take these names (K100 at its definition)
const BUILTIN = new Set([...Object.keys(OPS), "dup", "drop", "swap", "true", "false", "fclamp", "v2.scale", "v3.scale", "fsin", "fcos", "fatan2", "fmod",
  ...["v2", "v3"].flatMap(v => ["add", "sub", "len", "dist"].map(w => `${v}.${w}`)), "despawning?", "empty-world", "follow-parents",
  "entity-ref", "resolve-ref", "ref-alive?", "no-ref"]);
const N = 0, ERR = 1, DL = 2; // globals: entity count, current error code, draw-list cursor

export type KilnError = { error: string; fix: string; [k: string]: unknown };
export type TraceWord = { word: string; ins: string[]; outs: string[]; inSlots: string[][]; outSlots: string[][] }; // src/trace.ts
type At = { tok: Tok; stack: string[] };
type Field = { name: string; type: string; at: number };
export type TypeDef = { slots: Slot[]; fields?: Field[]; under?: string; error?: number; column?: number; array?: { elem: string; cap: number }; table?: { elem: string }; big?: boolean }; // array, table: src/arrays.ts
type WordInfo = { w: Word; fn: number; needs: Set<string>; fails: Set<string>; tyvars?: Map<string, string>; scratch?: Func }; // tyvars: a generic word's binding (src/combinators.ts); scratch: an int word outside proof builds, type-checked into a function the module doesn't get (fn -1, src/spec.ts)
type Stack = { items: string[]; min: number; diverged: boolean; lz?: Map<number, LRec> }; // lz: lazy items by position (below)
type Var = { type: string; locals: number[]; lz?: LRec; dead?: boolean }; // dead: was a view, never read again (matAll)
type Ctx = {
  word: string; fn: Func; scope: Map<string, Var>;
  needs: Map<string, At>; fails: Map<string, At>; depth: number; failLabel: number | null; stack: Stack; at: At; env: Env; tyvars?: Map<string, string>;
  lzs: Set<LRec>; next?: Node; skip?: boolean; spec?: boolean; loopSpec?: { inv?: Node[]; dec?: Node[]; tok: Tok }; pattern?: Node[]; // spec: inside proof code (src/spec.ts); loopSpec: clauses for the next loop // unresolved lazy items and variables; the node after this one, and "skip it" (src/arrays.ts set/push R.set-f)
  frames: { ns: Node[]; i: number }[]; // the node lists being compiled, outermost first, and where each is: what may still run
};
// A lazy value (src/arrays.ts): an array-holding value whose code is not emitted yet. { base, off }: it sits in memory as
// [len, elements...] at address base + off (a resource field, or an element of one); { locals }: its slots are these
// locals (a variable). A lazy stack item records where its code would have gone (code array, offset); materializing it
// splices that code in there, so it reads what an eager push would have read. A variable bound to a memory view is
// lazy too: materializing it splices the loads and local.sets in at the binding. Anything that may write memory first
// materializes every lazy item and variable, so a view is only read while it still equals the value.
type LRec = { lz: Lazy; t: string; code: number[]; at: number; seq: number; st?: Stack; v?: Var; name?: string; pin?: boolean }; // pin: a quotation value captured the variable

class KErr { constructor(public e: KilnError) {} }
const mk = (code: string, word: string | null, at: At, fix: string, extra: object = {}): KilnError =>
  ({ ...(at.tok.file ? { file: at.tok.file } : {}), error: `${code} ${CODES[code]}`, word, at: { line: at.tok.line, col: at.tok.col, token: at.tok.text }, stack: at.stack, ...extra, fix });
const kerr = (code: string, ctx: Ctx, fix: string, extra: object = {}) => new KErr(mk(code, ctx.word, ctx.at, fix, extra));
const same = (a: string[], b: string[]) => a.length === b.length && a.every((t, i) => t === b[i]);

export type Compiled = { shaderFiles?: string[]; shaders?: Record<string, string>; proof?: { markers?: { mark: number; dec: number }; quants: { i: number; hi: number; acc: number; int?: boolean; trig?: boolean }[]; ints?: { fns: number[]; lits: string[] } }; module?: Module; readOnly?: [number, number]; types?: Map<string, TypeDef>; fns?: Record<string, number>; inferred?: Record<string, { needs: string[]; fails: string[] }>; trace?: TraceWord[]; files?: string[]; ranges?: RangeSite[]; data?: DataInfo[]; strings?: string[]; bytes?: Uint8Array; errors: KilnError[]; warnings?: KilnError[]; tests: string[]; emits?: Record<string, Expected[]>; eventEmits?: Record<string, EventExpect>; props?: PropInfo[]; contracts?: ContractInfo[]; assets?: AssetInfo[]; memory?: { audio?: AudioLayout; host?: HostLayout; persist?: string[]; fx?: FxLayout; columns: string[]; draw: number; input: number; pages: number; max: number; ui?: UiLayout; snapshot: SnapLayout; life?: ReturnType<ReturnType<typeof makeLife>["layout"]>; records?: RecordLayout[]; tagged?: boolean; prev?: Record<string, number>; resources?: Record<string, { at: number; type: string }>; events?: EventLayout; bones?: { at: number; rate: number; bones: { id: number; asset: string; joint: string }[] } } };

// opts.dir: where to look for baked fonts first (then the working directory, then the kiln package)
// opts.maxEntities: entities per column; overrides const MAX-ENTITIES in the source (default MAX)
// opts.contracts: check requires/ensures (debug); default on with tests, off otherwise (release). src/contracts.ts
// opts.gridMin: used slots from which each-pair with near runs the grid (default GRID_MIN; Infinity: never). src/grid.ts
// opts.trace: instrument every word for kiln run --trace (src/trace.ts): imports trace.enter/exit/i32/f32
// opts.opt: false skips the wasm optimizer (src/opt.ts: inlining, unchanged stores); default on
type Opts = { tests?: boolean; dir?: string; maxEntities?: number; contracts?: boolean; gridMin?: number; trace?: boolean; opt?: boolean; keep?: boolean; elide?: Set<string>; proof?: boolean; drawCursor?: boolean };
// opts.proof: a proof build for kiln prove (src/spec.ts): contracts on, asserts, loop invariants and markers compiled in
// opts.elide: K204 sites proved in range (kiln build --elide-proved, src/vc.ts elidable) get no check
// opts.keep: also return the finished Module and each word's function index (src/prove.ts reads the code)
// inferred: the needs and fails found for each private word that declares none (src/infer.ts)
// Tools accept either target. Wasm consumers keep the invariant that a successful compile has bytes.
export function compileSource(src: string, opts: Opts = {}): Compiled & { shader?: Shader } {
  if (!/^\s*(?:#[^\n]*\n\s*)*shader(?:\s|$)/.test(src)) return compile(src, opts);
  const files: string[] = [];
  try { return { shader: compileShader(src, opts.dir, files), files, errors: [], tests: [] }; }
  catch (e) { return { files, errors: [shaderIssue(e)], tests: [] }; }
}

function shaderIssue(e: unknown): KilnError {
  if (e instanceof ModuleError) return e.e;
  if (e instanceof ParseError) return mk(e instanceof ShaderError ? e.code : "K100", null, { tok: e.tok, stack: [] }, e.fix, { message: e.message });
  throw e;
}

export function compile(src: string, opts: Opts = {}): Compiled {
  const st = inferState();
  for (let pass = 0; ; pass++) {
    st.seen = new Map();
    const c = compileOnce(src, opts, st), next = advance(st);
    if (next && pass < 64) { st.given = next; continue; }
    annotate(c.errors, st);
    if (!c.errors.length) {
      const files = new Set<string>();
      for (const a of c.assets ?? []) {
        if (a.kind !== "shader" || !a.path.endsWith(".kiln") || c.shaders?.[a.path]) continue;
        const deps: string[] = [];
        try { (c.shaders ??= {})[a.path] = shaderAsset(a.path, opts.dir, deps); }
        catch (e) { c.errors.push(shaderIssue(e)); }
        deps.forEach(f => files.add(f));
      }
      if (files.size) {
        c.shaderFiles = [...files];
        c.files = [...(c.files ?? []), ...files];
      }
    }
    return st.eligible.size || st.bounded.size ? { ...c, inferred: effective(st) } : c;
  }
}

function compileOnce(src: string, opts: Opts, st: ReturnType<typeof inferState>): Compiled {
  let prog;
  const files: string[] = []; // imported files (src/modules.ts)
  try {
    prog = parse(src);
    if (prog.shader) throw new ParseError(prog.shader, "expected a Wasm program", "compile a shader with kiln check or kiln build, or declare it as an asset");
    if (prog.uses.length) prog = link(src, prog, opts.dir ?? process.cwd(), files); } catch (e) {
    if (e instanceof ParseError) return { ...(files.length ? { files } : {}), errors: [mk("K100", null, { tok: e.tok, stack: [] }, e.fix, { message: e.message })], tests: [] };
    if (e instanceof ModuleError) return { ...(files.length ? { files } : {}), errors: [e.e], tests: [] };
    throw e;
  }
  const errors: KilnError[] = [], warnings: KilnError[] = [];
  const guard = (f: () => void) => { try { f(); } catch (e) { if (e instanceof KErr) errors.push(e.e); else throw e; } };
  const m = new Module();
  m.globals = [I, I, I];
  const snap = makeSnap(m); // the snapshot state block (src/snap.ts)
  const report = (code: string, tok: Tok, fix: string) => errors.push(mk(code, null, { tok, stack: [] }, fix));
  // Components and errors are installed after built-in types. They must
  // never replace the representation that checked world access relies on.
  for (const tok of [...prog.components.map(c => c.tok), ...prog.refines.map(r => r.tok), ...prog.errors])
    if (tok.text === "Entity" || tok.text === "EntityRef") report("K100", tok, `${tok.text} is a built-in type. Choose a different name`);
  if (errors.length) return { errors, tests: [] };
  let ext!: ReturnType<typeof makeExtern>; // extern handlers become wasm imports (src/extern.ts); reserved before any function
  try { ext = makeExtern(prog, m, (tok, code, fix) => { throw new KErr(mk(code, null, { tok, stack: [] }, fix)); }); }
  catch (e) { if (e instanceof KErr) return { errors: [e.e], tests: [] }; throw e; }
  // trace build: four imports, added before any defined function (src/trace.ts)
  const T = opts.trace ? (["enter", "exit", "i32", "f32"] as const).map(n => m.funcs.push({ type: m.type([n === "f32" ? F : I], []), nparams: 1, locals: [], code: [], import: ["trace", n] }) - 1) : [];
  const traceWords: TraceWord[] = [];
  desugarSpecs(prog, (tok, fix, code = "K100") => report(code, tok, fix)); // refinements, lemmas, ghost words, nat (src/spec.ts)
  for (const v of prog.invariants) // invariant name [ body ]: a private word with inferred effects, exported below as invariant:<name>
    prog.words.push({ kind: "word", name: `invariant/${v.name}`, tok: v.tok, private: true, body: v.body, sig: { ins: [], outs: [{ type: B, tok: v.tok }], needs: [], fails: [] } });
  prepare(prog, st, e => report(e.code, e.tok, e.fix)); // effects groups; private words' inferred needs and fails (src/infer.ts)
  desugarScenes(prog, report); // scene declarations become an enum, a device and tick/draw words (src/scene.ts)
  for (const w of prog.words) if (w.contracts && ([...w.sig.ins, ...w.sig.outs].some(p => isQuotType(p.type)) || w.sig.vars)) { // src/combinators.ts
    report("K100", w.tok, `contracts on a word with a quotation input or a type variable are not supported; put the contract on a word it calls`);
    delete w.contracts;
  }
  const proof = !!opts.proof, contractsOn = proof || (opts.contracts ?? !!opts.tests);
  const contractTable = desugarContracts(prog, contractsOn, (tok, fix) => report("K100", tok, fix), proof, intWords(prog)), contracts = contractRuntime(m, contractTable, contractsOn, proof);
  const ints = intWords(prog), ops = specOps(m), intLits: string[] = []; // int: spec-only words, marker calls in proof builds (src/spec.ts)
  inheritEligible(prog, st); // a private word with inferred effects and contracts: its /body is inferred too
  const capTok = prog.consts.get("MAX-ENTITIES")?.value, max = opts.maxEntities ?? (capTok ? +capTok.text : MAX);
  if (!Number.isInteger(max) || max < 1 || max > MAX)
    return { errors: [mk("K100", null, { tok: capTok ?? { text: String(max), line: 0, col: 0 }, stack: [] }, `MAX-ENTITIES must be an integer from 1 to ${MAX}, e.g. const MAX-ENTITIES 4096`)], tests: [] };

  // ---- types: scalars, v2/v3, components (named columns), errors ----
  const types = new Map<string, TypeDef>([["i32", { slots: [I] }], ["f32", { slots: [F] }], ["bool", { slots: [I] }], ["World", { slots: [] }], ["int", { slots: ["i64"] }]]);
  types.set("Entity", { slots: [I], under: I }); // available when resolving record and enum fields
  types.set("EntityRef", { slots: [I, I, I] }); // opaque slot and 64-bit generation, constructed only by the world
  let arrays!: ReturnType<typeof makeArrays>; // T[N] arrays and T[] data tables (src/arrays.ts)
  const def = (t: string, tok: Tok) => {
    const d = (/\[\d*\]$/.test(t) ? arrays.ensure(t, tok) : undefined) ?? types.get(t); // ensure: K100 for a resource-only big array
    if (!d) throw new KErr(mk("K110", null, { tok, stack: [] }, `unknown type ${t}; declare it with component/error, or use f32 i32 bool v2 v3`));
    return d;
  };
  const slots = (ts: string[]) => ts.flatMap(t => types.get(t)!.slots);
  const record = (fs: { name: string; type: string }[], tok: Tok) => {
    const d: TypeDef = { slots: [], fields: [] };
    for (const f of fs) { d.fields!.push({ ...f, at: d.slots.length }); d.slots.push(...def(f.type, tok).slots); }
    return d;
  };
  const fieldsOf = (t: string): Field[] | undefined => { const d = types.get(t); return d?.fields ?? (d?.under ? fieldsOf(d.under) : undefined); };
  let comb!: ReturnType<typeof makeCombinators>; // quotation values, call dip keep bi ..., inline words (src/combinators.ts)
  const refined = new Set(prog.refines.map(r => r.name)); // a refinement accepts its base too: kiln prove checks the predicate (src/spec.ts)
  const assignable = (t: string, want: string): boolean => t === want || (!!types.get(t)?.under && assignable(types.get(t)!.under!, want)) || (isQuotType(want) && comb.isQuot(t)) || (refined.has(want) && assignable(t, types.get(want)!.under!));
  const tk = { text: "v3", line: 0, col: 0 };
  types.set("v2", record([{ name: "x", type: F }, { name: "y", type: F }], tk));
  types.set("v3", record([{ name: "x", type: F }, { name: "y", type: F }, { name: "z", type: F }], tk));
  let audio!: ReturnType<typeof makeAudio>; // asset handles, the audio-list handler, emits (src/audio.ts)
  try { audio = makeAudio(prog, m, (code, tok, fix) => new KErr(mk(code, null, { tok, stack: [] }, fix)) as any); }
  catch (e) { if (e instanceof KErr) return { errors: [e.e], tests: [] }; throw e; }
  const fx = makeFx(prog, m, (code, tok, fix) => new KErr(mk(code, null, { tok, stack: [] }, fix)) as any); // the fx-list handler (src/fx.ts)
  const host = makePlatform(prog, m, (code, tok, fix) => new KErr(mk(code, null, { tok, stack: [] }, fix)) as any); // the host handler (src/platform.ts)
  let buffers!: ReturnType<typeof makeBuffers>; // the buffers handler: scratch buffers after everything else (src/buffers.ts)
  try { buffers = makeBuffers(prog, m, (code, tok, fix) => new KErr(mk(code, null, { tok, stack: [] }, fix)) as any); }
  catch (e) { if (e instanceof KErr) return { errors: [e.e], tests: [] }; throw e; }
  types.set("Asset", { slots: [I], under: "u32" });
  arrays = makeArrays(m, types, def, (code, tok, fix) => new KErr(mk(code, null, { tok, stack: [] }, fix)), opts.elide);
  const userNames = new Set(prog.typedefs.flatMap(d => [d.name, ...(d.kind === "enum" ? d.variants.map(v => v.name) : [])]));
  if (!userNames.has("Str")) types.set("Str", { slots: [I], under: "u32" }); // a string handle (src/data.ts)
  for (const r of prog.refines) if (!types.has(r.name) && (SCALARS.has(r.base) || refined.has(r.base))) types.set(r.name, { slots: [...(types.get(r.base)?.slots ?? [I])], under: r.base }); // src/spec.ts
  const lang = makeLang(prog, m, types, { record, def, guard, mk, KErr, errors, snap }); // u32, records, enums

  const mentions = (x: unknown, t: string): boolean => Array.isArray(x) ? x.some(y => mentions(y, t)) : !!x && typeof x === "object" && ((x as Tok).text === t || Object.values(x).some(y => typeof y === "object" && mentions(y, t)));
  const doom = prog.words.some(w => w.life?.alive) || mentions([prog.words, prog.tests, prog.handlers, prog.props], "despawning?"); // pending despawns (src/life.ts)
  const refs = /^(?:(?:[^:]*:)?EntityRef(?:\[|$)|(?:entity-ref|resolve-ref|ref-alive\?|no-ref)$)/;
  const usesRefs = (x: unknown): boolean => !!x && typeof x === "object" &&
    (refs.test((x as Tok).text ?? "") || refs.test((x as { type?: string }).type ?? "") || Object.values(x).some(usesRefs));
  const life = makeLife(prog, m, types, max, (code, tok, fix, word) => new KErr(mk(code, word ?? null, { tok, stack: [] }, fix)), opts.gridMin, doom, usesRefs(prog));
  const math = makeMath(m); // fsin fcos fatan2 fmod, v2.add v2.sub v2.len v2.dist
  const hier = makeHierarchy(m, types, life, math); // follow-parents: Parent links and Local transforms (src/hierarchy.ts)
  let assets!: ReturnType<typeof makeAssets>; // asset handles, interpolated columns, tagged draw records (src/assets.ts)
  try { assets = makeAssets(prog, m, types, max, (code, tok, fix, extra) => new KErr(mk(code, null, { tok, stack: [] }, fix, extra)), opts.dir); }
  catch (e) { if (e instanceof KErr) return { errors: [e.e], tests: [] }; throw e; }
  let data!: ReturnType<typeof makeData>; // data tables and strings (src/data.ts)
  try { data = makeData(prog, m, types, opts.dir, (code, tok, fix, extra) => new KErr(mk(code, null, { tok, stack: [] }, fix, extra)), arrays.ensure); }
  catch (e) { if (e instanceof KErr) return { errors: [e.e], tests: [] }; throw e; }
  const columns: string[] = [], columnTypes: string[] = [];
  for (const c of prog.components) guard(() => {
    const d: TypeDef = c.fields ? record(c.fields, c.tok) : { slots: def(c.type!, c.tok).slots, under: c.type };
    d.column = columns.length;
    columns.push(...lang.columnNames(c.name, d));
    types.set(c.name, d);
    columnTypes.push(...lang.slotTypes(c.name));
    const bad = arrays.unstorable(c.name);
    if (bad) throw new KErr(mk("K101", null, { tok: c.tok, stack: [] }, `component ${c.name} holds a ${bad}, which points into this build's data and can't be state; store a row index (i32) and look the row up with at`));
  });
  const anim = makeAnim(prog, m, types, opts.dir); // clips, joints and bone-pos of glTF assets (src/anim.ts)
  prog.errors.forEach((e, k) => guard(() => types.set(e.text, e.fields ? { ...record(e.fields, e), error: k + 1 } : { slots: [], error: k + 1 }))); // a payload's fields: read as Err.field in a catch handler
  // raised by T@ / T! (src/entity.ts). It carries the entity id only in programs that read NoEntity.id, so others keep their exact code
  if (!types.has("NoEntity")) types.set("NoEntity", mentions([prog.words, prog.tests, prog.handlers], "NoEntity.id") ? { ...record([{ name: "id", type: "Entity" }], { text: "NoEntity", line: 0, col: 0 }), error: prog.errors.length + 1 } : { slots: [], error: prog.errors.length + 1 });
  if (!types.has("PoolFull") && !userNames.has("PoolFull")) types.set("PoolFull", { slots: [], error: prog.errors.length + 4 }); // a world spawn port that declares !PoolFull
  const payloadG = new Map<string, number[]>(); // one global per payload slot, per error
  const payload = (e: string) => { if (!payloadG.has(e)) payloadG.set(e, types.get(e)!.slots.map(s => m.globals.push(s) - 1)); return payloadG.get(e)!; };
  for (const [k, e] of ["Full", "Empty"].entries()) if (!types.has(e) && !userNames.has(e)) types.set(e, { slots: [], error: prog.errors.length + 2 + k }); // push / pop (src/arrays.ts)
  let events!: ReturnType<typeof makeEvents>; // event types and their built-in devices (src/events.ts)
  try { events = makeEvents(prog, m, types, record, (code, tok, fix) => new KErr(mk(code, null, { tok, stack: [] }, fix)) as any); }
  catch (e) { if (e instanceof KErr) return { errors: [...errors, e.e], tests: [] }; throw e; }
  const query = makeQuery(types, life.scan); // count sum min max any all first nearest (src/query.ts)
  comb = makeCombinators(m, types, (code, tok, fix, word) => new KErr(mk(code, word ?? null, { tok, stack: [] }, fix)));
  let DRAW = columns.length * max * 4;
  guard(() => { DRAW = assets.placePrev(DRAW); }); // previous-tick columns of interpolated components
  guard(() => { DRAW = life.place(DRAW, columns.length); }); // lifecycle region (none without a world handler)

  // ---- devices and the host layer ----
  const devices = new Map(prog.devices.map(d => [d.name, d]));
  const portDot = (s: string) => memberDot(s, n => devices.has(n) || !!types.get(n)?.error);
  let res!: ReturnType<typeof makeResources>; // resource Score { ... }: state-block globals behind +Score (src/resources.ts)
  try { res = makeResources(prog.resources, types, devices, snap, (code, tok, fix) => new KErr(mk(code, null, { tok, stack: [] }, fix)),
    { ensure: (t, tok) => arrays.ensure(t, tok, true), names: (p, t) => lang.columnNames(p, types.get(t)!), slotTypes: lang.slotTypes,
      payloadFields: t => lang.enumOf(t)?.variants.flatMap(v => v.fields.map(f => f.type)) ?? [], words: new Set([...prog.words.map(w => w.name), ...prog.consts.keys()]) }); }
  catch (e) { if (e instanceof KErr) return { errors: [e.e], tests: [] }; throw e; }
  if (!devices.has("World")) devices.set("World", { name: "World", tok: { text: "World", line: 0, col: 0 }, ports: [] }); // +World: T@ / T! reach other entities
  const portCode = new Map<string, number[]>();
  for (const [k, c] of events.ports()) portCode.set(k, c);
  const argPorts: { device: string; g: number; slot: Slot }[] = [];
  let recordBytes = 0;
  const drawWriters: { code: number[]; bytes: number }[] = [];
  // a Text port input (a host announce command): the type exists before src/text.ts registers it
  if (!userNames.has("Text") && !types.has("Text") && prog.devices.some(d => d.ports.some(p => p.sig.ins.some(x => x.type === "Text")))) types.set("Text", { slots: [I, I] });
  for (const { device, handler } of prog.layers.flatMap(l => l.entries)) guard(() => {
    const d = devices.get(device.text);
    if (!d) throw new KErr(mk("K110", null, { tok: device, stack: [] }, `unknown device ${device.text}; declare it with device ${device.text} { ... }`));
    if (lang.isKiln(handler.text)) return; // Kiln-written handler: lang.ts
    for (const p of d.ports) {
      if (portCode.has(`${d.name}.${p.name}`)) continue; // built-in code is shared by every layer that uses it
      const ins = slots(p.sig.ins.map(x => def(x.type, x.tok) && x.type)), outs = slots(p.sig.outs.map(x => def(x.type, x.tok) && x.type));
      const key = `${d.name}.${p.name}`;
      const arg = () => {
        const g = m.globals.push(outs[0]) - 1;
        portCode.set(key, op.gget(g));
        argPorts.push({ device: d.name, g, slot: outs[0] });
      };
      if (ext.has(handler.text)) portCode.set(key, ext.port(d.name, p.name, ins, outs));
      else if (handler.text === "arg") {
        if (ins.length || outs.length !== 1) throw new KErr(mk("K100", null, { tok: p.tok, stack: [] }, `the arg handler needs ports shaped ( -- f32 ) or ( -- i32 ); ${key} is not`));
        arg();
      } else if (host.is(handler.text)) {
        const ts = p.sig.ins.map(x => x.type);
        if (host.check(d.name, p.name, ts, ins, outs, p.tok) === "fact") arg();
        else {
          const r = assets.drawPort(d.name, p.name, ts, host.cursor, (l, comp) => life.valid(l, comp));
          portCode.set(key, op.call(m.funcs.push({ type: m.type(ins, []), nparams: ins.length, locals: r.locals, code: host.command(r.code, r.bytes) }) - 1));
        }
      } else if (handler.text === "draw-list") {
        if (outs.length) throw new KErr(mk("K100", null, { tok: p.tok, stack: [] }, `draw-list ports return nothing; remove the outputs of ${key}`));
        const r = assets.drawPort(d.name, p.name, p.sig.ins.map(x => x.type), DL, (l, comp) => life.valid(l, comp));
        drawWriters.push(r);
        portCode.set(key, op.call(m.funcs.push({ type: m.type(ins, []), nparams: ins.length, locals: r.locals, code: r.code }) - 1));
        recordBytes = Math.max(recordBytes, r.bytes);
      } else if (handler.text === "world") portCode.set(key, life.port(key, ins, p.sig.fails.some(e => e.text === "PoolFull")));
      else if (buffers.is(handler.text)) portCode.set(key, buffers.port(d.name, p.name, ins, outs, p.tok));
      else if (audio.isAudio(handler.text)) portCode.set(key, audio.port(d.name, p.name, ins, p.tok));
      else if (fx.is(handler.text)) portCode.set(key, fx.port(d.name, p.name, ins, p.tok));
      else throw new KErr(mk("K110", null, { tok: handler, stack: [] }, `unknown handler ${handler.text}; write one with handler ${handler.text} for ${d.name} ... ; or declare extern handler ${handler.text} for ${d.name}, or use a built-in: arg (port value is an export parameter), draw-list (port writes a record to the draw list), audio-list (play/voice/music records), fx-list (particle bursts), host (page facts and commands, src/platform.ts) and buffers (scratch buffers, src/buffers.ts)`));
    }
  });

  // ---- input: one record per tick after the draw list; its ports read memory, no handler needed ----
  // u32 held bits, u32 edge bits (pressed/released), then one f32 per axis, two per point and 4 bytes per value
  // (i32/u32/f32: numbers the page sets, never clamped), in declaration order
  // A single entity can emit a background and many primitives. Small games
  // need room for more than one command per entity, including kiln new.
  const INPUT = DRAW + (recordBytes ? Math.max(16384, recordBytes * max) : 0);
  // Stop before the first store into the input record. Preserve an overflow
  // cursor so hosts can diagnose the frame instead of reading partial data.
  for (const { code, bytes } of drawWriters) {
    code.unshift(...op.gget(DL), ...op.i32(INPUT - bytes), 0x4b, 0x04, 0x40,
      ...op.i32(INPUT + 4), ...op.gset(DL), 0x0f, 0x0b);
  }
  let inputBytes = 0;
  for (const inp of prog.inputs) {
    const d: Device = { name: inp.name, tok: inp.tok, ports: [] };
    let held = 0, edge = 0, off = INPUT + inputBytes + 8;
    for (const a of inp.actions) {
      const bit = (word: number, b: number) => [...op.i32(0), ...op.load(I, word), ...op.i32(b), 0x76, ...op.i32(1), 0x71]; // (w >> b) & 1
      // the record comes from outside (host, replay file, agent), so ports never pass NaN on:
      // x == x ? x : 0. Valid values come through bit-identical.
      const f = (at: number) => [...op.i32(0), ...op.load(F, at)];
      const finite = (at: number) => [...f(at), ...op.f32(0), ...f(at), ...f(at), 0x5b, 0x1b];  // select(x, 0, x == x)
      const axis = (at: number) => [...finite(at), ...op.f32(-1), 0x97, ...op.f32(1), 0x96];     // then clamp to -1..1
      const [name, type, code] =
        a.kind === "held" ? [`${a.name}?`, B, bit(INPUT + inputBytes, held++)]
        : a.kind === "axis" ? [a.name, F, axis((off += 4) - 4)]
        : a.kind === "point" ? [a.name, "v2", [...finite(off), ...finite((off += 8) - 4)]]
        : a.kind === "f32" ? [a.name, F, finite((off += 4) - 4)]
        : a.kind === "i32" || a.kind === "u32" ? [a.name, a.kind, [...op.i32(0), ...op.load(I, (off += 4) - 4)]]
        : [`${a.name}-${a.kind}?`, B, bit(INPUT + inputBytes + 4, edge++)];
      d.ports.push({ name, tok: a.tok, sig: { ins: [], outs: [{ type, tok: a.tok }], needs: [], fails: [] } });
      portCode.set(`${inp.name}.${name}`, code);
    }
    inputBytes = off - INPUT;
    devices.set(inp.name, d);
  }
  const ui = makeUi({ prog, m, types, devices, portCode, input: INPUT, end: INPUT + inputBytes, dir: opts.dir,
    report });
  const scenes = sceneRuntime(prog, m, snap, portCode);
  const text = makeText(prog, m, types, !!ui.layout, userNames.has("Text")); // runtime text: literals, concat, fmt-int ... (src/text.ts)

  // an exported system gets a ( World -- World ) wrapper that runs [ sys ] each
  for (const e of prog.exports) {
    const sw = prog.words.find(w => w.name === e.text && w.kind === "system");
    if (sw) prog.words.push({ kind: "word", name: `${e.text}/world`, tok: e, body: [{ kind: "quot", tok: e, body: [{ kind: "word", tok: e }] }, { kind: "word", tok: { ...e, text: "each" } }],
      sig: { ins: [{ type: "World", tok: e }], outs: [{ type: "World", tok: e }], needs: sw.sig.needs, fails: sw.sig.fails } });
  }

  lang.handlers(devices); // Kiln handler instances: state globals and one word per port, per layer

  // ---- words: declare every signature first, then check and emit bodies ----
  const words = new Map<string, WordInfo>(), decls = new Map(prog.words.map(w => [w.name, w])); // decls: inline words too
  for (const w of prog.words) guard(() => {
    if (words.has(w.name)) throw new KErr(mk("K100", w.name, { tok: w.tok, stack: [] }, `${w.name} is defined twice; rename one`));
    // a built-in that is looked up before user words would silently win at every call: reported at the definition,
    // and the word is still declared so its callers get no second error. Banned shuffle names (pick, over, roll ...) are free.
    if (comb.has(w.name) || BUILTIN.has(w.name))
      errors.push(mk("K100", w.name, { tok: w.tok, stack: [] }, `${w.name} is a built-in word, so a word of yours can't use that name; rename it (e.g. my-${w.name})`));
    if (comb.isTemplate(w)) return comb.declare(w); // an inline word: no function of its own
    const ps = [...w.sig.ins, ...w.sig.outs];
    for (const p of ps) {
      def(p.type, p.tok);
      if ((w.kind === "system" || w.kind === "pairs") && types.get(p.type)!.column === undefined && !(p.type === "Entity" && w.sig.ins.includes(p))
        && !(w.kind === "system" && w.sig.outs.length === 1 && w.sig.outs.includes(p) && types.get(p.type)!.slots.length === 1)) // a query system: src/query.ts
        throw new KErr(mk("K101", w.name, { tok: p.tok, stack: [] }, `system inputs and outputs must be components (or e:Entity as an input); ${p.type} is not`));
    }
    life.decl(w);
    for (const n of w.sig.needs) if (!devices.has(n.text)) throw new KErr(mk("K110", w.name, { tok: n, stack: [] }, `unknown device ${n.text}`));
    for (const e of w.sig.fails) if (!types.get(e.text)?.error) throw new KErr(mk("K110", w.name, { tok: e, stack: [] }, `unknown error ${e.text}; declare it with error ${e.text}`));
    const ins = slots(w.sig.ins.map(p => p.type)), outs = slots(w.sig.outs.map(p => p.type));
    const spec = !!w.ghost || (specWord(w.name) && !w.name.startsWith("invariant/")), int = ps.find(p => isInt(prog, p.type));
    if (int && !spec) throw new KErr(mk("K226", w.name, { tok: int.tok, stack: [] }, `int is for specifications only (it never runs): make ${w.name} a ghost word (ghost : ${w.name} ...) or a lemma, or use i32 and say what it means with i32>int in a contract`));
    const erased = !proof && spec && ints.has(w.name), f: Func = { type: erased ? -1 : m.type(ins, outs), nparams: ins.length, locals: [...ins], code: [] }; // erased: not even its type
    words.set(w.name, { w, fn: erased ? -1 : m.funcs.push(f) - 1, needs: new Set(w.sig.needs.map(t => t.text)), fails: new Set(w.sig.fails.map(t => t.text)), ...(erased ? { scratch: f } : {}) });
  });

  const newCtx = (word: string, fn: Func, failLabel: number | null, tok: Tok): Ctx =>
    ({ word, fn, scope: new Map(), needs: new Map(), fails: new Map(), depth: failLabel ?? 0, failLabel, stack: { items: [], min: 0, diverged: false }, at: { tok, stack: [] }, env: lang.defaultEnv, lzs: new Set(), frames: [] });
  const emit = (ctx: Ctx, ...bs: number[][]) => { for (const b of bs) ctx.fn.code.push(...b); };
  const local = (ctx: Ctx, s: Slot) => ctx.fn.locals.push(s) - 1;
  const get = (ls: number[]) => ls.flatMap(op.get);
  const spill = (ctx: Ctx, t: string) => { // pops one value into fresh locals
    const ls = types.get(t)!.slots.map(s => local(ctx, s));
    emit(ctx, ...[...ls].reverse().map(op.set));
    return ls;
  };
  const effect = (ctx: Ctx, map: Map<string, At>, name: string) => { if (!map.has(name)) map.set(name, ctx.at); };
  const failCheck = (ctx: Ctx, extraDepth: number) => { if (ctx.failLabel !== null) emit(ctx, op.gget(ERR), [0x0d, ...u(ctx.depth + extraDepth - ctx.failLabel)]); };

  // ---- lazy values (see LRec) ----
  let lzSeq = 0;
  const holdsArray = (t: string): boolean => { const d = types.get(t); return !!d && (!!d.array || !!d.fields?.some(f => holdsArray(f.type)) || (!!d.under && holdsArray(d.under))); };
  const lzCode = (t: string, lz: Lazy) => "locals" in lz ? get(lz.locals) : types.get(t)!.slots.flatMap((s, j) => [...lz.base, ...op.load(s, lz.off + 4 * j)]);
  const pushLazy = (ctx: Ctx, t: string, lz: Lazy) => {
    const r: LRec = { lz, t, code: ctx.fn.code, at: ctx.fn.code.length, seq: ++lzSeq, st: ctx.stack };
    (ctx.stack.lz ??= new Map()).set(ctx.stack.items.length, r);
    ctx.lzs.add(r);
    ctx.stack.items.push(t);
  };
  const splice = (ctx: Ctx, r: LRec, code: number[]) => {
    r.code.splice(r.at, 0, ...code);
    for (const o of ctx.lzs) if (o !== r && o.code === r.code && (o.at > r.at || (o.at === r.at && o.seq > r.seq))) o.at += code.length;
  };
  const copyable = (ctx: Ctx, t: string) => { if (types.get(t)!.big) throw kerr("K100", ctx, bigFix(t), { found: t }); };
  const mat = (ctx: Ctx, r: LRec) => { // emit a taken lazy item's code where it was pushed
    copyable(ctx, r.t);
    ctx.lzs.delete(r);
    splice(ctx, r, lzCode(r.t, r.lz));
  };
  const settle = (ctx: Ctx) => { // materialize the lazy items on the stack
    const st = ctx.stack;
    if (!st.lz?.size) return;
    for (const r of st.lz.values()) mat(ctx, r);
    st.lz.clear();
  };
  // the names the rest of the code being compiled can read: every frame from its current node on, quotations included
  const names = (ctx: Ctx) => {
    const out = new Set<string>();
    const walk = (n: Node) => n.kind === "word" ? out.add(n.tok.text.split(".")[0]) : n.kind === "quot" ? n.body.forEach(walk) : n.kind === "arms" ? n.arms.forEach(a => a.body.forEach(walk)) : 0;
    for (const f of ctx.frames) f.ns.slice(f.i).forEach(walk);
    return out;
  };
  const matAll = (ctx: Ctx) => { // ... and every lazy variable still read later: before anything that may write memory
    settle(ctx);
    const later = ctx.lzs.size ? names(ctx) : new Set<string>();
    for (const r of [...ctx.lzs]) {
      if (!r.v) { r.st?.lz?.forEach((o, p) => { if (o === r) r.st!.lz!.delete(p); }); mat(ctx, r); continue; }
      if (!r.pin && !later.has(r.name!)) { ctx.lzs.delete(r); r.v.dead = true; continue; } // nothing reads it again: no copy
      copyable(ctx, r.t);
      const ls = types.get(r.t)!.slots.map(s => local(ctx, s));
      ctx.lzs.delete(r);
      splice(ctx, r, [...lzCode(r.t, r.lz), ...[...ls].reverse().flatMap(op.set)]);
      r.v.locals = ls;
      delete r.v.lz;
    }
  };
  // pop like take, but hand back the lazy items (not materialized) next to the types
  const takeL = (ctx: Ctx, wants: string[]): [string[], (LRec | undefined)[]] => {
    const st = ctx.stack, got = rawTake(ctx, wants);
    const rs = got.map((_, k) => { const p = st.items.length + k, r = st.lz?.get(p); if (r) { st.lz!.delete(p); ctx.lzs.delete(r); } return r; });
    return [got, rs];
  };
  const take = (ctx: Ctx, wants: string[]) => {
    const [got, rs] = takeL(ctx, wants);
    for (const r of rs) if (r) mat(ctx, r);
    return got;
  };
  const rawTake = (ctx: Ctx, wants: string[]) => {
    const st = ctx.stack, n = wants.length;
    if (!n) return [];
    const got = st.items.slice(Math.max(0, st.items.length - n));
    if (got.length < n || got.some((t, k) => wants[k] !== "*" && !assignable(t, wants[k]))) {
      const tok = ctx.at.tok.text;
      throw kerr("K101", ctx, got.length < n
        ? `${tok} takes ( ${wants.join(" ")} ) but the stack holds only ( ${got.join(" ")} ); push the missing input(s) first`
        : `${tok} takes ( ${wants.join(" ")} ) but the top of the stack is ( ${got.join(" ")} ); push the right types in that order, or convert with i>f / f>i${comb.hint(got)}`,
        { expected: wants, found: got });
    }
    st.items.length -= n;
    st.min = Math.min(st.min, st.items.length);
    return got;
  };
  // a refinement type is its base on the stack: kiln prove checks the predicate where a refined input, output, field or resource is (src/spec.ts)
  const unrefine = (t: string): string => refined.has(t) ? unrefine(types.get(t)!.under!) : t;
  const push = (ctx: Ctx, ...ts: string[]) => ctx.stack.items.push(...(refined.size ? ts.map(unrefine) : ts));

  const literal = (ctx: Ctx, x: string) => {
    let r;
    if (/^-?\d+$/.test(x)) { emit(ctx, op.i32(parseInt(x))); push(ctx, I); }
    else if (/^-?\d+\.\d+$/.test(x)) { emit(ctx, op.f32(+x)); push(ctx, F); }
    else if ((r = /^(-?\d+(?:\.\d+)?)\/(-?\d+(?:\.\d+)?)$/.exec(x))) { emit(ctx, op.f32(+r[1] / +r[2])); push(ctx, F); }
    else if ((r = /^(\d+)u$|^0x([0-9a-fA-F]+)u?$/.exec(x))) { emit(ctx, op.i32((r[1] ? +r[1] : parseInt(r[2], 16)) | 0)); push(ctx, "u32"); }
    else if (x === "true" || x === "false") { emit(ctx, op.i32(x === "true" ? 1 : 0)); push(ctx, B); }
    else return false;
    return true;
  };

  const field = (ctx: Ctx, t: string, name: string) => {
    const f = fieldsOf(t)?.find(f => f.name === name);
    if (!f && arrays.info(t)) throw kerr("K101", ctx, `${t} is an array or table: it has no fields; use len, cap and at (arr 0 at)`, { found: t });
    if (!f) throw kerr("K101", ctx, `${t} has no field ${name}; its fields are: ${(fieldsOf(t) ?? []).map(f => f.name).join(" ") || "(none)"}`, { found: t });
    return f;
  };
  const fieldRead = (ctx: Ctx, name: string) => {
    const [[t], [r]] = takeL(ctx, ["*"]);
    const f = field(ctx, t, name), n = types.get(f.type)!.slots.length;
    if (r && "locals" in r.lz) { // a field of a variable: its locals, nothing copied
      const ls = r.lz.locals.slice(f.at, f.at + n);
      if (holdsArray(f.type)) pushLazy(ctx, f.type, { locals: ls }); else { emit(ctx, get(ls)); push(ctx, f.type); }
      return;
    }
    if (r && "base" in r.lz) { // a field of a record in memory: load just it
      const lz = { base: r.lz.base, off: r.lz.off + 4 * f.at };
      if (holdsArray(f.type)) pushLazy(ctx, f.type, lz); else { emit(ctx, lzCode(f.type, lz)); push(ctx, f.type); }
      return;
    }
    const ls = spill(ctx, t);
    emit(ctx, get(ls.slice(f.at, f.at + n)));
    push(ctx, f.type);
  };
  const fieldWrite = (ctx: Ctx, name: string) => {
    const [t, v] = take(ctx, ["*", "*"]);
    const f = field(ctx, t, name);
    if (!assignable(v, f.type)) throw kerr("K101", ctx, `>>${name} takes ( ${t} ${f.type} ) but found ( ${t} ${v} )`, { expected: [t, f.type], found: [t, v] });
    const lv = spill(ctx, v), lt = spill(ctx, t);
    lt.splice(f.at, lv.length, ...lv);
    emit(ctx, get(lt));
    push(ctx, t);
  };

  const inSpec = (ctx: Ctx) => !!ctx.spec || specWord(ctx.word) || /^(test|prop) /.test(ctx.word) || !!decls.get(ctx.word.replace(/\/body$/, ""))?.ghost;
  // where int may be used: proof code, contract clauses, ghost words and lemmas; not tests, props or world invariants (they run)
  const intOk = (ctx: Ctx) => !!ctx.spec || (specWord(ctx.word) && !ctx.word.startsWith("invariant/")) || !!decls.get(ctx.word.replace(/\/body$/, ""))?.ghost;
  const intErr = (ctx: Ctx, x: string) => kerr("K226", ctx, `${x} is int, for specifications only (it never runs): use it in contracts, [ ... ] assert, ghost words and lemmas; code that runs computes with i32 (i+), and a spec says what that means with i32>int`);
  const slotOf = (t: string): Slot => types.get(t)!.slots[0];
  // int words (src/spec.ts): marker calls in a proof build; other builds only type-check them (the code is never kept)
  const intWord = (ctx: Ctx, x: string): boolean => {
    const io = INT_OPS[x];
    if (!io && !intLit(x)) return false;
    if (!intOk(ctx)) throw intErr(ctx, x);
    if (!io) { emit(ctx, proof ? [...op.i32(intLits.push(x.slice(0, -1)) - 1), ...ops.code([I], ["i64"], INT.lit)] : [0x00]); push(ctx, "int"); return true; }
    take(ctx, io[0]);
    if (!proof) emit(ctx, [0x00]);
    else if (io[2] === INT.toI32 || io[2] === INT.div || io[2] === INT.mod) { // obligations: in i32 range; a divisor that is not 0
      const l = local(ctx, "i64"), what = io[2] === INT.toI32 ? "int>i32: the value is in i32 range" : `${x}: the divisor is not 0`;
      emit(ctx, op.set(l), op.get(l), ops.code(["i64"], [I], io[2] === INT.toI32 ? INT.inI32 : INT.nonzero),
        contracts.add({ word: ctx.word.replace(/\/body$/, ""), clause: "assert", pred: what, line: ctx.at.tok.line }).code, op.get(l), ops.code(io[0].map(slotOf), [slotOf(io[1])], io[2]));
    } else emit(ctx, ops.code(io[0].map(slotOf), [slotOf(io[1])], io[2]));
    push(ctx, io[1]);
    return true;
  };
  const call = (ctx: Ctx, wi: WordInfo) => {
    if (ints.has(wi.w.name) && !specWord(wi.w.name) && !intOk(ctx)) throw intErr(ctx, wi.w.name); // a contract wrapper calls its clauses
    if (wi.w.ghost && !inSpec(ctx) && !wi.w.name.endsWith("/body"))
      throw kerr("K226", ctx, `${wi.w.name} is ${wi.w.lemma ? "a lemma" : "a ghost word"}: only proof code may use it (requires/ensures, invariants, [ ... ] assert, [ ... ] ghost, lemmas, other ghost words); wrap the call: [ ${wi.w.lemma ? "... " : ""}${wi.w.name} ] ${wi.w.lemma ? "ghost" : "assert"}`);
    take(ctx, wi.w.sig.ins.map(p => p.type));
    emit(ctx, op.call(lang.fn(ctx.env, wi)));
    push(ctx, ...wi.w.sig.outs.map(p => p.type));
    for (const n of wi.needs) effect(ctx, ctx.needs, n);
    for (const e of wi.fails) effect(ctx, ctx.fails, e);
    if (wi.fails.size) failCheck(ctx, 0);
  };

  const port = (ctx: Ctx, dev: string, name: string) => {
    const d = devices.get(dev)!, p = d.ports.find(p => p.name === name);
    if (!p) throw kerr("K110", ctx, `${dev} has no port ${name}; its ports are: ${d.ports.map(p => p.name).join(" ")}`);
    take(ctx, p.sig.ins.map(x => x.type));
    effect(ctx, ctx.needs, dev);
    for (const e of p.sig.fails) effect(ctx, ctx.fails, e.text); // host handlers never raise, so no check is emitted
    const code = lang.portCode(ctx, dev, name);
    if (!code) throw kerr("K102", ctx, `add "${dev} arg" or "${dev} draw-list" to the host layer`, { message: `no handler for ${dev} in the host layer` });
    emit(ctx, code);
    if (p.sig.fails.some(e => e.text === "PoolFull") && life.isSpawn(`${dev}.${name}`)) { // the port returned the id; -1: the pool is full
      const l = local(ctx, I);
      emit(ctx, op.set(l), op.get(l), op.i32(-1), [0x46, 0x04, 0x40], ctx.failLabel === null ? [0x00] : [...op.i32(types.get("PoolFull")!.error!), ...op.gset(ERR), 0x0c, ...u(ctx.depth + 1 - ctx.failLabel)], [0x0b]);
      if (p.sig.outs.length) emit(ctx, op.get(l));
    }
    push(ctx, ...p.sig.outs.map(x => x.type));
  };

  const word = (ctx: Ctx, tok: Tok): void => {
    const x = tok.text;
    if (SHUFFLES.has(x) && !words.has(x)) throw kerr("K105", ctx, `${x} is not in the language (only dup drop swap); name the inputs ( a:T b:T -- ... ) or bind with :> name, then push the names in the order you need`);
    if (x === "dup") {
      const [[t], [r]] = takeL(ctx, ["*"]);
      if (r) { pushLazy(ctx, t, r.lz); pushLazy(ctx, t, r.lz); return; }
      const ls = spill(ctx, t); emit(ctx, get(ls), get(ls)); push(ctx, t, t); return;
    }
    if (x === "drop") { const [[t], [r]] = takeL(ctx, ["*"]); if (!r) emit(ctx, types.get(t)!.slots.map(() => 0x1a)); return; }
    if (x === "swap") { const [a, b] = take(ctx, ["*", "*"]); const lb = spill(ctx, b), la = spill(ctx, a); emit(ctx, get(lb), get(la)); push(ctx, b, a); return; }
    if (x === "i=") { // two values of one enum (or its component aliases): equal when every slot is (tag and payload; unused slots are 0)
      const [a, b] = ctx.stack.items.slice(-2), en = a && lang.enumOf(a);
      if (en && en === lang.enumOf(b)) {
        take(ctx, [a, b]); const lb = spill(ctx, b), la = spill(ctx, a);
        emit(ctx, ...types.get(a)!.slots.map((s, k) => [...op.get(la[k]), ...op.get(lb[k]), s === F ? 0x5b : 0x46, ...(k ? [0x71] : [])]));
        push(ctx, B);
        return;
      }
    }
    const o = OPS[x];
    if (o) {
      const seen = ctx.stack.items.slice(-o[0].length);
      if (SIGNED[x] && seen.some(t => assignable(t, "u32")))
        throw kerr("K101", ctx, `${x} is signed and would misread a u32 of 2147483648 or more; use ${SIGNED[x]}`, { expected: o[0], found: seen });
      const got = take(ctx, o[0]); emit(ctx, o[2]); push(ctx, o[1] === o[0][0] ? got[0] : o[1]); return;
    }
    if (intWord(ctx, x)) return;
    if (x === "fclamp") { // ( x lo hi -- f32 ): min(max(x, lo), hi)
      const [t] = take(ctx, [F, F, F]), hi = spill(ctx, F);
      emit(ctx, [0x97], get(hi), [0x96]);
      push(ctx, t);
      return;
    }
    if (x === "v2.scale" || x === "v3.scale") { // ( V f32 -- V ): each component times k
      const [t] = take(ctx, [x.slice(0, 2), F]), k = spill(ctx, F), v = spill(ctx, t);
      emit(ctx, ...v.map(l => [...op.get(l), ...op.get(k[0]), 0x94]));
      push(ctx, t);
      return;
    }
    if (x === "admit" && !words.has(x)) { // assume false: kiln prove takes everything after it as proved (K225, loudly)
      if (proof) emit(ctx, op.i32(0), contracts.add({ word: ctx.word.replace(/\/body$/, ""), clause: "assume", pred: "admit", line: tok.line }).code);
      return;
    }
    const cc = contracts.check(x);
    if (cc && x.startsWith("spec-dec/") && ctx.stack.items.at(-1) === "int") { take(ctx, ["int"]); emit(ctx, op.i32(+x.slice(9)), ops.code(["i64", I], [], INT.dec)); return; } // an int measure
    if (cc) { take(ctx, [x.startsWith("spec-dec/") ? I : B]); emit(ctx, cc); return; }
    if (x.startsWith('"') && (text.literal(ctx, x, { take, push, emit, spill }) || ui.word(ctx, tok, H))) return;
    if (x === "empty-world") emit(ctx, events.clear()); // pending events go too (src/events.ts)
    if (math(x, { take: w => take(ctx, w), push: t => push(ctx, t), emit: c => emit(ctx, c), spill: t => spill(ctx, t) }) || life.word(ctx, x) || res.word(ctx, x)
      || hier.word(x, { take: w => take(ctx, w), push: t => push(ctx, t), emit: c => emit(ctx, c), fail: fix => { throw kerr("K100", ctx, fix); } })) return;
    if (literal(ctx, x)) return;
    if (assets.word(x, c => emit(ctx, c), t => push(ctx, t))) return;
    if (anim.word(x, { take: w => take(ctx, w), push: t => push(ctx, t), emit: c => emit(ctx, c), fail: (code, fix, extra) => kerr(code, ctx, fix, extra), shadowed: n => words.has(n) })) return;
    const v = ctx.scope.get(x);
    if (v) {
      if (v.dead) throw new Error(`kiln: ${x} was taken for unread after a write (src/compile.ts matAll)`);
      if (v.lz) pushLazy(ctx, v.type, v.lz.lz);
      else if (holdsArray(v.type)) pushLazy(ctx, v.type, { locals: v.locals });
      else { emit(ctx, get(v.locals)); push(ctx, v.type); }
      return;
    }
    if (scenes.word(x, c => emit(ctx, c))) return;
    if (lang.word(ctx, tok)) return; // variant constructors, handler state and parameters
    const c = prog.consts.get(x);
    if (c) { if (!literal(ctx, c.value.text)) throw kerr("K100", ctx, `const ${x} must be a number or bool literal`); return; }
    if (comb.call(ctx, x)) return; // an inline word (src/combinators.ts)
    const wi = words.get(x);
    if (wi) return call(ctx, wi);
    if (comb.builtin(ctx, x)) return; // call dip keep bi tri bi* bi@ v2.bi
    if (data.word(ctx, x, { take, push, emit, spill }) || arrays.word(ctx, x) || text.word(ctx, x, { take, push, emit, spill })) return; // after user words: a word you define named push or clear wins
    const td = types.get(x);
    if (td?.error) { if (td.fields?.length) take(ctx, td.fields.map(f => f.type)); push(ctx, x); return; } // a payload error takes its fields
    if (td && (td.fields || td.under) && x !== "World") { // constructor: ( fields -- T ), no code since values are flat
      take(ctx, fieldsOf(x)?.map(f => f.type) ?? [td.under!]);
      push(ctx, x);
      return;
    }
    if (x === "fail") {
      const [e] = take(ctx, ["*"]);
      const d = types.get(e)!;
      if (!d.error) throw kerr("K101", ctx, `fail takes an error value, e.g. PoolFull fail; found ${e}`, { expected: ["error"], found: [e] });
      effect(ctx, ctx.fails, e);
      if (d.slots.length) { const ls = spill(ctx, e); emit(ctx, ...ls.map((l, j) => [...op.get(l), ...op.gset(payload(e)[j])])); } // the payload, for the handler
      if (ctx.failLabel !== null) emit(ctx, op.i32(d.error), op.gset(ERR), [0x0c, ...u(ctx.depth - ctx.failLabel)]);
      else emit(ctx, [0x00]); // reported as K103 below
      ctx.stack.diverged = true;
      return;
    }
    if (x.startsWith(">>") && x.length > 2) return fieldWrite(ctx, x.slice(2));
    if (x.startsWith(".") && x.length > 1) return fieldRead(ctx, x.slice(1));
    if (ui.word(ctx, tok, H)) return;
    if (entityAccess(x, { types, max, take: w => take(ctx, w), push: t => push(ctx, t), emit: c => emit(ctx, c), spill: t => spill(ctx, t),
      valid: (l, comp) => life.valid(l, comp), reference: life.reference, topIsRef: () => assignable(ctx.stack.items.at(-1) ?? "", "EntityRef"),
      noWorld: () => kerr("K100", ctx, `${x} with checked references needs a world handler in a layer (Cmd world)`), need: () => effect(ctx, ctx.needs, "World"),
      raise: (extra, id) => { effect(ctx, ctx.fails, "NoEntity"); const pay = types.get("NoEntity")!.slots.length ? [...op.get(id), ...op.gset(payload("NoEntity")[0])] : [];
        return ctx.failLabel === null ? [0x00] : [...pay, ...op.i32(types.get("NoEntity")!.error!), ...op.gset(ERR), 0x0c, ...u(ctx.depth + extra - ctx.failLabel)]; },
      warn: () => { if (!warnings.some(w => (w.at as any).line === tok.line && (w.at as any).col === tok.col)) warnings.push({ ...mk("K111", ctx.word, ctx.at, `${x} reads or writes another entity directly; prefer a pairs system, Cmd spawn/despawn or a where filter`), severity: "warning" }); } })) return;
    const dot = portDot(x);
    if (dot > 0) {
      const head = x.slice(0, dot);
      if (devices.has(head)) return port(ctx, head, x.slice(dot + 1));
      const [f0, ...rest] = x.slice(dot + 1).split("."), pv = ctx.scope.get(`${head}.${f0}`);
      if (types.get(head)?.error && pv) { emit(ctx, get(pv.locals)); push(ctx, pv.type); for (const f of rest) fieldRead(ctx, f); return; } // Err.field.x in a handler
      if (types.get(head)?.error) throw kerr("K110", ctx, types.get(head)!.fields?.some(f => f.name === f0)
        ? `${x} is readable only inside a catch handler for ${head}: [ ... ] ${head} [ ${x} ... ] catch`
        : `${head} has no payload field ${f0}; its fields are: ${(types.get(head)!.fields ?? []).map(f => f.name).join(" ") || "(none: declare error " + head + " { name:type })"}`);
      word(ctx, { ...tok, text: head }); // r.radius is r .radius
      for (const f of x.slice(dot + 1).split(".")) fieldRead(ctx, f);
      return;
    }
    if (["if", "when", "unless", "each", "each-pair", "each-event", "catch", ...QUERIES].includes(x))
      throw kerr("K100", ctx, `${x} takes literal quotations written right before it, e.g. cond [ a ] [ b ] if${comb.isQuot(ctx.stack.items.at(-1)) ? `; a stored quotation can't be one of them: run it inside a literal one, cond [ q call ] [ ... ] if` : ""}`);
    throw kerr("K110", ctx, `unknown word ${x}; define it with : ${x} ( -- ) ... ; or check the spelling`);
  };

  // ---- quotations: only as literal arguments of a combinator, inlined ----
  const branch = (ctx: Ctx, body: Node[], extraDepth: number) => {
    settle(ctx); // the body may take values from below (block params): they must be on the wasm stack
    const saved = { code: ctx.fn.code, stack: ctx.stack, scope: ctx.scope, at: ctx.at };
    const code: number[] = ctx.fn.code = [];
    ctx.stack = { items: [...saved.stack.items], min: saved.stack.items.length, diverged: false };
    ctx.scope = new Map(saved.scope);
    ctx.depth += extraDepth;
    try { nodes(ctx, body); return { code: ctx.fn.code, st: ctx.stack }; }
    finally {
      for (const r of ctx.lzs) if (r.code === code) ctx.lzs.delete(r); // variables bound in the body: out of scope
      Object.assign(ctx, saved); ctx.fn.code = saved.code; ctx.depth -= extraDepth;
    }
  };
  const merge = (ctx: Ctx, rs: { st: Stack }[]) => {
    const live = rs.filter(r => !r.st.diverged);
    for (const r of live.slice(1)) if (!same(r.st.items, live[0].st.items))
      throw kerr("K101", ctx, `both quotations must leave the same stack types; make the branches agree${live.some(r => r.st.items.some(comb.isQuot)) ? ". Each branch leaves a different quotation, and quotations are resolved at compile time, so a branch can't choose one: run it inside the branch ( b [ [ 1 i+ ] call ] [ [ 2 i+ ] call ] if )" : ""}`, { branches: live.map(r => r.st.items) });
    return live[0]?.st.items;
  };
  const finish = (ctx: Ctx, items: string[] | undefined, low: number) => {
    if (!items) { emit(ctx, [0x00]); ctx.stack.diverged = true; return; }
    ctx.stack.items = [...items];
    ctx.stack.min = Math.min(ctx.stack.min, low);
  };

  const combinator = (ctx: Ctx, ns: Node[], i: number): number => {
    const q = ns[i] as Extract<Node, { kind: "quot" }>, a = ns[i + 1], b = ns[i + 2], c = ns[i + 3];
    const is = (n: Node | undefined, t: string) => n?.kind === "word" && n.tok.text === t;
    const at = (n: Node) => { ctx.at = { tok: n.tok, stack: [...ctx.stack.items] }; };
    if (is(a, "when") || is(a, "unless")) {
      at(a);
      take(ctx, [B]);
      const h = ctx.stack.items.length, A = branch(ctx, q.body, 1);
      if (!A.st.diverged && !same(A.st.items, ctx.stack.items))
        throw kerr("K101", ctx, `a ${a.tok.text} quotation must leave the stack as it found it ( ..a -- ..a )`, { expected: ctx.stack.items, found: A.st.items });
      const k = h - A.st.min, ps = slots(ctx.stack.items.slice(h - k));
      emit(ctx, is(a, "unless") ? [0x45] : [], [0x04, ...m.blockType(ps, ps)], A.code, [0x0b]);
      ctx.stack.min = Math.min(ctx.stack.min, h - k);
      return i + 1;
    }
    if (a?.kind === "word" && (at(a), ui.container(ctx, q.body, a.tok.text, H))) return i + 1;
    if (a?.kind === "quot" && is(b, "if")) {
      at(b);
      take(ctx, [B]);
      const h = ctx.stack.items.length, A = branch(ctx, q.body, 1), Bq = branch(ctx, a.body, 1);
      const k = h - Math.min(A.st.min, Bq.st.min), items = merge(ctx, [A, Bq]);
      emit(ctx, [0x04, ...m.blockType(slots(ctx.stack.items.slice(h - k)), slots(items?.slice(h - k) ?? []))], A.code, [0x05], Bq.code, [0x0b]);
      finish(ctx, items, h - k);
      return i + 2;
    }
    if (is(a, "assert") || is(a, "assume") || is(a, "ghost")) { at(a); proofCode(ctx, q, a!.tok.text as "assert" | "assume" | "ghost"); return i + 1; } // src/spec.ts
    if (is(a, "calc")) { at(a); calc(ctx, q); return i + 1; }
    if (is(a, "pattern")) { // [ :> i  i f ] pattern  lo hi [ ... ] forall: the trigger of the next quantifier (src/combinators.ts)
      at(a);
      if (!ns.slice(i + 2, i + 10).some(n => is(n, "forall") || is(n, "exists"))) throw kerr("K100", ctx, `[ ... ] pattern goes right before a quantifier: [ :> i  i f ] pattern  lo hi [ :> i ... ] forall (it gets the index and leaves the trigger term, a ghost word call)`);
      ctx.pattern = q.body;
      return i + 1;
    }
    if (is(a, "invariant") || is(a, "decreases")) { // clauses for the next loop (src/combinators.ts reads them)
      at(a);
      const ls = (ctx.loopSpec ??= { tok: a!.tok });
      if (ls[is(a, "invariant") ? "inv" : "dec"]) throw kerr("K100", ctx, `one ${a!.tok.text} per loop`);
      ls[is(a, "invariant") ? "inv" : "dec"] = q.body;
      if (!ns.slice(i + 2, i + 12).some(n => n.kind === "word" && (n.tok.text === "times" || n.tok.text === "while")))
        throw kerr("K100", ctx, `[ ... ] ${a!.tok.text} goes right before a loop: [ inv ] invariant n [ body ] times, or [ inv ] invariant [ cond ] [ body ] while max N`);
      return i + 1;
    }
    if (is(a, "each") || is(a, "each-pair")) { at(a); life.each(ctx, q, a!.tok.text); return i + 1; } // src/life.ts
    if (is(a, "each-event")) { at(a); events.each(ctx, q); return i + 1; } // src/events.ts
    if (a?.kind === "word" && QUERIES.includes(a.tok.text) && !arrays.info(ctx.stack.items.at(-1))) { at(a); query.run(ctx, q, a.tok.text); return i + 1; } // src/query.ts; arr [ pred ] count is src/arrays.ts
    if (a?.kind === "word" && types.get(a.tok.text)?.error && b?.kind === "quot" && is(c, "catch")) {
      at(c);
      const err = a.tok.text, h = ctx.stack.items.length;
      const outer = { fails: ctx.fails, label: ctx.failLabel };
      ctx.fails = new Map();
      ctx.failLabel = ctx.depth + 2; // body runs inside block $done { block $failed { ... } }
      let body;
      try { body = branch(ctx, q.body, 2); } finally { var bodyFails = ctx.fails; ctx.fails = outer.fails; ctx.failLabel = outer.label; }
      const others = [...bodyFails].filter(([e]) => e !== err);
      for (const [e, w] of others) if (!ctx.fails.has(e)) ctx.fails.set(e, w);
      const ed = types.get(err)!, outerScope = ctx.scope, load: number[] = []; // payload fields: Err.field in the handler
      if (ed.fields?.length) {
        ctx.scope = new Map(outerScope);
        for (const f of ed.fields) {
          const ls = types.get(f.type)!.slots.map(s => local(ctx, s));
          ls.forEach((l, j) => load.push(...op.gget(payload(err)[f.at + j]), ...op.set(l)));
          ctx.scope.set(`${err}.${f.name}`, { type: f.type, locals: ls });
        }
      }
      let hd;
      try { hd = branch(ctx, b.body, 1); } finally { ctx.scope = outerScope; }
      const k = h - Math.min(body.st.min, hd.st.min), items = merge(ctx, [body, hd]);
      const L = ctx.stack.items.slice(h - k).reverse().map(t => spill(ctx, t)).reverse().flat();
      emit(ctx, [0x02, ...m.blockType([], slots(items?.slice(h - k) ?? [])), 0x02, 0x40], get(L), body.code, [0x0c, 1, 0x0b]);
      if (others.length && ctx.failLabel !== null)
        emit(ctx, op.gget(ERR), op.i32(types.get(err)!.error!), [0x47, 0x0d, ...u(ctx.depth + 1 - ctx.failLabel)]);
      emit(ctx, op.i32(0), op.gset(ERR), load, get(L), hd.code, [0x0b]);
      ctx.stack.items.length = h - k;
      finish(ctx, items, h - k);
      return i + 3;
    }
    const ar = arrays.combinator(ctx, ns, i); // [ 1 2 ] i32[4], arr [ q ] each-in / find / count
    if (ar !== undefined) return ar;
    const r = lang.combinator(ctx, ns, i); // [ q ] Layer provide
    if (r !== undefined) return r;
    for (const v of ctx.scope.values()) if (v.lz) v.lz.pin = true; // it may run anywhere later: its names must stay right
    comb.value(ctx, q); // any other quotation is a compile-time value (src/combinators.ts)
    return i;
  };

  // [ q ] assert / assume: q ( -- bool ) over the names in scope, an empty stack; [ q ] ghost: ( -- ), lemma calls.
  // Proof builds compile it (assert and assume as checks, src/spec.ts); other builds only type-check it.
  const proofCode = (ctx: Ctx, q: Extract<Node, { kind: "quot" }>, kind: "assert" | "assume" | "ghost", pred?: string) => {
    settle(ctx);
    const saved = { code: ctx.fn.code, stack: ctx.stack, scope: ctx.scope, spec: ctx.spec }, nl = ctx.fn.locals.length;
    ctx.fn.code = [];
    ctx.stack = { items: [], min: 0, diverged: false };
    ctx.scope = new Map(saved.scope);
    ctx.spec = true;
    let code: number[], items: string[];
    try { nodes(ctx, q.body); settle(ctx); code = ctx.fn.code; items = ctx.stack.items; }
    finally { for (const r of ctx.lzs) if (r.code === ctx.fn.code) ctx.lzs.delete(r); Object.assign(ctx, saved); ctx.fn.code = saved.code; }
    const want = kind === "ghost" ? [] : [B];
    if (!same(items, want))
      throw kerr("K101", ctx, `a [ ... ] ${kind} quotation starts with an empty stack (read values by name) and must leave ${kind === "ghost" ? "nothing (call lemmas: [ x my-lemma ] ghost)" : "one bool"}; it leaves ( ${items.join(" ")} )`, { expected: want, found: items });
    if (!proof) { ctx.fn.locals.length = nl; return; } // type-checked only: its code and locals go, so the build is the same without it
    const text = (n: Node): string => n.kind === "quot" ? `[ ${n.body.map(text).join(" ")} ]` : n.kind === "bind" ? `:> ${n.name}` : n.kind === "arms" ? "{ ... }" : n.tok.text;
    emit(ctx, code);
    if (kind !== "ghost") emit(ctx, contracts.add({ word: ctx.word.replace(/\/body$/, ""), clause: kind, pred: pred ?? text(q), line: q.tok.line }).code);
  };
  // [ [ a ] rel [ b ] rel [ steps ] [ c ] ... ] calc: a chain of steps, each one assert of term rel term (K221 names the
  // step), each optionally after a [ steps ] ghost block (lemma calls) that justifies it. Afterwards every step is
  // known, so the solver has a rel ... c by transitivity.
  const calc = (ctx: Ctx, q: Extract<Node, { kind: "quot" }>) => {
    type Q = Extract<Node, { kind: "quot" }>;
    const b = q.body, terms: Q[] = [], rels: Tok[] = [], justs: (Q | undefined)[] = [];
    const bad = () => kerr("K100", ctx, `calc takes terms in quotations with a relation word between each two, and optionally proof steps before a term: [ [ a ] int= [ b ] int<= [ n my-lemma ] [ c ] ] calc proves a = b, then b <= c (after my-lemma), so a <= c`);
    if (b[0]?.kind !== "quot") throw bad();
    terms.push(b[0]);
    for (let k = 1; k < b.length;) {
      const r = b[k], j = b[k + 1], t = b[k + 2];
      if (r.kind !== "word" || j?.kind !== "quot") throw bad();
      rels.push(r.tok);
      if (t?.kind === "quot") { justs.push(j); terms.push(t); k += 3; } else { justs.push(undefined); terms.push(j); k += 2; }
    }
    if (!rels.length) throw bad();
    const qt = (n: Node): string => n.kind === "quot" ? `[ ${n.body.map(qt).join(" ")} ]` : n.kind === "bind" ? `:> ${n.name}` : n.kind === "arms" ? "{ ... }" : n.tok.text;
    rels.forEach((r, k) => {
      if (justs[k]) proofCode(ctx, justs[k]!, "ghost");
      const step: Q = { kind: "quot", tok: terms[k + 1].tok, body: [...terms[k].body, ...terms[k + 1].body, { kind: "word", tok: r }] };
      proofCode(ctx, step, "assert", `calc step ${k + 1} of ${rels.length}: ${qt(terms[k])} ${r.text} ${qt(terms[k + 1])}`);
    });
  };
  // may running n write memory (a resource, a column, anything a lazy view reads)? Conservative: only what is
  // known to just compute or read says no. bound: names bound so far in the quotation being looked at
  const mayWrite = (ctx: Ctx, n: Node, bound: Set<string>): boolean => {
    if (n.kind === "bind") { bound.add(n.name); return false; }
    if (n.kind === "quot") { const b = new Set(bound); return n.body.some(m => mayWrite(ctx, m, b)); }
    if (n.kind === "arms") return n.arms.some(a => { const b = new Set(bound); return a.body.some(m => mayWrite(ctx, m, b)); });
    const x = n.tok.text, dot = portDot(x), head = dot > 0 ? x.slice(0, dot) : x;
    if (OPS[x] || ["dup", "drop", "swap", "fclamp", "v2.scale", "v3.scale", "if", "when", "unless", "catch", "fail", "while", "max"].includes(x) || /^(-?\d|0x|true$|false$)/.test(x)) return false;
    if (bound.has(head) || ctx.scope.has(head) || (prog.consts.has(x) && !words.has(x))) return false;
    const wi = words.get(x) ?? decls.get(x);
    if (wi) return "sig" in wi ? wi.sig.needs.length > 0 : wi.needs.size > 0;
    if (comb.has(x)) return true;
    if (ARRAY_OPS.includes(x) || ARRAY_COMBS.includes(x) || /^[.]./.test(x) || x.startsWith(">>") || /\[\d*\]$/.test(x)) return false;
    if (dot > 0) return devices.has(head) ? !res.reads(x) && !argPort(head) : !types.get(head)?.error;
    return !types.has(x);
  };
  // a device whose ports only read: an input record, or arg in every layer (an export parameter)
  const argPort = (d: string) => devices.has(d) && loopApi.readOnly(new Set([d]));
  // can n run with lazy items on the stack? (it takes its inputs with take/takeL and touches nothing below them)
  const aware = (ctx: Ctx, n: Node, next: Node | undefined): boolean => {
    if (n.kind === "bind") return true;
    if (n.kind === "quot") return next?.kind === "word" && ARRAY_COMBS.includes(next.tok.text) && !words.has(next.tok.text);
    if (n.kind !== "word") return false;
    const x = n.tok.text, dot = portDot(x), head = dot > 0 ? x.slice(0, dot) : x;
    return !!OPS[x] || ["dup", "drop", "fclamp", "v2.scale", "v3.scale"].includes(x) || /^(-?\d|0x|true$|false$)/.test(x) || ctx.scope.has(head)
      || prog.consts.has(x) || words.has(x) || ARRAY_OPS.includes(x) || x.startsWith(".") || x.startsWith(">>") || res.reads(x) || argPort(head) || (types.has(x) && !!(types.get(x)!.fields || types.get(x)!.under || types.get(x)!.error));
  };
  const nodes = (ctx: Ctx, ns: Node[]) => {
    const frame = { ns, i: 0 };
    ctx.frames.push(frame);
    try { nodesIn(ctx, ns, frame); } finally { ctx.frames.pop(); }
  };
  const nodesIn = (ctx: Ctx, ns: Node[], frame: { i: number }) => {
    for (let i = 0; i < ns.length; i++) {
      const n = ns[i];
      frame.i = i;
      ctx.at = { tok: n.tok, stack: [...ctx.stack.items] };
      if (ctx.stack.diverged) throw kerr("K100", ctx, "remove the code after fail; it can never run");
      if (ctx.lzs.size) { if (mayWrite(ctx, n, new Set())) matAll(ctx); else if (!aware(ctx, n, ns[i + 1])) settle(ctx); }
      ctx.next = ns[i + 1];
      if (n.kind === "bind") {
        const [[t], [r]] = takeL(ctx, ["*"]);
        if (r && "base" in r.lz) { // a memory view stays one until something may write memory
          const v: Var = { type: t, locals: [] }, b: LRec = { lz: r.lz, t, code: ctx.fn.code, at: ctx.fn.code.length, seq: ++lzSeq, v, name: n.name };
          v.lz = b;
          ctx.lzs.add(b);
          ctx.scope.set(n.name, v);
        } else ctx.scope.set(n.name, { type: t, locals: r ? (r.lz as { locals: number[] }).locals : spill(ctx, t) }); // a variable's locals are never written again: share them
      } else if (n.kind === "quot") i = combinator(ctx, ns, i);
      else if (n.kind === "word" && n.tok.text === "while" && !words.has("while")) i = comb.loopWhile(ctx, ns, i); // src/combinators.ts
      else if (n.kind === "arms") i = lang.match(ctx, ns, i);
      else word(ctx, n.tok);
      if (ctx.skip) { ctx.skip = false; i++; }
    }
    settle(ctx);
  };
  const H: UiHelpers = { take, push, emit, need: ctx => effect(ctx, ctx.needs, "Ui"), kerr, nodes };

  const compileWord = (wi: WordInfo, f: Func, env?: Env) => {
    const { w } = wi;
    const ctx = newCtx(w.name, f, wi.fails.size ? 1 : null, w.tok);
    if (env) ctx.env = env;
    if (wi.tyvars) ctx.tyvars = wi.tyvars;
    if (ctx.failLabel) emit(ctx, [0x02, 0x40]); // block $failed: a raised error branches here
    const tid = T.length && wi.fn >= 0 ? traceWords.push({ word: w.name, ins: w.sig.ins.map(p => p.type), outs: w.sig.outs.map(p => p.type), inSlots: w.sig.ins.map(p => types.get(p.type)!.slots), outSlots: w.sig.outs.map(p => types.get(p.type)!.slots) }) - 1 : -1;
    const tval = (s: Slot) => op.call(T[s === F ? 3 : 2]);
    if (tid >= 0) emit(ctx, slots(w.sig.ins.map(p => p.type)).flatMap((s, k) => [...op.get(k), ...tval(s)]), op.i32(tid), op.call(T[0]));
    let li = 0;
    for (const p of w.sig.ins) {
      const ls = types.get(p.type)!.slots.map(() => li++);
      if (p.name) ctx.scope.set(p.name, { type: p.type, locals: ls });
      else { push(ctx, p.type); emit(ctx, get(ls)); }
    }
    ctx.stack.min = ctx.stack.items.length;
    nodes(ctx, w.body);
    if (ctx.loopSpec) throw kerr("K100", ctx, `[ ... ] invariant / decreases goes right before the loop it is about (n [ q ] times, [ c ] [ b ] while max N)`);
    const outs = w.sig.outs.map(p => p.type), items = ctx.stack.items;
    if (!ctx.stack.diverged && !(items.length === outs.length && items.every((t, k) => assignable(t, outs[k]))))
      throw new KErr(mk("K101", w.name, { tok: w.tok, stack: items }, items.length > outs.length
        ? `the body leaves ( ${items.join(" ")} ) but ${w.name} declares ( -- ${outs.join(" ")} ); drop the extra values or add them to the outputs`
        : `the body leaves ( ${items.join(" ")} ) but ${w.name} declares ( -- ${outs.join(" ")} ); push the missing outputs or fix their types`,
        { expected: outs, found: items }));
    if (tid >= 0 && !ctx.stack.diverged) { // the outputs, then exit
      const ls = [...outs].reverse().map(t => spill(ctx, t)).reverse().flat(), ss = slots(outs);
      emit(ctx, ls.flatMap((l, k) => [...op.get(l), ...tval(ss[k])]), op.i32(tid), op.call(T[1]), get(ls));
    }
    if (ctx.failLabel) emit(ctx, [0x0f, 0x0b], tid >= 0 ? [...op.i32(-1 - tid), ...op.call(T[1])] : [], slots(outs).flatMap(op.zero)); // return; end $failed; dummy results
    if (!env && (st.eligible.has(w.name) || st.bounded.has(w.name))) st.seen.set(w.name, { needs: ctx.needs, fails: ctx.fails }); // src/infer.ts
    const declared = { needs: [...wi.needs], fails: [...wi.fails] }, actual = { needs: [...ctx.needs.keys()], fails: [...ctx.fails.keys()] };
    for (const [n, at] of ctx.needs) if (!wi.needs.has(n))
      errors.push(mk("K102", w.name, at, `add +${n} to the signature of ${w.name}`, { declared, actual }));
    for (const [e, at] of ctx.fails) if (!wi.fails.has(e))
      errors.push(mk("K103", w.name, at, `add !${e} to the signature of ${w.name}, or catch it: [ ... ] ${e} [ handler ] catch`, { declared, actual }));
    for (const t of w.sig.needs) if (!ctx.needs.has(t.text))
      errors.push(mk("K104", w.name, { tok: { ...t, text: "+" + t.text }, stack: [] }, `remove +${t.text} from the signature of ${w.name}; the body never uses it`, { declared, actual }));
    for (const t of w.sig.fails) if (!ctx.fails.has(t.text))
      errors.push(mk("K104", w.name, { tok: { ...t, text: "!" + t.text }, stack: [] }, `remove !${t.text} from the signature of ${w.name}; the body never raises it`, { declared, actual }));
    if (!env) for (const g of unusedGroups(w.name, st, ctx)) // +Group: K104 only when none of its members is used (src/infer.ts)
      errors.push(mk("K104", w.name, { tok: { ...g.use, text: "+" + g.name }, stack: [] }, `remove +${g.name} from the signature of ${w.name}; the body uses none of the effects group ${g.name}`, { declared, actual }));
  };
  lang.api = { take, push, emit, spill, slots, literal, branch, nodes, finish, kerr, words, portCode, compileWord };
  res.api = { take, push, emit, spill, effect, kerr, pushLazy, local, fieldRead };
  const quants: { i: number; hi: number; acc: number }[] = []; // forall/exists sites of a proof build (src/smt.ts)
  const hot = new Set<number>(), sites: Site[] = []; // bodies called once per entity/pair/event, and each loop's stores (src/opt.ts)
  const loopApi = { take, push, emit, spill, local, failCheck, effect, kerr, words, fn: (ctx: Ctx, wi: WordInfo) => { const f = lang.fn(ctx.env, wi); hot.add(f); return f; },
    site: (s: Site) => sites.push(s) - 1,
    // devices a body can only read: every layer handles them with arg (an export parameter), or input records
    readOnly: (needs: Set<string>) => [...needs].every(n => prog.inputs.some(i => i.name === n)
      || (prog.layers.some(l => l.entries.some(e => e.device.text === n)) && prog.layers.every(l => l.entries.every(e => e.device.text !== n || e.handler.text === "arg"
        || (e.handler.text === "host" && devices.get(n)!.ports.every(p => !p.sig.ins.length && p.sig.outs.length === 1)))))) };
  life.api = { ...loopApi, entity: o => [...contracts.entity(o), ...assets.entity(o)], noEntity: () => [...contracts.noEntity(), ...assets.noEntity()] };
  events.api = query.api = loopApi; // src/events.ts, src/query.ts
  arrays.api = { take, push, emit, spill, local, slots, branch, finish, kerr, assignable, takeL, pushLazy, mat: mat as (ctx: Ctx, r: { lz: Lazy }) => void, matAll, holdsArray, claim: (ctx, x) => res.claim(ctx, x),
    raise: (ctx, err, extra) => { effect(ctx, ctx.fails, err); return ctx.failLabel === null ? [0x00] : [...op.i32(types.get(err)!.error!), ...op.gset(ERR), 0x0c, ...u(ctx.depth + extra - ctx.failLabel)]; } };
  comb.api = { take, push, emit, spill, nodes, slots, kerr, assignable, compileWord, errors, guard, local, callWord: call, sites: arrays.sites, konst: x => prog.consts.get(x)?.value.text,
    spec: { proof, add: info => contracts.add(info), mark: (k, id) => contracts.mark(k, id), measure: id => contracts.measure(id), quants, ops: ops.code, intOk, intErr } };
  for (const wi of words.values()) guard(() => compileWord(wi, wi.scratch ?? m.funcs[wi.fn]));
  comb.checkAll();

  // ---- exports: World words become tick(n, ...arg ports) style entry points ----
  const setup = (f: Func, args: typeof argPorts, fromParams: boolean) => {
    f.code.push(...(fromParams ? op.get(0) : op.i32(0)), ...op.gset(N), ...op.i32(0), ...op.gset(ERR), ...op.i32(DRAW), ...op.gset(DL), ...life.setup(fromParams));
    // tests run with a fixed clock: every arg port reads 1/60 (f32) or 0 (i32)
    args.forEach((a, k) => f.code.push(...(fromParams ? op.get(k + 1) : a.slot === F ? op.f32(1 / 60) : op.i32(0)), ...op.gset(a.g)));
  };
  m.exports.push(["memory", 2, 0]);
  assets.exports(DL);
  // Native players need the count even for one untagged draw port. Keep
  // the ordinary Wasm export surface and record layout unchanged.
  if (opts.drawCursor && !assets.tagged) m.exports.push(["draw_end", 3, DL]);
  for (const e of prog.exports) guard(() => {
    const wi = words.get(`${e.text}/world`) ?? words.get(e.text);
    if (!wi && comb.has(e.text)) throw new KErr(mk("K101", e.text, { tok: e, stack: [] }, `${e.text} takes a quotation, so it is inlined and has no function to export; export a ( World -- World ) word that calls it`));
    if (!wi) throw new KErr(mk("K110", null, { tok: e, stack: [] }, `export names a word that does not exist: ${e.text}`));
    const s = wi.w.sig;
    if (s.ins.length !== 1 || s.outs.length !== 1 || s.ins[0].type !== "World" || s.outs[0].type !== "World")
      throw new KErr(mk("K101", e.text, { tok: e, stack: [] }, `exported words must be ( World -- World ), like tick and draw`));
    const drawn = e.text === "draw" && [...wi.needs].find(n => events.has(n));
    if (drawn) throw new KErr(mk("K100", "draw", { tok: e, stack: [] }, `draw needs +${drawn}, so every frame would take the ${drawn} events the next tick should read; read and emit ${drawn} in tick, and keep what draw shows in a component or resource`));
    const layer = prog.exportWith.get(e.text)?.text;
    errors.push(...lang.uncovered(new Map([...wi.needs].map(n => [n, { tok: e, stack: [] }])), layer, e.text));
    const args = argPorts.filter(a => wi.needs.has(a.device)), params: Slot[] = [I, ...args.map(a => a.slot)];
    const f: Func = { type: m.type(params, []), nparams: params.length, locals: [...params], code: [] };
    setup(f, args, true);
    f.code.push(...assets.exportStart(assets.isDrawing(wi.needs)));
    if (e.text === "tick") f.code.push(...contracts.tick());
    const [before, after] = ui.wrap(wi.needs);
    f.code.push(...audio.reset(wi.needs), ...fx.reset(wi.needs), ...events.frame(wi.needs), ...text.reset(wi.needs), ...before, ...op.call(lang.fn(lang.exportEnv(layer), wi)), ...life.after(), ...after, ...snap.exportEnd());
    m.exports.push([e.text, 0, m.funcs.push(f) - 1]);
  });

  // Explicit host calls never participate in Session.perTick. Text arguments
  // arrive as byte counts, never pointers. Tables and entities stay local. Reads
  // leave the draw cursor intact. Only a word declaring a draw device starts a
  // fresh list, just as a draw export does. No event, audio or lifecycle step.
  const exposed = new Set<string>();
  const callTextCapacity = 8192;
  let callText: number | undefined;
  const placeCallText = (at: number) => {
    if (callText === undefined) return at;
    m.ginit[callText] = at;
    const size = m.globals.push("i32") - 1;
    m.ginit[size] = callTextCapacity;
    m.exports.push(["call_text", 3, callText], ["call_text_capacity", 3, size]);
    return at + callTextCapacity;
  };
  for (const e of prog.exposed ?? []) guard(() => {
    const at = { tok: e, stack: [] };
    const wi = words.get(e.text);
    if (!wi) throw new KErr(mk("K110", e.text, at, "expose names an ordinary word defined in the program"));
    if (exposed.has(e.text)) throw new KErr(mk("K100", e.text, at, "expose this word only once"));
    exposed.add(e.text);
    const { sig } = wi.w;
    if (wi.w.kind !== "word" || wi.w.private || wi.w.ghost || wi.fn < 0 || wi.fails.size ||
        sig.ins.some(p => !["f32", "i32", "u32", "bool"].includes(p.type) &&
          !(p.type === "Text" && !userNames.has("Text")) && !lang.enumOf(p.type)?.variants.every(v => v.fields.length === 0)) ||
        sig.outs.some(p => p.type === "World" || !types.get(p.type)?.slots.length))
      throw new KErr(mk("K101", e.text, at, "expose a public, non-failing word with only scalar number, bool, Text or fieldless enum inputs and ordinary value results"));
    for (const n of wi.needs) {
      if (prog.resources.some(r => r.name === n)) continue;
      const handler = prog.layers[0]?.entries.find(a => a.device.text === n)?.handler.text;
      if (handler !== "draw-list" && handler !== "buffers" && !(handler && (lang.isKiln(handler) || ext.has(handler))))
        throw new KErr(mk("K102", e.text, at, "exposed words can use resources, Kiln or extern handlers, draw-list and buffers only; move +" + n + " into a World export"));
    }
    const args = slots(sig.ins.map(p => p.type === "Text" ? "i32" : p.type)), results = slots(sig.outs.map(p => p.type));
    const f: Func = { type: m.type(args, results), nparams: args.length, locals: [...args], code: [] };
    if (assets.isDrawing(wi.needs)) f.code.push(...op.i32(DRAW), ...op.gset(DL));
    f.code.push(...op.i32(0), ...op.gset(ERR), ...text.reset(wi.needs));
    const cursor = f.locals.length;
    sig.ins.forEach((param, i) => {
      if (param.type === "Text") {
        callText ??= m.globals.push("i32") - 1;
        if (f.locals.length === cursor) f.locals.push("i32");
        // Check length <= capacity - cursor unsigned, before adding length.
        f.code.push(...op.get(i), ...op.i32(callTextCapacity), ...op.get(cursor), 0x6b, 0x4b, 0x04, 0x40, 0x00, 0x0b,
          ...op.gget(callText), ...op.get(cursor), 0x6a, ...op.get(i),
          ...op.get(cursor), ...op.get(i), 0x6a, ...op.set(cursor));
      } else f.code.push(...op.get(i));
    });
    f.code.push(...op.call(lang.fn(lang.exportEnv(undefined), wi)));
    m.exports.push(["call:" + e.text, 0, m.funcs.push(f) - 1]);
  });

  // ---- invariants: invariant:<name> ( n -- i32 ), read-only: it may read resources and query the World, nothing else (K113) ----
  const writer = (x: string) => (x.includes(".") && res.has(x.slice(0, portDot(x))) && !res.reads(x))
    || (x.endsWith("!") && types.get(x.slice(0, -1))?.column !== undefined) || x === "empty-world";
  for (const v of prog.invariants) guard(() => {
    const wi = words.get(`invariant/${v.name}`);
    if (!wi) return;
    const bad = [...wi.needs].find(n => n !== "World" && !prog.resources.some(r => r.name === n)) ?? [...wi.fails][0];
    const seen = new Set<string>(), walk = (ns: Node[]): Tok | undefined => { // writes, through the words it calls
      for (const n of ns) {
        const r = n.kind === "quot" ? walk(n.body) : n.kind === "arms" ? n.arms.map(a => walk(a.body)).find(t => t) : n.kind === "word" ? (writer(n.tok.text) ? n.tok : undefined) : undefined;
        if (r) return r;
        const w = n.kind === "word" ? decls.get(n.tok.text) : undefined;
        if (w && !seen.has(w.name)) { seen.add(w.name); const t = walk(w.body); if (t) return t; }
      }
    };
    const wr = walk(v.body);
    if (bad || wr) throw new KErr(mk("K113", `invariant ${v.name}`, { tok: wr ?? v.tok, stack: [] }, `invariant ${v.name} must only read the state: ${wr ? `${wr.text} writes it` : `it ${wi.fails.has(bad!) ? `can fail with ${bad}` : `uses +${bad}`}`}; read resources and query the World (count all any ...), nothing else`));
    const f: Func = { type: m.type([I], [I]), nparams: 1, locals: [I], code: [] };
    setup(f, [], true);
    f.code.push(...op.call(lang.fn(lang.exportEnv(undefined), wi)));
    m.exports.push([`invariant:${v.name}`, 0, m.funcs.push(f) - 1]);
  });

  // ---- tests: { inputs } [ q ] => { outputs }, each side compiled to a function returning its stack ----
  const emits: Record<string, Expected[]> = {}, eventEmits: Record<string, EventExpect> = {};
  for (const t of prog.tests) guard(() => {
    const side = (ns: Node[], name: string) => {
      const f: Func = { type: 0, nparams: 0, locals: [], code: [] };
      const ctx = newCtx(`test ${t.name}`, f, null, t.tok);
      setup(f, argPorts, false);
      f.code.push(...audio.testReset(), ...fx.testReset(), ...host.testReset(), ...buffers.testReset(), ...text.testStart());
      nodes(ctx, ns);
      text.testOut(ctx, { take, push, emit, spill });
      for (const [e, at] of ctx.fails) errors.push(mk("K103", ctx.word, at, `catch it inside the test: [ ... ] ${e} [ handler ] catch`));
      errors.push(...lang.uncovered(ctx.needs, undefined, ctx.word));
      f.type = m.type([], slots(ctx.stack.items));
      if (opts.tests) m.exports.push([name, 0, m.funcs.push(f) - 1]);
      return ctx.stack.items;
    };
    const got = side([...t.input, ...t.quot], `test:${t.name}`), want = side(t.expect, `expect:${t.name}`);
    if (t.emits && events.has(t.emits.device.text)) eventEmits[t.name] = events.emits(t, prog.consts, audio.assets);
    else if (t.emits) emits[t.name] = audio.emits(t, prog.consts);
    if (!same(got, want))
      throw new KErr(mk("K101", `test ${t.name}`, { tok: t.tok, stack: got }, `the quotation leaves ( ${got.join(" ")} ) but the test expects ( ${want.join(" ")} )`, { expected: want, found: got }));
  });

  const props = compileProps(prog, { m, types, errors, exportFns: !!opts.tests, newCtx: (w, f, tok) => newCtx(w, f, null, tok), setup: f => { setup(f, argPorts, false); f.code.push(...text.testStart()); },
    nodes: (ctx, ns) => { nodes(ctx, ns); text.testOut(ctx, { take, push, emit, spill }); }, slots, mk, KErr, guard, uncovered: (needs, w) => lang.uncovered(needs, undefined, w) }); // src/prop.ts

  do { comb.flush(); lang.flush(); } while (comb.pending()); // generic instances (src/combinators.ts) and per-layer copies of words that calls above asked for
  contracts.finish();
  arrays.finish();
  contractErrors(errors);
  const L = ui.layout, placed = snap.place(Math.ceil(events.place(host.place(audio.place(ui.end(INPUT + inputBytes)))) / 16) * 16, max,
    { columns, columnTypes, components: prog.components.map(c => c.name), scenes: prog.scenes.map(s => s.name), generations: life.generations },
    L && [L.frame, L.boxes], life.stateRange(),
    events.snap(name => ({ fields: lang.columnNames(name, types.get(name)!), types: lang.slotTypes(name) })));
  m.pages = Math.max(1, Math.ceil(buffers.place(data.place(placeCallText(text.place(anim.place(fx.place(placed.end)))))) / 65536)); // then data tables (src/data.ts), then buffers
  if (files.length) warnings.splice(0, Infinity, ...warnings.filter(w => !(typeof w.file === "string" && isStd(w.file)))); // the std library's own K111s
  if (errors.length) return { ...(files.length ? { files } : {}), errors, warnings, tests: [] };
  optimize(m, { hot, sites, columnsEnd: columns.length * max * 4, on: opts.opt !== false }); // off: only strips its markers
  return { ...(proof ? { proof: { markers: contracts.markers(), quants, ints: { fns: ops.fns(), lits: intLits } } } : {}), ...(opts.keep ? { module: m, types, readOnly: data.region, fns: Object.fromEntries([...words].filter(([, wi]) => wi.fn >= 0).map(([k, wi]) => [k, wi.fn])) } : {}), ...(files.length ? { files } : {}), ...(T.length ? { trace: traceWords } : {}), bytes: m.bytes(), errors, warnings, tests: prog.tests.map(t => t.name), emits, ...(Object.keys(eventEmits).length ? { eventEmits } : {}), props, contracts: contractTable, ...(arrays.sites.length ? { ranges: arrays.sites } : {}), ...(data.list.length ? { data: data.list, strings: data.strings } : {}), ...(assets.list.length ? { assets: assets.list } : {}), memory: { columns, draw: DRAW, input: INPUT, pages: m.pages, max, ui: L, snapshot: placed.layout, audio: audio.layout(), host: host.layout(), ...fx.layout(), life: life.layout(), ...assets.layout(), ...anim.layout(), ...(prog.resources.length ? { resources: res.layout(placed.layout.state.at), persist: res.persisted() } : {}), ...(events.layout() ? { events: events.layout() } : {}) } };
}
