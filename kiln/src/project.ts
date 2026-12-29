// kiln bindings <file.kiln> -o <out.ts> [--runtime <import path>]: typed host bindings (src/bindings.ts).
// kiln project build|test|package [dir | game.kiln] [--out dir] [--seed S]: one game, one command.
// kiln new <name>: a minimal project to start from.
// Every line of output is one JSON object; compile failures carry the compiler's K-codes, and exit 1.
//
// The project file, <dir>/kiln.json (every key optional; without it the folder's game.kiln, or its one .kiln file):
//   { "name": "tiles", "main": "tiles.kiln", "title": "Tiles",
//     "session": { "init": "reset", "per_tick": ["tick"] },        Session.open options (runtime/session.ts)
//     "renderer": "auto",                                          auto | webgpu | webgl2 | 2d | 3d | canvas | none
//     "raster": "raster.kiln",    renderer canvas: the Kiln raster module that paints shapes, glyphs and stacks
//     "page": "page.html",        a page template instead of the default page: the game goes where it says <!--KILN-->
//     "audio": { "scale": 0.02 }, audio host options (runtime/audio.ts)
//     "kinds": { "tiles": { "ports": ["Screen.tile"], "camera": "Camera.view" } },   built-in record kinds
//     "camera": "Camera.look", "clear": [0, 0, 0], "keys": { "jump": ["Space"] },
//     "host": "host.ts",          a module whose default export is the custom draw hooks, or (g) => hooks (Kiln.game's on)
//     "bindings": "build/game.bindings.ts",   written by build (kiln bindings)
//     "out": "build" }
//   build    compiles to <out>/<name>.wasm and <name>.meta.json (and the bindings)
//   test     every test, prop and contract (debug build) of the game, and of the modules it imports
//   package  <out>/<name>.html: one self-contained page (wasm, assets, runtime, host hooks, a default shell on
//            Kiln.game) that opens from disk
import { compile, type Compiled } from "./compile";
import { program, STD } from "./modules";
import { meta, type Meta } from "../runtime/meta";
import { bindingsSource } from "./bindings";
import { runAll } from "./tests";
import { Raster } from "../runtime/canvas2d";
import { Session } from "../runtime/session";
import { bind } from "../runtime/bind";
import { needsPhysics } from "../runtime/load";
import { defaultKeys } from "../runtime/game";
import type { Bind } from "../runtime/input";
import { meshAsset, scenePackage } from "./spatial";
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";

const RUNTIME = resolve(import.meta.dir, "../runtime");
const out = (o: object) => console.log(JSON.stringify(o));

// compile a game and its host Meta; errors are the compiler's (K-codes), thrown as { errors }
export async function compileGame(file: string, o: { tests?: boolean; contracts?: boolean; drawCursor?: boolean } = {}): Promise<{ src: string; c: Compiled; meta: Meta; dir: string }> {
  const dir = dirname(resolve(file)), src = await Bun.file(file).text();
  const c = compile(src, { dir, ...o });
  if (c.errors.length) throw Object.assign(new Error(`${file}: ${c.errors[0].error ?? "compile error"}`), { errors: c.errors });
  return { src, c, dir, meta: meta(program(src, dir), c) };
}

// std.canvas gets the same Kiln renderer on every target. A project
// may supply its own module with the raster interface instead.
export function rasterPath(p: Project, m: Meta) {
  const custom = p.config.raster;
  if (custom && custom !== "std.raster") return join(p.dir, custom);
  if (custom === "std.raster" || (!p.config.host && ["2d", "3d"].includes(p.config.renderer ?? "2d") &&
      m.records?.some(r => r.device === "Canvas" && r.port === "size"))) return join(STD, "raster.kiln");
}

// the bindings file for a game; runtime: how the file imports kiln/runtime (default: relative to the output)
export async function writeBindings(file: string, to: string, runtime?: string) {
  const g = await compileGame(file);
  let rt = runtime ?? relative(dirname(resolve(to)), RUNTIME);
  if (rt.split("/").filter(x => x === "..").length >= dirname(resolve(to)).split("/").length - 2) rt = RUNTIME; // no common folder: absolute
  if (!rt.startsWith(".") && !rt.startsWith("/")) rt = "./" + rt;
  mkdirSync(dirname(resolve(to)), { recursive: true });
  await Bun.write(to, bindingsSource(g.meta, { hash: g.c.memory!.snapshot.hash, runtime: rt, source: relative(process.cwd(), resolve(file)) }));
  return { ok: true, file, out: to, ports: (g.meta.records ?? []).length, actions: g.meta.inputs.flatMap(i => i.actions).length };
}

export type Project = { dir: string; name: string; main: string; title: string; out: string; config: Record<string, any> };

// Both players paint the 3D view before the Canvas overlay. They must
// agree on one backing size or the first Canvas.size would erase the view.
function hasFixedCanvas(p: Project, m: Meta) {
  return !m.host && m.exports[p.config.draw ?? "draw"]?.args.length === 0 &&
    m.records?.some(r => r.device === "Canvas" && r.port === "size");
}
export function artworkSize(p: Project, session?: Session) {
  const opts = p.config.native ?? {};
  let width = opts.width, height = opts.height;
  if (session && hasFixedCanvas(p, session.m)) {
    session.call(p.config.draw ?? "draw");
    bind(session.sim, session.m).draw.each({
      "Canvas.size"({ x, y }) {
        if ((width ?? x) !== x || (height ?? y) !== y) {
          const fix = `Canvas.size requests ${x}×${y}. Match native.width and native.height or omit them.`;
          throw Object.assign(new Error(fix), { report: { error: "canvas-size", fix } });
        }
        width = x; height = y;
      },
    });
  }
  return { width: width ?? 640, height: height ?? 360 };
}

// a folder with kiln.json, a folder with game.kiln or one .kiln file, or a .kiln file
export async function project(at = ".", outDir?: string): Promise<Project> {
  const p = resolve(at), isFile = existsSync(p) && statSync(p).isFile(), dir = isFile ? dirname(p) : p;
  const cfgPath = join(dir, "kiln.json"), config: Record<string, any> = !isFile && existsSync(cfgPath) ? await Bun.file(cfgPath).json() : {};
  const kilns = existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith(".kiln")) : [];
  const main = isFile ? basename(p) : config.main ?? (kilns.includes("game.kiln") ? "game.kiln" : kilns.length === 1 ? kilns[0] : undefined);
  if (!main || !existsSync(join(dir, main))) throw Object.assign(new Error("no game"), { usage: `${at}: no kiln.json "main", game.kiln or single .kiln file here` });
  const name = isFile ? basename(p, ".kiln") : config.name ?? basename(dir);
  return { dir, main: join(dir, main), name, title: config.title ?? name, out: resolve(outDir ?? join(dir, config.out ?? "build")), config };
}

export async function build(P: Project) {
  const g = await compileGame(P.main, { drawCursor: P.config.renderer === "3d" });
  mkdirSync(P.out, { recursive: true });
  const wasm = join(P.out, P.name + ".wasm");
  await Bun.write(wasm, g.c.bytes!);
  await Bun.write(join(P.out, P.name + ".meta.json"), JSON.stringify(g.meta));
  if (P.config.bindings) await writeBindings(P.main, join(P.dir, P.config.bindings));
  return { g, report: { ok: true, project: P.name, wasm: relative(process.cwd(), wasm), bytes: g.c.bytes!.length, ...(P.config.bindings && { bindings: P.config.bindings }), warnings: g.c.warnings?.length ?? 0 } };
}

// the game's tests (debug build: contracts on) and props, then every imported non-std module's own suite
// (src/tests.ts runAll; results are named module:test)
export async function test(P: Project, o: { seed?: number; runs?: number } = {}) {
  const g = await compileGame(P.main, { tests: true });
  return runAll(P.main, { includeModules: true, compiled: g.c, seed: o.seed ?? 1, runs: o.runs });
}

const KILN = resolve(import.meta.dir, "..");
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
// Every button generated by the default page must reach an actual binding,
// even when the project supplies its own keys or uses more than one axis.
function touchControls(m: Meta, config: Record<string, any>) {
  const keys: Bind = config.keys = structuredClone(config.keys ?? defaultKeys(m));
  const arrows: Record<string, string> = { ArrowLeft: "◀", ArrowRight: "▶", ArrowUp: "▲", ArrowDown: "▼" };
  const buttons = new Map<string,string>();
  function add(codes: string[], name: string, label: string) {
    const id = codes.find(c => c.startsWith("touch:")) ?? "touch:" + name;
    if (!codes.includes(id)) codes.push(id);
    if (!buttons.has(id)) buttons.set(id, `<button data-hold="${esc(id)}" aria-label="${esc(name)}">${esc(label)}</button>`);
  }
  for (const a of m.inputs.flatMap(i => i.actions)) {
    const b = keys[a.name];
    if (!b || a.kind === "point" || /^ui-|click/.test(a.name)) continue;
    if (Array.isArray(b)) add(b, a.name, a.name);
    else for (const dir of ["neg", "pos"] as const) {
      const arrow = b[dir].find(k => Object.hasOwn(arrows, k));
      add(b[dir], a.name + "-" + dir, arrow ? arrows[arrow] : a.name + (dir === "neg" ? " −" : " +"));
    }
  }
  return [...buttons.values()].join("");
}

// one page: the runtime bundle, the game (wasm, meta, files, atlas, Box3D, raster) as JSON, the host hooks, a shell on
// Kiln.game: the default page, or the project's page template with all of that where it says <!--KILN-->
export async function pack(P: Project) {
  const { html, report } = await page(P), file = join(P.out, P.name + ".html");
  const bytes = await Bun.write(file, html);
  return { ok: true, project: P.name, out: relative(process.cwd(), file), bytes, ...report };
}
export async function page(P: Project) {
  const { g } = await build(P), m = g.meta, b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
  const module = new WebAssembly.Module(g.c.bytes! as BufferSource);
  const box3d = needsPhysics(module) ? await Bun.file(join(KILN, "../physics/box3d/box3d-kiln.wasm")).bytes() : undefined;
  let spatial;
  if (P.config.renderer === "3d") {
    const session = hasFixedCanvas(P, m) ? await Session.open(module, m, P.config.session, { box3d }) : undefined;
    const size = artworkSize(P, session);
    spatial = await scenePackage(m, g.dir, size.width, size.height);
  }
  const files: Record<string, string> = {};
  for (const a of m.assets ?? []) {
    if (spatial && meshAsset(a.kind)) continue;
    const path = join(g.dir, a.path);
    if (!existsSync(path)) throw Object.assign(new Error("missing asset"), { report: { error: "missing-asset", asset: a.name, path: relative(process.cwd(), path), fix: `add the file, or remove asset ${a.name}` } });
    const shader = g.c.shaders?.[a.path];
    let bytes = shader ? new TextEncoder().encode(shader) : new Uint8Array(await Bun.file(path).arrayBuffer());
    if (a.kind === "gltf") { bytes = (await import("../scripts/bake-mesh")).bakeGlb(bytes); a.kind = "mesh"; }   // the runtime loads .kmesh
    files[a.path] = b64(bytes);
  }
  let raster: { wasm: string; pages: number } | undefined;
  const rasterFile = rasterPath(P, m);
  if (rasterFile) {
    const r = await compileGame(rasterFile);
    raster = { wasm: b64(r.c.bytes!), pages: r.c.memory!.pages };
    const check = new Raster(new WebAssembly.Module(r.c.bytes! as BufferSource), r.c.memory!.pages);   // every stack decodes
    for (const a of m.assets ?? []) if (a.path.endsWith(".gif")) {
      try { check.decode(Buffer.from(files[a.path], "base64")); }
      catch (e: any) { throw Object.assign(e, { report: { error: "bad-asset", asset: a.name, path: a.path, message: e.message } }); }
    }
  }
  const config = Object.fromEntries(Object.entries(P.config).filter(([k]) =>
    ["session", "renderer", "kinds", "camera", "clear", "keys", "draw", "audio"].includes(k)));
  if (spatial || (raster && !P.config.host && (config.renderer ?? "2d") === "2d")) {
    config.renderer = spatial ? "3d" : "2d";
    if (m.exports.tick) config.session = { per_tick: ["tick"], ...config.session };
  }
  const touch = P.config.page ? "" : touchControls(m, config);
  const game = { wasm: b64(g.c.bytes!), meta: m, files, ...(raster && { raster }),
    ...(spatial && { spatial: { ...spatial, table: Array.from(spatial.table), wasm: b64(spatial.wasm), meshes: b64(spatial.meshes) } }),
    ...(m.ui && { atlas: (await Bun.file(join(KILN, "fonts/InstrumentSans.sdf.json")).json()).atlas }),
    ...(box3d && { box3d: b64(box3d) }),
    config: { name: P.name, ...config } };
  let host = "";
  if (P.config.host) {   // the hooks module, bundled with a stub that hands its default export to the shell
    const entry = join(P.out, ".host-entry.ts");
    await Bun.write(entry, `import host from ${JSON.stringify(resolve(P.dir, P.config.host))};\n(globalThis as any).KilnHost = host;\n`);
    const r = await Bun.build({ entrypoints: [entry], target: "browser", format: "iife", minify: true });
    if (!r.success) throw Object.assign(new Error("host bundle failed"), { report: { error: "host-bundle", host: P.config.host, logs: r.logs.map(String) } });
    host = await r.outputs[0].text();
  }
  const { bundle } = await import("../scripts/embed");
  const script = (s: string) => s.replace(/<\/script/gi, "<\\/script");
  const scripts = `<script id="kiln-runtime">${script(await bundle())}</script>
<script id="kiln-host">${script(host)}</script>
<script id="kiln-game" type="application/json">${JSON.stringify(game).replace(/</g, "\\u003c")}</script>`;
  const report = { wasmBytes: g.c.bytes!.length, assets: new Set(m.assets?.map(a => a.path)).size, ...(box3d && { box3d: true }), ...(host && { host: P.config.host }), ...(raster && { raster: P.config.raster ?? "std.raster" }), ...(spatial && { spatial: "std.raster3d" }), ...(P.config.page && { page: P.config.page }) };
  if (P.config.page) {
    const template = await Bun.file(join(P.dir, P.config.page)).text();
    if (!template.includes("<!--KILN-->")) throw Object.assign(new Error("bad page"), { report: { error: "page-template", page: P.config.page, fix: "put <!--KILN--> where the game's scripts go, at the end of <body>" } });
    return { report, html: template.replace("<!--KILN-->", () => `${scripts}
<script>
const GAME = JSON.parse(document.getElementById("kiln-game").textContent);
Kiln.game({ ...GAME.config, canvas: "gl", wasm: GAME.wasm, meta: GAME.meta, files: GAME.files, raster: GAME.raster, spatial: GAME.spatial, atlas: GAME.atlas, box3d: GAME.box3d,
  on: globalThis.KilnHost && (globalThis.KilnHost.default ?? globalThis.KilnHost) })
  .then(g => { window.kilnGame = g; })
  .catch(e => { Kiln.shell.showMsg(document.title + " could not start: " + e.message, document.getElementById("msg") ? "msg" : "loading"); console.error(e); });
</script>`) };
  }
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover,user-scalable=no">
<title>${esc(P.title)}</title>
<style>
:root { color-scheme: dark; } * { box-sizing: border-box; }
html, body { margin: 0; height: 100%; background: #0b0c0e; color: #c9cdd2; font: 12px/1.4 ui-monospace, monospace; overflow: hidden; overscroll-behavior: none; }
#stage { position: fixed; inset: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left); outline: none; touch-action: none; }
#stage canvas { display: block; width: 100%; height: 100%; }
#hud { position: absolute; right: 8px; top: 8px; display: flex; gap: 10px; align-items: center; background: rgba(0,0,0,.5); padding: 4px 8px; border-radius: 4px; }
#hud button { font: inherit; color: inherit; background: none; border: 1px solid #555; border-radius: 3px; cursor: pointer; }
#msg { position: absolute; inset: 0; display: grid; place-items: center; padding: 16px; text-align: center; pointer-events: none; }
#touch { position: absolute; left: 0; right: 0; bottom: 16px; display: none; flex-wrap: wrap; justify-content: center; gap: clamp(4px, 1vw, 12px); }
.touch #touch:not(:empty) { display: flex; }
.touch #stage.portable { display: grid; grid-template-rows: minmax(0,1fr) auto; }
.touch .portable #gl { min-height: 0; min-width: 0; }
.touch .portable #touch { position: static; padding: 6px; }
.touch .portable #hud span { display: none; }
#touch button { min-width: clamp(44px, 7vw, 68px); min-height: clamp(44px, 12vh, 56px); font: 600 14px system-ui; color: #fff; background: rgba(255,255,255,.14); border: 1px solid rgba(255,255,255,.3); border-radius: 10px; touch-action: none; user-select: none; }
#touch button.on { background: rgba(255,255,255,.35); }
</style></head><body>
<div id="stage" class="${spatial || raster ? "portable" : ""}" tabindex="0" aria-label="${esc(P.title)}. Focus it to play with the keyboard.">
  <canvas id="gl" aria-label="${esc(P.title)}"></canvas>
  <div id="hud"><span><span id="s-fps">0</span> fps</span><span><span id="s-ticks">0</span> ticks</span><button id="fs" aria-label="Full screen">⛶</button></div>
  <div id="msg" hidden></div>
  <div id="touch">${touch}</div>
</div>
${scripts}
<script>
if (matchMedia("(pointer: coarse)").matches) document.documentElement.classList.add("touch");
addEventListener("pointerdown", e => { if (e.pointerType === "touch") document.documentElement.classList.add("touch"); }, { capture: true });
const GAME = JSON.parse(document.getElementById("kiln-game").textContent);
Kiln.game({ ...GAME.config, canvas: "gl", stage: document.getElementById("stage"), wasm: GAME.wasm, meta: GAME.meta, files: GAME.files,
  raster: GAME.raster, spatial: GAME.spatial, atlas: GAME.atlas, box3d: GAME.box3d, on: globalThis.KilnHost && (globalThis.KilnHost.default ?? globalThis.KilnHost), onMsg: Kiln.shell.showMsg })
  .then(g => { window.kilnGame = g; document.getElementById("fs").onclick = () => g.fullscreen(); g.stage.focus(); })
  .catch(e => { Kiln.shell.showMsg("The game could not start: " + e.message); console.error(e); });
</script>
</body></html>
`;
  return { html, report };
}

// kiln new <name>: a square that moves with the arrows, drawn by host.ts on a 2D canvas, with one test
export async function scaffold(at: string, portable: boolean | "3d" = false) {
  const dir = resolve(at), name = basename(dir);
  if (existsSync(dir) && readdirSync(dir).length) throw Object.assign(new Error("exists"), { usage: `${at} exists and is not empty; pick a new name` });
  mkdirSync(dir, { recursive: true });
  if (portable) {
    const files = ["game.kiln", "kiln.json", ...(portable === "3d" ? ["game.play.scenario.json", "sounds/launch.wav", "sounds/hit.wav"] : [])];
    for (const file of files) await Bun.write(join(dir, file), Bun.file(join(KILN, "templates", portable === "3d" ? "3d" : "2d", file)));
    return { ok: true, created: relative(process.cwd(), dir) || ".", files, next: `kiln build ${at} --target web` };
  }
  await Bun.write(join(dir, "kiln.json"), JSON.stringify({ name, main: "game.kiln", title: name, renderer: "2d", host: "host.ts", bindings: "build/game.bindings.ts",
    session: { entities: 1, init: "reset", per_tick: ["tick"] } }, null, 2) + "\n");
  await Bun.write(join(dir, "game.kiln"), `# ${name}: a square that moves with the arrow keys, WASD or a gamepad's d-pad.
# host.ts draws the Screen records on a 2D canvas. kiln project test|build|package in this folder.
const MAX-ENTITIES 1
const SPEED 3.0
component Pos v2 interpolated
input Pad { left:held right:held up:held down:held }
device Screen { clear ( color:u32 -- ) box ( pos:Pos size:v2 color:u32 -- ) }
layer Host Screen draw-list ;

: axis ( neg:bool pos:bool -- f32 )  pos [ 1.0 ] [ 0.0 ] if  neg [ 1.0 ] [ 0.0 ] if  f- ;
system center ( p:Pos -- Pos )  160.0 120.0 Pos ;
system move ( p:Pos -- Pos ) +Pad
  p  Pad.left? Pad.right? axis SPEED f*  Pad.up? Pad.down? axis SPEED f*  v2  v2.add ;
system show ( p:Pos -- ) +Screen  p 32.0 32.0 v2 0xffb000ffu Screen.box ;
: reset ( World -- World )  [ center ] each ;
: tick ( World -- World ) +Pad  [ move ] each ;
: draw ( World -- World ) +Screen  0x15171cffu Screen.clear  [ show ] each ;
export reset tick draw

test right-is-positive { }  [ false true axis ]  =>  { 1.0 } ;
test both-cancel { }  [ true true axis ]  =>  { 0.0 } ;
`);
  await Bun.write(join(dir, "host.ts"), `// Custom draw hooks: one per Screen port, with decoded, typed arguments (kiln bindings writes the types on build).
import type { Draw } from "./build/game.bindings";
const css = (c: number) => "#" + (c >>> 0).toString(16).padStart(8, "0");
export default (g: { ctx2d: CanvasRenderingContext2D | null }): Partial<Draw> => ({
  "Screen.clear"(color) { const c = g.ctx2d!; c.fillStyle = css(color); c.fillRect(0, 0, c.canvas.width, c.canvas.height); },
  "Screen.box"(pos, size, color) { const c = g.ctx2d!; c.fillStyle = css(color); c.fillRect(pos.x - size.x / 2, pos.y - size.y / 2, size.x, size.y); },
});
`);
  return { ok: true, created: relative(process.cwd(), dir) || ".", files: ["kiln.json", "game.kiln", "host.ts"], next: `kiln project package ${at}` };
}

export async function main(argv: string[]): Promise<number> {
  const [cmd, file, ...rest] = argv, flag = (f: string) => { const k = argv.indexOf(f); return k < 0 ? undefined : argv[k + 1]; };
  const usage = "kiln bindings <file.kiln> -o <out.ts> [--runtime path] | kiln project build|test|package [dir|game.kiln] [--out dir] [--seed S] [--runs N] | kiln new <name> [--2d|--3d]";
  let where = file;
  try {
    if (cmd === "bindings") {
      const o = flag("-o");
      if (!file || !o) { out({ error: "usage", fix: usage }); return 2; }
      out(await writeBindings(file, o, flag("--runtime")));
      return 0;
    }
    if (cmd === "new") {
      const names = argv.slice(1).filter(x => x !== "--2d" && x !== "--3d");
      if (names.length !== 1 || names[0].startsWith("-") || argv.length > 3) { out({ error: "usage", fix: usage }); return 2; }
      out(await scaffold(names[0], argv.includes("--3d") ? "3d" : argv.includes("--2d"))); return 0;
    }
    if (cmd === "project" && ["build", "test", "package"].includes(file)) {
      const target = rest[0] && !rest[0].startsWith("--") ? rest[0] : ".", P = await project(target, flag("--out"));
      where = relative(process.cwd(), P.main);
      if (file === "build") { out((await build(P)).report); return 0; }
      if (file === "package") { out(await pack(P)); return 0; }
      const num = (f: string) => flag(f) === undefined ? undefined : Number(flag(f));
      const rs = await test(P, { seed: num("--seed"), runs: num("--runs") });
      for (const r of rs) out(r);
      const failed = rs.filter(r => r.status === "fail").length;
      out({ project: P.name, passed: rs.length - failed, failed });
      return failed ? 1 : 0;
    }
  } catch (e: any) {
    if (e.errors) { for (const x of e.errors) out({ file: where, ...x }); return 1; }
    if (e.report) { out(e.report); return 1; }
    if (e.usage) { out({ error: "usage", fix: e.usage }); return 2; }
    throw e;
  }
  out({ error: "usage", fix: usage });
  return 2;
}
