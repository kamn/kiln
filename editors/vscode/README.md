# Kiln for VS Code

Language support for `.kiln` files (`kiln/` in this repo):

- **Syntax highlighting**: a TextMate grammar (`syntaxes/kiln.tmLanguage.json`) for comments, strings, numbers (`1.5`, `42u`, `0x9c1e44a0`, `1/60`), stack signatures `( a:T -- b )`, needs `+Time` and fails `!NoEntity`, word and item declarations, keywords, quotations `[ ]` and blocks `{ }`.
- **Formatting**: Format Document, Format Selection and `editor.formatOnSave` run `kiln fmt --stdin` on the buffer text (not the saved file). Only whitespace changes, returned as per-line edits, so the cursor and undo history stay put. On a syntax error the text is left unchanged and the K100 message is shown.
- **Diagnostics**: `kiln lsp` runs on every open and change, with the same check as `kiln check`. Errors and K111 warnings show as squiggles with the K-code, the message and the fix.

Not supported: the language server publishes diagnostics only, so there is no completion, hover, go-to-definition, rename or code actions. The extension has no snippets and no `kiln test`/`run` integration.

## Requirements

- [bun](https://bun.sh): from the `kiln.bunPath` setting, else `PATH`, `~/.bun/bin`, `/opt/homebrew/bin` or `/usr/local/bin`.
- The Kiln CLI: the `kiln.cliPath` setting (the path to `kiln/src/cli.ts`) if set, else `kiln/src/cli.ts` (or `src/cli.ts`, when `kiln/` itself is open) in a workspace folder. Run `bun install` in `kiln/` once.

If either is missing, the extension shows an error naming it. `Kiln: Show Resolved CLI` prints what it found; `Kiln: Restart Language Server` restarts `kiln lsp` (this also happens whenever a `kiln.*` setting changes). The server log is in the "Kiln" output channel.

## Build and install

```sh
cd editors/vscode
bun install
bun test               # formatter core, grammar and LSP tests (no VS Code needed)
bun run package        # esbuild bundle -> dist/extension.js, then vsce -> kiln-0.1.0.vsix
code --install-extension editors/vscode/kiln-0.1.0.vsix   # from the repo root
```

## Format on save

The extension makes itself the default formatter for Kiln and sets 2-space indents. To format on save, add this to your settings:

```json
"[kiln]": { "editor.formatOnSave": true }
```

## Layout

| File | What |
|---|---|
| `src/extension.ts` | activation: the formatting providers, the language client, the commands |
| `src/format.ts` | finding bun and the CLI, running `kiln fmt --stdin`, turning its output into line edits (no vscode import, so the tests use it) |
| `syntaxes/kiln.tmLanguage.json` | the grammar |
| `language-configuration.json` | `#` comments, brackets, auto-closing pairs, indentation |
| `test/format.test.ts` | every example through the real CLI: no edits when already formatted, else the edits give `kiln fmt`'s output; a messy file; range formatting; the K100 error |
| `test/grammar.test.ts` | tokenizes samples with `vscode-textmate` + `vscode-oniguruma` and checks the scopes; every example ends with nothing left open |
| `test/lsp.test.ts` | spawns `kiln lsp`, sends `initialize` + `didOpen` with a broken file, checks the diagnostic |
