// Kiln for VS Code: formatting through `kiln fmt --stdin` (src/format.ts) and diagnostics from `kiln lsp`.
import * as vscode from "vscode";
import { LanguageClient, type LanguageClientOptions, type ServerOptions } from "vscode-languageclient/node";
import { dirname } from "node:path";
import { edits, findBun, findCli, runFmt, type Cli, type Edit } from "./format";

let client: LanguageClient | undefined;
const log = vscode.window.createOutputChannel("Kiln", { log: true });

function resolveCli(): Cli | string {
  const cfg = vscode.workspace.getConfiguration("kiln");
  const bunSetting = cfg.get<string>("bunPath") || undefined, cliSetting = cfg.get<string>("cliPath") || undefined;
  const bun = findBun(bunSetting);
  if (!bun) return bunSetting ? `kiln.bunPath (${bunSetting}) does not exist.` : "bun was not found on PATH, ~/.bun/bin, /opt/homebrew/bin or /usr/local/bin. Install bun or set kiln.bunPath.";
  const cli = findCli(cliSetting, (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath));
  if (!cli) return cliSetting ? `kiln.cliPath (${cliSetting}) does not exist.` : "The Kiln CLI was not found: no kiln/src/cli.ts in the workspace folders. Open the repo, or set kiln.cliPath to kiln/src/cli.ts.";
  return { bun, cli };
}

const toVs = (e: Edit) => vscode.TextEdit.replace(new vscode.Range(e.range.start.line, e.range.start.character, e.range.end.line, e.range.end.character), e.newText);

async function format(doc: vscode.TextDocument, range?: vscode.Range): Promise<vscode.TextEdit[]> {
  const c = resolveCli();
  if (typeof c === "string") { vscode.window.showErrorMessage(`Kiln: ${c}`); return []; }
  const src = doc.getText(), r = await runFmt(c, src);
  if ("error" in r) { vscode.window.showErrorMessage(`Kiln fmt: ${r.error}`); return []; } // text left unchanged
  if (doc.getText() !== src) return []; // edited while formatting
  return edits(src, r.text, range && { from: range.start.line, to: range.end.line }).map(toVs);
}

async function startClient() {
  const c = resolveCli();
  if (typeof c === "string") { vscode.window.showErrorMessage(`Kiln: ${c} Diagnostics are off.`); return; }
  log.appendLine(`kiln lsp: ${c.bun} run ${c.cli} lsp`);
  const run = { command: c.bun, args: ["run", c.cli, "lsp"], options: { cwd: dirname(dirname(c.cli)) } };
  const server: ServerOptions = { run, debug: run };
  const opts: LanguageClientOptions = { documentSelector: [{ language: "kiln" }], outputChannel: log };
  client = new LanguageClient("kiln", "Kiln", server, opts);
  await client.start();
}

export async function activate(ctx: vscode.ExtensionContext) {
  const sel: vscode.DocumentSelector = { language: "kiln" };
  ctx.subscriptions.push(
    log,
    vscode.languages.registerDocumentFormattingEditProvider(sel, { provideDocumentFormattingEdits: d => format(d) }),
    vscode.languages.registerDocumentRangeFormattingEditProvider(sel, { provideDocumentRangeFormattingEdits: (d, r) => format(d, r) }),
    vscode.commands.registerCommand("kiln.restartServer", async () => { await client?.stop(); client = undefined; await startClient(); }),
    vscode.commands.registerCommand("kiln.showCli", () => {
      const c = resolveCli();
      vscode.window.showInformationMessage(typeof c === "string" ? `Kiln: ${c}` : `Kiln: ${c.bun} run ${c.cli}`);
    }),
    vscode.workspace.onDidChangeConfiguration(e => { if (e.affectsConfiguration("kiln")) vscode.commands.executeCommand("kiln.restartServer"); }),
  );
  await startClient();
}

export function deactivate() { return client?.stop(); }
