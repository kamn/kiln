// Browser input → one record per tick, keyed by the program's action names (runtime/session.ts writes it).
//
//   const input = makeInput({ brake: ["Space", "pad:0", "touch:brake"], wind: { neg: ["KeyA"], pos: ["KeyD"], axis: 0 } },
//                           { edges: ["burst"], point: "ui-point", click: "ui-click" });
//
// Codes are KeyboardEvent.code values, "pad:<button>" for the first gamepad, and any other string a binder
// presses (the on-screen buttons' data-hold, "stick:thrust"). Latching rules:
//   - an edge action (pressed) latches on the press, so a tap between two ticks still reaches one tick;
//     take() hands it over once and clearEdges() drops it after the frame's first tick
//   - held buttons and axes are sampled when take() runs, once per frame
//   - an axis is keys (pos - neg) if any is down, else the gamepad stick (dead zone 0.15), else a touch axis
//   - releaseAll() on blur / tab hidden: nothing stays stuck down
// The pointer: point() in canvas CSS px (the UI's coordinates), click() latched with the point it was made at.
// Values (i32/u32/f32 actions): set(name, v) from page code; they need no binding and stay until set again.
// axis() and set() throw for a name they can't deliver, so a typo or a missing binding is loud, not a silent 0.
export type Bind = Record<string, string[] | { neg: string[]; pos: string[]; axis?: number }>;
export type InputOpts = { edges?: string[]; point?: string; click?: string; values?: string[] };
export type Input = ReturnType<typeof makeInput>;

const DEAD = 0.15;

export function makeInput(bind: Bind, o: InputOpts = {}) {
  const edges = new Set(o.edges ?? []), down = new Set<string>(), latched = new Set<string>(), touchAxes: Record<string, number> = {};
  const codes = (b: Bind[string]) => Array.isArray(b) ? b : [...b.neg, ...b.pos];
  const bound = new Set(Object.values(bind).flatMap(codes));
  const edgeOf = (code: string) => [...edges].filter(e => bind[e] && codes(bind[e]).includes(code));
  const values = new Map((o.values ?? []).map(n => [n, 0]));
  let padPrev = new Set<string>(), point: [number, number] = [-1, -1], clickAt = point, click = false;
  return {
    bound,                                                      // every bound code: preventDefault these keys
    has: (code: string) => down.has(code),
    press(code: string) { if (!down.has(code)) { down.add(code); for (const e of edgeOf(code)) latched.add(e); } },
    release(code: string) { down.delete(code); },
    releaseAll() { down.clear(); for (const k in touchAxes) touchAxes[k] = 0; },
    axis(name: string, v: number) {                             // an analog touch control (the stick), -1..1
      const b = bind[name];
      if (!b || Array.isArray(b)) throw new Error(values.has(name) ? `${name} is a value action: use input.set("${name}", v)`
        : `input.axis: no axis named ${name}; bound axes: ${Object.keys(bind).filter(k => !Array.isArray(bind[k])).join(", ") || "(none)"}`);
      touchAxes[name] = v;
    },
    set(name: string, v: number) {                              // an i32/u32/f32 action: page data, kept until set again
      if (!values.has(name)) throw new Error(`input.set: no value action named ${name}; declare it in the program's input as ${name}:i32, ${name}:u32 or ${name}:f32`
        + (values.size ? ` (values: ${[...values.keys()].join(", ")})` : ""));
      values.set(name, v);
    },
    pointer(x: number, y: number) { point = [x, y]; },
    click() { click = true; clickAt = point; },
    // one record's values; call once per frame, write it on every tick that frame (clearEdges after the first)
    // A host that already sampled the sticks can supply the same controller
    // snapshot for buttons, including null on disconnect.
    take(gp: Pick<Gamepad, "buttons" | "axes"> | null = typeof navigator !== "undefined" && navigator.getGamepads
      ? [...navigator.getGamepads()].find(Boolean) ?? null : null) {
      const padDown = new Set<string>(); let axes = [0, 0, 0, 0];
      if (gp) {
        gp.buttons.forEach((b, i) => { if (b.pressed) padDown.add("pad:" + i); });
        axes = axes.map((_, i) => Math.abs(gp.axes[i] || 0) < DEAD ? 0 : gp.axes[i]);
      }
      for (const c of padDown) if (!padPrev.has(c)) for (const e of edgeOf(c)) latched.add(e);
      padPrev = padDown;
      const any = (list: string[]) => list.some(c => down.has(c) || padDown.has(c));
      const out: Record<string, unknown> = {};
      for (const [name, b] of Object.entries(bind))
        out[name] = edges.has(name) ? latched.has(name)
          : Array.isArray(b) ? any(b)
          : ((any(b.pos) ? 1 : 0) - (any(b.neg) ? 1 : 0)) || (b.axis === undefined ? 0 : axes[b.axis]) || touchAxes[name] || 0;
      for (const [name, v] of values) out[name] = v;
      if (o.click) out[o.click] = click;
      if (o.point) out[o.point] = click ? clickAt : point;
      latched.clear(); click = false;
      return out;
    },
    clearEdges(rec: Record<string, unknown>) { for (const e of edges) rec[e] = false; if (o.click) rec[o.click] = false; },
  };
}

// ---------------------------------------------------------------- DOM binders

// keys on a focusable element (the stage); blur and window blur release everything
export function bindKeys(target: HTMLElement, input: Input) {
  target.addEventListener("pointerdown", () => target.focus());
  target.addEventListener("keydown", e => { if (input.bound.has(e.code)) { e.preventDefault(); input.press(e.code); } });
  target.addEventListener("keyup", e => { if (input.bound.has(e.code)) { e.preventDefault(); input.release(e.code); } });
  target.addEventListener("blur", () => input.releaseAll());
  addEventListener("blur", () => input.releaseAll());
}

// on-screen hold buttons: <button data-hold="touch:left">; each finger is its own pointer
export function bindHold(root: ParentNode, input: Input) {
  root.querySelectorAll<HTMLElement>("[data-hold]").forEach(b => {
    const code = b.dataset.hold!;
    b.addEventListener("pointerdown", e => { e.preventDefault(); b.setPointerCapture(e.pointerId); input.press(code); b.classList.add("on"); });
    const up = () => { input.release(code); b.classList.remove("on"); };
    for (const t of ["pointerup", "pointercancel", "lostpointercapture"]) b.addEventListener(t, up);
  });
}

// pointer → the UI's point and click, in canvas CSS px; wasm hit-tests its boxes against them
export function bindPointer(stage: HTMLElement, canvas: () => HTMLElement, input: Input) {
  const at = (e: PointerEvent) => { const r = canvas().getBoundingClientRect(); input.pointer(e.clientX - r.left, e.clientY - r.top); };
  stage.addEventListener("pointermove", at);
  stage.addEventListener("pointerleave", () => input.pointer(-1, -1));
  stage.addEventListener("pointerdown", e => { if (e.button === 0) { at(e); input.click(); } });
}

// the mobile virtual stick: its origin is wherever the thumb lands; x drives `axis` (analog, dead zone 0.15),
// pushed up past 0.45 presses `up`. el holds a .base and a .knob; R is the full deflection in px.
export function bindStick(el: HTMLElement, input: Input, o: { axis: string; up?: string; R?: number }) {
  const base = el.querySelector<HTMLElement>(".base")!, knob = el.querySelector<HTMLElement>(".knob")!, R = o.R ?? 56;
  let id: number | null = null, ox = 0, oy = 0;
  const move = (e: PointerEvent) => {
    let dx = (e.clientX - ox) / R, dy = (e.clientY - oy) / R;
    const m = Math.hypot(dx, dy); if (m > 1) { dx /= m; dy /= m; }
    input.axis(o.axis, Math.abs(dx) < DEAD ? 0 : dx);
    if (o.up) { if (dy < -0.45) input.press(o.up); else input.release(o.up); }
    knob.style.transform = `translate(calc(-50% + ${dx * R}px), calc(-50% + ${dy * R}px))`;
  };
  const end = (e: PointerEvent) => {
    if (e.pointerId !== id) return;
    id = null; input.axis(o.axis, 0); if (o.up) input.release(o.up);
    el.classList.remove("held"); base.style.left = base.style.top = ""; knob.style.transform = "";
  };
  el.addEventListener("pointerdown", e => {
    if (id !== null) return;
    e.preventDefault(); id = e.pointerId;
    try { el.setPointerCapture(e.pointerId); } catch {}
    const r = el.getBoundingClientRect(); ox = e.clientX; oy = e.clientY;
    el.classList.add("held"); base.style.left = (ox - r.left) + "px"; base.style.top = (oy - r.top) + "px";
    move(e);
  });
  el.addEventListener("pointermove", e => { if (e.pointerId === id) move(e); });
  for (const t of ["pointerup", "pointercancel", "lostpointercapture"]) el.addEventListener(t, end as EventListener);
}
