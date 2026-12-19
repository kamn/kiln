// Entity hierarchy: a parent link and a local transform, as plain components.
//
//   component Pos    v2                         # world position (v2 or v3)
//   component Parent Entity                     # the link
//   component Local  v2                         # offset from the parent's Pos (same type as Pos), or
//   component Local  { at:v2 angle:f32 }        #   an offset rotated by the parent's Angle, plus a turn
//   component Angle  f32                        #   (rotation form only: world heading, written for children)
//
// `follow-parents ( World -- World )` sets every child's Pos from its parent's: Pos = parent.Pos + Local, or in
// the rotation form Pos = parent.Pos + rotate(Local.at, parent.Angle) and Angle = parent.Angle + Local.angle.
// A child is a live entity with Parent, Local and Pos whose parent is live and has Pos; an entity whose parent
// is missing (-1, dead) keeps its Pos and acts as a root for its own children.
// Order: parents before children. Depth = valid links up to a root; pass d = 1, 2, ... updates the entities at
// depth d in ascending slot order, so each reads its parent's Pos already computed this call. A chain deeper
// than MAX_DEPTH, which includes every cycle, traps with K208 parent-chain (fault.parent = entity + 1).
// Despawning a parent despawns its children (src/life.ts cascade), so links never dangle after a tick.
// ponytail: the depth is recomputed by walking up for every entity on every pass, O(depth^2 * n); keep a depth
// column if deep hierarchies over many entities show up in profiles.
import { op, type Func, type Module, type Slot } from "./wasm";

export const MAX_DEPTH = 16;
type TypeDef = { slots: Slot[]; column?: number; under?: string; fields?: { name: string; type: string; at: number }[] };
type Life = { on: boolean; layout: () => { count: number; mask: number; bits: Record<string, number> } | undefined; scan: { col: (t: string, j: number) => number } };
type MathFn = (x: string, h: { take: (w: string[]) => string[]; push: (t: string) => void; emit: (c: number[]) => void; spill: (t: string) => number[] }) => boolean;

export function makeHierarchy(m: Module, types: Map<string, TypeDef>, life: Life, math: MathFn) {
  let fn = -1, faultG = -1;
  const g = op.get, s = op.set, I: Slot = "i32", F: Slot = "f32";

  // checks the components and builds the function on first use; returns an error message or the call
  const build = (): string | number[] => {
    if (fn >= 0) return op.call(fn);
    if (!life.on) return "follow-parents needs entity presence: add a device with the world handler to a layer (Cmd world)";
    const P = types.get("Pos"), Par = types.get("Parent"), L = types.get("Local"), A = types.get("Angle");
    const pt = P?.under;
    if (P?.column === undefined || (pt !== "v2" && pt !== "v3")) return "follow-parents writes the Pos component; declare component Pos v2 (or v3)";
    if (Par?.column === undefined || Par.under !== "Entity") return "follow-parents needs the link: declare component Parent Entity";
    const rot = L?.fields?.length === 2 && L.fields[0].name === "at" && L.fields[0].type === pt && L.fields[1].name === "angle" && L.fields[1].type === "f32";
    if (L?.column === undefined || !(L.under === pt || rot)) return `follow-parents needs the offset: declare component Local ${pt} (or Local { at:v2 angle:f32 } with component Angle f32, for a v2 Pos)`;
    if (rot && (pt !== "v2" || A?.column === undefined || A.under !== "f32")) return "Local { at angle } rotates by the parent's Angle: declare component Angle f32, with a v2 Pos";
    const lay = life.layout()!, col = life.scan.col, ld = (a: number) => [...op.i32(0), ...op.load(I, a)];
    const bit = (c: string) => lay.bits[c], CHILD = 1 | bit("Parent") | bit("Local") | bit("Pos"), POS = 1 | bit("Pos");
    faultG = m.globals.push(I) - 1;
    m.exports.push(["fault.parent", 3, faultG]);
    // depth(c): c a byte offset (slot * 4). Locals: 0 c, 1 n, 2 cur, 3 p
    const depth: Func = { type: m.type([I], [I]), nparams: 1, locals: [I, I, I, I], code: [
      ...op.i32(0), ...s(1), ...g(0), ...s(2), 0x02, 0x40, 0x03, 0x40,
      ...g(2), ...op.load(I, lay.mask), ...op.i32(CHILD), 0x71, ...op.i32(CHILD), 0x47, 0x0d, 1,
      ...g(2), ...op.load(I, col("Parent", 0)), ...s(3),
      ...g(3), ...ld(lay.count), 0x49, 0x45, 0x0d, 1,
      ...g(3), 0x41, 2, 0x74, ...op.load(I, lay.mask), ...op.i32(POS), 0x71, ...op.i32(POS), 0x47, 0x0d, 1,
      ...g(1), 0x41, 1, 0x6a, ...s(1),
      ...g(1), ...op.i32(MAX_DEPTH), 0x4a, 0x04, 0x40, ...g(0), 0x41, 2, 0x76, 0x41, 1, 0x6a, ...op.gset(faultG), 0x00, 0x0b,
      ...g(3), 0x41, 2, 0x74, ...s(2), 0x0c, 0, 0x0b, 0x0b, ...g(1),
    ] };
    const depthFn = m.funcs.push(depth) - 1;
    // propagate. Locals: 0 c, 1 d, 2 maxD, 3 p (byte offset), 4 cs, 5 sn, 6 angle
    const code: number[] = [];
    const trig = (x: string) => math(x, { take: () => [], push: () => {}, emit: c => code.push(...c), spill: () => [] });
    const each = (body: number[]) => [...op.i32(0), ...s(0), 0x02, 0x40, 0x03, 0x40, ...g(0), ...ld(lay.count), 0x41, 2, 0x74, 0x4f, 0x0d, 1,
      ...body, ...g(0), 0x41, 4, 0x6a, ...s(0), 0x0c, 0, 0x0b, 0x0b];
    const at = (o: number, c: string, j: number, t: Slot = F) => [...g(o), ...op.load(t, col(c, j))];
    const put = (c: string, j: number, v: number[]) => [...g(0), ...v, ...op.store(F, col(c, j))];
    let update: number[];
    if (!rot) update = types.get(pt)!.slots.flatMap((_, j) => put("Pos", j, [...at(3, "Pos", j), ...at(0, "Local", j), 0x92]));
    else {
      const ax = at(0, "Local", 0), ay = at(0, "Local", 1), la = at(0, "Local", 2), ab = bit("Angle");
      const pre = [...g(3), ...op.load(I, lay.mask), ...op.i32(ab), 0x71, 0x04, 0x7d, ...at(3, "Angle", 0), 0x05, ...op.f32(0), 0x0b, ...s(6)];
      code.length = 0; trig("fcos"); const cosC = [...code]; code.length = 0; trig("fsin"); const sinC = [...code]; code.length = 0;
      update = [...pre, ...g(6), ...cosC, ...s(4), ...g(6), ...sinC, ...s(5),
        ...put("Pos", 0, [...at(3, "Pos", 0), ...ax, ...g(4), 0x94, ...ay, ...g(5), 0x94, 0x93, 0x92]),
        ...put("Pos", 1, [...at(3, "Pos", 1), ...ax, ...g(5), 0x94, ...ay, ...g(4), 0x94, 0x92, 0x92]),
        ...g(0), ...op.load(I, lay.mask), ...op.i32(ab), 0x71, 0x04, 0x40, ...put("Angle", 0, [...g(6), ...la, 0x92]), 0x0b];
    }
    code.push(
      ...op.i32(0), ...s(2),
      ...each([...g(0), ...op.call(depthFn), ...s(1), ...g(1), ...g(2), 0x4a, 0x04, 0x40, ...g(1), ...s(2), 0x0b]),
      ...op.i32(1), ...s(1), 0x02, 0x40, 0x03, 0x40, ...g(1), ...g(2), 0x4a, 0x0d, 1,
      ...each([...g(0), ...op.call(depthFn), ...g(1), 0x46, 0x04, 0x40, ...g(0), ...op.load(I, col("Parent", 0)), 0x41, 2, 0x74, ...s(3), ...update, 0x0b]),
      ...g(1), 0x41, 1, 0x6a, ...s(1), 0x0c, 0, 0x0b, 0x0b);
    fn = m.funcs.push({ type: m.type([], []), nparams: 0, locals: [I, I, I, I, F, F, F], code }) - 1;
    return op.call(fn);
  };

  return {
    // follow-parents ( World -- World )
    word: (x: string, h: { take: (w: string[]) => string[]; push: (t: string) => void; emit: (c: number[]) => void; fail: (fix: string) => never }): boolean => {
      if (x !== "follow-parents") return false;
      h.take(["World"]);
      const r = build();
      if (typeof r === "string") h.fail(r);
      h.emit(r as number[]);
      h.push("World");
      return true;
    },
  };
}
