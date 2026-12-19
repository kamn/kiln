// kiln lsp (src/lsp.ts): diagnostics over stdio from the same check as kiln check.
import { test, expect } from "bun:test";
import { diagnostics } from "../src/lsp";

const frame = (m: object) => { const b = JSON.stringify({ jsonrpc: "2.0", ...m }); return `Content-Length: ${Buffer.byteLength(b)}\r\n\r\n${b}`; };

test("diagnostics: an error with its range and code, a warning, and none for a clean file", () => {
  const [d] = diagnostics(": f ( -- f32 )  1 ;", "file:///tmp/a.kiln");
  expect(d).toMatchObject({ severity: 1, code: "K101", range: { start: { line: 0, character: 2 } } });
  expect(diagnostics("component Hp i32\n: h ( e:Entity -- Hp ) +World  [ e Hp@ ] NoEntity [ 0 Hp ] catch ;", "file:///tmp/a.kiln")[0]).toMatchObject({ severity: 2, code: "K111" });
  expect(diagnostics(": f ( -- f32 )  1.0 ;", "file:///tmp/a.kiln")).toEqual([]);
});

test("the server answers initialize and publishes on didOpen over stdio", async () => {
  const p = Bun.spawn(["bun", "run", new URL("../src/cli.ts", import.meta.url).pathname, "lsp"], { stdin: "pipe", stdout: "pipe" });
  p.stdin.write(frame({ id: 1, method: "initialize", params: {} }));
  p.stdin.write(frame({ method: "textDocument/didOpen", params: { textDocument: { uri: "file:///tmp/b.kiln", text: ": f ( -- f32 )  1 ;" } } }));
  p.stdin.write(frame({ method: "exit" }));
  p.stdin.end();
  const out = await new Response(p.stdout).text();
  const msgs = out.split(/Content-Length: \d+\r\n\r\n/).filter(Boolean).map(s => JSON.parse(s));
  expect(msgs[0]).toMatchObject({ id: 1, result: { capabilities: { textDocumentSync: 1 } } });
  expect(msgs[1]).toMatchObject({ method: "textDocument/publishDiagnostics", params: { uri: "file:///tmp/b.kiln", diagnostics: [{ code: "K101" }] } });
});
