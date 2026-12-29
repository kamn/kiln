// DOM and standard gamepad samples for a program using std.browser. The
// program decides which events to consume, how to latch and map buttons,
// whether to capture a pointer, and when to reset on a focus change.
import type { Bindings } from "./bind";

type Facts = Record<string, string | number | boolean>;
type Match = { event: Event; element?: Element };

export class BrowserInput {
  private remove: (() => void)[] = [];
  private current?: Match;
  private pad?: string;
  private connected = false;
  constructor(private binding: Pick<Bindings, "invoke">, private submit: () => void,
              private state: () => Facts = () => ({})) {}

  readonly ports = {
    "Browser.listen": (type: string, selector: string, word: string) => {
      const root = selector === "@document" ? document : window;
      const delegated = selector !== "@window" && selector !== "@document";
      const handler = (event: Event) => {
        const target = event.target instanceof Element ? event.target : undefined;
        const element = delegated ? target?.closest<HTMLElement>(selector) : undefined;
        if (delegated && !element) return;
        const e = event as PointerEvent & KeyboardEvent & WheelEvent;
        let box: Pick<DOMRect, "left" | "top" | "width" | "height"> | undefined;
        const bounds = () => box ??= element?.getBoundingClientRect() ??
          { left: 0, top: 0, width: innerWidth, height: innerHeight };
        const facts = {
          ...this.state(), ...element?.dataset,
          hidden: document.hidden, type, code: e.code ?? "", key: e.key ?? "", repeat: !!e.repeat,
          ctrl: !!e.ctrlKey, alt: !!e.altKey, meta: !!e.metaKey, shift: !!e.shiftKey,
          isButton: target instanceof HTMLButtonElement, isField: target instanceof HTMLInputElement,
          value: element instanceof HTMLInputElement ? element.value : "",
          number: element instanceof HTMLInputElement ? element.valueAsNumber : 0,
          pointer: e.pointerId ?? 0, touch: e.pointerType === "touch", button: e.button ?? 0,
          x: e.clientX ?? 0, y: e.clientY ?? 0, dx: e.movementX ?? 0, dy: e.movementY ?? 0,
          delta: e.deltaY ?? 0, detail: e.detail ?? 0,
          get left() { return bounds().left; }, get top() { return bounds().top; },
          get captured() { return !!element?.hasPointerCapture(e.pointerId); },
          get u() { return (e.clientX - bounds().left) / Math.max(1, bounds().width); },
          get v() { return (e.clientY - bounds().top) / Math.max(1, bounds().height); },
          get index() { return element ? Array.prototype.indexOf.call(document.querySelectorAll(selector), element) : -1; },
        };
        const prev = this.current;
        this.current = { event, element: element ?? target };
        try { this.binding.invoke(word, facts); this.submit(); }
        finally { this.current = prev; }
      };
      // Cancellation can be delivered without bubbling. Handle ordinary
      // presses after the native target has received the event.
      const capture = delegated && ["pointercancel", "lostpointercapture", "focus", "blur", "webglcontextlost", "webglcontextrestored"].includes(type);
      root.addEventListener(type, handler, { passive: false, capture });
      this.remove.push(() => root.removeEventListener(type, handler, capture));
    },
    "Browser.gamepad": (word: string) => { this.pad = word; },
    "Browser.prevent": () => this.current?.event.preventDefault(),
    "Browser.capture": () => {
      const active = this.current;
      if (active?.event instanceof PointerEvent) active.element?.setPointerCapture(active.event.pointerId);
    },
    "Browser.blur": () => {
      const el = this.current?.element;
      if (el instanceof HTMLElement) el.blur();
    },
    "Browser.unfocus": () => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    },
    "Browser.fullscreen": () => {
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      else document.documentElement.requestFullscreen?.().catch(() => {});
    },
  };

  poll() {
    if (!this.pad || !navigator.getGamepads) return;
    const pad = Array.from(navigator.getGamepads()).find(p => p?.connected && p.mapping === "standard");
    if (!pad && !this.connected) return;
    this.connected = !!pad;
    let buttons = 0;
    if (pad) for (let i = 0; i < Math.min(pad.buttons.length, 32); i++)
      if (pad.buttons[i].pressed) buttons |= 1 << i;
    const axes = pad?.axes;
    this.binding.invoke(this.pad, { ...this.state(), connected: this.connected, buttons: buttons >>> 0,
      lx: axes?.[0] ?? 0, ly: axes?.[1] ?? 0, rx: axes?.[2] ?? 0, ry: axes?.[3] ?? 0 });
    this.submit();
  }

  dispose() {
    for (const fn of this.remove.splice(0)) fn();
    this.pad = undefined;
    this.connected = false;
  }
}
