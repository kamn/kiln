// kiln lsp: a minimal language server over stdio, diagnostics only. Every open or change of a .kiln document
// runs the same check as `kiln check` (compile, with imports resolved next to the file) and publishes its
// errors (severity 1) and K111 warnings (severity 2). No completion, hover or formatting requests.
//   bun run src/cli.ts lsp
import { compileSource, type KilnError } from "./compile";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const send = (msg: object) => {
  const body = JSON.stringify({ jsonrpc: "2.0", ...msg });
  process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
};

export function diagnostics(text: string, uri: string) {
  const dir = uri.startsWith("file:") ? dirname(fileURLToPath(uri)) : process.cwd();
  const c = compileSource(text, { dir });
  const one = (e: KilnError, severity: number) => {
    const at = e.at as { line?: number; col?: number; token?: string } | undefined, line = Math.max(0, (at?.line ?? 1) - 1), col = Math.max(0, (at?.col ?? 1) - 1);
    return { range: { start: { line, character: col }, end: { line, character: col + (at?.token?.length ?? 1) } }, severity, source: "kiln", code: e.error.split(" ")[0], message: `${e.error}: ${e.fix}` };
  };
  // errors in an imported file are reported on line 1 of this one, naming the file
  return [...c.errors.map(e => one(e.file && typeof e.file === "string" && !uri.endsWith(e.file) ? { ...e, at: undefined, fix: `${e.file}: ${e.fix}` } : e, 1)), ...(c.warnings ?? []).map(w => one(w, 2))];
}

export function serve() {
  let buf = Buffer.alloc(0);
  const handle = (m: { id?: number; method?: string; params?: any }) => {
    if (m.method === "initialize") send({ id: m.id, result: { capabilities: { textDocumentSync: 1 }, serverInfo: { name: "kiln" } } });
    else if (m.method === "textDocument/didOpen" || m.method === "textDocument/didChange") {
      const uri = m.params.textDocument.uri, text = m.method === "textDocument/didOpen" ? m.params.textDocument.text : m.params.contentChanges.at(-1).text;
      send({ method: "textDocument/publishDiagnostics", params: { uri, diagnostics: diagnostics(text, uri) } });
    } else if (m.method === "shutdown") send({ id: m.id, result: null });
    else if (m.method === "exit") process.exit(0);
    else if (m.id !== undefined) send({ id: m.id, error: { code: -32601, message: `kiln lsp only publishes diagnostics; ${m.method} is not supported` } });
  };
  process.stdin.on("data", (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      const end = buf.indexOf("\r\n\r\n");
      if (end < 0) return;
      const len = +(/Content-Length: (\d+)/i.exec(buf.subarray(0, end).toString())?.[1] ?? 0);
      if (buf.length < end + 4 + len) return;
      const body = buf.subarray(end + 4, end + 4 + len).toString();
      buf = buf.subarray(end + 4 + len);
      handle(JSON.parse(body));
    }
  });
}
