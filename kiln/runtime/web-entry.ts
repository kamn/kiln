// Standalone page, all assets embedded by the project at build time.
import { b64 } from "./load";
import { web, type WebPackage } from "./web";

const loading = document.getElementById("loading");
async function main() {
  const raw = document.getElementById("assets")!;
  const stream = new Blob([b64(raw.textContent!) as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"));
  const bundle: WebPackage = await new Response(stream).json();
  raw.remove();
  const app = await web(document.querySelector<HTMLCanvasElement>("canvas")!, bundle);
  app.start();
  if (loading) loading.hidden = true;
  // A local test harness can opt into observing the live instance without
  // packaging any of its inspection code in a release page.
  if (location.hash === "#test" || location.hash === "#verify")
    window.dispatchEvent(new CustomEvent("kiln-ready", { detail: app }));
}
main().catch(e => {
  (window as any).bootError = e.message;
  if (loading) { loading.textContent = document.title + " could not start. " + e.message; loading.hidden = false; }
  console.error(e);
});
