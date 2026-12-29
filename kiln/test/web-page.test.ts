import { expect, test } from "bun:test";
import { compile } from "../src/compile";
import { meta } from "../runtime/meta";
import { program } from "../src/modules";
import { buildAppearance, pageDesign } from "../src/web-page";
import { webStyle } from "../src/web-style";

const theme = `
use std.page
layer Presentation Style styleSheet Shell webShell Glyph webGlyph ;
: badge ( -- ) +Glyph
  "beacon" 16.0 glyph 1.5 true Glyph.pen
  8.0 8.0 7.0 ring 3.0 1.0 Glyph.dash
  3.0 8.0 lift 7.0 13.0 drawTo 12.0 2.0 drawTo Glyph.path
  Glyph.end ;
: appearance ( -- ) +Shell +Style +Glyph
  "A < B & C" 0x293040 "Wait…" Shell.title
  "canvas" "Plot" Shell.canvas "layer" Shell.overlays "legend" Shell.panel
  "main" "Body" 200 800 Shell.font
  "legend" target
    fixed 2.0 rem 10.0 px Style.maximum Style.top
    0xacfaff rgb Style.ink 20.0 line 0x030405ff rgba clearInk stops Style.paint
    1.0 px 0x130921 rgb border
  500 maxWidth Portrait 0 1 Style.andScreen
    "legend" target "button" direct FocusRing Style.state 32.0 px square
  Style.end
  "fade" Style.motion 0.0 Style.frame 0.0 Style.opacity 100.0 Style.frame 1.0 Style.opacity Style.end
  badge ;
expose appearance`;

test("a separate Kiln module lays out native overlays, vector paths and responsive rules at build time", async () => {
  const c = compile(theme);
  expect(c.errors).toEqual([]);
  const data = await buildAppearance(c.bytes!, meta(program(theme), c), { main: { bytes: new Uint8Array([1, 2, 3]), kind: "woff2" } });
  expect(data.title).toBe("A &lt; B &amp; C");
  expect(data.accent).toBe("#293040");
  expect(data.view).toBe('<canvas id="canvas" aria-label="Plot"></canvas>');
  expect(data.ui).toBe('<main id="layer"><div id="legend" hidden></div></main>');
  expect(data.fonts).toContain("font-weight:200 800;src:url(data:font/woff2;base64,AQID)");
  expect(data.css).toContain("#legend{position:fixed;top:max(2rem,10px);color:#acfaff;");
  expect(data.css).toContain("linear-gradient(20deg,#030405ff,#00000000)");
  expect(data.css).toContain("@media (max-width:500px) and (orientation:portrait)");
  expect(data.css).toContain("#legend>button:focus-visible{width:32px;height:32px}");
  expect(data.css).toContain("@keyframes fade");
  expect(data.symbols).toContain('<template id="beacon">');
  expect(data.symbols).toContain('stroke-dasharray="3 1"');
  expect(data.symbols).toContain('d="M3 8 L7 13 L12 2"');
});

test("a brush cannot be used as a length", () => {
  const c = compile(theme.replace("0xacfaff rgb Style.ink", "0xacfaff rgb Style.width"));
  expect(c.errors.length).toBeGreaterThan(0);
  expect(JSON.stringify(c.errors)).toContain("Measure");
});

test("page bindings reject malformed scopes, conflicting ids, unknown fonts and markup in names", () => {
  const p = pageDesign(), ports = p.ports;
  expect(() => ports["Style.start"]("</style>", "ClassName")).toThrow(/Invalid UI name/);
  expect(() => ports["Glyph.begin"]("x\">", { x: 0, y: 0 }, { x: 1, y: 1 })).toThrow(/Invalid UI name/);
  expect(() => ports["Shell.font"]("missing", "Font", 0, 0)).toThrow(/missing font/);
  ports["Shell.canvas"]("plot", 'Chart "1"');
  ports["Shell.overlays"]("panels");
  expect(() => ports["Shell.panel"]("plot")).toThrow(/duplicate id/);
  expect(p.finish().view).toContain("&quot;1&quot;");
  const s = webStyle();
  expect(() => s.ports["Style.opacity"](1)).toThrow(/target/);
  s.ports["Style.screen"]("MaxWidth", 500, 1);
  expect(() => s.finish()).toThrow(/unclosed/);
});

test("glyph paths and gradient declarations cannot silently leak to the next rule", () => {
  const p = pageDesign(), v = { x: 1, y: 1 };
  p.ports["Glyph.begin"]("trace", v, v);
  p.ports["Glyph.move"](v);
  expect(() => p.ports["Glyph.end"]()).toThrow(/path/);
  const s = webStyle();
  s.ports["Style.root"]();
  s.ports["Style.linear"](45, false);
  expect(() => s.ports["Style.paint"]()).toThrow(/stops/);
  expect(() => s.finish()).toThrow(/gradient/);
});
