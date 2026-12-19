// The accessibility mirror's pure part: reading boxes, ARIA roles and labels, and when the DOM must be rebuilt.
import { test, expect } from "bun:test";
import { compile } from "../src/compile";
import { mirror, readUi, structureHash, type UiBox } from "../runtime/ui-a11y";

const box = (o: Partial<UiBox>): UiBox => ({ i: 0, kind: "label", style: "label", parent: null, id: 1, rect: [0, 0, 10, 10],
  hovered: false, focused: false, pressed: false, disabled: false, focusable: false, ...o });

test("roles: button, heading (label variations named heading*/title*), progressbar labelled by the text before it", () => {
  const nodes = mirror([
    box({ id: 1, kind: "panel", style: "panel" }),
    box({ id: 2, style: "heading", text: "Settings" }),
    box({ id: 3, text: "Volume" }),
    box({ id: 4, kind: "bar", style: "bar", value: 0.426 }),
    box({ id: 5, kind: "button", style: "button", text: "Back", focused: true, rect: [10, 20, 100, 30] }),
    box({ id: 6, kind: "button", style: "button", text: "Off", disabled: true }),
  ]);
  expect(nodes.map(n => [n.role, n.label, n.value])).toEqual([
    ["heading", "Settings", undefined], ["text", "Volume", undefined], ["progressbar", "Volume", 43], ["button", "Back", undefined], ["button", "Off", undefined]]);
  expect(nodes[3]).toMatchObject({ focused: true, center: [60, 35] });
  expect(nodes[4].disabled).toBe(true);
});

test("the structure hash ignores values and focus, and changes with text, roles, disabled and the tree", () => {
  const a = [box({ id: 2, text: "Volume" }), box({ id: 4, kind: "bar", value: 0.2 }), box({ id: 5, kind: "button", text: "Back" })];
  const h = structureHash(mirror(a));
  expect(structureHash(mirror([a[0], { ...a[1], value: 0.9 }, { ...a[2], focused: true, hovered: true }]))).toBe(h);
  expect(structureHash(mirror([a[0], a[1], { ...a[2], text: "Done" }]))).not.toBe(h);
  expect(structureHash(mirror([a[0], a[1], { ...a[2], disabled: true }]))).not.toBe(h);
  expect(structureHash(mirror([a[0], a[1], { ...a[2], id: 9 }]))).not.toBe(h);
  expect(structureHash(mirror(a.slice(0, 2)))).not.toBe(h);
  const n = [box({ id: 7, kind: "number", text: "41" })];
  expect(structureHash(mirror([box({ id: 7, kind: "number", text: "42" })]))).toBe(structureHash(mirror(n))); // numbers are patched in place
});

test("a bar in a column grid is labelled by the label above it, not the last text", () => {
  const cell = (id: number, kind: string, col: number, row: number, text?: string, value?: number) =>
    box({ id, kind, style: kind, text, value, rect: [col * 110, row * 30, 100, 20] });
  const nodes = mirror([cell(1, "label", 0, 0, "Size"), cell(2, "label", 1, 0, "Speed"), cell(3, "bar", 0, 1, undefined, 0.4), cell(4, "bar", 1, 1, undefined, 0.3)]);
  expect(nodes.filter(n => n.role === "progressbar").map(n => n.label)).toEqual(["Size", "Speed"]);
});

test("readUi reads a real module's tree with the compiler's layout", async () => {
  const c = compile(`font body "fonts/InstrumentSans.ttf" 16
theme T  title is label ;
input Pad { ui-accept:pressed }
ui view ( -- ) +Ui  [ "Menu" title  0.5 bar  "Go" button drop ] panel  center 0.0 place ;
: tick ( World -- World ) +Ui  view ;
export tick`, { dir: new URL("..", import.meta.url).pathname });
  expect(c.errors).toEqual([]);
  const { instance } = await WebAssembly.instantiate(c.bytes!);
  const ex = instance.exports as any, ui = c.memory!.ui!;
  new Float32Array(ex.memory.buffer).set([640, 480], ui.viewport / 4);
  ex.tick(0);
  const boxes = readUi(ex.memory.buffer, ui);
  expect(boxes.map(b => [b.kind, b.style, b.text ?? b.value ?? null, b.parent])).toEqual([
    ["panel", "panel", null, null], ["label", "title", "Menu", 0], ["bar", "bar", 0.5, 0], ["button", "button", "Go", 0]]);
  expect(boxes[3].focusable).toBe(true);
  expect(mirror(boxes).map(n => n.role)).toEqual(["heading", "progressbar", "button"]);
});
