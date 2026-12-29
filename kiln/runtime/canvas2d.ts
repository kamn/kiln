// Canvas2D interpreter for a program's `Canvas` draw-list device: rect, oval, line, arc, radial and linear
// fills, images, tinted tiles, sprite stacks, glyphs, depth-sorted groups and on-screen buttons. It knows
// nothing of the game. Canvas.size sets the backing store's resolution, so the art keeps a fixed pixel size
// however the page scales the element (CSS image-rendering); Kiln.game's "2d" renderer instead sizes the
// canvas to CSS px × DPR. Shapes, glyphs and sprite stacks come from a separate Kiln raster module (Raster
// below; std/raster.kiln is the default), which paints through `rect`. Kiln.game's "canvas" renderer
// (runtime/game.ts, kiln.json "raster") wires all of this up.
//
//   const r = new Canvas2D(canvas, new Raster(rasterModule, pages));
//   await r.load(handle, path, base64, Kiln.b64);   // each image or .gif stack asset
//   const buttons = r.render(game, alpha);           // game.submit("draw", handlers, alpha); returns Canvas.button records
import type { Button } from "./ui-a11y";

type V2 = { x: number; y: number };
type Group = { depth: number; anchor: number[]; paint: (dx: number, dy: number) => void };
type Stamp = { image: HTMLCanvasElement; x: number; y: number };
type Brushes = {
  triangle(n: number, x: number, y: number, u: number, v: number, weight: number, s: number, t: number): void;
  stroke(n: number, x: number, y: number, u: number, v: number, weight: number): void;
  oval(n: number, x: number, y: number, u: number, v: number): void;
  arc(n: number, x: number, y: number, u: number, v: number, weight: number, start: number, end: number): void;
  glyph(n: number, code: number, x: number, y: number, scale: number, bold: number): void;
  "paint-order"(n: number, count: number): void;
  decode(n: number): void;
  prepare(n: number): void;
  compose(n: number, frame: number, angle: number, pitch: number, detail: number, flash: number): void;
  buffers: WebAssembly.Global; buffers_alloc(slot: number, n: number, bytes: number): void;
};
// The raster module's host side. Its exports: brushes that paint through Ink.rect, paint-order (depth-sorts the
// queued groups through Queue), and decode/prepare/compose over its Store buffers (the built-in buffers handler,
// src/buffers.ts): slot 0 the .gif's bytes, 1 META ([0..3] slice size, layers, poses, palette length, [4..7] the
// output rectangle, [8] a decode error, [9..12] output width, height and pivot), 12 the composed RGBA pixels.
// Each stack keeps its own buffers: its saved slot table, put back before a compose.
const META = 1, OUTPUT = 12, TABLE = 64 * 4;
export class Raster {
  readonly wasm: Brushes;
  rect: (x: number, y: number, w: number, h: number) => void = () => {};
  readonly groups: Group[] = [];
  private i32: Int32Array; private u8: Uint8Array; private table: number;
  constructor(module: WebAssembly.Module, pages: number) {
    const memory = new WebAssembly.Memory({ initial: pages });
    const Queue = {
      depth: (id: number) => this.groups[id].depth,
      anchor: (id: number) => this.groups[id].anchor,
      show: (id: number, dx: number, dy: number) => this.groups[id].paint(dx, dy),
      overflow: () => { throw Error("Exceeded the raster's draw group capacity"); },
    };
    const Ink = { rect: (x: number, y: number, w: number, h: number) => this.rect(x, y, w, h) };
    this.wasm = new WebAssembly.Instance(module, { env: { memory }, Ink, Queue }).exports as unknown as Brushes;
    this.i32 = new Int32Array(memory.buffer); this.u8 = new Uint8Array(memory.buffer); // fixed-size memory: views stay valid
    this.table = this.wasm.buffers.value / 4;
  }
  flush() { this.wasm["paint-order"](1, this.groups.length); this.groups.length = 0; }
  // buffer k of the current stack (the last one loaded or composed)
  buffer(k: number, type: typeof Int32Array | typeof Uint8Array = Int32Array) {
    const [addr, len] = this.i32.subarray(this.table + k * 4);
    return new type(this.i32.buffer, addr, len);
  }
  // a fresh set of buffers holding a .gif stack, decoded; throws on an invalid file
  decode(bytes: Uint8Array) {
    this.i32.fill(0, this.table, this.table + TABLE);
    this.wasm.buffers_alloc(0, bytes.length, 1); this.wasm.buffers_alloc(META, 16, 4);
    this.buffer(0, Uint8Array).set(bytes);
    this.wasm.decode(1);
    const meta = this.buffer(META);
    if (meta[8] || !meta[2]) throw Error("Invalid GIF stack (code " + meta[8] + ")");
  }
  // decode and prepare a stack; returns its buffers for compose
  load(bytes: Uint8Array) { this.decode(bytes); this.wasm.prepare(1); return this.i32.slice(this.table, this.table + TABLE); }
  compose(stack: Int32Array, frame: number, angle: number, pitch: number, detail: number, flash = false) {
    this.i32.set(stack, this.table);
    this.wasm.compose(1, frame, angle, pitch, detail, +flash);
    stack.set(this.i32.subarray(this.table, this.table + TABLE));   // compose may have grown its output buffers
    const meta = this.buffer(META);
    return { pixels: this.buffer(OUTPUT), bounds: meta.subarray(4, 8), width: meta[9], height: meta[10], pivotX: meta[11], pivotY: meta[12] };
  }
}
// anything that calls an export and walks its draw list (runtime/platform.ts Platform.submit)
export type Submit = { submit(fn: string, on: Record<string, (...args: any[]) => void>, alpha?: number): unknown };

export function surface(w: number, h: number) {
  const canvas = document.createElement("canvas");
  canvas.width = w; canvas.height = h;
  return canvas.getContext("2d")!;
}
const colors = new Map<number, string>();
function rgba(c: number) {
  let value = colors.get(c);
  if (!value) { value = "#" + c.toString(16).padStart(8, "0"); colors.set(c, value); }
  return value;
}

// Cache the projected pixels the raster module composes as browser images.
export class Sprites {
  private bank = new Map<number, unknown>();
  private cache = new Map<string, Stamp>();
  constructor(private raster: Raster) {}
  add(id: number, bytes: Uint8Array) { this.bank.set(id, this.raster.load(bytes)); }
  draw(c: CanvasRenderingContext2D, id: number, x: number, y: number, frame: number, angle: number, s: number, pitch: number, detail: number, flash: boolean) {
    const key = [id, frame, angle, pitch, detail, +flash].join("/");
    let stamp = this.cache.get(key);
    if (!stamp) {
      const buffers = this.bank.get(id) as Int32Array;
      const { pixels, bounds: [l, t, r, b], width, height, pivotX, pivotY } = this.raster.compose(buffers, frame, angle, pitch, detail, flash);
      const ctx = surface(r - l + 1, b - t + 1);
      ctx.putImageData(new ImageData(new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.byteLength), width, height), -l, -t);
      stamp = { image: ctx.canvas, x: pivotX - l, y: pivotY - t };
      this.cache.set(key, stamp);
      if (this.cache.size > 1800) this.cache.delete(this.cache.keys().next().value!);
    }
    const { image } = stamp;
    c.drawImage(image, Math.round(x - stamp.x * s), Math.round(y - stamp.y * s),
      Math.round(image.width * s), Math.round(image.height * s));
  }
}

export class Canvas2D {
  private c: CanvasRenderingContext2D;
  private sprites: Sprites;
  private images = new Map<number, HTMLImageElement>();
  private masks = new Map<string, HTMLCanvasElement>();
  constructor(readonly canvas: HTMLCanvasElement, private raster: Raster) {
    this.sprites = new Sprites(raster);
    this.c = canvas.getContext("2d", { alpha: false })!;
    this.c.imageSmoothingEnabled = false;
    raster.rect = this.c.fillRect.bind(this.c);
  }
  // a .gif is a sprite stack for the raster module; anything else an image
  async load(id: number, path: string, b64: string, decode: (s: string) => Uint8Array) {
    if (path.endsWith(".gif")) {
      this.sprites.add(id, decode(b64));
    } else {
      const image = new Image();
      image.src = "data:image/" + path.split(".").pop() + ";base64," + b64;
      await image.decode();
      this.images.set(id, image);
    }
  }
  private tile(id: number, x: number, y: number, w: number, h: number, color: number) {
    const key = [id, x, y, w, h, color].join("/");
    let tile = this.masks.get(key);
    if (!tile) {
      const c = surface(w, h);
      c.drawImage(this.images.get(id)!, x, y, w, h, 0, 0, w, h);
      if (color) {
        c.globalCompositeOperation = "source-in"; c.fillStyle = rgba(color); c.fillRect(0, 0, w, h);
      }
      tile = c.canvas; this.masks.set(key, tile);
    }
    return tile;
  }

  // runs `entry` and paints its Canvas records; returns the frame's Canvas.button records
  render(g: Submit, alpha: number, entry = "draw") {
    const c = this.c, buttons: Button[] = [], brush = this.raster.wasm, round = Math.round;
    let moveX = 0, moveY = 0, batch: (() => void)[] | null = null;
    // Only actor groups defer their primitives. Kiln controls their depth and
    // sends one translation per group, keeping the sprite and its effects together.
    const paint = (f: () => void) => { if (batch) batch.push(f); else f(); };
    const commands = {
      "Canvas.group": (pos: V2, cur: V2, scale: V2) => {
        const items: (() => void)[] = [];
        batch = items;
        this.raster.groups.push({
          depth: cur.y, anchor: [pos.x, pos.y, cur.x, cur.y, scale.x, scale.y],
          paint(dx, dy) {
            c.setTransform(1, 0, 0, 1, moveX + dx, moveY + dy);
            for (const f of items) f();
          }
        });
      },
      "Canvas.flush": () => {
        batch = null; this.raster.flush();
        c.setTransform(1, 0, 0, 1, moveX, moveY);
      },
      "Canvas.size": ({ x, y }: V2) => {
        if (this.canvas.width !== x || this.canvas.height !== y) {
          this.canvas.width = x; this.canvas.height = y; c.imageSmoothingEnabled = false;
        }
        c.resetTransform(); c.globalAlpha = 1;
      },
      "Canvas.move": ({ x, y }: V2) => {   // absolute: where art (0, 0) lands until the next move or size
        moveX = round(x); moveY = round(y); c.setTransform(1, 0, 0, 1, moveX, moveY);
      },
      "Canvas.rect": (p: V2, d: V2, ink: number) => paint(() => {
        c.fillStyle = rgba(ink); c.fillRect(round(p.x), round(p.y), round(d.x), round(d.y));
      }),
      "Canvas.oval": (p: V2, d: V2, ink: number) => paint(() => {
        c.fillStyle = rgba(ink); brush.oval(1, p.x, p.y, d.x, d.y);
      }),
      "Canvas.line": (p: V2, q: V2, weight: number, ink: number) => paint(() => {
        c.fillStyle = rgba(ink); brush.stroke(1, p.x, p.y, q.x, q.y, round(weight));
      }),
      "Canvas.triangle": (a: V2, b: V2, d: V2, ink: number) => paint(() => {
        c.fillStyle = rgba(ink); brush.triangle(1, a.x, a.y, b.x, b.y, 0, d.x, d.y);
      }),
      "Canvas.arc": (p: V2, d: V2, start: number, end: number, weight: number, ink: number) => paint(() => {
        c.fillStyle = rgba(ink); brush.arc(1, p.x, p.y, d.x, d.y, round(weight), start, end);
      }),
      "Canvas.radial": (p: V2, d: V2, inner: number, outer: number, stop: number, a: number, b: number, z: number, alpha: number, additive: boolean) => paint(() => {
        c.save(); c.translate(p.x, p.y); c.scale(d.x, d.y);
        c.globalCompositeOperation = additive ? "lighter" : "source-over"; c.globalAlpha *= alpha;
        const gradient = c.createRadialGradient(0, 0, inner, 0, 0, outer);
        gradient.addColorStop(0, rgba(a)); gradient.addColorStop(stop, rgba(b)); gradient.addColorStop(1, rgba(z));
        c.fillStyle = gradient; c.fillRect(-1, -1, 2, 2); c.restore();
      }),
      "Canvas.fade": ({ x, y }: V2, d: V2, a: number, b: number, z: number, horizontal: boolean) => paint(() => {
        const gradient = c.createLinearGradient(x, y, horizontal ? x + d.x : x, horizontal ? y : y + d.y);
        gradient.addColorStop(0, rgba(a)); gradient.addColorStop(.5, rgba(b)); gradient.addColorStop(1, rgba(z));
        c.fillStyle = gradient; c.fillRect(x, y, d.x, d.y);
      }),
      "Canvas.alpha": (value: number) => paint(() => { c.globalAlpha = value; }),
      "Canvas.image": (id: number, p: V2, d: V2) => paint(() => {
        c.drawImage(this.images.get(id)!, round(p.x), round(p.y), round(d.x), round(d.y));
      }),
      "Canvas.tile": (id: number, src: V2, crop: V2, p: V2, d: V2, ink: number) => paint(() => {
        const tile = this.tile(id, src.x, src.y, crop.x, crop.y, ink);
        c.drawImage(tile, round(p.x), round(p.y), d.x, d.y);
      }),
      "Canvas.stack": (id: number, frame: number, angle: number, p: V2, scale: number, pitch: number, detail: number, flash: boolean, clip: number) => paint(() => {
        if (clip > 0) { c.save(); c.beginPath(); c.rect(0, 0, this.canvas.width, round(clip)); c.clip(); }
        this.sprites.draw(c, id, p.x, p.y, frame, angle, scale, pitch, detail, flash);
        if (clip > 0) c.restore();
      }),
      "Canvas.glyph": (code: number, p: V2, scale: number, ink: number, bold: number) => paint(() => {
        c.fillStyle = rgba(ink); brush.glyph(1, code, p.x, p.y, scale, bold);
      }),
      "Canvas.button": (id: number, key: string, name: string, p: V2, d: V2, value: number) => buttons.push({ id, key, name, x: p.x, y: p.y, w: d.x, h: d.y, value }),
    };
    g.submit(entry, commands, alpha);
    return buttons;
  }
}

// Smoothing, clipping, transforms and system fonts for std.paths. These
// ports also work on a transparent overlay without a raster module.
export function pathPorts(source: CanvasRenderingContext2D | (() => CanvasRenderingContext2D),
                          images: Record<number, CanvasImageSource> = {}) {
  // A page can select a different canvas between commands. Resolve that
  // surface at dispatch, so an unmounted menu canvas is never reused.
  const context = typeof source === "function" ? source : () => source;
  const begin = (p: V2) => { const c = context(); c.beginPath(); c.moveTo(p.x, p.y); };
  const stroke = (weight: number, ink: number) => {
    const c = context();
    c.strokeStyle = rgba(ink); c.lineWidth = weight; c.stroke();
  };
  const fill = (ink: number) => { const c = context(); c.fillStyle = rgba(ink); c.fill(); };
  return {
    "Path.save": () => context().save(),
    "Path.restore": () => context().restore(),
    "Path.clear": () => { const c = context(); c.save(); c.resetTransform(); c.clearRect(0, 0, c.canvas.width, c.canvas.height); c.restore(); },
    "Path.translate": (at: V2) => context().translate(at.x, at.y),
    "Path.rotate": (radians: number) => context().rotate(radians),
    "Path.transform": (a: V2, b: V2, o: V2) => context().transform(a.x, a.y, b.x, b.y, o.x, o.y),
    "Path.begin": begin,
    "Path.to": (p: V2) => context().lineTo(p.x, p.y),
    "Path.close": () => context().closePath(),
    "Path.clip": () => context().clip(),
    "Path.fill": fill,
    "Path.stroke": stroke,
    "Path.round": () => { const c = context(); c.lineCap = c.lineJoin = "round"; },
    "Path.dash": (ink: number, gap: number, offset: number) => {
      const c = context();
      c.setLineDash([ink, gap]); c.lineDashOffset = offset;
    },
    "Path.line": (a: V2, b: V2, weight: number, ink: number) => {
      begin(a); context().lineTo(b.x, b.y); stroke(weight, ink);
    },
    "Path.circle": (p: V2, r: number, weight: number, ink: number) => {
      const c = context();
      c.beginPath(); c.arc(p.x, p.y, r, 0, Math.PI * 2);
      if (weight > 0) stroke(weight, ink); else fill(ink);
    },
    "Path.rect": (p: V2, s: V2, ink: number) => { const c = context(); c.fillStyle = rgba(ink); c.fillRect(p.x, p.y, s.x, s.y); },
    "Path.image": (id: number, p: V2, size: V2) => context().drawImage(images[id], p.x, p.y, size.x, size.y),
    "Path.font": (name: string, align: CanvasTextAlign, baseline: CanvasTextBaseline) => {
      const c = context();
      c.font = name; c.textAlign = align; c.textBaseline = baseline;
    },
    "Path.text": (p: V2, label: string, ink: number, weight: number, outline: number) => {
      const c = context();
      if (weight > 0) { c.strokeStyle = rgba(outline); c.lineWidth = weight; c.strokeText(label, p.x, p.y); }
      c.fillStyle = rgba(ink); c.fillText(label, p.x, p.y);
    },
  };
}

export function imageSurface(width: number, height: number, pixels: Uint8Array) {
  const c = surface(width, height);
  if (pixels.length !== width * height * 4) throw new Error("expected a full RGBA image");
  const image = c.createImageData(width, height);
  image.data.set(pixels);
  c.putImageData(image, 0, 0);
  return c.canvas;
}
