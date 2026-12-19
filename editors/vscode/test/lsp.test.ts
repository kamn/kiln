// kiln lsp, spawned the way the extension starts it: initialize + didOpen with a broken file gives a diagnostic.
import { test, expect } from "bun:test";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { findBun, findCli } from "../src/format";

const cli = findCli(undefined, [join(import.meta.dir, "../../..")])!;
const frame = (m: object) => { const b = JSON.stringify({ jsonrpc: "2.0", ...m }); return `Content-Length: ${Buffer.byteLength(b)}\r\n\r\n${b}`; };

test("a broken file gets a diagnostic with its K-code, message and fix", async () => {
  const p = spawn(findBun()!, ["run", cli, "lsp"], { cwd: dirname(dirname(cli)) });
  let out = "";
  p.stdout.setEncoding("utf8").on("data", s => (out += s));
  const uri = "file:///tmp/broken.kiln";
  p.stdin.write(frame({ id: 1, method: "initialize", params: { processId: null, rootUri: null, capabilities: {} } }));
  p.stdin.write(frame({ method: "initialized", params: {} }));
  p.stdin.write(frame({ method: "textDocument/didOpen", params: { textDocument: { uri, languageId: "kiln", version: 1, text: ": fall ( v:f32 -- f32 )  v Time.dt f- ;\n" } } }));
  for (let i = 0; i < 100 && !out.includes("publishDiagnostics"); i++) await Bun.sleep(50);
  p.kill();
  const msgs = out.split(/Content-Length: \d+\r\n\r\n/).filter(Boolean).map(s => JSON.parse(s));
  expect(msgs[0]).toMatchObject({ id: 1, result: { capabilities: { textDocumentSync: 1 } } });
  const d = msgs.find(m => m.method === "textDocument/publishDiagnostics").params;
  expect(d.uri).toBe(uri);
  expect(d.diagnostics).toEqual([{ severity: 1, source: "kiln", code: "K110", range: { start: { line: 0, character: 27 }, end: { line: 0, character: 34 } },
    message: "K110 unknown-word: unknown word Time; define it with : Time ( -- ) ... ; or check the spelling" }]);
}, 10_000);
