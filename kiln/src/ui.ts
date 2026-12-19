// Kiln UI, the Godot way: ui words build a box tree every tick (immediate mode), layout and
// hit-testing run inside wasm from font metrics baked into the module, and the draw export writes
// rect and glyph records for the renderer's UI pass. The browser never lays out or measures anything.
//
// The compiler hooks are small: parse.ts calls parseUiItem for `font`/`theme`; compile.ts calls
// makeUi once (after the input records are laid out), ui.word / ui.container while checking bodies,
// ui.wrap around exported entry points, and ui.end to place the string table and size memory.
//
// Focus: buttons are focusable. The focused box's id (a stable tree-path hash) lives in the UI state, so it
// is snapshotted and hashed with the rest. ui-up/down/left/right (pressed) move it to the nearest focusable
// box in that direction among last tick's boxes; ui-accept (pressed) fires the focused button on that tick,
// as a click does. No wrap: at the edge, focus stays. A focused box that disappears hands focus to the
// focusable box nearest its last centre.
import type { Device, Node, Program, Tok } from "./parse";
import { op, u, type Func, type Module, type Slot } from "./wasm";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

type Rule = { sel: string; tok: Tok; base?: Tok; props: Map<string, number[] | Tok> };
export type UiDecls = {
  fonts: { name: string; tok: Tok; path: string; size: number }[];
  themes: { name: string; tok: Tok; rules: Rule[] }[];
};

// ---- parsing: font name "file.ttf" size   and   theme Name  selector [is base] prop value ... ; ----
const PROPS = new Set(["bg", "fg", "radius", "pad", "gap", "font", "border", "size"]);
const isNum = (t: string) => t !== "" && !Number.isNaN(Number(t));
export function parseUiItem(k: Tok, next: () => Tok, peek: () => Tok, ui: UiDecls, fail: (t: Tok, msg: string, fix: string) => Error) {
  if (k.text === "font") {
    const name = next(), path = next(), size = next();
    if (!/^".+"$/.test(path.text) || !(Number(size.text) > 0)) throw fail(path, "bad font declaration", 'write font name "fonts/File.ttf" 16');
    ui.fonts.push({ name: name.text, tok: name, path: path.text.slice(1, -1), size: Number(size.text) });
    return;
  }
  const name = next(), rules: Rule[] = [];
  while (peek().text !== ";") {
    const t = next();
    if (!PROPS.has(t.text)) {
      const rule: Rule = { sel: t.text, tok: t, props: new Map() };
      if (peek().text === "is") { next(); rule.base = next(); }
      rules.push(rule);
      continue;
    }
    const rule = rules.at(-1);
    if (!rule) throw fail(t, `property ${t.text} comes before any selector`, "start each style with a selector: panel vbox hbox grid margin center label number button bar");
    if (t.text === "font") { rule.props.set("font", next()); continue; }
    const v = next();
    if (!isNum(v.text)) throw fail(v, `${t.text} takes a number, found "${v.text}"`, `write ${t.text} 8, or a color as 0xRRGGBBAA`);
    const vals = [Number(v.text)];
    const two = t.text === "border" || t.text === "size";
    if (two && !isNum(peek().text)) throw fail(peek(), `${t.text} takes two numbers`, t.text === "border" ? "write border 2 0xRRGGBBAA (width, color)" : "write size 160 8 (min width, min height)");
    if (two || (t.text === "pad" && isNum(peek().text))) vals.push(Number(next().text)); // pad y x, as in CSS
    rule.props.set(t.text, vals);
  }
  next();
  ui.themes.push({ name: name.text, tok: name, rules });
}

// ---- memory and record layout ----
const MAXBOX = 256, MAXRECT = 256, MAXGLYPH = 4096;
const BOXSZ = 96, STYLESZ = 320, GLYPHSZ = 36;
// box kinds. Containers come first; vbox, panel, margin and center stack vertically
const KINDS = ["vbox", "hbox", "panel", "grid", "margin", "center", "label", "number", "button", "bar"];
const [HBOX, GRID, CENTER, LABEL, NUMBER, BUTTON, BAR] = ["hbox", "grid", "center", "label", "number", "button", "bar"].map(k => KINDS.indexOf(k));
// box fields (bytes). PARENT and the globals cur/last/recent hold index+1, so 0 means "none" and zeroed memory is valid
const KIND = 0, STYLE = 4, PARENT = 8, ID = 12, NCH = 16, TPTR = 20, TLEN = 24, VAL = 28,
  W = 32, H = 36, X = 40, Y = 44, A = 48, B = 52, TW = 56, AX = 60, AY = 64, MARGIN = 68, STATE = 72, FLAGS = 76, NEXP = 80;
// STATE bits pick the style block: hover, focus, pressed, disabled. FLAGS: size flags and focusability
const HOVER = 1, FOCUSED = 2, PRESSED = 4, DISABLED = 8;
const FILL = 1, EXPAND = 2, FOCUSABLE = 4;
const PRESS_TICKS = 8; // :pressed shows for this many UI frames after a button fires
// style fields: layout first, then 16 state blocks (one per STATE value) of bg fg border-width border-color
const PADX = 0, PADY = 4, GAP = 8, SCALE = 12, ASC = 16, LINEH = 20, RADIUS = 24, MINW = 28, MINH = 32, SB = 64;
const BG = 0, FG = 4, BW = 8, BC = 12;
// baked glyph rows: advance, quad x y w h (px at bake size, y down from the baseline), atlas u0 v0 u1 v1
const ADV = 0, QX = 4, QY = 8, QW = 12, QH = 16, U0 = 20;
const ANCHORS: Record<string, [number, number]> = {
  "top-left": [0, 0], top: [0.5, 0], "top-right": [1, 0], left: [0, 0.5], center: [0.5, 0.5], right: [1, 0.5],
  "bottom-left": [0, 1], bottom: [0.5, 1], "bottom-right": [1, 1],
};
const STATES = ["hover", "focus", "pressed", "disabled"]; // bit k of STATE
const al16 = (n: number) => Math.ceil(n / 16) * 16;

// what compile.ts lends the ui code while it checks a word body (ctx is compile.ts's Ctx)
export type UiHelpers = {
  take: (ctx: any, wants: string[]) => string[];
  push: (ctx: any, ...ts: string[]) => void;
  emit: (ctx: any, ...bs: number[][]) => void;
  need: (ctx: any) => void;
  kerr: (code: string, ctx: any, fix: string) => unknown;
  nodes: (ctx: any, ns: Node[]) => void;
};
// everything a host needs to read the UI out of memory (mcp/server.ts, runtime/ui-a11y.ts, ui checks)
export type UiLayout = {
  viewport: number; record: number; frame: number; focus: number; state: [number, number]; prev: number; prevFlags: number;
  boxes: number; boxBytes: number; box: Record<string, number>; kinds: string[];
  styles: string[]; styleAt: number; styleBytes: number;
  draw: number; rects: number; glyphs: number; maxRects: number; maxGlyphs: number; rectBytes: 32; glyphBytes: 36;
};

type Paint = { bg?: number; fg?: number; bw?: number; bc?: number };
type Style = { kind: number; padX: number; padY: number; gap: number; size: number; radius: number; minW: number; minH: number; paint: Paint[] }; // paint: normal + STATES

export function makeUi(a: {
  prog: Program; m: Module; types: Map<string, { slots: Slot[] }>; devices: Map<string, Device>; portCode: Map<string, number[]>;
  input: number; end: number; dir?: string; report: (code: string, tok: Tok, fix: string) => void;
}) {
  const { prog, m } = a;
  const decl = prog.ui;
  const uiWords = new Set(prog.words.filter(w => w.kind === "ui").map(w => w.name));
  const used = uiWords.size > 0 || decl.fonts.length > 0 || decl.themes.length > 0;
  // a string literal is a Text: in a program with UI, a constant in the UI's string table, wherever it is written
  // (src/text.ts keeps the literals of a program without UI); without UI and without text words there is no Text
  const string = (ctx: any, _tok: Tok, h: UiHelpers) => {
    if (!used) throw h.kerr("K100", ctx, "a string literal is a Text, for UI words (label, button) or the text words (concat, fmt-int, std.text); data strings go in a data table");
    return false;
  };
  if (!used) return {
    layout: undefined as UiLayout | undefined,
    word: (ctx: any, tok: Tok, h: UiHelpers) => tok.text.startsWith('"') ? string(ctx, tok, h) : false,
    container: (_ctx: any, _q: Node[], _kind: string, _h: UiHelpers) => false,
    wrap: (_needs: Set<string>) => [[], []] as number[][],
    end: (x: number) => x,
  };

  const I: Slot = "i32", F: Slot = "f32";
  a.types.set("Text", { slots: [I, I] }); // a string table entry: pointer and byte length
  a.types.set("Anchor", { slots: [F, F] });
  a.devices.set("Ui", { name: "Ui", tok: prog.words.find(w => w.kind === "ui")?.tok ?? decl.fonts[0]?.tok ?? decl.themes[0].tok, ports: [] });

  // ---- fonts: one baked atlas per module (every font must use the same file, sizes may differ) ----
  let baked: { size: number; ascent: number; descent: number; glyphs: number[][] } | undefined;
  const font0 = decl.fonts[0];
  if (font0) {
    for (const f of decl.fonts) if (f.path !== font0.path) a.report("K100", f.tok, `this compiler bakes one font file per module; use "${font0.path}" with another size`);
    const rel = font0.path.replace(/\.ttf$/i, ".sdf.json");
    const file = [a.dir, process.cwd(), new URL("..", import.meta.url).pathname].filter(Boolean).map(d => resolve(d!, rel)).find(existsSync);
    if (file) baked = JSON.parse(readFileSync(file, "utf8"));
    else a.report("K110", font0.tok, `no baked metrics for ${font0.path}; run bun run scripts/bake-font.ts ${font0.path}`);
  }

  // ---- theme: one style per box kind plus one per variation (heading is label), baked into a table ----
  const size0 = font0?.size ?? 16;
  const mk = (kind: string, o: Partial<Style> = {}, ...states: Paint[]): Style =>
    ({ kind: KINDS.indexOf(kind), padX: 0, padY: 0, gap: 8, size: size0, radius: 0, minW: 0, minH: 0, ...o, paint: [{ bg: 0, fg: 0xe4e6e1ff, bw: 0, bc: 0 }, ...states] });
  const styles = new Map<string, Style>(KINDS.map(k => [k, mk(k)]));
  Object.assign(styles.get("panel")!, { padX: 12, padY: 12, radius: 6 }); styles.get("panel")!.paint[0].bg = 0x101214e6;
  Object.assign(styles.get("margin")!, { padX: 8, padY: 8 });
  styles.set("button", mk("button", { padX: 12, padY: 6, radius: 4 }, {}, { bw: 2, bc: 0xffd166ff }, { bg: 0x1d3599ff }, { bg: 0x2b3035ff, fg: 0x8a9099ff }));
  Object.assign(styles.get("button")!.paint[0], { bg: 0x2a47c9ff, fg: 0xffffffff });
  styles.set("bar", mk("bar", { radius: 2, minW: 120, minH: 8 }));
  Object.assign(styles.get("bar")!.paint[0], { bg: 0x2b3035ff, fg: 0x5fd197ff });

  const rules = decl.themes.flatMap(t => t.rules);
  if (decl.themes.length > 1) a.report("K100", decl.themes[1].tok, "declare one theme per module");
  const clone = (s: Style): Style => ({ ...s, paint: s.paint.map(p => ({ ...p })) });
  const apply = (r: Rule, st: Style) => {
    const state = r.sel.split(":")[1];
    const k = state ? STATES.indexOf(state) + 1 : 0;
    if (state && k === 0) return a.report("K100", r.tok, `unknown state :${state}; states: ${STATES.map(s => ":" + s).join(" ")}`);
    if (state && st.kind !== BUTTON) return a.report("K100", r.tok, `only buttons have states; ${r.sel.split(":")[0]} is not a button`);
    for (const [p, v] of r.props) {
      if (p === "font") {
        const f = decl.fonts.find(f => f.name === (v as Tok).text);
        if (!f) a.report("K110", v as Tok, `unknown font ${(v as Tok).text}; declare it with font ${(v as Tok).text} "fonts/File.ttf" 16`);
        else st.size = f.size;
        continue;
      }
      const n = v as number[], paint = (st.paint[k] ??= {});
      if (p === "bg" || p === "fg") paint[p] = n[0] >>> 0;
      else if (p === "border") { paint.bw = n[0]; paint.bc = n[1] >>> 0; }
      else if (state) a.report("K100", r.tok, `${r.sel} takes only bg fg border`);
      else if (p === "pad") { st.padY = n[0]; st.padX = n[1] ?? n[0]; }
      else if (p === "size") { st.minW = n[0]; st.minH = n[1]; }
      else (st as any)[p] = n[0];
    }
  };
  // variations: name is base, in declaration order (a base may itself be an earlier variation)
  const variations: string[] = [];
  for (const r of rules) {
    if (!r.base) continue;
    const name = r.sel.split(":")[0];
    if (styles.has(name) || r.sel.includes(":")) { a.report("K100", r.tok, `${r.sel} can't be a variation: write a new name, e.g. heading is label`); continue; }
    if (prog.words.some(w => w.name === name)) { a.report("K100", r.tok, `the variation ${name} would be shadowed by the word ${name}; rename one of them`); continue; }
    variations.push(name);
    styles.set(name, mk(r.base.text)); // placeholder until the base is resolved below
  }
  const ruleName = (r: Rule) => r.sel.split(":")[0];
  for (const r of rules) if (!styles.has(ruleName(r)))
    a.report("K110", r.tok, `unknown theme selector ${r.sel}; selectors: ${[...styles.keys()].join(" ")} (button:hover :focus :pressed :disabled), or a variation: name is label; properties: ${[...PROPS].join(" ")}`);
  const applyTo = (name: string) => { for (const r of rules) if (ruleName(r) === name) apply(r, styles.get(name)!); };
  for (const k of KINDS) if (k !== "number") applyTo(k);
  styles.set("number", { ...clone(styles.get("label")!), kind: NUMBER });
  applyTo("number");
  for (const v of variations) {
    const r = rules.find(r => r.base && ruleName(r) === v)!, base = styles.get(r.base!.text);
    if (!base || variations.indexOf(r.base!.text) >= variations.indexOf(v) && !KINDS.includes(r.base!.text)) { a.report("K110", r.base!, `unknown base ${r.base!.text} for ${v}; use a kind (${KINDS.join(" ")}) or an earlier variation`); continue; }
    styles.set(v, clone(base));
    applyTo(v);
  }
  const names = [...styles.keys()], styleIx = new Map(names.map((n, i) => [n, i]));

  // ---- memory: right after the input record, so the host writes viewport and input in one place ----
  const VIEW = a.end;                 // f32 width, height in CSS px, written by the host every tick
  const FRAME = VIEW + 8;             // i32 count of UI frames built; then the focus and press state:
  const FOCUS = FRAME + 4, FCX = FRAME + 8, FCY = FRAME + 12, PRESSID = FRAME + 16, PRESSF = FRAME + 20; // focused id, its centre, last fired id and frame
  const PREV = al16(FRAME + 24);      // i32 count, then MAXBOX × (id, x, y, w, h): last tick's boxes, for hit tests and focus moves
  const PREVE = PREV + 16, PREVF = PREVE + MAXBOX * 20; // then MAXBOX × i32 flags (FOCUSABLE)
  const BOX = al16(PREVF + MAXBOX * 4);
  const STY = BOX + MAXBOX * BOXSZ;
  const FONT = STY + names.length * STYLESZ;
  const SCR = FONT + 95 * GLYPHSZ, SCR_END = SCR + 16; // number formatting scratch, written right to left
  const UIDRAW = al16(SCR_END);       // header: rect count, glyph count, rect offset, glyph offset
  const RECTS = UIDRAW + 16, GLYPHS = RECTS + MAXRECT * 32, STR = GLYPHS + MAXGLYPH * GLYPHSZ;

  const styleData = new DataView(new ArrayBuffer(names.length * STYLESZ));
  names.forEach((name, i) => {
    const st = styles.get(name)!, o = i * STYLESZ, sc = baked ? st.size / baked.size : 1;
    [st.padX, st.padY, st.gap, sc, (baked?.ascent ?? 0) * sc, ((baked?.ascent ?? 0) + (baked?.descent ?? 0)) * sc, st.radius, st.minW, st.minH]
      .forEach((v, k) => styleData.setFloat32(o + k * 4, v, true));
    // every STATE combination, merged: disabled over pressed over focus over hover over normal
    for (let s = 0; s < 16; s++) {
      const p: Paint = { ...st.paint[0] };
      for (let k = 0; k < 4; k++) if (s & (1 << k)) for (const [key, v] of Object.entries(st.paint[k + 1] ?? {})) if (v !== undefined) (p as any)[key] = v;
      const b = o + SB + s * 16;
      styleData.setUint32(b + BG, p.bg!, true); styleData.setUint32(b + FG, p.fg!, true);
      styleData.setFloat32(b + BW, p.bw!, true); styleData.setUint32(b + BC, p.bc!, true);
    }
  });
  m.data.push([STY, new Uint8Array(styleData.buffer)]);
  if (baked) m.data.push([FONT, new Uint8Array(new Float32Array(baked.glyphs.flat()).buffer)]);
  const strs = new Map<string, number>(), strBytes: number[] = [];

  // ---- the runtime, written as wasm. Tiny structured helpers keep it readable. ----
  type Code = number | Code[];
  const flat = (c: Code[]) => (c as any[]).flat(Infinity) as number[];
  const g = op.get, s = op.set, tee = (k: number) => [0x22, ...u(k)], i32 = op.i32, f = op.f32;
  const ld = (o: number) => op.load(I, o), ldf = (o: number) => op.load(F, o), st = (o: number) => op.store(I, o), stf = (o: number) => op.store(F, o);
  const gg = op.gget, gs = op.gset;
  const IF = (...b: Code[]) => [0x04, 0x40, ...flat(b), 0x0b];
  const IFE = (t: Code[], e: Code[]) => [0x04, 0x40, ...flat(t), 0x05, ...flat(e), 0x0b];
  const LOOP = (...b: Code[]) => [0x02, 0x40, 0x03, 0x40, ...flat(b), 0x0c, 0, 0x0b, 0x0b]; // leave with br_if 1 at loop level
  const EXIT_IF = [0x0d, 1];
  const [add, sub, mul, and, or, xor, shl, eq, ne, lts, gts, ges, gtu, divu, remu, eqz] = [[0x6a], [0x6b], [0x6c], [0x71], [0x72], [0x73], [0x74], [0x46], [0x47], [0x48], [0x4a], [0x4e], [0x4b], [0x6e], [0x70], [0x45]];
  const [fadd, fsub, fmul, fdiv, fmin, fmax, fabs, feq, fne, flt, fgt, fge, cvt, trunc, select, drop, ret] =
    [[0x92], [0x93], [0x94], [0x95], [0x96], [0x97], [0x8b], [0x5b], [0x5c], [0x5d], [0x5e], [0x60], [0xb2], [0xa8], [0x1b], [0x1a], [0x0f]];
  const load8 = [0x2d, 0, 0], store8 = [0x3a, 0, 0];
  const boxAt = (idx: Code[]) => [...flat(idx), ...i32(BOXSZ), ...mul, ...i32(BOX), ...add]; // index on the stack → address
  const mem = (o: number) => [...i32(0), ...ld(o)], memf = (o: number) => [...i32(0), ...ldf(o)];
  // fn("a:i b:f", results, "c:i", v => code): named params and locals; v.a is a's local index
  const fn = (params: string, results: Slot[], locals: string, code: (v: Record<string, number>) => Code[]) => {
    const decl = (t: string) => t.split(/\s+/).filter(Boolean).map(x => x.split(":")).map(([n, k]) => [n, k === "f" ? F : I] as const);
    const all = [...decl(params), ...decl(locals)], v = Object.fromEntries(all.map(([n], i) => [n, i]));
    return m.funcs.push({ type: m.type(decl(params).map(p => p[1]), results), nparams: decl(params).length, locals: all.map(p => p[1]), code: flat(code(v)) } as Func) - 1;
  };
  const gCur = m.globals.push(I) - 1, gCount = m.globals.push(I) - 1, gLast = m.globals.push(I) - 1, gSkip = m.globals.push(I) - 1, gRoots = m.globals.push(I) - 1, gRecent = m.globals.push(I) - 1;
  const call = op.call;
  const two = (o: number, sty: number) => [g(sty), ldf(o), f(2), fmul];
  const gapsOf = (n: number, sty: number) => [g(n), i32(1), sub, i32(0), g(n), i32(0), gts, select, cvt, g(sty), ldf(GAP), fmul]; // max(n-1, 0) * gap

  // input actions: the first input declaring each one
  const action = (name: string, kind: string) => {
    const inp = prog.inputs.find(i => i.actions.some(x => x.name === name && x.kind === kind));
    return inp && a.portCode.get(`${inp.name}.${name}${kind === "pressed" ? "-pressed?" : ""}`);
  };
  const pointCode = action("ui-point", "point"), clickCode = action("ui-click", "pressed"), acceptCode = action("ui-accept", "pressed");
  const nav = ["ui-up", "ui-down", "ui-left", "ui-right"].map(n => action(n, "pressed"));

  // ---- focus: last tick's focusable boxes (the PREV table) are the candidates ----
  const ENT = (i: number) => [g(i), i32(20), mul, i32(PREVE), add]; // prev entry: id x y w h
  const PFL = (i: number) => [g(i), i32(4), mul, i32(PREVF), add, ld(0)];
  const centre = (e: number, o: number) => [g(e), ldf(o), g(e), ldf(o + 8), f(0.5), fmul, fadd]; // o = 4: x, 8: y
  const setFocus = fn("e:i", [], "", v => [
    i32(0), g(v.e), ld(0), st(FOCUS), i32(0), centre(v.e, 4), stf(FCX), i32(0), centre(v.e, 8), stf(FCY)]);
  // nav(dx, dy): with nothing focused, focus the first focusable box; else the nearest one whose centre lies in
  // that direction. Score: distance along the direction + 2 × the gap across it (0 when the boxes overlap
  // across it), as Godot's default neighbours prefer boxes in line. Ties go to the first box in tree order.
  const navFn = fn("dx:f dy:f", [], "i:i cur:i first:i best:i e:i cx:f cy:f cw:f ch:f px:f py:f prim:f score:f bs:f ax:f ay:f", v => [
    i32(-1), s(v.cur), i32(-1), s(v.first), i32(-1), s(v.best),
    LOOP(g(v.i), mem(PREV), ges, EXIT_IF,
      PFL(v.i), i32(FOCUSABLE), and, IF(
        g(v.first), i32(0), lts, IF(g(v.i), s(v.first)),
        ENT(v.i), ld(0), mem(FOCUS), eq, IF(g(v.i), s(v.cur))),
      g(v.i), i32(1), add, s(v.i)),
    g(v.cur), i32(0), lts, IF(g(v.first), i32(0), ges, IF(ENT(v.first), call(setFocus)), ret),
    ENT(v.cur), tee(v.e), ldf(12), s(v.cw), g(v.e), ldf(16), s(v.ch), centre(v.e, 4), s(v.cx), centre(v.e, 8), s(v.cy),
    g(v.dx), fabs, s(v.ax), g(v.dy), fabs, s(v.ay),
    i32(0), s(v.i),
    LOOP(g(v.i), mem(PREV), ges, EXIT_IF,
      PFL(v.i), i32(FOCUSABLE), and, i32(0), ne, g(v.i), g(v.cur), ne, and, IF(
        ENT(v.i), tee(v.e), drop, centre(v.e, 4), g(v.cx), fsub, s(v.px), centre(v.e, 8), g(v.cy), fsub, s(v.py),
        g(v.px), g(v.dx), fmul, g(v.py), g(v.dy), fmul, fadd, tee(v.prim), f(0.5), fgt, IF(
          g(v.px), fabs, g(v.ay), fmul, g(v.py), fabs, g(v.ax), fmul, fadd,
          g(v.e), ldf(12), g(v.cw), fadd, g(v.ay), fmul, g(v.e), ldf(16), g(v.ch), fadd, g(v.ax), fmul, fadd, f(0.5), fmul, fsub,
          f(0), fmax, f(2), fmul, g(v.prim), fadd, s(v.score),
          g(v.best), i32(0), lts, g(v.score), g(v.bs), flt, or, IF(g(v.i), s(v.best), g(v.score), s(v.bs)))),
      g(v.i), i32(1), add, s(v.i)),
    g(v.best), i32(0), ges, IF(ENT(v.best), call(setFocus)),
  ]);
  const press = (k: number) => nav[k] ? [...nav[k]!, ...cvt] : f(0);
  const begin = fn("", [], "dx:f dy:f", v => [
    i32(0), gs(gCount), i32(0), gs(gCur), i32(0), gs(gLast), i32(0), gs(gSkip), i32(0), gs(gRoots), i32(0), gs(gRecent),
    i32(0), mem(FRAME), i32(1), add, st(FRAME),
    nav.some(Boolean) ? [press(1), press(0), fsub, s(v.dy), press(3), press(2), fsub, s(v.dx), // vertical wins on a diagonal
      g(v.dy), f(0), fne, IFE([f(0), g(v.dy), call(navFn)], [g(v.dx), f(0), fne, IF(g(v.dx), f(0), call(navFn))])] : [],
  ]);

  // add(kind, style) -> index, or -1 when the box table is full. The id hashes the parent's id with the child's position.
  const addBox = fn("kind:i sty:i", [I], "idx:i b:i p:i h:i n:i", v => [
    gg(gCount), i32(MAXBOX), ges, IF(i32(-1), ret),
    gg(gCount), s(v.idx), gg(gCount), i32(1), add, gs(gCount),
    boxAt([g(v.idx)]), tee(v.b), i32(0), i32(BOXSZ), [0xfc, 11, 0], // memory.fill
    g(v.b), g(v.kind), st(KIND),
    g(v.b), i32(STY), g(v.sty), i32(STYLESZ), mul, add, st(STYLE),
    g(v.b), gg(gCur), st(PARENT),
    gg(gCur), IFE(
      [boxAt([gg(gCur), i32(1), sub]), tee(v.p), ld(ID), s(v.h), g(v.p), ld(NCH), s(v.n), g(v.p), g(v.n), i32(1), add, st(NCH)],
      [i32(0x811c9dc5 | 0), s(v.h), gg(gRoots), s(v.n), gg(gRoots), i32(1), add, gs(gRoots)]),
    g(v.b), g(v.h), g(v.n), i32(1), add, xor, i32(0x01000193), mul, st(ID),
    g(v.idx), i32(1), add, gs(gRecent),
    g(v.idx),
  ]);
  const open = fn("val:i kind:i sty:i", [], "idx:i", v => [
    g(v.kind), g(v.sty), call(addBox), tee(v.idx), i32(0), lts,
    IFE([gg(gSkip), i32(1), add, gs(gSkip)], [boxAt([g(v.idx)]), g(v.val), st(VAL), g(v.idx), i32(1), add, gs(gCur)]),
  ]);
  const close = fn("", [], "c:i", v => [
    gg(gSkip), IF(gg(gSkip), i32(1), sub, gs(gSkip), ret),
    gg(gCur), tee(v.c), gs(gRecent),
    boxAt([gg(gCur), i32(1), sub]), ld(PARENT), gs(gCur),
    gg(gCur), eqz, IF(g(v.c), gs(gLast)), // a closed root: place applies to it
  ]);
  const text = fn("kind:i sty:i ptr:i len:i val:i", [I], "idx:i b:i", v => [
    g(v.kind), g(v.sty), call(addBox), tee(v.idx), i32(0), ges,
    IF(boxAt([g(v.idx)]), tee(v.b), g(v.ptr), st(TPTR), g(v.b), g(v.len), st(TLEN), g(v.b), g(v.val), st(VAL)),
    g(v.idx),
  ]);
  const label = fn("ptr:i len:i sty:i", [], "", v => [i32(LABEL), g(v.sty), g(v.ptr), g(v.len), i32(0), call(text), drop]);
  const number = fn("x:i sty:i", [], "", v => [i32(NUMBER), g(v.sty), i32(0), i32(0), g(v.x), call(text), drop]);
  // bar(fraction): clamped to 0..1 (NaN is 0), stored as f32 bits in VAL
  const bar = fn("x:f sty:i", [], "", v => [
    i32(BAR), g(v.sty), i32(0), i32(0), g(v.x), f(0), g(v.x), g(v.x), feq, select, f(0), fmax, f(1), fmin, [0xbc], call(text), drop]);
  const flag = fn("bit:i", [], "b:i", v => [gg(gRecent), IF(boxAt([gg(gRecent), i32(1), sub]), tee(v.b), g(v.b), ld(FLAGS), g(v.bit), or, st(FLAGS))]);
  const place = fn("ax:f ay:f mg:f", [], "b:i", v => [
    gg(gLast), IF(boxAt([gg(gLast), i32(1), sub]), tee(v.b), g(v.ax), stf(AX), g(v.b), g(v.ay), stf(AY), g(v.b), g(v.mg), stf(MARGIN)),
  ]);

  // button(ptr, len, enabled, style) -> fired: a click hit-tested against last tick's box with the same id,
  // or ui-accept while it holds the focus. A disabled button draws :disabled, never fires and can't take focus.
  const button = fn("ptr:i len:i on:i sty:i", [I], "idx:i b:i px:f py:f j:i e:i hit:i id:i fired:i", v => [
    i32(BUTTON), g(v.sty), g(v.ptr), g(v.len), i32(0), call(text), tee(v.idx), i32(0), lts, IF(i32(0), ret),
    boxAt([g(v.idx)]), tee(v.b), ld(ID), s(v.id),
    g(v.on), eqz, IF(g(v.b), i32(DISABLED), st(STATE), i32(0), ret),
    g(v.b), i32(FOCUSABLE), st(FLAGS),
    pointCode ? [pointCode, s(v.py), s(v.px),
      LOOP(
        g(v.j), mem(PREV), ges, EXIT_IF,
        g(v.j), i32(20), mul, i32(PREVE), add, tee(v.e), ld(0), g(v.id), eq,
        IF(g(v.px), g(v.e), ldf(4), fge, g(v.px), g(v.e), ldf(4), g(v.e), ldf(12), fadd, flt, and,
          g(v.py), g(v.e), ldf(8), fge, and, g(v.py), g(v.e), ldf(8), g(v.e), ldf(16), fadd, flt, and, s(v.hit), [0x0c, 2]),
        g(v.j), i32(1), add, s(v.j))] : [],
    g(v.hit), clickCode ?? i32(0), and, g(v.id), mem(FOCUS), eq, acceptCode ?? i32(0), and, or, tee(v.fired),
    IF(i32(0), g(v.id), st(PRESSID), i32(0), mem(FRAME), st(PRESSF)),
    g(v.b), g(v.hit), mem(PRESSID), g(v.id), eq, mem(FRAME), mem(PRESSF), sub, i32(PRESS_TICKS), lts, and, i32(2), shl, or, st(STATE),
    g(v.fired),
  ]);

  // fmt(v) -> pointer to its decimal digits, which end at SCR_END
  const fmt = fn("x:i", [I], "p:i n:i", v => [
    i32(SCR_END), s(v.p),
    g(v.x), i32(0), lts, IFE([i32(0), g(v.x), sub, s(v.n)], [g(v.x), s(v.n)]),
    [0x03, 0x40], g(v.p), i32(1), sub, tee(v.p), g(v.n), i32(10), remu, i32(48), add, store8, g(v.n), i32(10), divu, tee(v.n), [0x0d, 0, 0x0b],
    g(v.x), i32(0), lts, IF(g(v.p), i32(1), sub, tee(v.p), i32(45), store8),
    g(v.p),
  ]);
  // the baked row for byte ptr[k]; anything outside ASCII 32..126 draws as '?'
  const glyphOf = (ptr: number, k: number, t: number) =>
    [g(ptr), g(k), add, load8, i32(32), sub, s(t), i32(63 - 32), g(t), g(t), i32(94), gtu, select, i32(GLYPHSZ), mul, i32(FONT), add];
  // textw(ptr, len) -> width in baked px: the sum of the advances (no kerning yet)
  const textw = fn("ptr:i len:i", [F], "k:i w:f t:i", v => [
    LOOP(g(v.k), g(v.len), ges, EXIT_IF, g(v.w), glyphOf(v.ptr, v.k, v.t), ldf(ADV), fadd, s(v.w), g(v.k), i32(1), add, s(v.k)),
    g(v.w),
  ]);
  const textOf = (b: number, kind: number, ptr: number, len: number) => [
    g(kind), i32(NUMBER), eq,
    IFE([g(b), ld(VAL), call(fmt), s(ptr), i32(SCR_END), g(ptr), sub, s(len)], [g(b), ld(TPTR), s(ptr), g(b), ld(TLEN), s(len)]),
  ];

  // end(): measure bottom-up, arrange top-down, keep the boxes for the next tick, then settle the focus
  const layoutFn = fn("", [], "i:i b:i sty:i p:i kind:i n:i ptr:i len:i cols:i rows:i pk:i ps:i k:i found:i near:i tw:f gaps:f cw:f ch:f d:f nd:f", v => {
    const P = (o: number) => [g(v.p), ldf(o)], Bf = (o: number) => [g(v.b), ldf(o)];
    const pad = (o: number) => [g(v.ps), ldf(o)];
    const atLeast1 = (x: number) => [g(x), i32(1), g(x), i32(1), ges, select, s(x)];
    return [
      // ---- measure: each box's minimum size, children before parents (reverse order) ----
      gg(gCount), s(v.i),
      LOOP(
        g(v.i), eqz, EXIT_IF,
        boxAt([g(v.i), i32(1), sub, tee(v.i)]), tee(v.b), ld(STYLE), s(v.sty),
        g(v.b), ld(KIND), s(v.kind), g(v.b), ld(NCH), s(v.n), gapsOf(v.n, v.sty), s(v.gaps),
        g(v.kind), i32(LABEL), ges, IFE(
          [g(v.kind), i32(BAR), lts, IFE(
            [textOf(v.b, v.kind, v.ptr, v.len),
              g(v.b), g(v.ptr), g(v.len), call(textw), g(v.sty), ldf(SCALE), fmul, tee(v.tw), stf(TW),
              g(v.b), g(v.tw), two(PADX, v.sty), fadd, stf(W),
              g(v.b), g(v.sty), ldf(LINEH), two(PADY, v.sty), fadd, stf(H)],
            [g(v.b), two(PADX, v.sty), stf(W), g(v.b), two(PADY, v.sty), stf(H)])],
          [g(v.kind), i32(HBOX), eq, IFE(
            [g(v.b), Bf(A), g(v.gaps), fadd, two(PADX, v.sty), fadd, stf(W), g(v.b), Bf(B), two(PADY, v.sty), fadd, stf(H)],
            [g(v.kind), i32(GRID), eq, IFE(
              // uniform cells: the widest and tallest child (A and B); columns = min(cols, children)
              [g(v.b), ld(VAL), s(v.cols), atLeast1(v.cols),
                g(v.n), g(v.cols), add, i32(1), sub, g(v.cols), divu, s(v.rows),
                g(v.cols), g(v.n), g(v.cols), g(v.n), lts, select, s(v.k),
                g(v.b), g(v.k), cvt, Bf(A), fmul, gapsOf(v.k, v.sty), fadd, two(PADX, v.sty), fadd, stf(W),
                g(v.b), g(v.rows), cvt, Bf(B), fmul, gapsOf(v.rows, v.sty), fadd, two(PADY, v.sty), fadd, stf(H)],
              [g(v.b), Bf(B), two(PADX, v.sty), fadd, stf(W), g(v.b), Bf(A), g(v.gaps), fadd, two(PADY, v.sty), fadd, stf(H)])])]),
        g(v.b), Bf(W), g(v.sty), ldf(MINW), fmax, stf(W), g(v.b), Bf(H), g(v.sty), ldf(MINH), fmax, stf(H), // theme size
        g(v.b), ld(PARENT), IF(
          boxAt([g(v.b), ld(PARENT), i32(1), sub]), tee(v.p), ld(KIND), s(v.pk),
          g(v.pk), i32(HBOX), eq, IFE(
            [g(v.p), P(A), Bf(W), fadd, stf(A), g(v.p), P(B), Bf(H), fmax, stf(B)],
            [g(v.pk), i32(GRID), eq, IFE(
              [g(v.p), P(A), Bf(W), fmax, stf(A), g(v.p), P(B), Bf(H), fmax, stf(B)],
              [g(v.p), P(A), Bf(H), fadd, stf(A), g(v.p), P(B), Bf(W), fmax, stf(B)])]),
          g(v.b), ld(FLAGS), i32(EXPAND), and, IF(g(v.p), g(v.p), ld(NEXP), i32(1), add, st(NEXP))),
      ),
      // ---- arrange: parents first. A is the parent's cursor; B its expand share ----
      i32(0), s(v.i),
      LOOP(
        g(v.i), gg(gCount), ges, EXIT_IF,
        boxAt([g(v.i)]), tee(v.b), ld(STYLE), s(v.sty),
        g(v.b), ld(PARENT), tee(v.p), eqz, IFE(
          // a root: fill takes the viewport less the margin; x = ax * (viewport - w) + margin * (1 - 2 ax), the same for y
          [g(v.b), ld(FLAGS), i32(FILL), and, IF(
            g(v.b), memf(VIEW), Bf(MARGIN), f(2), fmul, fsub, stf(W), g(v.b), memf(VIEW + 4), Bf(MARGIN), f(2), fmul, fsub, stf(H)),
            g(v.b), Bf(AX), memf(VIEW), Bf(W), fsub, fmul, Bf(MARGIN), f(1), Bf(AX), f(2), fmul, fsub, fmul, fadd, stf(X),
            g(v.b), Bf(AY), memf(VIEW + 4), Bf(H), fsub, fmul, Bf(MARGIN), f(1), Bf(AY), f(2), fmul, fsub, fmul, fadd, stf(Y)],
          [boxAt([g(v.p), i32(1), sub]), tee(v.p), ld(STYLE), s(v.ps), g(v.p), ld(KIND), s(v.pk),
            g(v.pk), i32(HBOX), eq, IFE(
              // hbox: at the cursor, filling the height; expand adds the share to the width
              [g(v.b), P(X), pad(PADX), fadd, P(A), fadd, stf(X), g(v.b), P(Y), pad(PADY), fadd, stf(Y),
                g(v.b), P(H), two(PADY, v.ps), fsub, stf(H),
                g(v.b), ld(FLAGS), i32(EXPAND), and, IF(g(v.b), Bf(W), P(B), fadd, stf(W)),
                g(v.p), P(A), Bf(W), fadd, pad(GAP), fadd, stf(A)],
              [g(v.pk), i32(GRID), eq, IFE(
                // grid: cell k = A of the parent; cells share the grid's inner size evenly
                [P(A), trunc, s(v.k), g(v.p), ld(VAL), s(v.cols), atLeast1(v.cols),
                  g(v.p), ld(NCH), s(v.n), g(v.n), g(v.cols), add, i32(1), sub, g(v.cols), divu, s(v.rows),
                  g(v.cols), g(v.n), g(v.cols), g(v.n), lts, select, s(v.n),
                  P(W), two(PADX, v.ps), fsub, gapsOf(v.n, v.ps), fsub, g(v.n), cvt, fdiv, s(v.cw),
                  P(H), two(PADY, v.ps), fsub, gapsOf(v.rows, v.ps), fsub, g(v.rows), cvt, fdiv, s(v.ch),
                  g(v.b), P(X), pad(PADX), fadd, g(v.k), g(v.cols), remu, cvt, g(v.cw), pad(GAP), fadd, fmul, fadd, stf(X),
                  g(v.b), P(Y), pad(PADY), fadd, g(v.k), g(v.cols), divu, cvt, g(v.ch), pad(GAP), fadd, fmul, fadd, stf(Y),
                  g(v.b), g(v.cw), stf(W), g(v.b), g(v.ch), stf(H),
                  g(v.p), P(A), f(1), fadd, stf(A)],
                [g(v.pk), i32(CENTER), eq, IFE(
                  // center: children keep their size (fill stretches across), the stack is centred both ways
                  [g(v.b), ld(FLAGS), i32(FILL), and, IF(g(v.b), P(W), two(PADX, v.ps), fsub, stf(W)),
                    g(v.b), P(X), pad(PADX), fadd, P(W), two(PADX, v.ps), fsub, Bf(W), fsub, f(0.5), fmul, fadd, stf(X),
                    g(v.b), P(Y), pad(PADY), fadd, P(A), fadd, stf(Y),
                    g(v.p), P(A), Bf(H), fadd, pad(GAP), fadd, stf(A)],
                  // vbox, panel, margin: at the cursor, filling the width; expand adds the share to the height
                  [g(v.b), P(X), pad(PADX), fadd, stf(X), g(v.b), P(Y), pad(PADY), fadd, P(A), fadd, stf(Y),
                    g(v.b), P(W), two(PADX, v.ps), fsub, stf(W),
                    g(v.b), ld(FLAGS), i32(EXPAND), and, IF(g(v.b), Bf(H), P(B), fadd, stf(H)),
                    g(v.p), P(A), Bf(H), fadd, pad(GAP), fadd, stf(A)])])])]),
        // this box as a parent: A still holds its children's measured main size; turn it into a cursor
        g(v.b), ld(KIND), s(v.kind), g(v.b), ld(NCH), s(v.n), gapsOf(v.n, v.sty), s(v.gaps),
        g(v.b), ld(NEXP), IF(
          g(v.b), Bf(W), two(PADX, v.sty), fsub, Bf(H), two(PADY, v.sty), fsub, g(v.kind), i32(HBOX), eq, select,
          Bf(A), fsub, g(v.gaps), fsub, f(0), fmax, g(v.b), ld(NEXP), cvt, fdiv, stf(B)),
        g(v.b), Bf(H), two(PADY, v.sty), fsub, Bf(A), fsub, g(v.gaps), fsub, f(0.5), fmul, f(0), fmax, f(0), g(v.kind), i32(CENTER), eq, select, stf(A),
        g(v.i), i32(20), mul, i32(PREVE), add, tee(v.k), g(v.b), ld(ID), st(0),
        g(v.k), Bf(X), stf(4), g(v.k), Bf(Y), stf(8), g(v.k), Bf(W), stf(12), g(v.k), Bf(H), stf(16),
        g(v.i), i32(4), mul, i32(PREVF), add, g(v.b), ld(FLAGS), st(0),
        g(v.i), i32(1), add, s(v.i),
      ),
      i32(0), gg(gCount), st(PREV),
      // ---- focus: keep it on the box with the focused id, else move it to the focusable box nearest its last centre ----
      i32(-1), s(v.found), i32(-1), s(v.near), i32(0), s(v.i),
      LOOP(
        g(v.i), gg(gCount), ges, EXIT_IF,
        boxAt([g(v.i)]), tee(v.b), ld(FLAGS), i32(FOCUSABLE), and, IF(
          g(v.b), ld(ID), mem(FOCUS), eq, IF(g(v.i), s(v.found)),
          Bf(X), Bf(W), f(0.5), fmul, fadd, memf(FCX), fsub, fabs, Bf(Y), Bf(H), f(0.5), fmul, fadd, memf(FCY), fsub, fabs, fadd, s(v.d),
          g(v.near), i32(0), lts, g(v.d), g(v.nd), flt, or, IF(g(v.i), s(v.near), g(v.d), s(v.nd))),
        g(v.i), i32(1), add, s(v.i)),
      g(v.found), i32(0), lts, mem(FOCUS), i32(0), ne, and, g(v.near), i32(0), ges, and, IF(
        g(v.near), s(v.found), i32(0), boxAt([g(v.near)]), ld(ID), st(FOCUS)),
      g(v.found), i32(0), ges, IF(
        boxAt([g(v.found)]), tee(v.b), g(v.b), ld(STATE), i32(FOCUSED), or, st(STATE),
        i32(0), Bf(X), Bf(W), f(0.5), fmul, fadd, stf(FCX), i32(0), Bf(Y), Bf(H), f(0.5), fmul, fadd, stf(FCY)),
    ];
  });

  // rect(x, y, w, h, fill, radius, border, border color, count) -> count
  const rect = fn("x:f y:f w:f h:f fill:i r:f bw:f bc:i rc:i", [I], "a:i", v => [
    g(v.rc), i32(MAXRECT), ges, IF(g(v.rc), ret),
    g(v.rc), i32(32), mul, i32(RECTS), add, tee(v.a), g(v.x), stf(0), g(v.a), g(v.y), stf(4), g(v.a), g(v.w), stf(8), g(v.a), g(v.h), stf(12),
    g(v.a), g(v.fill), st(16), g(v.a), g(v.r), stf(20), g(v.a), g(v.bw), stf(24), g(v.a), g(v.bc), st(28),
    g(v.rc), i32(1), add,
  ]);
  // glyphs(ptr, len, x, baseline, scale, color, count) -> count: one record per visible glyph
  const glyphs = fn("ptr:i len:i x:f y:f sc:f col:i gc:i", [I], "k:i t:i gl:i r:i", v => [
    LOOP(
      g(v.k), g(v.len), ges, EXIT_IF,
      glyphOf(v.ptr, v.k, v.t), s(v.gl),
      g(v.gl), ldf(QW), f(0), fgt, g(v.gc), i32(MAXGLYPH), lts, and, IF(
        g(v.gc), i32(GLYPHSZ), mul, i32(GLYPHS), add, tee(v.r), g(v.x), g(v.gl), ldf(QX), g(v.sc), fmul, fadd, stf(0),
        g(v.r), g(v.y), g(v.gl), ldf(QY), g(v.sc), fmul, fadd, stf(4),
        g(v.r), g(v.gl), ldf(QW), g(v.sc), fmul, stf(8),
        g(v.r), g(v.gl), ldf(QH), g(v.sc), fmul, stf(12),
        [0, 4, 8, 12].map(o => [g(v.r), g(v.gl), ld(U0 + o), st(16 + o)]),
        g(v.r), g(v.col), st(32),
        g(v.gc), i32(1), add, s(v.gc)),
      g(v.x), g(v.gl), ldf(ADV), g(v.sc), fmul, fadd, s(v.x),
      g(v.k), i32(1), add, s(v.k)),
    g(v.gc),
  ]);
  // emit(): the draw export's UI runs. Rects in box order (parents first), then glyphs. Colors come from the
  // style block for the box's STATE: hover, focus, pressed and disabled combined at compile time.
  const emitFn = fn("", [], "i:i b:i sty:i sb:i kind:i ptr:i len:i rc:i gc:i", v => {
    const Bf = (o: number) => [g(v.b), ldf(o)];
    return [
      LOOP(
        g(v.i), gg(gCount), ges, EXIT_IF,
        boxAt([g(v.i)]), tee(v.b), ld(STYLE), s(v.sty), g(v.b), ld(KIND), s(v.kind),
        g(v.sty), i32(SB), add, g(v.b), ld(STATE), i32(16), mul, add, s(v.sb),
        g(v.sb), ld(BG), i32(255), and, i32(0), ne, g(v.sb), ldf(BW), f(0), fgt, g(v.sb), ld(BC), i32(255), and, i32(0), ne, and, or, IF(
          Bf(X), Bf(Y), Bf(W), Bf(H), g(v.sb), ld(BG), g(v.sty), ldf(RADIUS), g(v.sb), ldf(BW), g(v.sb), ld(BC), g(v.rc), call(rect), s(v.rc)),
        // a bar's fill: fg, inside the padding, as wide as the value
        g(v.kind), i32(BAR), eq, Bf(VAL), f(0), fgt, and, IF(
          Bf(X), g(v.sty), ldf(PADX), fadd, Bf(Y), g(v.sty), ldf(PADY), fadd,
          Bf(W), two(PADX, v.sty), fsub, Bf(VAL), fmul, Bf(H), two(PADY, v.sty), fsub,
          g(v.sb), ld(FG), g(v.sty), ldf(RADIUS), f(0), i32(0), g(v.rc), call(rect), s(v.rc)),
        g(v.kind), i32(LABEL), ges, g(v.kind), i32(BAR), lts, and, IF(
          textOf(v.b, v.kind, v.ptr, v.len),
          // buttons center their text; labels and numbers start after the padding
          g(v.ptr), g(v.len),
          Bf(X), Bf(W), Bf(TW), fsub, f(0.5), fmul, g(v.sty), ldf(PADX), g(v.kind), i32(BUTTON), eq, select, fadd,
          Bf(Y), Bf(H), g(v.sty), ldf(LINEH), fsub, f(0.5), fmul, fadd, g(v.sty), ldf(ASC), fadd,
          g(v.sty), ldf(SCALE), g(v.sb), ld(FG), g(v.gc), call(glyphs), s(v.gc)),
        g(v.i), i32(1), add, s(v.i)),
      i32(0), g(v.rc), st(UIDRAW), i32(0), g(v.gc), st(UIDRAW + 4), i32(0), i32(RECTS), st(UIDRAW + 8), i32(0), i32(GLYPHS), st(UIDRAW + 12),
    ];
  });

  const drawDevices = new Set(prog.layers[0]?.entries.filter(e => e.handler.text === "draw-list").map(e => e.device.text));
  const layout: UiLayout = {
    viewport: VIEW, record: VIEW + 8 - a.input, frame: FRAME, focus: FOCUS, state: [FRAME, BOX], prev: PREV, prevFlags: PREVF,
    boxes: BOX, boxBytes: BOXSZ, kinds: KINDS,
    box: { kind: KIND, style: STYLE, parent: PARENT, id: ID, text: TPTR, length: TLEN, value: VAL, x: X, y: Y, w: W, h: H, textWidth: TW, state: STATE, flags: FLAGS },
    styles: names, styleAt: STY, styleBytes: STYLESZ,
    draw: UIDRAW, rects: RECTS, glyphs: GLYPHS, maxRects: MAXRECT, maxGlyphs: MAXGLYPH, rectBytes: 32, glyphBytes: 36,
  };
  const kindOf = (name: string) => styles.get(name)?.kind ?? -1;
  return {
    layout,
    word(ctx: any, tok: Tok, h: UiHelpers): boolean {
      const x = tok.text;
      if (x.startsWith('"')) {
        string(ctx, tok, h);
        const t = x.slice(1, -1);
        if (!strs.has(t)) { strs.set(t, STR + strBytes.length); strBytes.push(...new TextEncoder().encode(t)); }
        h.emit(ctx, i32(strs.get(t)!), i32(new TextEncoder().encode(t).length));
        h.push(ctx, "Text");
        return true;
      }
      const anchor = ANCHORS[x];
      if (anchor) { h.emit(ctx, f(anchor[0]), f(anchor[1])); h.push(ctx, "Anchor"); return true; }
      if (x === "entity-count") { h.emit(ctx, gg(0)); h.push(ctx, I); return true; } // global 0 is n
      // leaves: a kind or a variation of one; button-if / <variation>-if take an enabled flag
      const cond = x.endsWith("-if") && kindOf(x.slice(0, -3)) === BUTTON, name = cond ? x.slice(0, -3) : x, kind = kindOf(name), sty = i32(styleIx.get(name) ?? 0);
      const sig: Record<string, [string[], string[], number[]]> = {
        place: [["Anchor", F], [], call(place)], "ui-frame": [[], [I], [...i32(0), ...ld(FRAME)]],
        fill: [[], [], [...i32(FILL), ...call(flag)]], expand: [[], [], [...i32(EXPAND), ...call(flag)]],
      };
      const w = sig[x] ?? (kind === LABEL ? [["Text"], [], [...sty, ...call(label)]]
        : kind === NUMBER ? [[I], [], [...sty, ...call(number)]]
        : kind === BUTTON ? [cond ? ["Text", "bool"] : ["Text"], ["bool"], [...(cond ? [] : i32(1)), ...sty, ...call(button)]]
        : kind === BAR ? [[F], [], [...sty, ...call(bar)]] : undefined);
      if (!w) return false;
      if ([LABEL, NUMBER, BUTTON].includes(kind) && !baked) throw h.kerr("K110", ctx, `${x} needs a font: declare font body "fonts/InstrumentSans.ttf" 16 and bake it`);
      if (kind === BUTTON && !clickCode && !acceptCode) throw h.kerr("K110", ctx, "button needs input actions ui-point:point and ui-click:pressed (mouse, touch), or ui-accept:pressed (keyboard, gamepad), in an input declaration");
      h.take(ctx, w[0]);
      h.emit(ctx, w[2]);
      h.push(ctx, ...w[1]);
      h.need(ctx);
      return true;
    },
    // [ ... ] vbox: the quotation is inlined between open and close, so it may leave values (a button's bool).
    // n [ ... ] grid takes its column count from the stack.
    container(ctx: any, q: Node[], name: string, h: UiHelpers): boolean {
      const k = kindOf(name);
      if (k < 0 || k >= LABEL) return false;
      h.need(ctx);
      if (k === GRID) h.take(ctx, [I]);
      h.emit(ctx, k === GRID ? [] : i32(0), i32(k), i32(styleIx.get(name)!), call(open));
      const scope = ctx.scope;
      ctx.scope = new Map(scope);
      h.nodes(ctx, q);
      ctx.scope = scope;
      h.emit(ctx, call(close));
      return true;
    },
    // exports: a word that needs +Ui runs one UI frame; a word that needs a draw-list device appends the UI runs
    wrap(needs: Set<string>): number[][] {
      const draws = [...needs].some(n => drawDevices.has(n));
      return [needs.has("Ui") ? call(begin) : [], [...(needs.has("Ui") ? call(layoutFn) : []), ...(draws ? call(emitFn) : [])]];
    },
    end(x: number): number {
      if (strBytes.length) m.data.push([STR, new Uint8Array(strBytes)]);
      return Math.max(x, STR + strBytes.length);
    },
  };
}
