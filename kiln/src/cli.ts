#!/usr/bin/env bun
// kiln build|check|test|mutate <file.kiln> [-o out.wasm] [--max-entities N] [--contracts on|off] [--max N]
//   kiln check <file.kiln> --ui [--viewports WxH,...] [--ticks N] [--entities N]: K205/K206 (checkUi below)
//   kiln test <file.kiln> [--all] [--prop name] [--seed S] [--runs N]   (--all: imported modules' tests too, src/tests.ts;
//     then the file's scenario files, <stem>.<name>.scenario.json: src/scenario.ts)
// kiln fmt <file.kiln> [--check] | kiln fmt --stdin (src/fmt.ts); kiln run <file.kiln> --trace ... (src/trace.ts)
// kiln play <file.kiln> [script flags] (src/play.ts), kiln critic <file.kiln> (src/critic.ts).
// kiln grade <file.kiln> --suite <dir> (src/grade.ts) and kiln guard <old> <new> | --base <ref> <file> (src/guard.ts).
// kiln bindings <file.kiln> -o <out.ts>, kiln project build|test|package [dir], kiln new <name> [--2d|--3d] (src/project.ts).
// Every line of output is one JSON object.
import { compile, compileSource, type Compiled } from "./compile";
import { mutate } from "./mutate";
import { runProps } from "./prop";
import { runTests, runAll, skippedModules } from "./tests";
import { runScenarios, seen, unexercised } from "./scenario";
import { readUi } from "../runtime/ui-a11y";
import { load } from "./host";
import { mkdirSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

export { runTests } from "./tests"; // moved to src/tests.ts with --all

// kiln check --ui: run the program headless at each viewport (no input, `ticks` ticks, every export each tick,
// reset(n) first if exported) and check the laid-out UI. K205: a box's text, or a child box, is wider or
// taller than the box. K206: a box ends up outside the viewport. Only the UI those ticks show is checked.
export async function checkUi(c: Compiled, o: { viewports?: [number, number][]; ticks?: number; entities?: number } = {}) {
  const L = c.memory!.ui, found: object[] = [];
  if (!L) return found;
  for (const [vw, vh] of o.viewports ?? [[1280, 720], [800, 600], [360, 640]]) {
    const sim = await load(c.bytes!), ex = sim.exports, buf = sim.memory.buffer, dv = new DataView(buf), n = o.entities ?? 1;
    const run = (f: string) => ex[f](n, ...Array(ex[f].length - 1).fill(1 / 60));
    if (ex.reset) run("reset");
    for (let t = 0; t < (o.ticks ?? 3); t++) {
      dv.setFloat32(L.viewport, vw, true); dv.setFloat32(L.viewport + 4, vh, true);
      for (const f of Object.keys(ex)) if (typeof ex[f] === "function" && f !== "reset" && !f.includes(":")) run(f);
    }
    const boxes = readUi(buf, L), bad = new Set<number>(), out = (b: (typeof boxes)[0], r: number[], e = 0.5) => r[0] < b.rect[0] - e || r[1] < b.rect[1] - e || r[0] + r[2] > b.rect[0] + b.rect[2] + e || r[1] + r[3] > b.rect[1] + b.rect[3] + e;
    const where = (b: (typeof boxes)[0]) => ({ viewport: [vw, vh], box: { i: b.i, role: b.kind, ...(b.text !== undefined && { text: b.text }), rect: b.rect.map(v => Math.round(v * 10) / 10) } });
    for (const b of boxes) {
      const at = L.boxes + b.i * L.boxBytes, padX = dv.getFloat32(dv.getUint32(at + L.box.style, true), true);
      const tw = dv.getFloat32(at + L.box.textWidth, true), p = b.parent === null ? undefined : boxes[b.parent];
      if (b.text !== undefined && tw + 2 * padX > b.rect[2] + 0.5)
        found.push({ error: "K205 ui-overflow", ...where(b), textWidth: Math.round(tw * 10) / 10, fix: "the text is wider than its box at this viewport: shorten it, use a smaller font, or drop fill/a fixed size on its container" });
      else if (p && !bad.has(p.i) && out(p, b.rect)) { bad.add(b.i); found.push({ error: "K205 ui-overflow", ...where(b), parent: p.i, fix: "this box sticks out of its parent: the parent is smaller than its content here (fill on a small viewport?)" }); }
      if ((p === undefined || !bad.has(p.i)) && out({ ...b, rect: [0, 0, vw, vh] }, b.rect)) { bad.add(b.i); found.push({ error: "K206 ui-offscreen", ...where(b), fix: "the box leaves the viewport: anchor it with place, reduce the margin, or make the UI smaller for small screens" }); }
    }
  }
  return found;
}

const USAGE = [
  "kiln new <name> [--2d|--3d]",
  "kiln build <project> --target linux|macos|windows|android|web [--out dir]",
  "kiln build <file.kiln> -o <out.wasm> [--max-entities N] [--contracts on|off]",
  "kiln check <file.kiln> [--ui [--viewports 1280x720,360x640] [--ticks N] [--entities N]]",
  "kiln test <file.kiln> [--all] [--prop name] [--seed S] [--runs N] [--contracts on|off]",
  "kiln play <file.kiln> [--press a@10 --hold a@1-30 --axis a=1@5-20 --point a=x,y@5 | --script s.json | --random SEED] [--ticks N] [--emit-scenario out.scenario.json]",
  "kiln critic <file.kiln> [--seeds N --ticks N]",
  "kiln prove <file.kiln> [--strict] [--words] [--explore] [--induct] [--word a,b] [--depth D] [--states N] [--ms T] [--hold K] [--entities N] [--save]",
  "kiln mutate <file.kiln> [--max N]",
  "kiln fmt <file.kiln> [--check] | kiln fmt --stdin",
  "kiln run <file.kiln> --trace (--test name | --export name [--n N] [--args a,b])",
  "kiln project build|test|package [dir|game.kiln] [--out dir] [--seed S] [--runs N]",
  "kiln bindings <file.kiln> -o <out.ts> [--runtime path]",
  "kiln grade <file.kiln> --suite <dir>",
  "kiln guard <old> <new> | kiln guard --base <ref> <file>",
  "kiln lsp",
];

if (import.meta.main) {
  const [cmd, file, ...rest] = Bun.argv.slice(2);
  const out = (o: object) => console.log(JSON.stringify(o));
  if (cmd === "--version" || cmd === "-v" || cmd === "version") { out({ version: (await import("../package.json")).version }); process.exit(0); }
  if (cmd === "--help" || cmd === "-h" || cmd === "help") { console.log(["Kiln: a typed stack language for deterministic games. Every command prints JSON lines.", "", ...USAGE.map(u => "  " + u), "", "Docs: SKILL.md (agents), README.md, https://kamn.github.io/kiln/"].join("\n")); process.exit(0); }
  if ((cmd === "build" || (cmd === "project" && (file === "build" || file === "package"))) && Bun.argv.slice(2).includes("--target")) {
    const { main } = await import("../native/build");
    process.exit(await main(Bun.argv.slice(cmd === "build" ? 3 : 4)));
  }
  if (cmd === "grade" || cmd === "guard" || cmd === "prove" || cmd === "play" || cmd === "critic") process.exit(await (await import(`./${cmd}`)).main(Bun.argv.slice(3)));
  if (cmd === "bindings" || cmd === "project" || cmd === "new") process.exit(await (await import("./project")).main(Bun.argv.slice(2))); // src/project.ts
  if (cmd === "fmt" && file === "--stdin") { // kiln fmt --stdin: formatted text on stdout (editors); K100 as one JSON line + exit 1
    const { format } = await import("./fmt");
    try { process.stdout.write(format(await Bun.stdin.text())); }
    catch (e: any) {
      if (e?.tok) { out({ error: "K100 syntax", at: { line: e.tok.line, col: e.tok.col, token: e.tok.text }, message: e.message, fix: e.fix }); process.exit(1); }
      throw e;
    }
    process.exit(0);
  }
  if (cmd === "fmt" && file) { // kiln fmt <file> [--check]: rewrite in the canonical layout, or report K004 (src/fmt.ts)
    const { format, check } = await import("./fmt"), src = await Bun.file(file).text();
    try {
      if (rest.includes("--check")) { const k = check(src, file); out(k ?? { ok: true, file, formatted: true }); process.exit(k ? 1 : 0); }
      const f = format(src);
      if (f !== src) await Bun.write(file, f);
      out({ ok: true, file, changed: f !== src });
    } catch (e: any) {
      if (e?.tok) { out({ file, error: "K100 syntax", at: { line: e.tok.line, col: e.tok.col, token: e.tok.text }, message: e.message, fix: e.fix }); process.exit(1); }
      throw e;
    }
    process.exit(0);
  }
  if (cmd === "lsp") { (await import("./lsp")).serve(); await new Promise(() => {}); } // diagnostics over stdio (src/lsp.ts)
  if (cmd === "run" && file && rest.includes("--trace")) { // src/trace.ts
    const flag = (f: string) => { const k = rest.indexOf(f); return k < 0 ? undefined : rest[k + 1]; };
    const r = await (await import("./trace")).trace(await Bun.file(file).text(), { dir: dirname(resolve(file)), test: flag("--test"),
      exports: flag("--export")?.split(","), n: flag("--n") === undefined ? undefined : Number(flag("--n")), args: flag("--args")?.split(",").map(Number), max: flag("--max") === undefined ? undefined : Number(flag("--max")) });
    if ("errors" in r) { for (const e of r.errors ?? []) out({ file, ...e }); process.exit(1); }
    for (const f of r.frames!) out(f.depth < 0 ? { call: f.word } : f);
    out({ ok: !r.trap, lines: r.frames!.length, truncated: r.truncated, ...(r.trap ? { trap: r.trap } : {}) });
    process.exit(r.trap ? 1 : 0);
  }
  if (!["build", "check", "test", "mutate"].includes(cmd) || !file) {
    out({ error: "usage", fix: USAGE.join(" | "), help: "kiln --help" });
    process.exit(2);
  }
  if (cmd === "mutate") {
    const mx = rest.indexOf("--max"), max = mx < 0 ? undefined : Number(rest[mx + 1]);
    try {
      const r = await mutate(await Bun.file(file).text(), { dir: dirname(resolve(file)), max, file });
      for (const s of r.results.filter(r => r.status === "survived"))
        out({ survived: s.operator, word: s.word, at: { line: s.line, col: s.col }, original: s.original, mutant: s.mutant, hint: s.hint });
      for (const d of r.diagnostics) out({ file, ...d });
      const { generated, rejected, killed, survived, score, scoreWithTypes, skipped, testKills } = r;
      out({ file, generated, rejected, killed, survived, score, scoreWithTypes, testKills, skipped });
    } catch (e: any) { out({ file, error: e.message, details: e.errors }); process.exit(1); }
    process.exit(0);
  }
  const flag = (f: string) => { const k = rest.indexOf(f); return k < 0 ? undefined : rest[k + 1]; };
  const num = (f: string) => flag(f) === undefined ? undefined : Number(flag(f));
  const maxEntities = num("--max-entities"), ct = flag("--contracts");
  if (ct !== undefined && ct !== "on" && ct !== "off") { out({ error: "usage", fix: "--contracts on (debug: check requires/ensures) or off (release)" }); process.exit(2); }
  // build --elide-proved: no K204 check where kiln prove shows the index is always in range (src/vc.ts elidable); same state, smaller code
  const elide = cmd === "build" && rest.includes("--elide-proved") ? await (await import("./prove")).provedSites(await Bun.file(file).text(), dirname(resolve(file))) : undefined;
  const buildSource = cmd === "check" || cmd === "build" ? compileSource : compile;
  const c: ReturnType<typeof compileSource> = buildSource(await Bun.file(file).text(), { tests: cmd === "test", dir: dirname(resolve(file)), maxEntities, contracts: ct === undefined ? undefined : ct === "on", elide });
  for (const e of c.errors) out({ file, ...e });
  for (const w of c.warnings ?? []) out({ file, ...w });
  if (c.errors.length) process.exit(1);
  if (c.shader) {
    if (cmd === "build") {
      const o = flag("-o");
      if (!o || c.shader.stage === "library") { out({ error: "usage", fix: "build a vertex or fragment shader with -o <out.glsl>" }); process.exit(2); }
      mkdirSync(dirname(o), { recursive: true });
      await Bun.write(o, c.shader.source);
    }
    out({ ok: true, file, shader: c.shader.stage, imports: c.files?.map(f => relative(process.cwd(), f)) });
    process.exit(0);
  }
  if (cmd === "check" && rest.includes("--ui")) {
    const vps = flag("--viewports")?.split(",").map(v => v.split("x").map(Number) as [number, number]);
    const found = await checkUi(c, { viewports: vps, ticks: num("--ticks"), entities: num("--entities") });
    for (const f of found) out({ file, ...f });
    if (found.length) process.exit(1);
  }
  if (cmd === "check") out({ ok: true, file, tests: c.tests.length, warnings: c.warnings?.length ?? 0, ...(c.inferred && { inferred: c.inferred }), ...(c.files && { imports: c.files.map(f => relative(process.cwd(), f).startsWith("..") ? f : relative(process.cwd(), f)) }) });
  if (cmd === "build") {
    const o = rest[rest.indexOf("-o") + 1];
    if (rest.indexOf("-o") < 0 || !o) { out({ error: "usage", fix: "pass -o <out.wasm>" }); process.exit(2); }
    mkdirSync(dirname(o), { recursive: true });
    await Bun.write(o, c.bytes!);
    const { meta } = await import("../runtime/meta"), { program } = await import("./modules");
    const inputs = meta(program(await Bun.file(file).text(), dirname(resolve(file))), c).inputs; // the input record layout (skill/testing.md)
    out({ ok: true, out: o, bytes: c.bytes!.length, ...(elide && { elided: [...elide] }), ...c.memory, inputs, ...(c.assets?.length ? { assets: c.assets } : {}), ...(c.data ? { data: c.data, strings: c.strings } : {}) });
  }
  if (cmd === "test") {
    const only = flag("--prop");
    if (only && !c.props?.some(p => p.name === only)) { out({ error: "usage", fix: `no prop ${only}; props: ${c.props?.map(p => p.name).join(" ") || "(none)"}` }); process.exit(2); }
    const all = rest.includes("--all") && !only; // --all: imported modules' tests too (src/tests.ts)
    const s = seen();
    const rs = all ? await runAll(file, { includeModules: true, compiled: c, seed: num("--seed"), runs: num("--runs"), seen: s })
      : [...(only ? [] : await runTests(c)), ...await runProps(c, { seed: num("--seed"), runs: num("--runs"), only, file }), ...(only ? [] : await runScenarios(file, { c, seen: s }))];
    for (const r of rs) out(r);
    const gaps = only ? null : await unexercised(file, c, s); // K218: a warning before the summary line
    if (gaps) out(gaps);
    const skipped = all || only ? [] : skippedModules(file, c);
    if (skipped.length) out({ hint: "imported modules have tests this run left out", modules: skipped, fix: `kiln test ${file} --all runs them too` });
    const failed = rs.filter(r => r.status === "fail").length;
    out({ passed: rs.length - failed, failed });
    if (failed) process.exit(1);
  }
}
