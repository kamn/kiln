// The physics playground page's determinism check (docs/kiln-physics2.html) in Bun: 600 ticks of its seeded
// input; prints the columns hash and Box3D's world hash the page pins (test/pages.test.ts, test/physics2.test.ts).
//   bun run scripts/playground-check.ts
import { columnsHash, bytesHash } from "../runtime/hash";
import { physicsState } from "../src/physics";
import { open, root } from "../test/physics-harness";

const html = await Bun.file(root + "../docs/kiln-physics2.html").text();
const h = new Function(`${html.slice(html.indexOf("// <host>"), html.indexOf("// </host>"))}; return { makeRng, randomInput };`)();
const w = await open(), next = h.randomInput(h.makeRng(0x6b696c6e), w.s.m.inputs.flatMap(i => i.actions));
for (let t = 0; t < 600; t++) w.s.step(next(t));
const hex = (x: number) => "0x" + x.toString(16).padStart(8, "0");
console.log(JSON.stringify({ columns: hex(columnsHash(w.sim.u32, w.L.max, w.L.columns.length, w.L.max)), world: hex(bytesHash(physicsState(w.sim.physics!))) }));
