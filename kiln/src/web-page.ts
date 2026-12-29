// Packaging for linked Kiln clients. The optional appearance module is
// compiled and executed at build time. It has no access to the file system.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { linkClient, type Ports } from "../runtime/client";
import type { Meta } from "../runtime/meta";
import type { WebPackage } from "../runtime/web";
import { webGlyphs } from "./web-glyph";
import { webStyle, hex, identifier } from "./web-style";

type Face = { kind: "ttf" | "woff" | "woff2"; bytes: Uint8Array };
export type Faces = Record<string, Face>;
const b64 = (data: Uint8Array) => Buffer.from(data).toString("base64");
const escapeText = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;");

export function pageDesign(faces: Faces = {}) {
  const styles = webStyle(), glyphs = webGlyphs();
  const ids = new Set(["loading"]);
  let title = "Kiln", accent = "#000000", loading = "Loading…";
  let canvas = "", overlays = "";
  const panels: string[] = [], fonts: string[] = [];
  function unique(id: string) {
    if (ids.has(identifier(id))) throw Error("Shell: duplicate id " + id);
    ids.add(id);
    return id;
  }
  const ports: Ports = {
    ...styles.ports, ...glyphs.ports,
    "Shell.title": (name, color, label) => {
      title = escapeText(name); accent = hex(color); loading = escapeText(label);
    },
    "Shell.canvas": (id, label) => {
      if (canvas) throw Error("Shell: duplicate canvas");
      canvas = '<canvas id="' + unique(id) + '" aria-label="' + escapeText(label) + '"></canvas>';
    },
    "Shell.overlays": id => {
      if (overlays) throw Error("Shell: duplicate overlay root");
      overlays = unique(id);
    },
    "Shell.panel": id => {
      if (!overlays) throw Error("Shell: create the overlay root before its panels");
      panels.push('<div id="' + unique(id) + '" hidden></div>');
    },
    "Shell.font": (key, name, lo, hi) => {
      if (!Object.hasOwn(faces, key)) throw Error("Shell: missing font " + key);
      if (lo < 0 || lo > hi || hi > 1000 || (!lo && hi)) throw Error("Shell: invalid font weights");
      const { bytes, kind } = faces[key];
      if (!["ttf", "woff", "woff2"].includes(kind)) throw Error("Shell: unsupported font");
      const weight = lo ? "font-weight:" + lo + (hi === lo ? "" : " " + hi) + ";" : "";
      fonts.push("@font-face{font-family:" + identifier(name) + ";" + weight + "src:url(data:font/" +
        kind + ";base64," + b64(bytes) + ")}");
    },
  };
  return {
    ports,
    finish() {
      const css = styles.finish(), symbols = glyphs.finish();
      const view = canvas || "<canvas></canvas>";
      const ui = overlays ? '<main id="' + overlays + '">' + panels.join("") + "</main>" : "";
      return { title, accent, view, ui, loading, fonts: fonts.join("\n"), css, symbols };
    },
  };
}
export type PageDesign = ReturnType<ReturnType<typeof pageDesign>["finish"]>;

export async function buildAppearance(wasm: Uint8Array, meta: Meta, faces?: Faces) {
  const page = pageDesign(faces);
  const client = await linkClient(wasm, meta, page.ports);
  if (!client.binding.call.appearance) throw Error("Shell: expose appearance ( -- )");
  client.binding.call.appearance();
  return page.finish();
}

export async function standaloneWeb(data: WebPackage, page: PageDesign, notices: string[] = []) {
  const build = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "../runtime/web-entry.ts")],
    target: "browser", format: "iife", minify: true,
  });
  if (!build.success) throw new AggregateError(build.logs, "Kiln web bundle failed");
  const host = (await build.outputs[0].text()).replace(/<\/script/gi, "<\\/script");
  const base = readFileSync(resolve(import.meta.dir, "web-base.css"), "utf8");
  const assets = b64(gzipSync(JSON.stringify(data), { level: 5 }));
  const licenses = notices.map(text => text.replaceAll("-->", "--&gt;")).join("\n\n");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, user-scalable=no">
  <meta name="theme-color" content="${page.accent}">
  <title>${page.title}</title>
  <style>${page.fonts}
${base}
${page.css}</style>
</head>
<body>
  ${page.view}
  ${page.ui}
  <div id="loading" role="status">${page.loading}</div>
  ${page.symbols}
  <script id="assets" type="application/octet-stream">${assets}</script>
  <script>${host}</script>
  <!--
${licenses}
-->
</body>
</html>
`;
}
