// The debugger core lives in runtime/debugger.ts (browser-safe, bundled into docs/kiln-debugger.html).
// This adds open(): compile a .kiln file and load it through src/host.ts, which links Box3D for physics games.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { compile } from "../src/compile";
import { program } from "../src/modules";
import { load } from "../src/host";
import { meta } from "../runtime/meta";
import { Debugger, type Opts } from "../runtime/debugger";
export { Debugger, fromBytes, type Meta, type Opts, type Rec, type Expr } from "../runtime/debugger";
export { meta };

export async function open(path: string, o: Opts = {}): Promise<Debugger> {
  const src = readFileSync(resolve(path), "utf8"), c = compile(src, { dir: dirname(resolve(path)) });
  if (c.errors.length) throw Object.assign(new Error("compile errors"), { errors: c.errors });
  return new Debugger(await load(c.bytes!), meta(program(src, dirname(resolve(path))), c), o); // linked: imported components count
}
