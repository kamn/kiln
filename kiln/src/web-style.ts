// Build adapter for std.style. This module is never bundled with the player.
import type { Ports } from "../runtime/client";

const measurements: Record<string, string> = {
  width: "width", height: "height", minWidth: "min-width", minHeight: "min-height",
  maxWidth: "max-width", maxHeight: "max-height", inset: "inset", top: "top",
  bottom: "bottom", right: "right", left: "left", padTop: "padding-top",
  padBottom: "padding-bottom", padLeft: "padding-left", padRight: "padding-right",
  padBlock: "padding-block", marginTop: "margin-top", marginBottom: "margin-bottom",
  marginLeft: "margin-left", marginRight: "margin-right", gap: "gap",
  tracking: "letter-spacing", size: "font-size", radius: "border-radius",
  leftThickness: "border-left-width", focusOffset: "outline-offset",
};
const paints: Record<string, string> = {
  ink: "color", ground: "background", borderInk: "border-color", topInk: "border-top-color",
  rightInk: "border-right-color", bottomInk: "border-bottom-color",
  leftInk: "border-left-color", stroke: "stroke", fill: "fill", accent: "accent-color",
};
const scalar: Record<string, string> = {
  lineHeight: "line-height", strokeWidth: "stroke-width", aspect: "aspect-ratio",
  opacity: "opacity", level: "z-index", weight: "font-weight", column: "grid-column",
  rowIndex: "grid-row", order: "order",
};
const preset: Record<string, [string, string]> = {
  UseFixed: ["position", "fixed"],
  UseAbsolute: ["position", "absolute"],
  UseRelative: ["position", "relative"],
  UseFlowPosition: ["position", "static"],
  UseBlock: ["display", "block"],
  UseGrid: ["display", "grid"],
  UseFlex: ["display", "flex"],
  UseHide: ["display", "none"],
  UseInlineFlex: ["display", "inline-flex"],
  UseInlineGrid: ["display", "inline-grid"],
  UseVertical: ["flex-direction", "column"],
  UseReverseRow: ["flex-direction", "row-reverse"],
  UseReverseColumn: ["flex-direction", "column-reverse"],
  UseHorizontal: ["flex-direction", "row"],
  UseCenterItems: ["place-items", "center"],
  UseAlignCenter: ["align-items", "center"],
  UseStretch: ["align-items", "stretch"],
  UseAlignStart: ["align-items", "flex-start"],
  UseAlignEnd: ["align-items", "flex-end"],
  UseJustifyCenter: ["justify-content", "center"],
  UseJustifyStart: ["justify-content", "flex-start"],
  UseJustifyEnd: ["justify-content", "flex-end"],
  UseSpread: ["justify-content", "space-between"],
  UseDistribute: ["justify-content", "space-around"],
  UseCenterText: ["text-align", "center"],
  UseTextLeft: ["text-align", "left"],
  UseTextRight: ["text-align", "right"],
  UseMiddle: ["vertical-align", "middle"],
  UseSingleLine: ["white-space", "nowrap"],
  UseUppercase: ["text-transform", "uppercase"],
  UseKeepCase: ["text-transform", "none"],
  UseBalance: ["text-wrap", "balance"],
  UseTabular: ["font-variant-numeric", "tabular-nums"],
  UseClipText: ["background-clip", "text"],
  UseGrab: ["cursor", "grab"],
  UseGrabbing: ["cursor", "grabbing"],
  UsePointer: ["cursor", "pointer"],
  UseOriginCenter: ["transform-origin", "center"],
  UseOriginLeft: ["transform-origin", "left center"],
  UseOriginTopLeft: ["transform-origin", "top left"],
  UseOriginBottomRight: ["transform-origin", "bottom right"],
  UseInteractive: ["pointer-events", "auto"],
  UsePassThrough: ["pointer-events", "none"],
  UseDirectTouch: ["touch-action", "none"],
  UsePanVertical: ["touch-action", "pan-y"],
  UseTap: ["touch-action", "manipulation"],
  UseContainScroll: ["overscroll-behavior", "none"],
  UseScroll: ["overflow", "auto"],
  UseClip: ["overflow", "hidden"],
  UseUnclip: ["overflow", "visible"],
  UseThinScroll: ["scrollbar-width", "thin"],
  UseNormalScroll: ["scrollbar-width", "auto"],
  UseFit: ["object-fit", "contain"],
  UseCover: ["object-fit", "cover"],
  UseStrokeFirst: ["paint-order", "stroke fill"],
  UseMoving: ["will-change", "transform"],
  UseDecorate: ["content", "''"],
  UseAutoAspect: ["aspect-ratio", "auto"],
  UseNoShrink: ["flex-shrink", "0"],
  UseGrow: ["flex", "1"],
  UseInheritInk: ["color", "inherit"],
  UseNoFill: ["fill", "none"],
  UseNoTransform: ["transform", "none"],
  UseNoGround: ["background", "none"],
  UseNoFilter: ["filter", "none"],
  UseNoShadow: ["box-shadow", "none"],
  UseNoBorder: ["border", "0"],
  UseNoOutline: ["outline", "0"],
};

// Values cross the Wasm boundary as opaque handles. Numbers and names are
// validated here so a game never has to assemble an escaped CSS expression.
type Ref = { id: number };
function table(kind: string) {
  const values: string[] = [];
  return {
    push(value: string): Ref { return { id: values.push(value) }; },
    get({ id }: Ref) {
      if (!Number.isInteger(id) || id < 1 || id > values.length) throw Error("Style: unknown " + kind);
      return values[id - 1];
    },
  };
}
export function identifier(name: string) {
  if (!/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(name)) throw Error("Invalid UI name: " + name);
  return name;
}
export function decimal(n: number) {
  if (!Number.isFinite(n)) throw Error("Expected a finite UI number");
  return String(+n.toFixed(5));
}
export function hex(value: number, digits = 6) {
  if (value < 0 || value >= 16 ** digits || !Number.isInteger(value)) throw Error("Invalid colour");
  return "#" + value.toString(16).padStart(digits, "0");
}
function key<T>(map: Record<string, T>, name: string) {
  if (!Object.hasOwn(map, name)) throw Error("Style: unknown option " + name);
  return map[name];
}
function query(constraint: string, a: number, b: number) {
  if (constraint === "Portrait" || constraint === "Landscape")
    return "(orientation:" + constraint.toLowerCase() + ")";
  if (a <= 0 || b <= 0) throw Error("Style: nonpositive screen size");
  const bound = key({ MaxWidth: "max-width", MaxHeight: "max-height", MinWidth: "min-width",
    MinHeight: "min-height", MaxAspect: "max-aspect-ratio", MinAspect: "min-aspect-ratio" }, constraint);
  return "(" + bound + ":" + a + (constraint.endsWith("Aspect") ? "/" + b : "px") + ")";
}
const suffixes = {
  FocusRing: ":focus-visible", Hover: ":hover", Pressing: ":active", On: '[aria-pressed="true"]',
  Off: '[aria-pressed="false"]', FirstChild: ":first-child", LastChild: ":last-child",
  Before: "::before", After: "::after", Unmarked: ':is(:not([class]),[class=""])',
};
const channel = { Tint: "color", Backdrop: "background", Transform: "transform", Effect: "filter", Dash: "stroke-dasharray", Fade: "opacity" };
const edge = { AllEdges: "border", TopEdge: "border-top", BottomEdge: "border-bottom", LeftEdge: "border-left",
  RightEdge: "border-right", BlockEdges: "border-block", Outline: "outline", GlyphEdge: "-webkit-text-stroke" };
const escapeTarget = (name: string, role: string) => key({ ClassName: ".", ElementId: "#", TagName: "" }, role) + identifier(name);

// Build one stylesheet per page. No compiler, layout tree or theme interpreter
// is shipped to the browser. Its native controls use the generated rules.
export function webStyle() {
  const measure = table("measure"), color = table("ink");
  const size = measure.get, ink = color.get;
  const families = new Map<string, string>();
  const output: string[] = [];
  let scope = "", selector = "", another = false;
  const declarations = new Map<string, string>();
  let brush = "", stops: string[] = [], vertices: string[] = [];
  function check(value: unknown, message: string) {
    if (!value) throw Error("Style: " + message + (selector ? " in " + selector : ""));
  }
  function put(prop: string, value: string, separator?: string) {
    check(selector && !another, "expected a target before " + prop);
    if (prop === "background-clip") declarations.set("-webkit-background-clip", value);
    const prev = declarations.get(prop);
    declarations.set(prop, prev && separator ? prev + separator + value : value);
  }
  function closeRule() {
    check(!another && !brush && !stops.length, "incomplete group or gradient");
    if (!selector) return;
    if (vertices.length) {
      check(vertices.length >= 3, "a clip polygon needs at least three vertices");
      put("clip-path", "polygon(" + vertices.join(",") + ")");
      vertices = [];
    }
    check(declarations.size, "empty rule");
    output.push(selector + "{" + [...declarations].map(([prop, value]) => prop + ":" + value).join(";") + "}");
    declarations.clear();
    selector = "";
  }
  function start(target: string) {
    if (another) { selector += "," + target; another = false; }
    else { closeRule(); selector = target; }
  }
  function amend(text: string) {
    check(selector && !another && !declarations.size, "expected an unfinished target");
    selector += text;
  }
  function group(name: string) {
    closeRule();
    check(!scope, "close the preceding group with Style.end");
    scope = name;
    output.push(name + "{");
  }
  function extend(condition: string, join: string) {
    check(scope.startsWith("@media") && !selector, "expected a screen condition");
    scope += join + condition;
    output[output.length - 1] = scope + "{";
  }
  function gradient(name: string, first?: string) {
    check(!brush, "finish the preceding gradient");
    brush = name + "(" + (first ? first + "," : "");
  }
  function finish(prop: string) {
    check(brush && stops.length > 1, "a gradient needs at least two stops");
    put(prop, brush + stops.join(",") + ")", ",");
    brush = ""; stops = [];
  }
  function family(name: string) {
    return families.get(name) ?? (identifier(name) + ",sans-serif");
  }
  const ports: Ports = {
    "Style.root": () => start(":root"),
    "Style.start": (name, role) => start(escapeTarget(name, role)),
    "Style.also": () => { amend(""); another = true; },
    "Style.within": (name, role, direct) => amend((direct ? ">" : " ") + escapeTarget(name, role)),
    "Style.tagged": name => amend("." + identifier(name)),
    "Style.excluding": name => amend(":not(." + identifier(name) + ")"),
    "Style.state": name => amend(key(suffixes, name)),
    "Style.data": (name, value, negated) => {
      const test = '[data-' + identifier(name) + '="' + identifier(value) + '"]';
      amend(negated ? ":not(" + test + ")" : test);
    },
    "Style.childIndex": n => amend(":nth-child(" + n + ")"),
    "Style.screen": (c, a, b) => group("@media " + query(c, a, b)),
    "Style.andScreen": (c, a, b) => extend(query(c, a, b), " and "),
    "Style.orScreen": (c, a, b) => extend(query(c, a, b), ","),
    "Style.end": () => {
      closeRule();
      check(scope, "unexpected end");
      output.push("}"); scope = "";
    },
    "Style.motion": name => group("@keyframes " + identifier(name)),
    "Style.frame": percent => {
      check(scope.startsWith("@keyframes") && percent >= 0 && percent <= 100, "invalid key frame");
      start(decimal(percent) + "%");
    },
    "Style.animate": (name, ms, easing, mode) => {
      check(ms >= 0, "negative animation duration");
      const curve = key({ Linear: "linear", Ease: "ease", EaseIn: "ease-in", EaseOut: "ease-out", EaseInOut: "ease-in-out" }, easing);
      put("animation", identifier(name) + " " + ms + "ms " + curve + key({ Once: "", Hold: " both", Loop: " infinite" }, mode), ",");
    },
    "Style.transition": (name, ms, delay) => {
      check(ms >= 0, "negative transition duration");
      put("transition", key(channel, name) + " " + ms + "ms " + delay + "ms", ",");
    },
    "Style.unit": (n, unit) => measure.push(decimal(n) + key({ Pixels: "px", RootEm: "rem", LocalEm: "em", Percent: "%",
      ViewWidth: "vw", ViewHeight: "vh", Degrees: "deg" }, unit)),
    "Style.special": n => measure.push(key({ SafeTop: "env(safe-area-inset-top)", SafeBottom: "env(safe-area-inset-bottom)",
      SafeLeft: "env(safe-area-inset-left)", SafeRight: "env(safe-area-inset-right)", Automatic: "auto", Natural: "max-content" }, n)),
    "Style.minimum": (a, b) => measure.push("min(" + size(a) + "," + size(b) + ")"),
    "Style.maximum": (a, b) => measure.push("max(" + size(a) + "," + size(b) + ")"),
    "Style.clamp": (a, b, c) => measure.push("clamp(" + [a, b, c].map(size).join(",") + ")"),
    "Style.minus": (a, b) => measure.push("calc(" + size(a) + " - " + size(b) + ")"),
    "Style.plus": (a, b) => measure.push("calc(" + size(a) + " + " + size(b) + ")"),
    "Style.variable": n => measure.push("var(--" + identifier(n) + ")"),
    "Style.define": (name, v) => put("--" + identifier(name), size(v)),
    "Style.rgb": v => color.push(hex(v)),
    "Style.rgba": v => color.push(hex(v, 8)),
    "Style.alpha": (v, a) => color.push("rgba(" + [v >>> 16, (v >>> 8) & 255, v & 255, decimal(a)].join(",") + ")"),
    "Style.current": () => color.push("currentColor"),
    "Style.tint": n => color.push("var(--" + identifier(n) + ")"),
    "Style.defineInk": (name, v) => put("--" + identifier(name), ink(v)),
    "Style.set": choice => put(...key(preset, choice)),
    "Style.padding": (...edges) => put("padding", edges.map(size).join(" ")),
    "Style.margin": (...edges) => put("margin", edges.map(size).join(" ")),
    "Style.gaps": (y, x) => put("gap", size(y) + " " + size(x)),
    "Style.columns": (a, b) => put("grid-template-columns", decimal(a) + "fr " + decimal(b) + "fr"),
    "Style.equalColumns": (n, fluid) => {
      check(n > 0, "expected a positive grid column count");
      put("grid-template-columns", "repeat(" + n + "," + (fluid ? "minmax(0,1fr)" : "1fr") + ")");
    },
    "Style.rowSpan": n => put("grid-row", "span " + n),
    "Style.edge": (side, w, c) => put(key(edge, side), size(w) + (side === "GlyphEdge" ? " " : " solid ") + ink(c)),
    "Style.scrollColors": (a, b) => put("scrollbar-color", ink(a) + " " + ink(b)),
    "Style.fontStack": (name, first, fallback) => {
      families.set(identifier(name), [identifier(first), ...(fallback ? [identifier(fallback)] : []), "sans-serif"].join(","));
    },
    "Style.family": n => put("font-family", family(n)),
    "Style.font": (weight, h, line, face) =>
      put("font", weight + " " + size(h) + (line ? "/" + decimal(line) : "") + " " + family(face)),
    "Style.dashes": (a, b) => put("stroke-dasharray", decimal(a) + " " + decimal(b)),
    "Style.move": (x, y) => put("transform", "translate(" + size(x) + "," + size(y) + ")", " "),
    "Style.scale": v => put("transform", "scale(" + decimal(v) + ")", " "),
    "Style.rotate": v => put("transform", "rotate(" + decimal(v) + "deg)", " "),
    "Style.skew": v => put("transform", "skewX(" + decimal(v) + "deg)", " "),
    "Style.brightness": v => put("filter", "brightness(" + decimal(v) + ")", " "),
    "Style.saturation": v => put("filter", "saturate(" + decimal(v) + ")", " "),
    "Style.shadow": (x, y, blur, spread, c, inset) => put("box-shadow",
      (inset ? "inset " : "") + [x, y, blur, spread].map(size).join(" ") + " " + ink(c), ","),
    "Style.textShadow": (x, y, blur, c) => put("text-shadow", [x, y, blur].map(size).join(" ") + " " + ink(c), ","),
    "Style.cast": (x, y, blur, c) => put("filter", "drop-shadow(" + [x, y, blur].map(size).join(" ") + " " + ink(c) + ")", " "),
    "Style.vertex": (x, y) => { vertices.push(size(x) + " " + size(y)); },
    "Style.linear": (degrees, repeat) => gradient((repeat ? "repeating-" : "") + "linear-gradient", decimal(degrees) + "deg"),
    "Style.radial": (x, y, circle) => gradient("radial-gradient", (circle ? "circle" : "ellipse") + " at " + size(x) + " " + size(y)),
    "Style.conic": repeat => gradient((repeat ? "repeating-" : "") + "conic-gradient"),
    "Style.stop": c => { stops.push(ink(c)); },
    "Style.stopAt": (c, m) => { stops.push(ink(c) + " " + size(m)); },
    "Style.band": (c, a, b) => { stops.push(ink(c) + " " + size(a) + " " + size(b)); },
    "Style.paint": () => finish("background"),
    "Style.mask": () => finish("mask-image"),
  };
  for (const [name, prop] of Object.entries(measurements)) ports["Style." + name] = v => put(prop, size(v));
  for (const [name, prop] of Object.entries(paints)) ports["Style." + name] = v => put(prop, ink(v));
  for (const [name, prop] of Object.entries(scalar)) ports["Style." + name] = v => put(prop, decimal(v));
  return {
    ports,
    finish() {
      closeRule();
      check(!scope, "unclosed " + scope);
      return output.join("\n");
    },
  };
}
