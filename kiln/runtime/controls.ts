// Browser hardware for a game that routes its own input in Kiln: keys, mouse, two touch thumbs, gamepads
// (several Steam slots merged, runtime/gamepads.ts) and the Steam Deck's keyboard/mouse layouts, plus the
// on-screen button mirror (ui-a11y.ts createButtonMirror). The program supplies the bindings, focus changes
// and the meaning of raw buttons and axes through four exports, whose draw lists answer on Keymap ports:
//   bindings  args Focus.deck                         → Keymap.bind(code name id) Keymap.play(code name) Keymap.trigger-only(on)
//   pointer   args Focus.touch Focus.x                → Keymap.hide-pointer Keymap.left-stick Keymap.right-stick
//   navigate  args Focus.live index count key         → Keymap.focus(i) Keymap.confirm(i) Keymap.activate(key) Keymap.click(key)
//   steer     args Focus.… stick-x stick-y tilt       → Keymap.tilt(step) Keymap.focus(i)
// record() is a tick's input record under the standard action names (a page sends the ones its program
// declares) and facts() the host facts (src/platform.ts) these controls know. runtime/platform.ts drives both.
// <html data-deck> selects the Deck quirks; <html data-mobile> or ?mobile forces touch.
import { makeInput, type Input } from "./input";
import { DeckPads, type Sample } from "./gamepads";
import { createButtonMirror, type Button, type ButtonMirror } from "./ui-a11y";
import type { Session } from "./session";

export const deck = typeof document !== "undefined" && document.documentElement.hasAttribute("data-deck"); // importable without a DOM (Bun)
const fromTouch = (e: MouseEvent) => (e as MouseEvent & { sourceCapabilities?: { firesTouchEvents: boolean } }).sourceCapabilities?.firesTouchEvents;
type Point = { x: number; y: number };
export type Stick = Point & { id: number; u: number; v: number };
type On = Record<string, (...args: any[]) => void>;
// runtime/platform.ts: the session, whether play is live, and an export's draw list
export type ControlsHost = { s: Session; live: boolean; submit(fn: string, on: On): unknown };

export class Controls {
  input!: Input;
  readonly ui: ButtonMirror;
  readonly keys = new Map<string, number>();
  readonly edges = new Set<string>();
  private continuous = new Set<string>();
  left: Stick | null = null;
  right: Stick | null = null;
  pointer: Point | null = null;
  tap = -1;
  private mouse: { id: number; code: string } | null = null;
  private pads = new DeckPads();
  triggerOnly = false;
  held = 0;
  lastButton = -1;
  sample: Sample | null = null;
  device = 0;                                       // 1 gamepad, -1 Deck keys or mouse, 0 neither
  motion = { x: 0, y: 0 };
  private tilt = 0;
  readonly mobile = document.documentElement.hasAttribute("data-mobile") ||
    new URLSearchParams(location.search).has("mobile");
  private readonly portrait = matchMedia("(orientation: portrait)");
  touch = this.mobile || (!deck && matchMedia("(pointer: coarse)").matches);
  aiming = false;

  private useTouch(enabled: boolean) {
    this.touch = (!deck && enabled) || this.mobile;
    document.documentElement.classList.toggle("touch-mode", this.touch);
  }

  // reload the program's bindings (a saved controller layout is the program's own state)
  rebind() {
    const { game } = this, actions = new Map<string, string>();
    game.s.args["Focus.deck"] = +deck;
    game.submit("bindings", {
      "Keymap.bind": (code: string, name: string, id: number) => { this.keys.set(code, id); actions.set(code, name); },
      "Keymap.play": (code: string, name: string) => { actions.set(code, name); },
      "Keymap.trigger-only": (enabled: boolean) => { this.triggerOnly = enabled; },
    });
    const slots: Record<string, string[]> = {};
    this.edges.clear(); this.continuous.clear();
    for (const [code, name] of actions) if (name) {
      (slots[name] ??= []).push(code);
      const kind = game.s.action(name).kind;
      if (kind === "pressed") this.edges.add(name);
      if (kind === "held") this.continuous.add(code);
    }
    this.input = makeInput(slots, { edges: [...this.edges] });
    if (deck) this.input.take(this.sample);
  }

  constructor(
    readonly canvas: HTMLCanvasElement, root: HTMLElement, readonly game: ControlsHost,
    private action: (key: string, value?: number) => void, unlock: () => void,
  ) {
    this.ui = createButtonMirror({ root, canvas, deck, quick: key => this.edges.has(key), action });
    this.useTouch(this.touch);
    if (deck) {
      document.documentElement.classList.add("controller");
      window.addEventListener("pointermove", e => {
        if (e.pointerType === "mouse" && !this.game.live && (e.movementX || e.movementY))
          document.documentElement.classList.remove("controller");
      });
      // Steam's keyboard/mouse layout can send both mouse buttons together.
      // Pointerdown alone only reports the first button in such a chord.
      canvas.addEventListener("mousedown", e => {
        if (!game.live || !this.input.bound.has("Mouse" + e.button)) return;
        e.preventDefault();
        if (fromTouch(e)) return;
        if (!document.pointerLockElement) canvas.requestPointerLock?.()?.catch(() => {});
        this.device = -1;
        this.lastButton = this.keys.get("Mouse" + e.button) ?? -1;
        if (e.button === 0) this.tap = 0;
        this.input.press("Mouse" + e.button);
      });
      window.addEventListener("mouseup", e => this.input.release("Mouse" + e.button));
      window.addEventListener("mousemove", e => {
        if (!game.live || fromTouch(e)) return;
        this.motion.x += e.movementX; this.motion.y += e.movementY;
      });
    }
    this.rebind();

    const point = (e: PointerEvent) => {
      const b = canvas.getBoundingClientRect();
      const x = (e.clientX - b.left) / (b.width || 1), y = (e.clientY - b.top) / (b.height || 1);
      // Undo a page's portrait-lock fallback (the game rotated 90°) before routing either thumb.
      return this.touch && this.portrait.matches ? { x: y, y: 1 - x } : { x, y };
    };
    const mouse = (e: PointerEvent) => {
      if (this.touch) this.useTouch(false);
      this.aiming = true; this.pointer = point(e);
    };
    window.addEventListener("pointerdown", e => {
      unlock(); this.useTouch(e.pointerType === "touch");
    }, { capture: true });
    canvas.onpointermove = e => {
      if (!this.game.live || deck) return;
      if (e.pointerType !== "touch" && !this.mobile) { mouse(e); return; }
      for (const s of [this.left, this.right]) if (s?.id === e.pointerId) {
        const { x, y } = point(e); s.u = x; s.v = y;
      }
    };
    canvas.onpointerleave = () => { if (!this.mouse) this.pointer = null; };
    canvas.oncontextmenu = e => e.preventDefault();
    canvas.onpointerdown = e => {
      if (deck) return;
      const code = "Mouse" + e.button;
      if (!this.game.live || (!this.touch && !this.input.bound.has(code))) return;
      e.preventDefault(); canvas.setPointerCapture(e.pointerId);
      if (this.touch) {
        const { x, y } = point(e);
        this.routePointer({ x, y, id: e.pointerId, u: x, v: y });
      } else {
        mouse(e);
        this.tap = e.pointerId;
        this.mouse = { id: e.pointerId, code };
        this.input.press(code);
      }
    };
    const release = (e: PointerEvent) => {
      if (this.mouse?.id === e.pointerId) { this.input.release(this.mouse.code); this.mouse = null; }
      if (this.left?.id === e.pointerId) this.left = null;
      if (this.right?.id === e.pointerId) this.right = null;
      if (e.type === "pointercancel" && e.pointerId === this.tap) this.tap = -1;
    };
    canvas.onpointerup = canvas.onpointercancel = canvas.onlostpointercapture = release;
    // Steam's desktop layout emits keyboard events. A virtual arrow can
    // have an empty or keypad scan code but a valid logical key.
    const codeFor = (e: KeyboardEvent) => {
      if (!deck || this.keys.has(e.code)) return e.code;
      if (e.key === " ") return "Space";
      if (this.keys.has(e.key)) return e.key;
      return !e.code && /^[a-z]$/i.test(e.key) ? "Key" + e.key.toUpperCase() : e.code;
    };
    window.addEventListener("keydown", e => {
      const code = codeFor(e);
      // R1 can send Alt in the desktop layout. Let arrows reach the
      // game while preserving system shortcuts like Alt+Tab and Alt+F4.
      if (e.metaKey || (e.altKey && !(deck && code.startsWith("Arrow"))) || (!deck && e.ctrlKey)) return;
      unlock();
      if (code === "Tab") { this.ui.keyboard = true; return; }
      if (this.keys.has(code) || this.input.bound.has(code)) {
        e.preventDefault();
        if (deck && !e.repeat) { this.device = -1; this.lastButton = this.keys.get(code) ?? -1; }
      }
      // Opening a Steam overlay clears input. After resuming, a held
      // direction may arrive only as repeats. Never repeat a menu or dash.
      if (!e.repeat || (deck && this.game.live && this.continuous.has(code))) this.press(code);
    });
    window.addEventListener("keyup", e => this.input.release(codeFor(e)));
    window.addEventListener("contextmenu", e => { if (deck) e.preventDefault(); else this.clear(); });
  }

  // A new contact asks for a stick. At frame time Kiln reads the most recent
  // sample to decide whether the mouse is still controlling the reticle.
  private routePointer(stick?: Stick) {
    const { args } = this.game.s;
    args["Focus.touch"] = +!!stick;
    args["Focus.x"] = stick?.x ?? 0;
    this.game.submit("pointer", {
      "Keymap.hide-pointer": () => { this.aiming = false; },
      "Keymap.left-stick": () => { if (stick) this.left ??= stick; },
      "Keymap.right-stick": () => { if (stick && !this.right) { this.right = stick; this.tap = stick.id; } },
    });
  }
  private menuState() {
    const { buttons, hot } = this.ui;
    Object.assign(this.game.s.args, { "Focus.live": +this.game.live,
      "Focus.index": buttons.findIndex(b => b.id === hot), "Focus.count": buttons.length });
  }
  private press(code: string, gamepad = false) {
    if (this.game.live && this.input.bound.has(code)) {
      if (!gamepad) this.input.press(code);
      else if (deck) {
        // The same button might still be down on the previous port. Latch
        // this port's fresh edge too. Held actions use the sampled state.
        this.input.press(code); this.input.release(code);
      }
      return;
    }
    const key = this.keys.get(code);
    if (key === undefined) return;
    this.menuState();
    this.game.s.args["Focus.key"] = key;
    const { ui } = this;
    this.game.submit("navigate", {
      "Keymap.focus": ui.focus,
      "Keymap.confirm": (i: number) => this.action(ui.buttons[i].key, ui.buttons[i].value),
      "Keymap.activate": (key: string) => this.action(key),
      "Keymap.click": (key: string) => ui.click(key),
    });
  }
  // the frame's Canvas.button records (runtime/canvas2d.ts)
  sync(buttons: Button[]) { this.ui.sync(buttons, this.game.live); }
  clear() {
    this.left = this.right = null;
    this.ui.clear();
    this.input.releaseAll(); this.input.take(this.sample);
    this.motion.x = this.motion.y = 0;
    if (deck && document.pointerLockElement === this.canvas && !this.game.live) document.exitPointerLock();
    this.tap = -1; this.mouse = null;
    this.aiming = false; this.pointer = null;
  }
  // a gamepaddisconnected event: true when it was the active controller
  disconnect(pad?: Gamepad) {
    if (!pad) return true;
    const current = this.pads.disconnect(pad.index);
    if (!current || this.device !== 1) return false;
    this.sample = null; this.held = 0; this.tilt = 0; this.device = 0;
    return true;
  }
  // once before a frame's ticks: menu presses from the gamepad, and its sample for take()
  poll() {
    // A scene can change between render frames. Leave new input unconsumed
    // until the new menu exists, even when four ticks share one frame.
    if (!this.game.live && !this.ui.buttons.length) return this.sample;
    const pads = navigator.getGamepads?.() ?? [];
    const result = deck ? this.pads.poll(pads) : null;
    const pad: Sample | null = result ? result.sample : pads.find(Boolean) ?? null;
    this.sample = pad;
    if (result?.changedStick) this.tilt = 0;
    if (result?.activity) {
      if (this.device !== 1) this.lastButton = -1;
      this.device = 1;
      document.documentElement.classList.add("controller");
      if (result.down) this.lastButton = 31 - Math.clz32(result.down);
    }
    if (!pad && this.device === 1) this.device = 0;
    if (deck && (pad || this.tilt)) {
      this.menuState();
      Object.assign(this.game.s.args, { "Focus.stick-x": pad?.axes[0] ?? 0, "Focus.stick-y": pad?.axes[1] ?? 0, "Focus.tilt": this.tilt });
      this.game.submit("steer", {
        "Keymap.tilt": (step: number) => { this.tilt = step; if (step) document.documentElement.classList.add("controller"); },
        "Keymap.focus": this.ui.focus,
      });
    }
    const held = pad?.buttons.reduce((n, b, i) => b.pressed ? n | (1 << i) : n, 0) ?? 0;
    const down = result?.down ?? (held & ~this.held);
    for (let i = 0; i < 17; i++) if (down & (1 << i)) {
      this.press("pad:" + i, true);
      if (!this.ui.buttons.length) break;
    }
    this.held = held;
    return this.sample;
  }
  // a tick's bound actions, and the tap and mouse motion since the last take
  take(pad: Sample | null) {
    const values = this.input.take(pad), tap = this.tap >= 0, motion = [this.motion.x, this.motion.y];
    this.motion.x = this.motion.y = 0;
    this.tap = -1;
    return { values, tap, motion };
  }
  // before a frame's draw: ask the program whether the mouse still aims
  frame() { if (this.game.live && this.aiming) this.routePointer(); }

  // a tick's input record: the bound actions and the raw devices, by the standard action names
  record(pad: Sample | null) {
    const { values, tap, motion } = this.take(pad), axes = pad?.axes ?? [], { width: w, height: h } = this.canvas;
    // captured coordinates stay relative to the canvas until the frame is sampled
    const drag = (s: Stick | null) => s ? [(s.u - s.x) * w, (s.v - s.y) * h] : undefined;
    return { ...values, tap, aim: this.pointer ? [this.pointer.x * w, this.pointer.y * h] : undefined,
      viewport: [w, h], screen: true, touch: this.touch, deck, "trigger-only": this.triggerOnly, moved: !!(motion[0] || motion[1]), motion,
      "left-down": !!this.left, "left-drag": drag(this.left), "right-down": !!this.right, "right-drag": drag(this.right),
      "stick-x": axes[0], "stick-y": axes[1], "aim-x": axes[2], "aim-y": axes[3] };
  }
  // the host facts these controls know (src/platform.ts FACTS), in canvas pixels; once a frame, before draw
  facts(): Record<string, number> {
    this.frame();
    const l = this.left, r = this.right, { width: w, height: h } = this.canvas, a = this.sample?.axes ?? [];
    return { hot: this.ui.hot, down: this.ui.down, touch: +this.touch, deck: +deck, gamepad: this.device, held: this.held,
      "last-button": this.lastButton, "stick-x": a[0] ?? 0, "stick-y": a[1] ?? 0, "aim-x": a[2] ?? 0, "aim-y": a[3] ?? 0,
      pointer: +(this.game.live && this.aiming && !!this.pointer), px: (this.pointer?.x ?? 0) * w, py: (this.pointer?.y ?? 0) * h,
      "left-x": l ? l.x * w : -1, "left-y": l ? l.y * h : -1, "left-u": l ? l.u * w : 0, "left-v": l ? l.v * h : 0,
      "right-x": r ? r.x * w : -1, "right-y": r ? r.y * h : -1, "right-u": r ? r.u * w : 0, "right-v": r ? r.v * h : 0 };
  }
}
