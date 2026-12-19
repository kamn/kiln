// The cubes-physics page's determinism check (docs/kiln-physics.html) in Bun: 1,000 cubes, 600 ticks of its
// seeded input; prints the columns hash and Box3D's world hash the page pins (test/pages.test.ts).
//   bun run scripts/cubes-check.ts
import { compile } from "../src/compile";
import { BOX3D } from "../src/host";
import { program } from "../src/modules";
import { meta } from "../runtime/meta";
import { Session } from "../runtime/session";
import { columnsHash, bytesHash } from "../runtime/hash";
import { physicsState } from "../src/physics";

const root = new URL("../", import.meta.url).pathname, dir = root + "examples/physics/";
const text = await Bun.file(dir + "cubes-physics.kiln").text(), html = await Bun.file(root + "../docs/kiln-physics.html").text();
const page = new Function(`${html.slice(html.indexOf("// <host>"), html.indexOf("// </host>"))}; return { spawn, makeRng, randomInput };`)();
const c = compile(text, { dir }), L = c.memory!.snapshot, N = 1000;
const s = await Session.open(c.bytes!, meta(program(text, dir), c), { entities: N, init: "none", per_tick: ["tick"] }, { box3d: new Uint8Array(await Bun.file(BOX3D).arrayBuffer()) });
const cols = Object.fromEntries(L.columns.map((x, k) => [x, k]));
page.spawn(s.sim.f32, s.cap, cols, 0, N);
const next = page.randomInput(page.makeRng(0x6b696c6e));
for (let t = 0; t < 600; t++) s.step(next(t));
const hex = (x: number) => "0x" + x.toString(16).padStart(8, "0");
console.log(JSON.stringify({ columns: hex(columnsHash(s.sim.u32, s.cap, L.columns.length, N)), world: hex(bytesHash(physicsState(s.sim.physics!))) }));
