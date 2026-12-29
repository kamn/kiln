import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compile, compileSource } from "../src/compile";
import { imports } from "../src/modules";
import { diagnostics } from "../src/lsp";
import { collectTests } from "../src/tests";
import { format } from "../src/fmt";

const vertex = `# A stage can share its signatures and port records with a library.
shader vertex
record Inputs { position:v3 uv:v2 }
record Uniforms { transform:m4 joint:m4[4] }
record Features { SKIN:bool }
record Outputs { st:v2 }
: main ( -- )
  position 1.0 v4 :> p
  SKIN [ joint 1 at p n* set> p ] when
  transform p n* set> clipPosition
  uv set> st
;`;

const fragment = `shader fragment
record Inputs { st:v2 }
record Uniforms { image:texture2 }
record Outputs { color:v4 }
record Range { low:f32 high:f32 }
: main ( -- )
  image st st dFdx st dFdy sampleGrad .rgb :> rgb
  rgb fade :> total
  0.0 0.8 Range :> bound
  4 [ :> k
    k 1 n= [ continue ] when
    total bound.high n> [ break ] when
    bound.low k i>f 0.01 n* n+ +> total
  ] times
  total 0.0 n< [ discard ] when
  rgb total 0.5 n> [ 1.0 ] [ total ] if v4 set> color
;
: fade ( c:v3 -- f32 ) c 0.5 splat3 dot abs ;
: unused ( a:f32 -- f32 ) a nneg ;
`;

function temp(run: (root: string, write: (name: string, text: string) => void) => void) {
  const root = mkdtempSync(join(tmpdir(), "kiln-shader-"));
  try { run(root, (name, src) => writeFileSync(join(root, name), src)); }
  finally { rmSync(root, { force: true, recursive: true }); }
}

test("typed Kiln stages emit standalone WebGL2 code and format without changing behavior", () => {
  const vs = compileSource(vertex), fs = compileSource(fragment);
  expect(vs.errors).toEqual([]);
  expect(fs.errors).toEqual([]);
  expect(vs.shader?.stage).toBe("vertex");
  expect(fs.shader?.stage).toBe("fragment");
  expect(vs.shader?.source).toStartWith("#version 300 es\n");
  expect(vs.shader?.source).toContain("uniform mat4 joint[4];");
  expect(vs.shader?.source).toContain("gl_Position = (transform *");
  expect(vs.shader?.source).toContain("#ifdef SKIN");
  expect(fs.shader?.source).toContain("textureGrad(image, st, dFdx(st), dFdy(st))");
  expect(fs.shader?.source).toContain("discard;");
  expect(fs.shader?.source).toContain("continue;");
  expect(fs.shader?.source).toContain("break;");
  expect(fs.shader?.source).not.toContain("_unused");
  expect(compileSource(format(fragment)).shader).toEqual(fs.shader);
  expect(compile(vertex).errors[0].fix).toContain("shader");
  expect(diagnostics(vertex, "file:///sample.vert.kiln")).toEqual([]);
});

test("stage, stack, texture and assignment errors stay on the offending Kiln token", () => {
  for (const [bad, reason] of [
    ["1.0 n+", "another value"], ["position dFdx drop", "fragment"], ["discard", "fragment"],
    ["pixel drop", "unknown shader word"], ["position set> position", "local or to a stage output"],
    ["position set> st", "expected v2"], ["st set> st.xx", "component"], ["position.w drop", "field"],
    ["joint 4 at drop", "index outside"], ["position 1.0 sample drop", "overload"],
    ["true [ 2.0 ] [ 1 ] if drop", "expected f32"], ["2 [ 1.0 ] times", "times gives"],
    ["break", "inside times"], ["1.0 2.0 n*","unused values"], ["1.0 :> x;discard", "invalid local"],
    ["SKIN [ 1.0 :> level ] when level drop", "unknown shader word"],
  ]) {
    const c = compileSource(vertex.replace("uv set> st", bad));
    expect(c.errors[0].fix).toContain(reason);
    expect(c.errors[0].at).toMatchObject({ line: 11 });
    expect(c.shader).toBeUndefined();
  }
  expect(compileSource("shader library : bad ( x:f32 -- f32 ) x bad ;").errors[0].fix).toContain("recursive");
  expect(compileSource("shader library : main ( -- ) ;").errors[0].fix).toContain("main");
  expect(compileSource("shader vertex device Bad { }").errors[0].error).toStartWith("K100");
  expect(compileSource("shader fragment record Uniforms { t);:f32 } : main ( -- ) ;").errors[0].fix).toContain("binding name");
  expect(compileSource("shader library : a ( -- ) unknown ;").errors[0].error).toStartWith("K110");
  expect(compileSource("shader library : a ( -- f32 ) 0 ;").errors[0].error).toStartWith("K101");
});

test("shader arrays accept named capacities and qualified library records", () => {
  temp((dir, write) => {
    write("weights.kiln", "shader library const COUNT 4 record Weight { k:f32 } : scale ( w:Weight -- f32 ) w.k ;");
    const src = `shader vertex
use "weights.kiln" as W
record Uniforms { weights:W.Weight[W.COUNT] }
: main ( -- ) weights 1 at W.scale splat4 set> clipPosition ;`;
    const c = compileSource(src, { dir });
    expect(c.errors).toEqual([]);
    expect(c.shader?.source).toContain(" weights[4];");
    expect(compileSource(vertex.replace("record Inputs", "const N 4 record Inputs").replace("[4]", "[N]")).shader?.source).toContain("uniform mat4 joint[4];");
    expect(compileSource(src.replace("W.COUNT", "W.BAD"), { dir }).errors[0].error).toStartWith("K110");
  });
});

test("a linked stage deduplicates shared libraries and reports imported diagnostics and cycles", () => {
  temp((dir, write) => {
    write("a.kiln", 'shader library use "b.kiln" : weight ( -- f32 ) one ;');
    write("b.kiln", 'shader library const one 1.0');
    const entry = 'shader vertex use "a.kiln" use "b.kiln" : main ( -- ) weight splat4 set> clipPosition ;';
    const c = compileSource(entry, { dir });
    expect(c.errors).toEqual([]);
    expect(c.files).toHaveLength(2);
    expect(c.shader?.source.match(/const float/g)).toHaveLength(1);
    write("b.kiln", 'shader library\n: one ( -- f32 ) missing ;');
    const issue = compileSource(entry, { dir }).errors[0];
    expect(issue.file).toEndWith("b.kiln");
    expect(issue.at).toMatchObject({ line: 2, token: "missing" });
    write("b.kiln", 'shader library use "a.kiln"');
    expect(compileSource(entry, { dir }).errors[0].error).toStartWith("K121");
    write("b.kiln", ": one ( -- f32 ) 1.0 ;");
    expect(compileSource(entry, { dir }).errors[0].error).toStartWith("K120");
    expect(compile('use "a.kiln"', { dir }).errors[0].error).toStartWith("K120");
  });
});

test("module-relative shader assets follow the declaration from any test or game entry", () => {
  temp((dir, write) => {
    mkdirSync(join(dir, "parts"));
    mkdirSync(join(dir, "tests"));
    write("parts/stage.kiln", 'asset surface "paint.frag.kiln"');
    write("parts/paint.frag.kiln", fragment);
    write("tests/check.kiln", 'use "../parts/stage.kiln"');
    const c = compile('use "parts/stage.kiln"', { dir });
    expect(c.errors).toEqual([]);
    expect(c.assets).toEqual([{ handle: 1, name: "surface", path: "parts/paint.frag.kiln", kind: "shader" }]);
    expect(c.shaders?.["parts/paint.frag.kiln"]).toBe(compileSource(fragment).shader?.source);
    expect(c.files).toContain(join(dir, "parts/paint.frag.kiln"));
    expect(imports(join(dir, "tests/check.kiln"))).toEqual(c.files);
    const suites = collectTests(join(dir, "tests/check.kiln"), { includeModules: true });
    expect(suites).toHaveLength(2);
    expect(suites.flatMap(s => s.compiled.errors)).toEqual([]);
    expect(suites[0].compiled.shaders?.["../parts/paint.frag.kiln"]).toContain("textureGrad");
    write("parts/paint.frag.kiln", vertex);
    expect(compile('use "parts/stage.kiln"', { dir }).errors[0].error).toStartWith("K124");
    expect(compile('asset bad "missing.vert.kiln"', { dir }).errors[0].error).toStartWith("K124");
  });
});

test("the CLI checks a library and builds a standalone stage", () => {
  temp((dir, write) => {
    write("model.vert.kiln", vertex);
    write("utils.kiln", "shader library : double ( a:f32 -- f32 ) a dup n+ ;");
    const run = (...args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli.ts"), ...args], { cwd: dir });
    expect(run("check", "utils.kiln").exitCode).toBe(0);
    expect(run("build", "model.vert.kiln", "-o", "gpu/model.vert").exitCode).toBe(0);
    expect(readFileSync(join(dir, "gpu/model.vert"), "utf8")).toBe(compileSource(vertex).shader?.source!);
    expect(run("build", "utils.kiln", "-o", "bad.frag").exitCode).toBe(2);
  });
});

// The guide's four snippets form a project. Check the whole example with
// its original filenames and the same import graph as a real client.
test("the shader guide builds as one project, including the shared word", () => {
  temp((dir, write) => {
    const guide = readFileSync(join(import.meta.dir, "../skill/shaders.md"), "utf8");
    const files = [...guide.matchAll(/^```kiln file=([\w.-]+\.kiln)\n([\s\S]*?)^```$/gm)];
    expect(files).toHaveLength(4);
    for (const [, file, src] of files) write(file, src);
    const build = () => compile(readFileSync(join(dir, "client.kiln"), "utf8"), { dir });
    const c = build();
    expect(c.errors).toEqual([]);
    expect(c.shaders?.["paint.frag.kiln"]).toContain("_light(");
    expect(c.shaderFiles).toHaveLength(3);
    for (const [, file, src] of files) write(file, format(src));
    expect(build().shaders).toEqual(c.shaders);
  });
});
