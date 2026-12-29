// Browser side of `bun run dev` (scripts/dev.ts bundles this as a classic script and injects it into
// docs/kiln-cubes.html ahead of the page's own script). It sets window.kilnDev, which the page reaches
// through the runtime's shell (runtime/shell.ts dev):
//   kilnDev.ready     the first build, fetched from the server: { wasm, layout } (null: run the embedded build)
//   kilnDev.attach()  the page hands over its Session, its layout object, its module record and n
//   kilnDev.frame()   called once per animation frame: a pending reload is swapped in there, between
//                     frames' ticks, so the renderer and input never see a half-swapped instance
// New builds and compile errors arrive over Server-Sent Events.
import { snapshot, restore, SnapshotError } from "../src/snapshot";
import { migrate, summary, type Meta } from "../src/migrate";
import { load, b64, type Sim } from "../runtime/load";
import type { Session } from "../runtime/session";
import type { Meta as Layout } from "../runtime/meta";

type Build = { version: number; file: string; wasm: string; layout: Layout; meta: Meta };
type Hot = { session: Session; layout: Layout; mod: { bytes: Uint8Array }; n: () => number };
type KilnError = { error: string; word?: string | null; at?: { line: number; col: number; token: string }; fix?: string; message?: string };

let current: Build | null = null, hot: Hot | null = null, pending: { b: Build; wasm: Uint8Array; sim: Sim } | null = null;

const ready = fetch("/build").then(r => r.ok ? r.json() : null).then((b: Build | null) => {
  if (!b) return null;
  current = b;
  return { wasm: b64(b.wasm), layout: b.layout };
}).catch(() => null);

function swapNow() {
  const { b, wasm, sim: next } = pending!; pending = null;
  if (!hot || !current) { current = b; return; }
  const s = hot.session, old = s.sim;
  if (b.layout.max !== hot.layout.max || !b.layout.ui !== !hot.layout.ui) {
    overlay(b.file, [{ error: "not hot-reloadable", fix: b.layout.max !== hot.layout.max ? `MAX-ENTITIES changed (${hot.layout.max} -> ${b.layout.max}): reload the page` : "the UI was added or removed: reload the page" }]);
    return;
  }
  s.setN(hot.n()); // the page's n, even if it spawned since the last tick
  const t0 = performance.now();
  let report;
  try {
    const result = migrate(snapshot(old), current.meta, b.meta, snapshot(next));
    restore(next, result.snapshot);
    report = result.report;
  } catch (e) {
    if (e instanceof SnapshotError) { overlay(b.file, [e.issue]); return; }
    throw e;
  }
  for (const k of Object.keys(hot.layout)) delete (hot.layout as any)[k];
  Object.assign(hot.layout, b.layout);           // the renderer and the page read the layout object they hold
  s.rebind(next, hot.layout);
  hot.mod.bytes = wasm;
  s.call("draw"); // fill the new draw list now, so a paused page still shows the cubes
  current = b;
  const line = `hot reload: ${summary(report)}`;
  console.log(`[kiln] ${line} (v${b.version}, ${(performance.now() - t0).toFixed(1)} ms)`, report);
  toast(line, report.warnings);
}

// ---- overlay (compile errors) and toast (migration report) ----
const box = (css: string) => { const d = document.createElement("div"); d.style.cssText = css; document.body.append(d); return d; };
let errBox: HTMLDivElement | null = null, toastBox: HTMLDivElement | null = null, toastTimer = 0;
const FONT = "font: 12px/1.5 ui-monospace, Menlo, Consolas, monospace;";

function overlay(file: string, errors: KilnError[] | null) {
  if (!errors) { errBox?.remove(); errBox = null; return; }
  errBox ??= box(`position:fixed;inset:12px 12px auto 12px;z-index:9999;max-height:60vh;overflow:auto;padding:14px 16px;border-radius:6px;background:#2a0d0dee;color:#ffd9d2;${FONT}white-space:pre-wrap;box-shadow:0 6px 24px #0008`);
  errBox.textContent = `${file}: reload failed, still running the previous build\n\n` + errors.map(e =>
    `${e.at ? `${e.at.line}:${e.at.col}  ` : ""}${e.error}${e.word ? ` in ${e.word}` : ""}${e.at ? `  at "${e.at.token}"` : ""}\n  ${e.message ? e.message + "\n  " : ""}fix: ${e.fix ?? ""}`).join("\n\n");
}

function toast(text: string, warnings: string[]) {
  toastBox ??= box(`position:fixed;left:12px;bottom:12px;z-index:9999;max-width:min(560px,calc(100vw - 24px));padding:10px 14px;border-radius:6px;background:#101214ee;color:#e4e6e1;${FONT}white-space:pre-wrap;transition:opacity .4s`);
  toastBox.textContent = [text, ...warnings.map(w => "! " + w)].join("\n");
  toastBox.style.opacity = "1";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastBox!.style.opacity = "0"; }, warnings.length ? 8000 : 3500) as unknown as number;
}

// ---- server events ----
const es = new EventSource("/events");
es.addEventListener("build", async e => {
  const b: Build = JSON.parse((e as MessageEvent).data);
  await ready;
  overlay(b.file, null);
  if (current && b.version === current.version) return;
  const wasm = b64(b.wasm);
  pending = { b, wasm, sim: await load(wasm) }; // swapped in by the next frame()
});
es.addEventListener("compile-error", e => { const m = JSON.parse((e as MessageEvent).data); overlay(m.file, m.errors); console.warn("[kiln] compile errors", m.errors); });

(window as any).kilnDev = { ready, attach(h: Hot) { hot = h; }, frame() { if (pending) swapNow(); } };
