// Accessibility mirror for Kiln UI. The engine draws the UI on the GPU, so screen readers see nothing; this
// keeps a hidden DOM copy of the box tree with ARIA roles, labels, values and the focus, read from wasm memory
// each tick (as mcp/server.ts's kiln_ui does). Browser-safe and standalone: no compiler, no sim calls.
//
//   const a11y = createUiA11y({ root, activate: node => queueClick(node.center) });
//   after every tick:  a11y.update(memory.buffer, compiled.memory.ui)
//
// The DOM is rebuilt only when the structure hash (roles, labels, disabled) changes; bar values and the focus
// are patched in place. Activating a mirrored button calls `activate`; the host feeds that into the next
// input record (ui-point at node.center plus ui-click, or ui-accept when node.focused), never into the sim.
// root gets aria-activedescendant for the focused box, so give root tabindex="0" and your key handlers.

// the part of compile().memory.ui this reads (src/ui.ts UiLayout)
export type UiMemory = { prev: number; boxes: number; boxBytes: number; box: Record<string, number>; kinds: string[]; styles: string[]; styleAt: number; styleBytes: number; focus: number };
export type UiBox = {
  i: number; kind: string; style: string; parent: number | null; id: number; text?: string; value?: number;
  rect: [number, number, number, number]; hovered: boolean; focused: boolean; pressed: boolean; disabled: boolean; focusable: boolean;
};
// live: a number box, whose text changes without a rebuild
export type A11yNode = { key: number; role: "button" | "heading" | "progressbar" | "text"; label: string; value?: number; live?: boolean; disabled: boolean; focused: boolean; center: [number, number] };

// the box tree as laid out on the last tick
export function readUi(buf: ArrayBuffer, L: UiMemory): UiBox[] {
  const dv = new DataView(buf), u = (a: number) => dv.getUint32(a, true), f = (a: number) => dv.getFloat32(a, true), F = L.box;
  return Array.from({ length: u(L.prev) }, (_, i) => {
    const b = L.boxes + i * L.boxBytes, kind = L.kinds[u(b + F.kind)] ?? `kind${u(b + F.kind)}`, state = u(b + F.state), parent = u(b + F.parent);
    const text = kind === "number" ? String(dv.getInt32(b + F.value, true))
      : kind === "label" || kind === "button" ? new TextDecoder().decode(new Uint8Array(buf, u(b + F.text), u(b + F.length))) : undefined;
    return {
      i, kind, style: L.styles[(u(b + F.style) - L.styleAt) / L.styleBytes] ?? kind, parent: parent ? parent - 1 : null, id: u(b + F.id),
      ...(text !== undefined && { text }), ...(kind === "bar" && { value: f(b + F.value) }),
      rect: [f(b + F.x), f(b + F.y), f(b + F.w), f(b + F.h)],
      hovered: !!(state & 1), focused: !!(state & 2), pressed: !!(state & 4), disabled: !!(state & 8), focusable: !!(u(b + F.flags) & 4),
    };
  });
}

// ARIA view: buttons, progress bars, headings (label variations named heading* or title*) and text, in tree order.
// A bar is labelled by the nearest label directly above it or to its left (by rect), else by the text before it.
export function mirror(boxes: UiBox[]): A11yNode[] {
  const out: A11yNode[] = [], labels = boxes.filter(b => b.kind === "label");
  let last = "";
  const near = (b: UiBox) => {
    const [x, y, w, h] = b.rect;
    let best: string | undefined, d = Infinity;
    for (const t of labels) {
      const [tx, ty, tw, th] = t.rect;
      const gap = tx < x + w && tx + tw > x && ty + th <= y + 0.5 ? y - ty - th : ty < y + h && ty + th > y && tx + tw <= x + 0.5 ? x - tx - tw : Infinity;
      if (gap < d) { d = gap; best = t.text; }
    }
    return best ?? last;
  };
  for (const b of boxes) {
    const center: [number, number] = [b.rect[0] + b.rect[2] / 2, b.rect[1] + b.rect[3] / 2];
    const base = { key: b.id, disabled: b.disabled, focused: b.focused, center };
    if (b.kind === "button") out.push({ ...base, role: "button", label: b.text! });
    else if (b.kind === "bar") out.push({ ...base, role: "progressbar", label: near(b), value: Math.round(b.value! * 100) });
    else if (b.text !== undefined) out.push({ ...base, role: /^(heading|title)/.test(b.style) ? "heading" : "text", label: b.text, ...(b.kind === "number" && { live: true }) });
    if (b.text !== undefined) last = b.text;
  }
  return out;
}

// what forces a rebuild: keys, roles, labels, disabled. Bar values, numbers and focus are patched without one.
export function structureHash(nodes: A11yNode[]): number {
  let h = 0x811c9dc5;
  const s = JSON.stringify(nodes.map(n => [n.key, n.role, n.live ? "" : n.label, n.disabled]));
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}

const HIDDEN = "position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0";

export function createUiA11y(o: { root: HTMLElement; activate: (node: A11yNode) => void }) {
  const list = document.createElement("div");
  list.className = "kiln-a11y";
  list.style.cssText = HIDDEN;
  o.root.append(list);
  let hash = -1, els = new Map<number, HTMLElement>(), nodes: A11yNode[] = [];
  return {
    // returns true when the DOM was rebuilt
    update(buf: ArrayBuffer, layout: UiMemory): boolean {
      nodes = mirror(readUi(buf, layout));
      const h = structureHash(nodes), rebuilt = h !== hash;
      if (rebuilt) {
        hash = h; els = new Map();
        list.replaceChildren(...nodes.map(n => {
          const el = document.createElement(n.role === "button" ? "button" : n.role === "heading" ? "h2" : "div");
          el.id = `kiln-ui-${n.key}`;
          if (n.role === "button") {
            el.tabIndex = -1;
            (el as HTMLButtonElement).disabled = n.disabled;
            el.addEventListener("click", () => { const now = nodes.find(x => x.key === n.key); if (now && !now.disabled) o.activate(now); });
          }
          if (n.role === "progressbar") { el.setAttribute("role", "progressbar"); el.setAttribute("aria-valuemin", "0"); el.setAttribute("aria-valuemax", "100"); el.setAttribute("aria-label", n.label); }
          else el.textContent = n.label;
          els.set(n.key, el);
          return el;
        }));
      }
      let focused = "";
      for (const n of nodes) {
        const el = els.get(n.key)!;
        if (n.value !== undefined && el.getAttribute("aria-valuenow") !== String(n.value)) el.setAttribute("aria-valuenow", String(n.value));
        if (n.live && el.textContent !== n.label) el.textContent = n.label;
        if (n.focused) focused = el.id;
      }
      if ((o.root.getAttribute("aria-activedescendant") ?? "") !== focused) {
        if (focused) o.root.setAttribute("aria-activedescendant", focused); else o.root.removeAttribute("aria-activedescendant");
      }
      return rebuilt;
    },
    get nodes() { return nodes; },
    destroy() { list.remove(); o.root.removeAttribute("aria-activedescendant"); },
  };
}

// On-screen buttons for a game that draws its own (runtime/canvas2d.ts returns its Canvas.button records): one
// real <button> per record, laid over the canvas in % of its backing size, with aria-label, focus and click.
// hot: the highlighted button's id (pointer hover, keyboard or controller focus); down: the one being pressed.
// quick(key): fire on pointerdown instead of click. deck: controller focus follows a renumbered button and the
// first button takes focus when nothing is highlighted outside play.
export type Button = { id: number; key: string; name: string; x: number; y: number; w: number; h: number; value: number };
export type ButtonMirror = ReturnType<typeof createButtonMirror>;

export function createButtonMirror(o: { root: HTMLElement; canvas: HTMLCanvasElement; deck?: boolean; quick(key: string): boolean; action(key: string, value?: number): void }) {
  const nodes = new Map<string, HTMLButtonElement>();
  const m = {
    buttons: [] as Button[], hot: -1, down: -1, keyboard: false,
    focus(i: number) {
      const b = m.buttons[i]; m.keyboard = true; m.hot = b.id;
      nodes.get(b.key)?.focus({ preventScroll: true });
    },
    click(key: string) { nodes.get(key)?.click(); },
    sync(buttons: Button[], live: boolean) {
      m.buttons = buttons;
      for (const [key, node] of nodes) if (!buttons.some(b => b.key === key)) {
        nodes.delete(key); node.remove();
      }
      const { width, height } = o.canvas;
      for (const b of buttons) {
        const node = nodes.get(b.key) ?? add(b.key);
        nodes.set(b.key, node);
        if (node.dataset.index !== String(b.id)) {
          if (o.deck && m.hot === Number(node.dataset.index)) m.hot = b.id;
          node.dataset.index = String(b.id);
        }
        const css = "left:" + 100 * b.x / width + "%;top:" + 100 * b.y / height +
          "%;width:" + 100 * b.w / width + "%;height:" + 100 * b.h / height + "%";
        if (node.dataset.box !== css) { node.style.cssText = css; node.dataset.box = css; }
        if (node.getAttribute("aria-label") !== b.name) { node.setAttribute("aria-label", b.name); node.textContent = b.name; }
      }
      if (o.deck && !live && buttons.length && !buttons.some(b => b.id === m.hot)) m.focus(0);
    },
    clear() { m.buttons = []; m.hot = m.down = -1; m.keyboard = false; },
  };
  function add(key: string) {
    const node = document.createElement("button");
    node.type = "button"; node.dataset.action = key;
    const id = () => Number(node.dataset.index);
    node.onpointerenter = () => {
      if (document.documentElement.classList.contains("controller")) return;
      m.hot = id(); m.keyboard = false;
    };
    node.onpointerleave = () => { if (!m.keyboard && m.hot === id()) m.hot = -1; };
    node.onfocus = () => { if (m.keyboard) m.hot = id(); };
    node.onblur = () => { if (m.hot === id()) m.hot = -1; };
    const quick = o.quick(key);
    node.onpointerdown = e => {
      m.down = id();
      node.setPointerCapture(e.pointerId);
      if (quick) { e.preventDefault(); o.action(key); }
    };
    node.onpointerup = node.onpointercancel = node.onlostpointercapture = () => {
      if (m.down === id()) m.down = -1;
    };
    node.onclick = e => { if (!quick || e.detail === 0) o.action(key, m.buttons.find(b => b.key === key)?.value); };
    o.root.append(node);
    return node;
  }
  return m;
}
