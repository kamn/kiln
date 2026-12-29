// The TextMate grammar, tokenized with vscode-textmate + vscode-oniguruma (what VS Code itself uses).
import { test, expect } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import * as tm from "vscode-textmate";
import * as onig from "vscode-oniguruma";

const here = join(import.meta.dir, "..");
await onig.loadWASM(readFileSync(join(here, "node_modules/vscode-oniguruma/release/onig.wasm")).buffer);
const registry = new tm.Registry({
  onigLib: Promise.resolve({ createOnigScanner: (p: string[]) => new onig.OnigScanner(p), createOnigString: (s: string) => new onig.OnigString(s) }),
  loadGrammar: async () => tm.parseRawGrammar(readFileSync(join(here, "syntaxes/kiln.tmLanguage.json"), "utf8"), "kiln.tmLanguage.json"),
});
const grammar = (await registry.loadGrammar("source.kiln"))!;

// every token of a source as [text, scopes]
function tokens(src: string) {
  let stack = tm.INITIAL;
  const out: [string, string[]][] = [];
  for (const line of src.split("\n")) {
    const r = grammar.tokenizeLine(line, stack);
    for (const t of r.tokens) if (line.slice(t.startIndex, t.endIndex).trim()) out.push([line.slice(t.startIndex, t.endIndex), t.scopes]);
    stack = r.ruleStack;
  }
  return out;
}
// the scopes at the nth whitespace-delimited occurrence of text
function scopeOf(src: string, text: string, nth = 0) {
  const lines = src.split("\n"), re = new RegExp(`(?<!\\S)${text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}(?!\\S)`, "g");
  let stack = tm.INITIAL;
  for (const line of lines) {
    const r = grammar.tokenizeLine(line, stack);
    for (const m of line.matchAll(re)) if (nth-- === 0) return r.tokens.find(t => t.startIndex <= m.index! && m.index! < t.endIndex)!.scopes;
    stack = r.ruleStack;
  }
  return [];
}

const SRC = `# a comment
const G 30.0
component Pos v3
record Hit { e:Entity dmg:f32 }
enum Mode { Idle | Run }
device Time { dt ( -- f32 ) }
error NoAmmo
: fall ( p:Pos dt:f32 -- Pos ) +Time !NoAmmo  p.y G dt f* f-  1/60 drop  42u drop  0x9c1e44a0 drop  -7 :> k  p ;  # trailing
system move ( p:Pos -- Pos ) +Time  [ x ] [ y ] if ;
test it { 1.5 } [ double ] => { 3.0 } ;
: s ( -- ) "a # b" drop ;`;

test("comments", () => {
  expect(scopeOf(SRC, "#")).toContain("comment.line.number-sign.kiln");
  expect(scopeOf(SRC, "#", 1)).toContain("comment.line.number-sign.kiln");
  expect(scopeOf(SRC, "#", 2)).toContain("string.quoted.double.kiln"); // # inside a string is not a comment
});

test("stack signatures", () => {
  expect(scopeOf(SRC, "(", 1)).toContain("punctuation.section.signature.begin.kiln");
  expect(scopeOf(SRC, "--", 1)).toEqual(["source.kiln", "meta.signature.kiln", "keyword.operator.stack-separator.kiln"]);
  expect(scopeOf(SRC, "p:Pos")).toContain("variable.parameter.kiln");
  expect(scopeOf(SRC, "Pos", 1)).toEqual(["source.kiln", "meta.signature.kiln", "entity.name.type.kiln"]);
  expect(scopeOf(SRC, "f32")).toContain("storage.type.primitive.kiln");
});

test("effects", () => {
  expect(scopeOf(SRC, "+Time")).toContain("storage.modifier.need.kiln");
  expect(scopeOf(SRC, "!NoAmmo")).toContain("support.type.exception.fail.kiln");
});

test("qualified modules, named capacities and checked references", () => {
  const src = `use "rules.kiln" as Rules
resource Run persist { ids:i32[Rules.COUNT] }
: read ( Rules.Item[COUNT] EntityRef -- bool ) +Rules.State !Rules.Empty ref-alive? ;`;
  expect(scopeOf(src, "as")).toContain("keyword.control.import.kiln");
  expect(scopeOf(src, "persist")).toContain("keyword.other.kiln");
  expect(tokens(src).some(([x, ss]) => x === "i32[Rules.COUNT]" && ss.includes("storage.type.primitive.kiln"))).toBe(true);
  expect(scopeOf(src, "Rules.Item[COUNT]")).toContain("entity.name.type.kiln");
  expect(scopeOf(src, "EntityRef")).toContain("storage.type.primitive.kiln");
  expect(scopeOf(src, "+Rules.State")).toContain("storage.modifier.need.kiln");
  expect(scopeOf(src, "!Rules.Empty")).toContain("support.type.exception.fail.kiln");
  expect(scopeOf(src, "ref-alive?")).toContain("support.function.entity.kiln");
});

test("numbers", () => {
  expect(scopeOf(SRC, "30.0")).toContain("constant.numeric.float.kiln");
  expect(scopeOf(SRC, "42u")).toContain("constant.numeric.integer.kiln");
  expect(scopeOf(SRC, "0x9c1e44a0")).toContain("constant.numeric.hex.kiln");
  expect(scopeOf(SRC, "1/60")).toContain("constant.numeric.fraction.kiln");
  expect(scopeOf(SRC, "-7")).toContain("constant.numeric.integer.kiln");
});

test("keywords, items and quotations", () => {
  expect(scopeOf(SRC, ":")).toContain("keyword.declaration.word.kiln");
  expect(scopeOf(SRC, "fall")).toContain("entity.name.function.kiln");
  expect(scopeOf(SRC, "system")).toContain("keyword.declaration.system.kiln");
  expect(scopeOf(SRC, "component")).toContain("storage.type.component.kiln");
  expect(scopeOf(SRC, "record")).toContain("storage.type.record.kiln");
  expect(scopeOf(SRC, "Hit")).toContain("entity.name.type.kiln");
  expect(scopeOf(SRC, "enum")).toContain("storage.type.enum.kiln");
  expect(scopeOf(SRC, "G")).toContain("variable.other.constant.kiln");
  expect(scopeOf(SRC, "if")).toContain("keyword.control.kiln");
  expect(scopeOf(SRC, ":>")).toContain("keyword.operator.bind.kiln");
  expect(scopeOf(SRC, "=>")).toContain("keyword.operator.expect.kiln");
  expect(scopeOf(SRC, ";")).toContain("punctuation.terminator.kiln");
  expect(scopeOf(SRC, "[")).toContain("punctuation.section.quotation.begin.kiln");
  expect(scopeOf(SRC, "x")).toContain("meta.quotation.kiln");
  expect(scopeOf(SRC, "{")).toContain("punctuation.section.block.begin.kiln");
});

test("every example ends with no quotation, block or signature left open", () => {
  const dir = join(here, "../../kiln/examples");
  const files = (d: string): string[] => readdirSync(d).flatMap((f) => statSync(join(d, f)).isDirectory() ? (f === "deadring" ? [] : files(join(d, f))) : f.endsWith(".kiln") ? [join(d, f)] : []);
  for (const f of files(dir)) {
    let stack = tm.INITIAL;
    for (const line of readFileSync(f, "utf8").split("\n")) stack = grammar.tokenizeLine(line, stack).ruleStack;
    expect([f, (stack as any).depth]).toEqual([f, 1]);
  }
  expect(tokens(readFileSync(join(dir, "cubes.kiln"), "utf8")).some(([, s]) => s.includes("storage.modifier.need.kiln"))).toBe(true);
});
