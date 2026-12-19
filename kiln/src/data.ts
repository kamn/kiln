// Constant data tables, loaded at compile time into a read-only wasm data segment (not state: not in snapshots,
// the hash or migration; a data change is a code change, and a rebuild or hot reload picks it up).
//
//   data waves  Wave[] { 3 0.5  5 0.25  8 0.125 }               # literal rows: the leaves of each row, in field order
//   data path   v2[]   "levels/path.json"                        # JSON: an array of rows (objects by field name; v2/v3 also [x, y])
//   data items  Item[] "items.csv"                               # CSV: a header of leaf names (pos.x,pos.y,kind), one row per line
//   data ground i32[]  tiled "levels/one.tmj" "ground"           # a Tiled tile layer: gids row-major, plus consts ground-width ground-height
//   data spawns Spawn[] tiled "levels/one.tmj" "spawns"          # a Tiled object layer: one record per object
//   data level  v3[]   mesh "level.glb"                          # a glTF binary's triangles: 3 corners each (Physics.fixed-mesh)
//
// The name pushes a T[] (one i32: the table's address); the array words read it (src/arrays.ts). Row leaves are
// f32 i32 u32 bool, payload-free enums (written as the variant name) and Str (a string, below).
//
// Str: a u32 handle into the program's string table (0 = none), for dialogue and names. Strings exist only in data
// tables; there is no string arithmetic. In a program with UI, text ( Str -- Text ) makes it a label.
//
// Bad data is K114 bad-data, with data: { file, line } pointing into the data file (or the .kiln line of a literal).
import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Program, Tok } from "./parse";
import { op, type Module, type Slot } from "./wasm";
import { tilesetRows } from "./tiles";
import { glbTriangles } from "./rig";

export type DataDecl = { name: string; tok: Tok; type: Tok; src: { kind: "literal"; toks: Tok[] } | { kind: "file"; path: Tok } | { kind: "tiled"; path: Tok; layer: Tok } | { kind: "tileset"; path: Tok } | { kind: "mesh"; path: Tok } };
export type DataInfo = { name: string; type: string; rows: number; path?: string };

type Err = (t: Tok, msg: string, fix: string) => Error;
export function parseData(next: () => Tok, peek: () => Tok, err: Err): DataDecl {
  const n = next(), t = next();
  if (!/^.+\[\]$/.test(t.text)) throw err(t, `data ${n.text} needs a table type T[], found "${t.text}"`, `write data ${n.text} ${t.text.replace(/\[\d*\]$/, "")}[] { ... } (a table has as many rows as the data; an array T[N] is a value, not a table)`);
  const k = next(), str = (x: Tok) => { if (!/^".+"$/.test(x.text)) throw err(x, `expected a "quoted" path, found "${x.text}"`, `write data ${n.text} ${t.text} tiled "levels/one.tmj" "layer name"`); return x; };
  if (k.text === "{") { const toks: Tok[] = []; while (peek().text !== "}") toks.push(next()); next(); return { name: n.text, tok: n, type: t, src: { kind: "literal", toks } }; }
  if (k.text === "tileset") return { name: n.text, tok: n, type: t, src: { kind: "tileset", path: str(next()) } }; // src/tiles.ts
  if (k.text === "mesh") return { name: n.text, tok: n, type: t, src: { kind: "mesh", path: str(next()) } }; // a .glb's triangles
  if (k.text === "tiled") return { name: n.text, tok: n, type: t, src: { kind: "tiled", path: str(next()), layer: str(next()) } };
  if (/^".+\.(json|csv)"$/i.test(k.text)) return { name: n.text, tok: n, type: t, src: { kind: "file", path: k } };
  throw err(k, `data ${n.text}: expected { rows }, a "file.json" / "file.csv" path, tiled "file.tmj" "layer", tileset "file.tmj", or mesh "file.glb"; found "${k.text}"`, `write data ${n.text} ${t.text} { ... } or data ${n.text} ${t.text} "file.json"`);
}

// ---- a JSON parser that keeps line numbers, so a bad value can be reported at its line ----
export type J = { t: "arr"; items: J[]; line: number } | { t: "obj"; keys: Map<string, J>; line: number } | { t: "num"; v: number; line: number } | { t: "str"; v: string; line: number } | { t: "bool"; v: boolean; line: number } | { t: "null"; line: number };
export function parseJson(s: string): J {
  let i = 0, line = 1;
  const bad = (what: string): never => { throw Object.assign(new Error(`bad JSON: ${what}`), { line }); };
  const ws = () => { for (; i < s.length && /\s/.test(s[i]); i++) if (s[i] === "\n") line++; };
  const val = (): J => {
    ws();
    const c = s[i], l = line;
    if (c === "[") { i++; const items: J[] = []; ws(); if (s[i] === "]") { i++; return { t: "arr", items, line: l }; } for (;;) { items.push(val()); ws(); if (s[i] === ",") { i++; continue; } if (s[i] === "]") { i++; return { t: "arr", items, line: l }; } bad("expected , or ]"); } }
    if (c === "{") {
      i++; const keys = new Map<string, J>(); ws(); if (s[i] === "}") { i++; return { t: "obj", keys, line: l }; }
      for (;;) { ws(); const k = val(); if (k.t !== "str") bad("object keys are strings"); ws(); if (s[i++] !== ":") bad("expected :"); keys.set((k as { v: string }).v, val()); ws(); if (s[i] === ",") { i++; continue; } if (s[i] === "}") { i++; return { t: "obj", keys, line: l }; } bad("expected , or }"); }
    }
    if (c === '"') { const m = /^"(?:[^"\\\n]|\\.)*"/.exec(s.slice(i)) ?? bad("unterminated string"); i += m[0].length; return { t: "str", v: JSON.parse(m[0]), line: l }; }
    const m = /^(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(s.slice(i)) ?? bad(`unexpected ${JSON.stringify(s.slice(i, i + 12))}`);
    i += m[0].length;
    return m[0] === "null" ? { t: "null", line: l } : m[0] === "true" || m[0] === "false" ? { t: "bool", v: m[0] === "true", line: l } : { t: "num", v: +m[0], line: l };
  };
  const r = val(); ws();
  if (i < s.length) bad("trailing characters");
  return r;
}

type TypeDef = { slots: Slot[]; under?: string; fields?: { name: string; type: string }[]; table?: { elem: string } };
type Leaf = { name: string; kind: "f32" | "i32" | "u32" | "bool" | "Str" | "enum"; variants?: string[] };
type Fail = (code: string, tok: Tok, fix: string, extra?: object) => unknown;

export function makeData(prog: Program, m: Module, types: Map<string, TypeDef>, dir: string | undefined, fail: Fail, ensure: (t: string, tok: Tok) => unknown) {
  const tables = new Map<string, { type: string; off: number }>(), list: DataInfo[] = [];
  const strings: string[] = [], strIndex = new Map<string, number>();
  const handle = (s: string) => { if (!strIndex.has(s)) strIndex.set(s, strings.push(s)); return strIndex.get(s)!; };
  const words: number[] = []; // the region as i32 words; f32 stored by bits
  const D = prog.data.length ? m.globals.push("i32") - 1 : -1; // the region's address, set by place()
  const taken = new Set([...prog.words.map(w => w.name), ...prog.consts.keys(), ...prog.assets.map(a => a.name)]);

  for (const d of prog.data) {
    if (taken.has(d.name)) throw fail("K100", d.tok, `${d.name} is defined twice; rename the data table or the other definition`);
    taken.add(d.name);
    ensure(d.type.text, d.type);
    const elem = types.get(d.type.text)!.table!.elem;
    const file = d.src.kind === "literal" ? "(inline)" : d.src.path.text.slice(1, -1);
    const bad = (line: number, msg: string, fix: string, at: Tok = d.src.kind === "literal" ? d.tok : d.src.path): never => {
      throw fail("K114", at, fix, { message: `data ${d.name}: ${msg}`, data: { file, line } });
    };
    // the row type's leaves, in slot order
    const leaves = (t: string, name: string): Leaf[] => {
      const td = types.get(t);
      if (t === "Str") return [{ name, kind: "Str" }];
      if (t === "f32" || t === "i32" || t === "u32" || t === "bool") return [{ name, kind: t }];
      if (td?.fields) return td.fields.flatMap(f => leaves(f.type, name ? `${name}.${f.name}` : f.name));
      const en = prog.typedefs.find(x => x.kind === "enum" && x.name === t);
      if (en?.kind === "enum" && en.variants.every(v => !v.fields.length)) return [{ name, kind: "enum", variants: en.variants.map(v => v.name) }];
      if (td?.under) return leaves(td.under, name);
      return bad(d.tok.line, `rows of ${elem} can't hold ${t}`, `data rows hold f32 i32 u32 bool, Str, enums without payloads, and records/v2/v3 of those`, d.type);
    };
    const ls = leaves(elem, "");
    const rows: number[][] = [];
    const leaf = (l: Leaf, v: string | number | boolean | undefined, line: number, at?: Tok): number => {
      const what = `${l.name || elem} = ${at ? at.text : JSON.stringify(v)}`;
      const no = (fix: string) => bad(line, `${what} is not ${l.kind === "enum" ? `a variant of ${l.variants!.join("|")}` : l.kind === "i32" || l.kind === "u32" || l.kind === "f32" ? `an ${l.kind}` : `a ${l.kind}`}`, fix, at);
      switch (l.kind) {
        case "f32": { const x = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? +v : NaN; if (!Number.isFinite(x)) return no(at ? "write an f32 literal with a dot, e.g. 2.0" : "write a number"); return new Uint32Array(new Float32Array([x]).buffer)[0]; }
        case "i32": case "u32": {
          const x = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? +v.replace(/u$/, "") : NaN;
          if (!Number.isInteger(x) || (l.kind === "u32" ? x < 0 || x > 0xffffffff : x < -0x80000000 || x > 0x7fffffff)) return no(`write a whole number${l.kind === "u32" ? " from 0" : ""}`);
          return x >>> 0;
        }
        case "bool": if (v === true || v === "true") return 1; if (v === false || v === "false") return 0; return no("write true or false");
        case "enum": { const k = l.variants!.indexOf(String(v)); if (typeof v !== "string" || k < 0) return no(`write one of: ${l.variants!.join(" ")}`); return k; }
        case "Str": if (typeof v !== "string") return no('write a "string"'); return handle(v);
      }
    };

    if (d.src.kind === "literal") {
      const toks = d.src.toks;
      if (!toks.length || toks.length % ls.length) bad(toks.at(-1)?.line ?? d.tok.line, `${toks.length} values do not make whole rows of ${ls.length} (${ls.map(l => l.name || l.kind).join(" ")})`, `write ${ls.length} value(s) per row, in field order`, toks.at(-1) ?? d.tok);
      for (let r = 0; r < toks.length; r += ls.length) rows.push(ls.map((l, j) => {
        const k = toks[r + j], x = k.text;
        const v = l.kind === "Str" ? (/^".*"$/.test(x) ? x.slice(1, -1) : 0) : l.kind === "enum" ? x
          : l.kind === "f32" ? (/^-?\d+\.\d+$/.test(x) ? +x : NaN) : l.kind === "bool" ? x : /^-?\d+$|^\d+u$/.test(x) ? x : /^0x[0-9a-f]+u?$/i.test(x) ? parseInt(x.slice(2), 16) : NaN;
        return leaf(l, v as string | number, k.line, k);
      }));
    } else {
      const base = d.tok.file ? dirname(d.tok.file) : dir;
      const path = [base, process.cwd()].filter(Boolean).map(x => resolve(x!, file)).find(existsSync);
      if (!path) bad(0, `no file ${file}`, `put the file at ${resolve(base ?? process.cwd(), file)} (paths are relative to the .kiln file)`);
      const text = d.src.kind === "mesh" ? "" : readFileSync(path!, "utf8");
      const json = () => { try { return parseJson(text); } catch (e: any) { return bad(e.line ?? 0, e.message, "fix the JSON syntax at that line"); } };
      const fromJson = (t: string, j: J, name: string): number[] => {
        const td = types.get(t), l = ls.find(x => x.name === name);
        if (td?.fields && t !== "Str") {
          if ((t === "v2" || t === "v3") && j.t === "arr" && j.items.length === +t[1]) return j.items.flatMap((x, k) => fromJson("f32", x, `${name ? name + "." : ""}${"xyz"[k]}`));
          if (j.t !== "obj") return bad(j.line, `${name || elem} should be an object with ${td.fields.map(f => f.name).join(", ")}`, `write {${td.fields.map(f => ` "${f.name}": ...`).join(",")} }`);
          const extra = [...j.keys.keys()].filter(k => !td.fields!.some(f => f.name === k));
          if (extra.length) bad(j.line, `${name || elem} has no field ${extra[0]}`, `its fields are: ${td.fields.map(f => f.name).join(" ")}`);
          return td.fields.flatMap(f => j.keys.has(f.name) ? fromJson(f.type, j.keys.get(f.name)!, name ? `${name}.${f.name}` : f.name)
            : bad(j.line, `${name || elem} is missing ${f.name}`, `add "${f.name}": ... to the object`));
        }
        if (!l) return bad(j.line, `can't read ${t}`, "use a supported row type");
        return [leaf(l, j.t === "num" || j.t === "str" || j.t === "bool" ? j.v : undefined, j.line)];
      };
      if (d.src.kind === "mesh") { // every triangle of the default scene, 3 corners per triangle, world space
        if (d.type.text !== "v3[]") bad(1, `a mesh table's rows are its triangles' corners`, `write data ${d.name} v3[] mesh "${file}"`, d.type);
        let tris: number[][] = [];
        try { tris = glbTriangles(new Uint8Array(readFileSync(path!))); } catch (e: any) { bad(0, `${file}: ${e.message}`, "export the model as a glTF 2.0 binary (.glb) with triangle meshes"); }
        if (!tris.length) bad(0, `${file} has no triangles in its default scene`, "export the scene's meshes as triangles");
        for (const c of tris) rows.push(c.map((x, k) => leaf(ls[k], x, 1)));
      } else if (d.src.kind === "tileset") { // one row per gid; each field is the tile property of that name (class/type/kind: the tile's class), else 0
        const td = types.get(elem);
        if (!td?.fields || ls.some(l => l.name.includes("."))) bad(1, `tileset rows must be a record of scalars, enums or Str (one per tile property)`, `declare record TileInfo { solid:bool kind:TileKind ... } and write data ${d.name} TileInfo[] tileset "${file}"`, d.type);
        for (const p of tilesetRows(base, file, (msg, fix) => bad(1, msg, fix))) rows.push(ls.map(l => {
          const v = p.get(l.name) ?? (["class", "type", "kind"].includes(l.name) ? p.get("class") : undefined);
          return v === undefined ? 0 : leaf(l, v as string | number | boolean, 1);
        }));
      } else if (d.src.kind === "file" && /\.json$/i.test(file)) {
        const j = json();
        if (j.t !== "arr") bad(j.line, "the file should be a JSON array of rows", "wrap the rows in [ ... ]");
        for (const r of (j as { items: J[] }).items) rows.push(fromJson(elem, r, ""));
      } else if (d.src.kind === "file") { // CSV: a header of leaf names, then one row per line
        const lines = text.split(/\r?\n/), cells = (s: string) => [...s.matchAll(/(?:^|,)("(?:[^"]|"")*"|[^,]*)/g)].map(c => c[1].startsWith('"') ? c[1].slice(1, -1).replace(/""/g, '"') : c[1].trim());
        const head = cells(lines[0] ?? ""), want = ls.map(l => l.name || "value");
        const miss = want.filter(w => !head.includes(w)), extra = head.filter(h => !want.includes(h));
        if (miss.length || extra.length) bad(1, `the header is ${head.join(",")}; ${elem} needs ${want.join(",")}`, `make the first line ${want.join(",")} (any order)`);
        lines.slice(1).forEach((s, k) => {
          if (!s.trim()) return;
          const c = cells(s);
          if (c.length !== head.length) bad(k + 2, `${c.length} cells, the header has ${head.length}`, "one cell per header column");
          rows.push(ls.map(l => leaf(l, c[head.indexOf(l.name || "value")], k + 2)));
        });
      } else { // Tiled .tmj
        const j = json(), layerName = d.src.layer.text.slice(1, -1);
        const all = (ls: J): J[] => ls.t === "arr" ? ls.items.flatMap(x => x.t === "obj" && (x.keys.get("type") as any)?.v === "group" && x.keys.get("layers") ? all(x.keys.get("layers")!) : [x]) : [];
        const layers = j.t === "obj" && j.keys.get("layers") ? all(j.keys.get("layers")!) : [];
        const L = layers.find(x => x.t === "obj" && (x.keys.get("name") as any)?.v === layerName) as Extract<J, { t: "obj" }> | undefined;
        const s = (o: Extract<J, { t: "obj" }>, k: string) => (o.keys.get(k) as any)?.v;
        if (!L) bad(j.line, `no layer named ${layerName}`, `layers in ${file}: ${layers.map(x => x.t === "obj" ? (x.keys.get("name") as any)?.v : "?").join(", ") || "(none)"}`, d.src.layer);
        if (s(L!, "type") === "tilelayer") {
          if (d.type.text !== "i32[]") bad(L!.line, `${layerName} is a tile layer; its table type must be i32[]`, `write data ${d.name} i32[] tiled ...`, d.type);
          const data = L!.keys.get("data");
          if (data?.t !== "arr") bad(L!.line, `${layerName} has no CSV tile data (encoding ${s(L!, "encoding") ?? "?"}, or an infinite map)`, "in Tiled: Map > Map Properties > Tile Layer Format: CSV, and Infinite off");
          const w = s(L!, "width"), h = s(L!, "height");
          if ((data as { items: J[] }).items.length !== w * h) bad(data!.line, `${(data as { items: J[] }).items.length} tiles, but the layer is ${w}x${h}`, "re-export the map");
          for (const x of (data as { items: J[] }).items) rows.push([x.t === "num" && Number.isInteger(x.v) ? (x.v & 0x1fffffff) >>> 0 : bad(x.line, `tile ${JSON.stringify((x as any).v)} is not a gid`, "re-export the map")]);
          for (const [suffix, v] of [["width", w], ["height", h]] as const) {
            const c = `${d.name}-${suffix}`;
            if (taken.has(c)) bad(L!.line, `${c} is already defined`, `rename the data table or ${c}`, d.tok);
            taken.add(c);
            prog.consts.set(c, { tok: d.tok, value: { ...d.tok, text: String(v) } });
          }
        } else if (s(L!, "type") === "objectgroup") {
          const td = types.get(elem);
          if (!td?.fields) bad(L!.line, `${layerName} is an object layer; its rows must be a record`, `declare record ${elem} { pos:v2 kind:Kind ... } and use ${elem}[]`, d.type);
          const objs = L!.keys.get("objects");
          for (const o of objs?.t === "arr" ? objs.items : []) {
            if (o.t !== "obj") continue;
            const props = new Map(((o.keys.get("properties") as any)?.items ?? []).map((p: any) => [p.keys.get("name")?.v, p.keys.get("value")]));
            const id = s(o, "id");
            const get = (k: string): J | undefined => k === "type" || k === "kind" || k === "class" ? o.keys.get("type") ?? o.keys.get("class") : o.keys.get(k) ?? props.get(k) as J | undefined;
            const need = (k: string, f: string) => get(k) ?? bad(o.line, `object ${id} has no ${k} for field ${f}`, `give the object a ${k}, or a custom property named ${f}`);
            rows.push(td!.fields!.flatMap(f => {
              if (f.type === "v2" && (f.name === "pos" || f.name === "size")) return (f.name === "pos" ? ["x", "y"] : ["width", "height"]).map((k, i) => leaf(ls.find(l => l.name === `${f.name}.${"xy"[i]}`)!, (need(k, f.name) as any).v, o.line));
              const own = ls.filter(l => l.name === f.name);
              if (!own.length) return bad(o.line, `field ${f.name} (${f.type}) can't come from a Tiled object`, "object fields are numbers, bool, Str or enums; a v2 must be named pos (x, y) or size (width, height)", d.type);
              return [leaf(own[0], (need(f.name, f.name) as any).v, o.line)];
            }));
          }
        } else bad(L!.line, `${layerName} is a ${s(L!, "type")} layer`, "import a tilelayer or an objectgroup");
      }
    }
    tables.set(d.name, { type: d.type.text, off: words.length * 4 });
    words.push(rows.length, ...rows.flat());
    list.push({ name: d.name, type: d.type.text, rows: rows.length, ...(d.src.kind !== "literal" ? { path: file } : {}) });
  }
  const strOff = words.length * 4; // then the string table: (address, bytes) per handle, handle 0 empty; then the bytes

  type Api = { take: (ctx: any, ts: string[]) => string[]; push: (ctx: any, ...ts: string[]) => void; emit: (ctx: any, ...bs: number[][]) => void; spill: (ctx: any, t: string) => number[] };
  return {
    list, strings,
    word(ctx: any, x: string, a: Api): boolean {
      const t = tables.get(x);
      if (t) { a.emit(ctx, op.gget(D), op.i32(t.off), [0x6a]); a.push(ctx, t.type); return true; }
      if (x === "text" && types.has("Text") && strings.length) { // ( Str -- Text ): handles past the table read as empty
        a.take(ctx, ["Str"]);
        const k = a.spill(ctx, "Str")[0], at = [...op.gget(D), ...op.get(k), ...op.i32(strings.length), 0x4b, 0x04, 0x7f, ...op.i32(0), 0x05, ...op.get(k), 0x0b, ...op.i32(8), 0x6c, 0x6a];
        a.emit(ctx, at, op.load("i32", strOff), at, op.load("i32", strOff + 4));
        a.push(ctx, "Text");
        return true;
      }
      return false;
    },
    // after everything else: the region, read-only (no Kiln word writes it); returns the end
    region: undefined as [number, number] | undefined, // [start, end) once placed: constant (src/vc.ts reads it)
    place(at: number): number {
      if (D < 0) return at;
      at = Math.ceil(at / 16) * 16;
      m.ginit[D] = at;
      const bytes = strings.map(s => new TextEncoder().encode(s));
      let p = at + strOff + (strings.length + 1) * 8;
      const tab = [0, 0, ...bytes.flatMap(b => { const r = [p, b.length]; p += b.length; return r; })];
      const out = new Uint8Array(p - at), dv = new DataView(out.buffer);
      [...words, ...tab].forEach((w, i) => dv.setUint32(i * 4, w >>> 0, true));
      let q = strOff + tab.length * 4;
      for (const b of bytes) { out.set(b, q); q += b.length; }
      m.data.push([at, out]);
      this.region = [at, p];
      return p;
    },
  };
}
