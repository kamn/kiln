// Entity column access, the escape hatch that pairs / spawn / where mostly replace:
//   T@ ( e:Entity -- T ) +World !NoEntity      read component T of entity e
//   T! ( v:T e:Entity -- ) +World !NoEntity    write component T of entity e
// T must be a component. It is kept honest:
//   - the index is an Entity (an i32 must be converted on purpose: 3 Entity);
//   - the word that uses it must declare +World (K102 otherwise), so the signature says it reaches
//     other entities; World is a built-in device that needs no layer entry;
//   - every access is checked at runtime: e must be below the slot count (n without a world handler) and,
//     with a world handler, alive and holding T. Otherwise it raises the built-in error NoEntity (catch it or declare
//     !NoEntity) instead of reading a neighbouring column;
//   - each use is reported as a K111 escape-hatch warning (compile().warnings, kiln check) so the
//     remaining uses can be counted.
import { op, type Slot } from "./wasm";

type Hook = {
  types: Map<string, { slots: Slot[]; column?: number }>;
  take: (wants: string[]) => string[];
  push: (t: string) => void;
  emit: (code: number[]) => void;
  spill: (t: string) => number[]; // pops one value of type t into fresh locals
  local: (s: Slot) => number;
  max: number;
  valid: (id: number, comp: string) => number[]; // i32 bool: entity in local id exists (and has comp)
  need: () => void;                // records +World
  raise: (extraDepth: number, id: number) => number[]; // records !NoEntity; code that raises it from inside one block (id: the local holding the entity)
  warn: () => void;                // K111
};

export function entityAccess(x: string, h: Hook): boolean {
  const name = x.slice(0, -1), d = h.types.get(name);
  if (!(x.endsWith("@") || x.endsWith("!")) || d?.column === undefined) return false;
  const addr = (j: number) => (d.column! + j) * h.max * 4;
  const at = h.local("i32");
  h.need();
  h.warn();
  const check = [...h.valid(at, name), 0x45, 0x04, 0x40, ...h.raise(1, at), 0x0b];
  if (x.endsWith("@")) {
    h.take(["Entity"]);
    h.emit([...op.set(at), ...check, ...d.slots.flatMap((s, j) => [...op.get(at), ...op.i32(2), 0x74, ...op.load(s, addr(j))])]);
    h.push(name);
  } else {
    h.take([name, "Entity"]);
    h.emit(op.set(at));
    const v = h.spill(name);
    h.emit([...check, ...d.slots.flatMap((s, j) => [...op.get(at), ...op.i32(2), 0x74, ...op.get(v[j]), ...op.store(s, addr(j))])]);
  }
  return true;
}
