// Prints one exported function of a compiled program as decoded instructions (for reading what src/opt.ts made).
//   bun run scripts/wasm-dump.ts examples/cubes.kiln steer [--no-opt]
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { compile } from "../src/compile";
import { decode } from "../src/opt";
const [file, name] = process.argv.slice(2), b = compile(readFileSync(file, "utf8"), { dir: dirname(file) + "/", opt: !process.argv.includes("--no-opt") }).bytes!;
let p = 8;
const U = () => { let r = 0, sh = 0, x; do { x = b[p++]; r += (x & 0x7f) * 2 ** sh; sh += 7; } while (x & 0x80); return r; };
let imports = 0, exp = -1; const bodies: number[][] = [];
while (p < b.length) {
  const id = b[p++], len = U(), end = p + len;
  if (id === 2) { const n = U(); for (let k = 0; k < n; k++) { p += U(); p += U(); const kind = b[p++]; if (kind === 0) { U(); imports++; } else { p++; U(); } } }
  if (id === 7) { const n = U(); for (let k = 0; k < n; k++) { const l = U(), s = new TextDecoder().decode(b.slice(p, p + l)); p += l; p++; const i = U(); if (s === name) exp = i; } }
  if (id === 10) { const n = U(); for (let k = 0; k < n; k++) { const l = U(), e = p + l; const nl = U(); for (let j = 0; j < nl; j++) { U(); p++; } bodies.push([...b.slice(p, e - 1)]); p = e; } }
  p = end;
}
const names: Record<number, string> = { 0x02: "block", 0x03: "loop", 0x04: "if", 0x05: "else", 0x0b: "end", 0x0c: "br", 0x0d: "br_if", 0x10: "call", 0x20: "local.get", 0x21: "local.set", 0x22: "local.tee", 0x23: "global.get", 0x24: "global.set", 0x28: "i32.load", 0x2a: "f32.load", 0x36: "i32.store", 0x38: "f32.store", 0x41: "i32.const", 0x43: "f32.const" };
let d = 0;
for (const i of decode(bodies[exp - imports])) {
  if (i.o === 0x0b || i.o === 0x05) d--;
  console.log("  ".repeat(Math.max(0, d)) + (names[i.o] ?? "0x" + i.o.toString(16)) + (i.x !== undefined ? " " + i.x : "") + (i.imm.length ? " [" + i.imm.join(",") + "]" : ""));
  if (i.o === 0x02 || i.o === 0x03 || i.o === 0x04 || i.o === 0x05) d++;
}
