// Kiln GPU target. Reuse Kiln's parser, module graph, signatures, stack words,
// named locals and quotations. No text substitution or raw GPU-code escapes.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { link } from "./modules";
import { parse, resolveCapacities, shaderPort, type FieldDecl, type Node, type Tok, type Word } from "./parse";
import { arithmetic, array, fail, gpuTypes, intrinsic, literal, need, swizzle, type Value } from "./shader-types";

export type Shader = { stage: "vertex" | "fragment" | "library"; source: string };
type Binding = Value & { writable?: boolean };
type Quote = Extract<Node, { kind: "quot" }>;
type Block = { lines: string[]; values: Value[]; exits: boolean };

export function shaderAsset(path: string, dir = process.cwd(), files: string[] = []): string {
  const file = resolve(dir, path), at = { text: path, file: path, line: 1, col: 1 };
  files.push(file);
  let src: string;
  try { src = readFileSync(file, "utf8"); }
  catch { return fail(at, "cannot read shader asset " + path, "K124"); }
  const result = compileShader(src, dirname(file), files, path);
  const stage = path.endsWith(".vert.kiln") ? "vertex" : "fragment";
  if (result.stage !== stage) fail(at, "expected shader " + stage + " in " + path, "K124");
  return result.source;
}

const ident = (name: string) => /^[a-zA-Z_]\w*$/.test(name);
const validName = (name: string) => /^[a-zA-Z_][\w-]*(?:~[\w-]+)?$/.test(name);
const reserved = new Set(("attribute const uniform varying buffer shared coherent volatile restrict readonly writeonly " +
  "layout centroid flat smooth noperspective patch sample break continue do for while switch case default if else " +
  "subroutine in out inout true false invariant precise discard return struct void uint precision highp mediump lowp main").split(" ").concat([...gpuTypes.values()]));
const label = (name: string) => name.replace(/[^a-zA-Z0-9_]/g, "_").replace(/_+/g, "_").replace(/^_/, "");
const group = (header: string, lines: string[]) => [header + " {", ...lines.map(l => "  " + l), "}"];
const same = (a: FieldDecl[], name: string) => a.find(f => f.name === name);

export function compileShader(src: string, dir = process.cwd(), files: string[] = [], file?: string): Shader {
  let p = parse(src, file);
  if (!p.shader) fail({ text: "shader", line: 1, col: 1, file }, "begin the file with shader vertex, shader fragment or shader library");
  const marker = p.shader, stage = marker.text as Shader["stage"];
  if (p.uses.length) p = link(src, p, dir, files);
  else resolveCapacities(p);
  const types = new Map(gpuTypes), records = new Map<string, FieldDecl[]>(), globals = new Map<string, Binding>();
  const words = new Map<string, Word>(), names = new Map<Word, string>(), calls = new Map<Word, Set<Word>>();
  const header = ["#version 300 es", "precision highp float;", "precision highp int;", "precision highp sampler2D;", "precision highp sampler3D;"];
  const typeOf = (t: Tok, type: string) => types.get(type) ?? fail(t, "unknown shader type " + type, "K110");
  const decl = (t: Tok, type: string, name: string) => {
    const a = array(type);
    if (a && +a[2] > 65535) fail(t, "shader array length exceeds 65535");
    return a ? `${typeOf(t, a[1])} ${name}[${a[2]}]` : `${typeOf(t, type)} ${name}`;
  };
  const checkName = (t: Tok, name: string) => {
    if (!(t.file ? name.split(".").every(validName) : validName(name)) || shaderPort(name) || globals.has(name) || words.has(name) || types.has(name) || literal(name))
      fail(t, "invalid or duplicate shader name " + name);
  };
  const builtins = stage === "vertex" ? [
    ["clipPosition", "v4", "gl_Position"], ["pointSize", "f32", "gl_PointSize"],
  ] : [
    ["pointUV", "v2", "gl_PointCoord"], ["pixel", "v4", "gl_FragCoord"], ["frontFace", "bool", "gl_FrontFacing"],
  ];
  for (const [name, type, code] of builtins) globals.set(name, { type, code, writable: stage === "vertex" });

  // Records are value types. The four interface records declare the stage's bindings.
  for (const record of p.typedefs) {
    if (record.kind !== "record") fail(record.tok, "use a record in a shader", "K100");
    const { name, tok, fields } = record;
    if (!shaderPort(name)) {
      checkName(tok, name);
      if (!fields.length) fail(tok, "empty shader record");
      const id = "KilnRecord" + records.size;
      header.push("struct " + id + " {");
      for (const f of fields) {
        if (!ident(f.name) || f.name.includes("__") || same(fields, f.name) !== f || f.type.startsWith("texture")) fail(tok, "invalid record field " + f.name);
        header.push("  " + decl(tok, f.type, "k" + f.name) + ";");
      }
      header.push("};");
      records.set(name, fields);
      types.set(name, id);
      continue;
    }
    const port = name === "Inputs" ? "in" : name === "Outputs" ? "out" : "uniform";
    for (const { name: id, type } of fields) {
      if (!ident(id) || reserved.has(id) || /^(?:gl_|Kiln)|__/.test(id)) fail(tok, "invalid GPU binding name " + id);
      checkName(tok, id);
      if (name === "Features") {
        if (type !== "bool") fail(tok, "material features must be bool");
        const code = "KilnFlag" + globals.size;
        header.push("#ifdef " + id, "const bool " + code + " = true;", "#else", "const bool " + code + " = false;", "#endif");
        globals.set(id, { type, code });
      } else {
        if (port !== "uniform" && !/^(?:v[234]|f32)$/.test(type)) fail(tok, "shader inputs and outputs use f32, v2, v3 or v4");
        header.push(port + " " + decl(tok, type, id) + ";");
        globals.set(id, { type, code: id, writable: port === "out" });
      }
    }
  }
  for (const [name, { tok, value }] of p.consts) {
    checkName(tok, name);
    const v = literal(value.text) ?? fail(value, "shader constants use scalar literals");
    const code = "KilnConstant" + globals.size;
    header.push("const " + decl(tok, v.type, code) + " = " + v.code + ";");
    globals.set(name, { type: v.type, code });
  }
  for (const w of p.words) {
    checkName(w.tok, w.name);
    if (w.sig.outs.length > 1 || w.sig.vars?.length || w.sig.needs.length || w.sig.fails.length || w.contracts?.length)
      fail(w.tok, "shader words have a concrete signature with at most one result and no effects or contracts");
    if (w.name === "main" && (w.sig.ins.length || w.sig.outs.length || stage === "library" || w.tok.file !== file))
      fail(w.tok, "only a vertex or fragment shader can define : main ( -- )");
    words.set(w.name, w);
    names.set(w, w.name === "main" ? "main" : "KilnWord" + words.size + "_" + label(w.name));
    calls.set(w, new Set());
  }
  if (stage !== "library" && !words.has("main")) fail(marker, "a shader entry requires : main ( -- )");
  const field = (t: Tok, v: Value, part: string, write = false): Value => {
    const fields = records.get(v.type);
    if (!fields) return swizzle(t, v, part, write);
    const f = same(fields, part) ?? fail(t, "unknown " + v.type + " field " + part);
    return { type: f.type, code: v.code + ".k" + part };
  };

  function emit(w: Word) {
    const out = w.sig.outs[0]?.type, env = new Map(globals);
    const result = out ? typeOf(w.tok, out) : "void";
    if (out?.startsWith("texture")) fail(w.tok, "a word cannot return a texture");
    let next = 0;
    const fresh = (name: string) => "Kiln" + ++next + "_" + label(name);
    const args = w.sig.ins.map(a => {
      const name = a.name;
      if (!name || !validName(name) || literal(name) || (env.has(name) && env.get(name) !== globals.get(name)))
        fail(a.tok, "give every shader parameter a distinct name");
      const code = fresh(name);
      env.set(name, { code, type: a.type, writable: !a.type.startsWith("texture") });
      return decl(a.tok, a.type, code);
    });

    // A quotation has its own lexical bindings. A conditional expression can
    // leave one value in each arm. A statement or loop must balance its stack.
    function block(body: Node[], parent: Map<string, Binding>, depth: number, initial: Value[] = []): Block {
      const scope = new Map(parent), values = initial.slice(), lines: string[] = [], qs: Quote[] = [];
      let exits = false;
      for (let i = 0; i < body.length; i++) {
        const n = body[i], t = n.tok, x = t.text;
        const pop = () => values.pop() ?? fail(t, w.name + " needs another value before " + x);
        const empty = () => {
          if (values.length) fail(t, "bind or consume the values left before " + x);
        };
        if (exits) fail(t, "unreachable code after a terminating statement");
        if (n.kind === "quot") { qs.push(n); continue; }
        if (n.kind === "arms") fail(t, "use quotations and if for shader branches");
        if (qs.length || ["times", "when", "unless", "if"].includes(x)) {
          if (!["times", "when", "unless", "if"].includes(x) || qs.length !== (x === "if" ? 2 : 1))
            fail(t, "use [ ... ] times, [ ... ] when, [ ... ] unless or [ ... ] [ ... ] if");
          const v = pop(), [a, b] = qs.splice(0);
          if (x === "times") {
            empty();
            need(t, v, "i32");
            const k = fresh("index"), end = fresh("end");
            const loop = block(a.body, scope, depth + 1, [{ type: "i32", code: k }]);
            if (loop.values.length) fail(t, "times gives an i32 index to a quotation which must leave no values");
            lines.push(...group(`for (int ${k} = 0, ${end} = ${v.code}; ${k} < ${end}; ++${k})`, loop.lines));
            continue;
          }
          need(t, v, "bool");
          const yes = block(a.body, scope, depth), no = b && block(b.body, scope, depth);
          const condition = x === "unless" ? "!" + v.code : v.code;
          if (yes.values.length || no?.values.length) {
            if (yes.values.length !== 1 || no?.values.length !== 1 || yes.lines.length || no.lines.length)
              fail(t, "if needs two expressions with one result each, or two balanced statement blocks");
            const [y] = yes.values, [z] = no.values;
            need(t, z, y.type);
            if (y.type.startsWith("texture") || array(y.type)) fail(t, "select a value, not a texture or array");
            values.push({ type: y.type, code: `(${condition} ? ${y.code} : ${z.code})` });
          } else {
            empty();
            lines.push(...group("if (" + condition + ")", yes.lines));
            if (no) lines.push(...group("else", no.lines));
            exits = !!(yes.exits && no?.exits);
          }
          continue;
        }
        if (n.kind === "bind") {
          const name = n.name, v = pop(), code = fresh(name);
          if (!validName(name) || literal(name) || v.type.startsWith("texture")) fail(t, "invalid local binding " + name);
          lines.push(decl(t, v.type, code) + " = " + v.code + ";");
          scope.set(name, { type: v.type, code, writable: true });
          continue;
        }
        if (/^(?:[-+*/])>$/.test(x) || x === "set>") {
          const dest = body[++i], v = pop();
          if (!dest || dest.kind !== "word") fail(t, "supply the name of the binding to write");
          empty();
          const [name, ...parts] = dest.tok.text.split("."), target = scope.get(name);
          if (!target?.writable || (w.name !== "main" && globals.get(name) === target))
            fail(dest.tok, "write to a local or to a stage output in main");
          const left = parts.reduce<Value>((base, part) => field(dest.tok, base, part, true), target);
          const op = x === "set>" ? "" : x[0];
          if (!op) need(t, v, left.type);
          else if (arithmetic(t, left.type, v.type, op) !== left.type) fail(t, "assignment would change the type of the destination");
          lines.push(`${left.code} ${op}= ${v.code};`);
          continue;
        }
        if (x === "discard" || x === "break" || x === "continue" || x === "return") {
          if (x === "discard" && stage !== "fragment") fail(t, "discard is only available in a fragment shader");
          if ((x === "break" || x === "continue") && !depth) fail(t, x + " must be inside times");
          if (x === "return" && out) {
            const v = pop();
            need(t, v, out);
            lines.push("return " + v.code + ";");
          } else lines.push(x + ";");
          empty();
          exits = true;
          continue;
        }
        const lit = literal(x);
        if (lit) { values.push(lit); continue; }
        if (x.startsWith(".")) { values.push(field(t, pop(), x.slice(1))); continue; }
        const [name, ...parts] = scope.has(x) ? [x] : x.split("."), binding = scope.get(name);
        if (binding) {
          values.push(parts.reduce<Value>((base, part) => field(t, base, part), binding));
          continue;
        }
        if (x === "dup") { const a = pop(); values.push(a, a); continue; }
        if (x === "swap") { const b = pop(), a = pop(); values.push(b, a); continue; }
        if (x === "drop") { pop(); continue; }
        const call = words.get(x), record = records.get(x), arr = array(x);
        if (call || record || arr) {
          if (x === "main") fail(t, "a shader may not call main");
          if (arr && (+arr[2] > 65535 || +arr[2] > values.length || arr[1].startsWith("texture"))) fail(t, "incorrect array constructor");
          const sig = call ? call.sig.ins : record ?? Array(+arr![2]).fill({ type: arr![1] });
          const actual = Array.from({ length: sig.length }, pop).reverse();
          actual.forEach((v, idx) => need(t, v, sig[idx].type));
          const fn = call ? names.get(call) : arr ? typeOf(t, arr[1]) + "[" + arr[2] + "]" : typeOf(t, x);
          const code = fn + "(" + actual.map(a => a.code).join(", ") + ")";
          if (call) calls.get(w)!.add(call);
          const type = call ? call.sig.outs[0]?.type : x;
          if (type) values.push({ type, code });
          else { empty(); lines.push(code + ";"); }
          continue;
        }
        const built = intrinsic(t, pop, stage === "vertex");
        if (!built) fail(t, "unknown shader word " + x + " in " + w.name, "K110");
        values.push(built);
      }
      if (qs.length) fail(qs[0].tok, "unused quotation");
      return { lines, values, exits };
    }
    const body = block(w.body, env, 0);
    if (!body.exits && out) {
      const v = body.values.pop() ?? fail(w.tok, w.name + " must return " + out);
      need(w.tok, v, out);
      body.lines.push("return " + v.code + ";");
    }
    if (body.values.length) fail(w.body.at(-1)?.tok ?? w.tok, "unused values at the end of " + w.name);
    return group(result + " " + names.get(w) + "(" + args.join(", ") + ")", body.lines);
  }

  // Type-check every definition, including those absent from a particular variant.
  // Emit callees first and skip unreachable helpers in a linked entry point.
  const bodies = new Map(p.words.map(w => [w, emit(w)])), active = new Set<Word>(), done = new Set<Word>();
  function visit(w: Word, include: boolean) {
    if (done.has(w)) return;
    if (active.has(w)) fail(w.tok, "recursive GPU word " + w.name);
    active.add(w);
    for (const callee of calls.get(w)!) visit(callee, include);
    active.delete(w);
    done.add(w);
    if (include) header.push("", ...bodies.get(w)!);
  }
  if (stage !== "library") visit(words.get("main")!, true);
  for (const w of p.words) visit(w, stage === "library");
  return { stage, source: header.join("\n") + "\n" };
}
