// Skeletal animation: clip and joint names from a glTF asset (src/anim.ts), the skin parser (src/rig.ts),
// bone-pos and its baked tracks (bit-exact against a JS reference, close to the real pose), the skinned
// record layout, the skinned .kmesh, and the sim never depending on the renderer's pose.
import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { compile } from "../src/compile";
import { runTests } from "../src/cli";
import { hash } from "../src/snapshot";
import { readRig, jointPos, locals, wrap } from "../src/rig";
import { RATE } from "../src/anim";
import { bakeGlb } from "../scripts/bake-mesh";
import { parseKmesh } from "../runtime/assets";
import { readRecords } from "../runtime/records";
import { pose } from "../runtime/kinds/skinned";

const root = new URL("../", import.meta.url).pathname;
const FOX = "examples/assets/models/Fox/Fox.glb";
const glb = new Uint8Array(await Bun.file(root + FOX).arrayBuffer());
const inst = async (bytes: Uint8Array) => (await WebAssembly.instantiate(bytes)).instance.exports as any;
const head = (body: string, path = FOX) => `asset fox "${path}"\n${body}`;

// the Fox with its JSON edited, written to a temp dir (for the K124 cases)
function foxWith(edit: (j: any) => void): string {
  const dv = new DataView(glb.buffer), len = dv.getUint32(12, true), json = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + len)));
  edit(json);
  let js = new TextEncoder().encode(JSON.stringify(json));
  js = Uint8Array.from([...js, ...Array((4 - js.length % 4) % 4).fill(32)]);
  const bin = glb.subarray(20 + len), out = new Uint8Array(20 + js.length + bin.length), o = new DataView(out.buffer);
  out.set(glb.subarray(0, 12)); o.setUint32(8, out.length, true); o.setUint32(12, js.length, true); o.setUint32(16, 0x4e4f534a, true);
  out.set(js, 20); out.set(bin, 20 + js.length);
  const dir = mkdtempSync(tmpdir() + "/kiln-anim-");
  writeFileSync(dir + "/fox.glb", out);
  return dir;
}

test("the Fox skin: 24 joints, one root, 3 clips of LINEAR rotation/translation channels", () => {
  const r = readRig(glb);
  expect(r.joints.length).toBe(24);
  expect(r.parents.filter(p => p < 0)).toEqual([-1]);
  expect(r.keys.slice(0, 3)).toEqual(["rootjoint", "b-root-00", "b-hip-01"]);
  expect(r.ibm.length).toBe(24 * 16);
  expect(r.clips.map(c => [c.key, +c.duration.toFixed(4), c.channels.length])).toEqual([["survey", 3.4167, 21], ["walk", 0.7083, 21], ["run", 1.1583, 21]]);
  expect(r.order.every((j, k) => r.parents[j] < 0 || r.order.indexOf(r.parents[j]) < k)).toBe(true);
  // the skinned .kmesh carries the same rig, and 8 bytes of joints and weights per vertex
  const k = parseKmesh(bakeGlb(glb));
  expect(k.rig!.joints).toEqual(r.joints);
  expect(k.skin!.length).toBe(k.vertices * 8);
  for (let v = 0; v < k.vertices; v++) {
    const w = k.skin!.subarray(v * 8 + 4, v * 8 + 8).reduce((a, b) => a + b, 0);
    expect(Math.abs(w - 255)).toBeLessThanOrEqual(2);
    expect(Math.max(...k.skin!.subarray(v * 8, v * 8 + 4))).toBeLessThan(24);
  }
});

test("clip ids, lengths and joints are words; Clip and Bone pass as u32", async () => {
  const c = compile(head(`
: walk-or-run ( fast:bool -- u32 )  fast [ fox.run ] [ fox.walk ] if ;
test ids  { } [ fox.survey fox.walk fox.run ] => { 1u Clip 2u Clip 3u Clip } ;
test len  { } [ fox.run.duration ] => { 1.1583333 } ;
test pick { true } [ walk-or-run ] => { 3u } ;`), { dir: root, tests: true });
  expect(c.errors).toEqual([]);
  expect((await runTests(c)).map(r => r.status)).toEqual(["pass", "pass", "pass"]);
  expect(c.memory!.bones).toBeUndefined();               // no bone-pos: no table, no sampler
});

test("errors: unknown clip (K110 lists them), bad or unsupported files (K124 with the file)", () => {
  const e = (src: string, dir = root) => compile(src, { dir }).errors[0];
  const unknown = e(head(`: f ( -- u32 )  fox.jump ;`));
  expect(unknown).toMatchObject({ error: "K110 unknown-word", at: { token: "fox.jump" } });
  expect(unknown.fix).toContain("clips: survey walk run");
  expect(unknown.fix).toContain("b-head-05");
  expect(e(head(`: f ( -- u32 )  fox.walk ;`, "models/none.glb"))).toMatchObject({ error: "K124 bad-asset", file: "models/none.glb" });
  writeFileSync(root + "build/notglb.glb", "hello, not a glb at all");
  expect(e(head(`: f ( -- u32 )  fox.walk ;`, "build/notglb.glb"))).toMatchObject({ error: "K124 bad-asset", file: "build/notglb.glb", message: "build/notglb.glb: not a glTF 2.0 binary (.glb)" });
  const cubic = foxWith(j => { j.animations[1].samplers[0].interpolation = "CUBICSPLINE"; });
  expect(e(head(`: f ( -- u32 )  fox.walk ;`, "fox.glb"), cubic)).toMatchObject({ error: "K124 bad-asset", file: "fox.glb", message: "fox.glb: clip Walk uses CUBICSPLINE interpolation" });
  const bare = foxWith(j => { delete j.skins; delete j.nodes[1].skin; });
  expect(e(head(`: f ( -- u32 )  fox.walk ;`, "fox.glb"), bare).message).toBe("fox.glb: the model has no skin");
  const big = foxWith(j => { j.skins[0].joints = [...j.skins[0].joints, ...j.skins[0].joints, ...j.skins[0].joints]; });
  expect(e(head(`: f ( -- u32 )  fox.walk ;`, "fox.glb"), big).message).toBe("fox.glb: the skin has 72 joints; at most 64 are supported");
  // a program that names no clip never opens the file: it may be missing at compile time
  expect(compile(`asset fox "nowhere/fox.glb"\n: h ( -- u32 )  fox ;`).errors).toEqual([]);
  expect(compile(head(`: f ( b:u32 -- v3 )  0u 0.0 b bone-pos ;`), { dir: root }).errors[0].error).toBe("K101 stack-mismatch");
});

// bone-pos inside a system: Q holds (clip, time) per entity, P gets the tail tip and the head
const PROBE = head(`
component Q { clip:u32 t:f32 }
component P v3
component H v3
system probe ( q:Q -- P H )  q.clip q.t fox.b-tail03-014 bone-pos :> p  q.clip q.t fox.b-head-05 bone-pos :> h  p.x p.y p.z P  h.x h.y h.z H ;
: tick ( World -- World )  [ probe ] each ;
export tick`);

// the JS reference of the wasm sampler: the same table, the same f32 operations in the same order
function reference(mem: ArrayBuffer, T: number, clip: number, t: number, bone: number) {
  const F = Math.fround, u = new Uint32Array(mem), f = new Float32Array(mem), i32 = new Int32Array(mem);
  if (bone >>> 0 >= 2) bone = 0; // PROBE names two joints
  const a = T + bone * 8;
  if (clip >>> 0 >= u[(a + 4) >> 2]) clip = 0;
  const e = u[a >> 2] + clip * 16, dur = f[(e + 8) >> 2], rate = f[(e + 12) >> 2], segs = i32[(e + 4) >> 2];
  const x = F(F(t - F(Math.floor(F(t / dur)) * dur)) * rate);
  let i = Number.isNaN(x) ? 0 : Math.max(-2147483648, Math.min(2147483647, Math.trunc(x)));
  i = i > 0 ? i : 0; i = i < segs ? i : segs - 1;
  const fr = F(x - i), s = (u[e >> 2] + i * 12) >> 2;
  return [0, 1, 2].map(k => F(f[s + k] + F(F(f[s + 3 + k] - f[s + k]) * fr)));
}

test("bone-pos: baked tracks, bit-exact against a JS reference, the same twice, close to the real pose", async () => {
  const c = compile(PROBE, { dir: root });
  expect(c.errors).toEqual([]);
  const m = c.memory!, B = m.bones!;
  expect(B.bones).toEqual([{ id: 0, asset: "fox", joint: "b-tail03-014" }, { id: 1, asset: "fox", joint: "b-head-05" }]);
  expect(B.rate).toBe(RATE);
  const r = readRig(glb), cases: [number, number][] = [];
  for (let clip = 0; clip <= 4; clip++) for (const t of [0, 0.01, 0.3, 0.7083333, 1.5, 3.4, 10.25, -0.2, -7.9, 1e6, NaN, Infinity]) cases.push([clip, t]);
  for (let k = 0; k < 200; k++) cases.push([1 + (k % 3), k * 0.0137]);
  const run = async () => {
    const e = await inst(c.bytes!), u = new Uint32Array(e.memory.buffer), f = new Float32Array(e.memory.buffer), col = (n: string) => m.columns.indexOf(n) * m.max;
    cases.forEach(([clip, t], i) => { u[col("Q.clip") + i] = clip; f[col("Q.t") + i] = t; });
    e.tick(cases.length);
    return { e, f, out: cases.map((_, i) => [col("P.x"), col("P.y"), col("P.z"), col("H.x"), col("H.y"), col("H.z")].map(o => f[o + i])) };
  };
  const one = await run(), two = await run();
  expect(two.out).toEqual(one.out);                                                      // deterministic
  cases.forEach(([clip, t], i) => {
    const tt = Math.fround(t);
    expect(one.out[i]).toEqual([...reference(one.e.memory.buffer, B.at, clip, tt, 0), ...reference(one.e.memory.buffer, B.at, clip, tt, 1)]);
  });
  // against the real pose (the renderer's sampler): within half a model unit (the fox is ~100 tall)
  let worst = 0;
  cases.forEach(([clip, t], i) => {
    if (!Number.isFinite(t) || Math.abs(t) > 100) return;
    const want = [...jointPos(r, clip <= 3 ? clip : 0, t, 15), ...jointPos(r, clip <= 3 ? clip : 0, t, 6)];
    worst = Math.max(worst, ...want.map((w, k) => Math.abs(w - one.out[i][k])));
  });
  expect(worst).toBeLessThan(0.5);                                                      // measured: 0.2
  // the table is outside the state: the hash covers only the columns
  expect(B.at).toBeGreaterThanOrEqual(m.snapshot.state.at + m.snapshot.state.bytes);
  expect(c.memory!.pages * 65536).toBeGreaterThan(B.at);
});

test("wrap and the renderer's sampler: clips loop, unknown ids are the bind pose", () => {
  const r = readRig(glb), d = r.clips[1].duration;
  expect(wrap(d * 2.5, d)).toBeCloseTo(d / 2, 6);
  expect(wrap(-0.1, d)).toBeCloseTo(d - 0.1, 6);
  const a = locals(r, 2, 0.2), b = locals(r, 2, 0.2 + d);
  expect(Math.max(...a.map((x, k) => Math.abs(x - b[k])))).toBeLessThan(1e-9);
  expect(locals(r, 9, 0.2)).toEqual(locals(r, 0, 0));
  expect(locals(r, 2, 0.2)).not.toEqual(locals(r, 2, 0.4));
});

test("an interpolated Anim mixes u32 clips and f32 times: prev then cur, ids copied, times blended", async () => {
  const c = compile(head(`
component Pos v3 interpolated
component Rot v3 interpolated
component Anim { clip:u32 time:f32 } interpolated
device Screen { skinned ( Pos Rot v3 Asset u32 Anim -- ) }
layer Host  Screen draw-list ;
system play ( a:Anim -- Anim )  fox.run  a.time 0.5 f+  Anim ;
system draw-fox ( p:Pos r:Rot a:Anim -- ) +Screen  p r 1.0 1.0 1.0 v3 fox 0xffffffff a Screen.skinned ;
: tick ( World -- World )  [ play ] each ;
: draw ( World -- World ) +Screen  [ draw-fox ] each ;
export tick draw`), { dir: root });
  expect(c.errors).toEqual([]);
  const m = c.memory!, l = m.records![0], e = await inst(c.bytes!), u = new Uint32Array(e.memory.buffer), f = new Float32Array(e.memory.buffer);
  expect(l.fields.map(x => [x.type, x.slots, x.prev !== undefined])).toEqual([["Pos", 3, true], ["Rot", 3, true], ["v3", 3, false], ["Asset", 1, false], ["u32", 1, false], ["Anim", 2, true]]);
  e.tick(1); e.tick(1); e.draw(1);
  const fa = l.fields[5], at = m.draw;
  expect([u[(at + fa.prev!) >> 2], f[(at + fa.prev! + 4) >> 2], u[(at + fa.at) >> 2], f[(at + fa.at + 4) >> 2]]).toEqual([3, 0.5, 3, 1]);
  // the renderer's pose at alpha 0.5: the run clip at t = 0.75
  const r = readRig(glb);
  expect(pose(r, f, u, at, fa, 0.5)).toEqual(locals(r, 3, 0.75));
  expect(compile(`component Hp i32 interpolated`).errors[0].fix).toContain("only f32 components");
});

test("the meadow's sim never reads the pose: posing every fox every tick leaves the hash unchanged", async () => {
  const src = await Bun.file(root + "examples/assets/assets.kiln").text(), dir = root + "examples/assets";
  const k = compile(src, { dir }), m = k.memory!, rig = parseKmesh(bakeGlb(glb)).rig!, sk = m.records!.find(l => l.port === "skinned")!;
  const run = async (posing: boolean) => {
    const e = await inst(k.bytes!), f = new Float32Array(e.memory.buffer), u = new Uint32Array(e.memory.buffer);
    e.reset(m.max);
    let posed = 0;
    for (let t = 0; t < 300; t++) {
      e.tick(m.max); e.draw(m.max);
      if (posing) for (const at of readRecords(e.memory.buffer, m.draw, e.draw_end.value, m.records!).get(sk.tag)!) { pose(rig, f, u, at, sk.fields[5], 0.5, 0.1); posed++; }
    }
    return { h: hash({ memory: e.memory, layout: m.snapshot }), posed, blend: f[m.columns.indexOf("Anim.blend") * m.max] };
  };
  const on = await run(true), off = await run(false);
  expect(on.posed).toBe(1200);
  expect(on.h).toBe(off.h);
  expect(on.blend).toBeGreaterThanOrEqual(0);
});

// the renderer's sampler (runtime/skin.ts) against src/rig.ts: the same matrices (equal floats; only the sign of a
// zero may differ, from the affine terms skin.ts leaves out) over every clip,
// times before, inside and past each clip (wrapped), both orders of time (the keyframe hint), and blends
test("runtime/skin.ts poses match src/rig.ts exactly: clips, wrap, blends, bind pose", async () => {
  const { prepare, sample, blendInto, matrices } = await import("../runtime/skin");
  const { blend, skinMatrices } = await import("../src/rig");
  const r = readRig(glb), s = prepare(r), J = r.joints.length, want = new Float32Array(J * 16), got = new Float32Array(J * 16);
  const rnd = (() => { let x = 7; return () => (x = (x * 1103515245 + 12345) >>> 0) / 4294967296; })();
  const same = (a: Float32Array, b: Float32Array) => a.every((v, i) => v === b[i]);   // === : 0 equals -0
  skinMatrices(r, locals(r, 0, 0), want, 0);
  expect(same(s.bind, want)).toBe(true);
  let cases = 0;
  for (let c = 0; c <= r.clips.length + 1; c++) for (let i = 0; i < 60; i++) {
    const t = i < 30 ? i * 0.11 - 0.5 : rnd() * 8 - 1, c2 = Math.floor(rnd() * (r.clips.length + 1)), t2 = rnd() * 4, w = [0, 1, rnd(), 0.5][i % 4];
    skinMatrices(r, blend(locals(r, c, t), locals(r, c2, t2), w), want, 0);
    const p = w >= 1 ? sample(s, c2, t2, s.a) : sample(s, c, t, s.a);
    if (w > 0 && w < 1) blendInto(p, sample(s, c2, t2, s.b), w);
    matrices(s, p, got, 0);
    expect(same(got, want)).toBe(true);
    cases++;
  }
  expect(cases).toBeGreaterThan(200);
});
