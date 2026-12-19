// Effect inference for private words and effects groups (src/infer.ts).
import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { compile } from "../src/compile";
import { runTests } from "../src/cli";

const codes = (src: string) => compile(src, { tests: true }).errors.map(e => e.error.split(" ")[0]);
const same = (a: string, b: string) => { const x = compile(a), y = compile(b); expect(x.errors).toEqual([]); expect(y.errors).toEqual([]); expect(Buffer.from(y.bytes!).equals(Buffer.from(x.bytes!))).toBe(true); };

const HEAD = `device Time { dt ( -- f32 ) }
device Snd { beep ( f32 -- ) }
error Oops
layer Host Time arg Snd draw-list ;
`;

test("a private word with no effects gets the ones its body uses, transitively", async () => {
  const c = compile(HEAD + `private : step ( x:f32 -- f32 )  x Time.dt f+ ;
private : noisy ( x:f32 -- f32 )  x step dup Snd.beep ;
private : risky ( x:f32 -- f32 )  x 0.0 f< [ Oops fail ] when x ;
private : pure ( x:f32 -- f32 )  x 2.0 f* ;
: tick ( World -- World ) +Time +Snd  1.0 noisy [ risky ] Oops [ drop 0.0 ] catch pure drop ;
export tick
test step-it { 1.0 } [ step ] => { 1.0 1/60 f+ } ;
`, { tests: true });
  expect(c.errors).toEqual([]);
  expect(c.inferred).toEqual({ noisy: { needs: ["Snd", "Time"], fails: [] }, pure: { needs: [], fails: [] }, risky: { needs: [], fails: ["Oops"] }, step: { needs: ["Time"], fails: [] } });
  expect((await runTests(c)).map(r => r.status)).toEqual(["pass"]);
});

test("inferred signatures compile to the same bytes as the written ones", () => {
  const body = (sig: (s: string) => string) => HEAD + `private : step ( x:f32 -- f32 ) ${sig("+Time")} x Time.dt f+ ;
private : noisy ( x:f32 -- f32 ) ${sig("+Time +Snd")} x step dup Snd.beep ;
private : risky ( x:f32 -- f32 ) ${sig("!Oops")} x 0.0 f< [ Oops fail ] when x ;
: tick ( World -- World ) +Time +Snd  1.0 noisy [ risky ] Oops [ drop 0.0 ] catch drop ;
export tick
`;
  same(body(s => s), body(() => ""));
});

test("K102 on a public caller names the chain of private words and lists every missing need", () => {
  const c = compile(HEAD + `private : step ( x:f32 -- f32 )  x Time.dt f+ ;
private : noisy ( x:f32 -- f32 )  x step dup Snd.beep ;
: pub ( x:f32 -- f32 )  x noisy ;
`);
  expect(c.errors.map(e => e.error)).toEqual(["K102 missing-need", "K102 missing-need"]);
  const [a, b] = c.errors as any[];
  expect(a.word).toBe("pub");
  expect(a.missing).toEqual(["+Snd", "+Time"]);
  expect(a.fix).toStartWith("add +Snd +Time to the signature of pub");
  expect(a.via).toEqual([{ word: "noisy", line: 6, col: 46, token: "Snd.beep" }]);
  expect(b.via).toEqual([{ word: "noisy", line: 6, col: 37, token: "step" }, { word: "step", line: 5, col: 36, token: "Time.dt" }]);
  expect(b.fix).toBe("add +Time to the signature of pub (noisy is private and inferred: noisy -> step uses Time.dt at line 5)");
});

test("an inferred fail must be declared or caught by a public caller (K103 with the chain)", () => {
  const c = compile(HEAD + `private : risky ( x:f32 -- f32 )  x 0.0 f< [ Oops fail ] when x ;\n: pub ( x:f32 -- f32 )  x risky ;\n`);
  expect(c.errors.map(e => e.error)).toEqual(["K103 unhandled-fail"]);
  expect((c.errors[0] as any).via).toEqual([{ word: "risky", line: 5, col: 51, token: "fail" }]);
});

test("explicit effects on a private word are still checked exactly (K104, K102)", () => {
  expect(codes(HEAD + `private : a ( x:f32 -- f32 ) +Time +Snd  x Time.dt f+ ;\n`)).toEqual(["K104"]);
  expect(codes(HEAD + `private : a ( x:f32 -- f32 ) +Time  x dup Snd.beep Time.dt f+ ;\n`)).toEqual(["K102"]);
});

test("public words, systems, exported and generic private words are never inferred", () => {
  expect(codes(HEAD + `: a ( x:f32 -- f32 )  x Time.dt f+ ;\n`)).toEqual(["K102"]);
  expect(codes(HEAD + `component P f32\nsystem s ( p:P -- P )  p Time.dt f+ ;\n`)).toEqual(["K102"]);
  expect(codes(HEAD + `private : tick ( World -- World )  Time.dt drop ;\nexport tick\n`)).toEqual(["K102"]);
  expect(codes(HEAD + `private : twice ( x:f32 q:[ f32 -- f32 ] -- f32 )  x q call Time.dt f+ ;\n: b ( -- f32 ) +Time  1.0 [ 2.0 f* ] twice ;\n`)).toContain("K102");
});

test("recursive private words reach the fixpoint", () => {
  const c = compile(HEAD + `private : down ( n:i32 -- ) n 0 i> [ n i>f Snd.beep n 1 i- up ] when ;
private : up ( n:i32 -- ) n 0 i> [ Time.dt drop n 1 i- down ] when ;
: tick ( World -- World ) +Snd +Time  3 down ;
export tick
`);
  expect(c.errors).toEqual([]);
  expect(c.inferred!.down).toEqual({ needs: ["Snd", "Time"], fails: [] });
  expect(c.inferred!.up).toEqual({ needs: ["Snd", "Time"], fails: [] });
});

test("a private scene word is inferred, and the scene's generated tick gets its needs", async () => {
  const c = compile(HEAD + `scene Play tick play ;
private : play ( World -- World )  Time.dt Snd.beep ;
export tick
`);
  expect(c.errors).toEqual([]);
  expect(c.inferred!.play.needs).toEqual(["Snd", "Time"]);
});

test("effects groups bound a signature: only the members used count, everything else is checked", () => {
  const g = `effects Sim +Time +Snd !Oops ;\n`;
  // the members used become the word's needs, exactly as if written: same bytes
  same(HEAD + `: a ( x:f32 -- f32 ) +Time  x Time.dt f+ ;\n: tick ( World -- World ) +Time  1.0 a drop ;\nexport tick\n`,
    HEAD + g + `: a ( x:f32 -- f32 ) +Sim  x Time.dt f+ ;\n: tick ( World -- World ) +Time  1.0 a drop ;\nexport tick\n`);
  const c = compile(HEAD + g + `: a ( x:f32 -- f32 ) +Sim  x Time.dt f+ ;\n`);
  expect(c.inferred!.a).toEqual({ needs: ["Time"], fails: [] });
  // none used: K104 on the group; a use outside it: K102; exported: K100
  const e = compile(HEAD + g + `: a ( x:f32 -- f32 ) +Sim  x ;\n`).errors[0] as any;
  expect([e.error, e.at.token, e.fix]).toEqual(["K104 unused-effect", "+Sim", "remove +Sim from the signature of a; the body uses none of the effects group Sim"]);
  expect(codes(HEAD + `effects Sim +Time ;\n: a ( x:f32 -- f32 ) +Sim  x Time.dt f+ dup Snd.beep ;\n`)).toEqual(["K102"]);
  expect(codes(HEAD + g + `: tick ( World -- World ) +Sim  Time.dt drop ;\nexport tick\n`)[0]).toBe("K100");
  // a caller must still declare what the bounded word ended up needing
  expect(codes(HEAD + g + `: a ( x:f32 -- f32 ) +Sim  x Time.dt f+ ;\n: b ( -- f32 )  1.0 a ;\n`)).toEqual(["K102"]);
});

test("effects groups: nesting, explicit extras, bad members and cycles", () => {
  const c = compile(HEAD + `effects Clock +Time ;\neffects Sim +Clock +Snd ;\n: a ( x:f32 -- f32 ) +Sim !Oops  x Time.dt f+ dup 0.0 f< [ Oops fail ] when ;\n`);
  expect(c.errors).toEqual([]);
  expect(c.inferred!.a).toEqual({ needs: ["Time"], fails: ["Oops"] });
  expect(codes(HEAD + `effects Sim +Tmie ;\n`)).toEqual(["K110"]);
  expect(codes(HEAD + `effects Sim !Nope ;\n`)).toEqual(["K110"]);
  expect(codes(HEAD + `effects Time +Snd ;\n`)).toEqual(["K100"]);
  expect(codes(HEAD + `effects A +B ;\neffects B +A ;\n: a ( -- ) +A ;\n`)).toContain("K100");
  expect(codes(HEAD + `effects A ;\n`)).toEqual(["K100"]);
  expect(codes(HEAD + `effects A Time ;\n`)).toEqual(["K100"]);
});

const tmp = mkdtempSync(join(tmpdir(), "kiln-infer-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const put = (rel: string, src: string) => { const p = join(tmp, rel); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, src); return p; };

test("groups and private inference across modules", () => {
  put("lib/fx.kiln", HEAD + `effects Noise +Snd +Time ;\nprivate : blip ( -- )  1.0 Snd.beep ;\n: ping ( -- ) +Noise  blip ;\n`);
  const src = `use "lib/fx.kiln"\nlayer Main Time arg Snd draw-list ;\n: go ( -- ) +Noise  ping Time.dt drop ;\n`, main = put("main.kiln", src);
  const c = compile(src, { dir: dirname(main) });
  expect(c.errors).toEqual([]);
  expect(c.inferred).toEqual({ "blip~fx": { needs: ["Snd"], fails: [] }, go: { needs: ["Snd", "Time"], fails: [] }, ping: { needs: ["Snd"], fails: [] } });
  expect(compile(`use "lib/fx.kiln"\neffects Noise +Snd ;\n`, { dir: dirname(main) }).errors[0].error).toBe("K122 name-clash");
});
