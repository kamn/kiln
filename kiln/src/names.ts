// A dotted name can contain a module alias, a device and a field path.
// Prefer the longest declared owner. Ordinary local.field still splits at
// the first dot when the name doesn't belong to a device or error.
export function memberDot(name: string, owns: (prefix: string) => boolean) {
  const first = name.indexOf(".");
  if (first <= 0) return first;
  for (let i = name.lastIndexOf("."); i > first; i = name.lastIndexOf(".", i - 1))
    if (owns(name.slice(0, i))) return i;
  return first;
}
