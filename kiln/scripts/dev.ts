// Watch mode: `bun run dev [file.kiln] [--port 5173]` (default examples/cubes.kiln).
// Serves docs/kiln-cubes.html with the dev client injected, so the page loads its wasm from this server
// (opened as a file, it still runs its embedded build). Watches the .kiln files next to the source and
// every file it imports (use, src/modules.ts), recompiles on change and pushes each new build over Server-Sent Events; the page migrates its state
// (src/migrate.ts) and swaps instances between frames. Compile errors are pushed too and shown as an
// overlay while the old build keeps running.
//
//   GET /              the page            GET /build    the current build (wasm base64, memory layout, meta)
//   GET /dev-client.js the bundled client  GET /events   SSE: "build" and "compile-error" events
//
// The page is the cubes page: a source keeps working there as long as it keeps cubes' ABI
// (exports tick/draw/steer, the 32-byte cube draw record, the Pad record, MAX-ENTITIES). layout is the
// runtime's Meta (runtime/meta.ts), the same JSON the page has embedded.
import { watch, readFileSync } from "node:fs";
import { dirname, resolve, relative } from "node:path";
import { imports } from "../src/modules";
import { build as buildKiln, type Build } from "../src/reload";
import { migrate, summary } from "../src/migrate";
import { frame, payloadBytes, SnapshotError } from "../src/snapshot";
import { parse } from "../src/parse";
import { meta } from "../runtime/meta";

const root = resolve(import.meta.dir, "..");
const args = process.argv.slice(2), flag = (k: string) => { const i = args.indexOf(k); return i < 0 ? undefined : args.splice(i, 2)[1]; };
const port = Number(flag("--port") ?? 5173);
const file = resolve(args[0] ?? root + "/examples/cubes.kiln");
const page = resolve(root, "../docs/kiln-cubes.html");

const client = await Bun.build({ entrypoints: [root + "/scripts/dev-client.ts"], target: "browser", format: "iife", minify: false });
if (!client.success) throw new AggregateError(client.logs, "dev-client bundle failed");
const clientJs = await client.outputs[0].text();

type Msg = { version: number; file: string; wasm: string; layout: object; meta: Build["meta"]; report?: object; summary?: string };
let version = 0, current: { msg: Msg; bytes: Uint8Array } | null = null, errors: { file: string; errors: unknown[] } | null = null;
const streams = new Set<ReadableStreamDefaultController>();
const enc = new TextEncoder();
const sse = (c: ReadableStreamDefaultController, event: string, data: unknown) => c.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
const broadcast = (event: string, data: unknown) => { for (const c of streams) try { sse(c, event, data); } catch { streams.delete(c); } };
const rel = (p: string) => { const r = relative(process.cwd(), p); return r.startsWith("..") ? p : r; };
const log = (o: object) => console.log(JSON.stringify({ t: new Date().toISOString().slice(11, 23), ...o }));

function rebuild() {
  const name = rel(file);
  let r, src = "";
  try { src = readFileSync(file, "utf8"); r = buildKiln(src, { dir: dirname(file) }); }
  catch (e) { r = { errors: [{ error: "K000 internal", fix: String(e) }] }; } // a compiler crash must not kill the server
  watchImports(r.build?.compiled.files ?? imports(file));
  if (!r.build) {
    errors = { file: name, errors: r.errors };
    log({ event: "compile-error", file: name, errors: r.errors.length, first: r.errors[0] });
    broadcast("compile-error", errors);
    return;
  }
  const bytes = r.build.compiled.bytes!, memory = r.build.compiled.memory!;
  errors = null;
  if (current && Buffer.compare(Buffer.from(bytes), Buffer.from(current.bytes)) === 0) {
    log({ event: "unchanged", file: name, version });
    broadcast("build", current.msg); // clears an error overlay
    return;
  }
  // the layout part of the report, previewed on an empty world; the page computes the real one
  let preview;
  if (current && !current.msg.meta.layout.physics && !r.build.meta.layout.physics) {
    const F = current.msg.meta.layout, empty = frame(F.hash, payloadBytes(F, 0));
    // A placeholder value (e.g. variant zero) may have been removed in the
    // new build. Only the live client's snapshot can decide compatibility.
    try { preview = migrate(empty, current.msg.meta, r.build.meta).report; }
    catch (e) { if (!(e instanceof SnapshotError)) throw e; }
  }
  const msg: Msg = { version: ++version, file: name, wasm: Buffer.from(bytes).toString("base64"),
    layout: meta(parse(src), r.build.compiled), meta: r.build.meta,
    ...(preview && { report: preview, summary: summary(preview) }) };
  current = { msg, bytes };
  log({ event: "build", file: name, version, bytes: bytes.length, columns: memory.columns.length, ...(preview && { summary: msg.summary }) });
  broadcast("build", msg);
}

let timer: ReturnType<typeof setTimeout> | undefined;
const changed = (_ev: unknown, name: string | null) => {
  if (!name || !/\.(kiln|json|csv|tmj)$/.test(name)) return; // data tables are read at compile time (src/data.ts)
  clearTimeout(timer);
  timer = setTimeout(rebuild, 30); // editors write in bursts
};
// the entry file's directory, plus every imported file outside it (src/modules.ts), re-read after each build
const watched = new Set<string>();
function watchImports(files: string[]) {
  for (const f of files) {
    if (watched.has(f) || !relative(dirname(file), f).startsWith("..")) continue;
    watched.add(f);
    watch(f, () => changed(null, f));
  }
}
watch(dirname(file), { recursive: true }, changed);
rebuild();
setInterval(() => { for (const c of streams) try { c.enqueue(enc.encode(": keepalive\n\n")); } catch { streams.delete(c); } }, 15000);

const server = Bun.serve({
  port, idleTimeout: 0,
  async fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname === "/" || pathname === "/kiln-cubes.html") {
      const html = (await Bun.file(page).text()).replace("<script>", '<script src="/dev-client.js"></script>\n<script>');
      return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    }
    if (pathname === "/dev-client.js") return new Response(clientJs, { headers: { "content-type": "text/javascript" } });
    if (pathname === "/build") return current ? Response.json(current.msg, { headers: { "cache-control": "no-store" } }) : new Response("no build yet", { status: 404 });
    if (pathname === "/events") {
      let ctl: ReadableStreamDefaultController;
      return new Response(new ReadableStream({
        start(c) { ctl = c; streams.add(c); if (current) sse(c, "build", current.msg); if (errors) sse(c, "compile-error", errors); },
        cancel() { streams.delete(ctl); },
      }), { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
    }
    return new Response("not found", { status: 404 });
  },
});
log({ event: "listening", url: `http://localhost:${server.port}/`, file: rel(file), watching: rel(dirname(file)) });
