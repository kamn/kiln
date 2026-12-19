// The build step for the pages: bundles runtime/ (Bun.build, one IIFE that sets window.Kiln) and embeds it
// into each page with the page's compiled game, its layout (runtime/meta.ts), the font atlas and the source,
// so every page still runs opened as a local file.
//
//   bun run scripts/embed.ts [cubes asteroids physics physics2 walk debugger audio assets ui tiles]   (default: all; also bun run embed)
//
// Markers in a page (each optional except the runtime):
//   <script id="kiln-runtime">…</script>      the runtime bundle
//   /* kiln:wasm */"…"/* /kiln:wasm */       the module, base64        /* kiln:layout */{…}/* /kiln:layout */  its Meta
//   /* kiln:atlas */{…}/* /kiln:atlas */     the SDF font atlas         /* kiln:box3d */"…"/* /kiln:box3d */    Box3D, base64
//   /* kiln:bugs */[…]  /* kiln:builds */{…} walk's bug files and the frozen builds they replay on
//   /* kiln:files */{…}                      every asset file by path, base64 (a .glb baked to .kmesh first; audio's WAVs)
//   /* kiln:plain */"…" /* kiln:plainlayout */{…}   the same source built without `interpolated` (the assets page's check)
//   <code data-k id="kiln-source">…</code>   the source               <script id="kiln-games">…</script>  the debugger's games
import { program } from "../src/modules";
import { compile } from "../src/compile";
import { meta } from "../runtime/meta";
import { bakeGlb } from "./bake-mesh";
import { existsSync, mkdirSync, readdirSync } from "node:fs";

const root = new URL("..", import.meta.url).pathname;
const docs = root + "../docs/";
type Game = { source: string; opts?: object };
const PAGES: Record<string, { page: string; game?: Game; atlas?: boolean; box3d?: boolean; bugs?: string; games?: Record<string, Game>; files?: boolean; plain?: boolean }> = {
  cubes: { page: "kiln-cubes.html", game: { source: "examples/cubes.kiln" }, atlas: true },
  asteroids: { page: "kiln-asteroids.html", game: { source: "examples/asteroids/asteroids.kiln" }, files: true },
  physics: { page: "kiln-physics.html", game: { source: "examples/physics/cubes-physics.kiln" }, atlas: true, box3d: true },
  physics2: { page: "kiln-physics2.html", game: { source: "examples/physics/playground.kiln" }, box3d: true },
  walk: { page: "kiln-walk.html", game: { source: "examples/walk/walk.kiln" }, atlas: true, bugs: "examples/walk/bugs/" },
  audio: { page: "kiln-audio.html", game: { source: "examples/audio/balls.kiln" }, files: true },
  assets: { page: "kiln-assets.html", game: { source: "examples/assets/assets.kiln" }, files: true, plain: true },
  ui: { page: "kiln-ui.html", game: { source: "examples/ui/menu.kiln" }, atlas: true },
  tiles: { page: "kiln-tiles.html", game: { source: "examples/tiles/tiles.kiln" }, files: true },
  debugger: { page: "kiln-debugger.html", games: {
    cubes: { source: "examples/cubes.kiln", opts: { entities: 300, seed: 1 } },
    scenes: { source: "examples/scenes/scenes.kiln", opts: { entities: 1, viewport: [800, 600] } },
  } },
};

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// interpolation is render-only: the assets page runs this build beside the real one and compares hashes
const plain = (src: string) => src.replace(/^(component \S+ .*?) interpolated/gm, "$1");

function build(file: string, edit = (s: string) => s) {
  const source = Bun.file(root + file).text().then(edit), dir = root + file.replace(/[^/]+$/, "");
  return source.then(src => {
    const c = compile(src, { dir });
    if (c.errors.length) throw new Error(`${file}: ${JSON.stringify(c.errors[0])}`);
    if (!WebAssembly.validate(c.bytes!)) throw new Error(`${file}: not valid WebAssembly`);
    return { src, c, wasm: c.bytes!, meta: meta(program(src, dir), c) };
  });
}

let runtime: string | undefined;
export async function bundle() {
  if (runtime) return runtime;
  const out = await Bun.build({ entrypoints: [root + "runtime/index.ts"], target: "browser", format: "iife", minify: true });
  if (!out.success) throw new AggregateError(out.logs, "runtime bundle failed");
  runtime = await out.outputs[0].text();
  if (/<\/script/i.test(runtime)) throw new Error("the runtime bundle contains </script");
  return runtime;
}

export async function embed(name: string) {
  const P = PAGES[name];
  if (!P) throw new Error(`unknown page ${name}; pages: ${Object.keys(PAGES).join(" ")}`);
  let html = await Bun.file(docs + P.page).text();
  const swap = (re: RegExp, value: string) => {
    if (!re.test(html)) throw new Error(`${P.page}: marker not found: ${re}`);
    html = html.replace(re, (_m, a, _b, z) => a + value + z);
  };
  const marker = (k: string, value: string, quoted = false) =>
    swap(quoted ? new RegExp(`(/\\* kiln:${k} \\*/")([^"]*)("/\\* /kiln:${k} \\*/)`) : new RegExp(`(/\\* kiln:${k} \\*/)([^\\n]*?)(/\\* /kiln:${k} \\*/)`), value);
  const script = (id: string, value: string) => {
    if (/<\/script/i.test(value)) throw new Error(`${id}: content contains </script`);
    swap(new RegExp(`(<script id="${id}"[^>]*>)([\\s\\S]*?)(</script>)`), value);
  };
  script("kiln-runtime", await bundle());
  const report: Record<string, unknown> = { ok: true, page: "docs/" + P.page };

  if (P.game) {
    const g = await build(P.game.source);
    mkdirSync(root + "build", { recursive: true });
    await Bun.write(root + "build/" + P.game.source.replace(/^.*\//, "").replace(".kiln", ".wasm"), g.wasm);
    marker("wasm", b64(g.wasm), true);
    marker("layout", JSON.stringify(g.meta));
    swap(/(<code data-k id="kiln-source">)([\s\S]*?)(<\/code>)/, esc(g.src.trimEnd()));
    if (P.files) {
      // every asset the program names; the page opens as a local file, so the bytes are embedded
      const dir = root + P.game.source.replace(/[^/]+$/, ""), files: Record<string, string> = {};
      if (g.meta.assets?.some(a => a.kind === "audio" && !existsSync(dir + a.path))) await import("./make-sounds");
      for (const a of g.meta.assets ?? []) {
        let bytes = new Uint8Array(await Bun.file(dir + a.path).arrayBuffer());
        if (a.kind === "gltf") { bytes = bakeGlb(bytes); a.kind = "mesh"; }   // the page only loads images, .kmesh and audio
        files[a.path] = b64(bytes);
      }
      marker("layout", JSON.stringify(g.meta));
      marker("files", JSON.stringify(files));
      report.assets = (g.meta.assets ?? []).map(a => `${a.handle} ${a.name} ${a.kind} ${Math.round(files[a.path].length * 3 / 4)} B`);
    }
    if (P.plain) {
      const p = await build(P.game.source, plain);
      if (p.meta.columns.join() !== g.meta.columns.join()) throw new Error("the plain build has different columns");
      marker("plain", b64(p.wasm), true);
      marker("plainlayout", JSON.stringify(p.meta));
    }
    Object.assign(report, { wasmBytes: g.wasm.length, pages: g.c.memory!.pages, sourceLines: g.src.split("\n").length });
    if (P.bugs) {
      const dir = root + P.bugs;
      const bugs = await Promise.all(readdirSync(dir).filter(f => f.endsWith(".json")).sort().map(f => Bun.file(dir + f).json()));
      marker("bugs", JSON.stringify(bugs));
      // the frozen builds the bugs reference (examples/walk/freeze.ts); sameLayout: the page can run it as-is
      const builds: Record<string, { wasm: string; sameLayout: boolean }> = {}, L = g.c.memory!.snapshot;
      for (const id of new Set(bugs.map((b: any) => b.build).filter(Boolean))) {
        const bytes = new Uint8Array(await Bun.file(`${dir}builds/${id}/${P.game.source.replace(/^.*\//, "").replace(".kiln", ".wasm")}`).arrayBuffer());
        const frozen = JSON.parse(new TextDecoder().decode(WebAssembly.Module.customSections(new WebAssembly.Module(bytes), "kiln.snapshot")[0]));
        // sameLayout: what the page addresses with this build's meta is where it was (columns, capacity, lifecycle, the
        // UI region's start, where the input record and viewport sit). The state block and the UI region's end may
        // move (a newer compiler's UI state is bigger): the session reads those from the module's own section.
        const same = (k: string) => JSON.stringify(frozen[k]) === JSON.stringify((L as any)[k]);
        builds[id as string] = { wasm: b64(bytes), sameLayout: same("columns") && same("max") && same("life") && frozen.ui?.[0] === (L as any).ui?.[0] };
      }
      marker("builds", JSON.stringify(builds));
      report.bugs = bugs.map(b => b.name);
    }
  }
  if (P.atlas) marker("atlas", JSON.stringify((await Bun.file(root + "fonts/InstrumentSans.sdf.json").json()).atlas));
  if (P.box3d) {
    const box3d = new Uint8Array(await Bun.file(root + "../physics/box3d/box3d-kiln.wasm").arrayBuffer());
    if (!WebAssembly.validate(box3d)) throw new Error("box3d-kiln.wasm is not valid WebAssembly");
    marker("box3d", b64(box3d), true);
    report.box3dBytes = box3d.length;
  }
  if (P.games) {
    const games: Record<string, object> = {};
    for (const [k, g] of Object.entries(P.games)) { const b = await build(g.source); games[k] = { wasm: b64(b.wasm), wasmBytes: b.wasm.length, meta: b.meta, opts: g.opts }; }
    script("kiln-games", JSON.stringify(games));
  }
  await Bun.write(docs + P.page, html);
  return { ...report, runtimeBytes: runtime!.length, pageBytes: html.length };
}

if (import.meta.main) {
  const names = Bun.argv.slice(2);
  for (const n of names.length ? names : Object.keys(PAGES)) console.log(JSON.stringify(await embed(n)));
}
