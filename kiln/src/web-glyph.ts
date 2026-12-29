// Vector templates from std.page. All text is an identifier or a number.
// Geometry is compiled once. The browser can clone any glyph with Dom.stamp.
import type { Ports } from "../runtime/client";
import { decimal, identifier } from "./web-style";

type Point = { x: number; y: number };
const xy = (p: Point) => decimal(p.x) + " " + decimal(p.y);
const weight = (n: number) => n > 0 ? 'stroke="currentColor" stroke-width="' + decimal(n) + '"' : 'stroke="none"';
export function webGlyphs() {
  const templates = new Map<string, string>();
  let id = "", svg = "", shape = "", depth = 0;
  let path: string[] = [];
  function check(ok: unknown, problem: string) {
    if (!ok) throw Error("Glyph " + id + ": " + problem);
  }
  function commit() {
    check(id && !path.length, "finish the current path");
    if (shape) svg += shape + "/>";
    shape = "";
  }
  function attribute(value: string) {
    check(shape && !path.length, "expected a shape before its attributes");
    shape += " " + value;
  }
  function command(cmd: string, arg = "") {
    check(id && (cmd === "M" || path.length), "start a path with a move");
    path.push(cmd + arg);
  }
  const ports: Ports = {
    "Glyph.begin": (name, at, size) => {
      check(!id && !templates.has(name), "missing end or duplicate glyph");
      check(size.x > 0 && size.y > 0, "invalid view size");
      id = identifier(name);
      svg = '<template id="' + id + '"><svg viewBox="' + xy(at) + " " + xy(size) + '" aria-hidden="true" fill="none">';
    },
    "Glyph.end": () => {
      commit();
      check(!depth, "unclosed group");
      templates.set(id, svg + "</svg></template>");
      id = svg = "";
    },
    "Glyph.pen": (width, round) => {
      check(id && svg.endsWith('fill="none">') && !shape && !path.length, "place the pen after begin");
      svg = svg.slice(0, -1) + " " + weight(width) + (round ? ' stroke-linejoin="round" stroke-linecap="round">' : ">");
    },
    "Glyph.inheritFill": () => {
      check(id && !shape && !path.length && !depth, "set the fill before drawing shapes");
      svg = svg.replace(' fill="none"', "");
    },
    "Glyph.group": (point, outline) => {
      commit(); depth++;
      svg += '<g transform="translate(' + xy(point) + ')"' + (outline ? ' stroke="currentColor">' : ">");
    },
    "Glyph.ungroup": () => {
      commit(); check(depth > 0, "stray ungroup"); depth--; svg += "</g>";
    },
    "Glyph.disc": (p, r) => {
      commit(); check(r >= 0, "negative radius");
      shape = '<circle cx="' + decimal(p.x) + '" cy="' + decimal(p.y) + '" r="' + decimal(r) + '"';
    },
    "Glyph.rect": (p, size, r) => {
      commit(); check(size.x >= 0 && size.y >= 0 && r >= 0, "invalid rectangle");
      shape = '<rect x="' + decimal(p.x) + '" y="' + decimal(p.y) + '" width="' + decimal(size.x) +
        '" height="' + decimal(size.y) + '" rx="' + decimal(r) + '"';
    },
    "Glyph.move": end => command("M", xy(end)),
    "Glyph.line": end => command("L", xy(end)),
    "Glyph.curve": (a, b, end) => command("C", [a, b, end].map(xy).join(" ")),
    "Glyph.arc": (radius, angle, large, sweep, p) =>
      command("A", [xy(radius), decimal(angle), +large, +sweep, xy(p)].join(" ")),
    "Glyph.join": () => command("Z"),
    "Glyph.path": () => {
      check(path.length, "empty path");
      const d = path.join(" ");
      path = []; commit();
      shape = '<path d="' + d + '"';
    },
    "Glyph.fill": () => attribute('fill="currentColor"'),
    "Glyph.stroke": w => attribute(weight(w)),
    "Glyph.id": value => attribute('id="' + identifier(value) + '"'),
    "Glyph.tag": value => attribute('class="' + identifier(value) + '"'),
    "Glyph.length": n => attribute('pathLength="' + decimal(n) + '"'),
    "Glyph.dash": (a, b) => attribute('stroke-dasharray="' + [a, b].map(decimal).join(" ") + '"'),
    "Glyph.dashPair": (a, b, c, d) => attribute('stroke-dasharray="' + [a, b, c, d].map(decimal).join(" ") + '"'),
  };
  return {
    ports,
    finish() {
      check(!id, "missing end");
      return [...templates.values()].join("\n");
    },
  };
}
