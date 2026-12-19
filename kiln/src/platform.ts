// The built-in `host` handler, compiler side: what the page around a game knows (facts) and does (commands),
// named once here so a typo is a compile error. The browser side is runtime/platform.ts.
//
// device View { width ( -- f32 ) touch ( -- i32 ) }  device Shell { live ( on:bool -- ) exit ( -- ) }
// layer Host  View host  Shell host ;
//
// Facts: a port shaped ( -- f32 ) or ( -- i32 ) whose name is in FACTS. It is an arg port (an export parameter)
//   that the runtime fills from the page before every call; tests read 1/60 or 0, like arg. Read facts only in
//   draw-side exports (draw, report, configure): they are not in the input record, so a tick that read one
//   would not replay.
// Commands: a port shaped ( ins -- ) whose name and input slots are in COMMANDS. A call appends a tagged record
//   (the draw-list record layout, memory.records) to the host queue, memory.host = { at, cap }: the records are
//   in [at, host_end), and they stay there across exports until the host takes them (runtime/bind.ts k.host()
//   reads and empties the queue). Records past cap are dropped. The queue is not state: snapshots, the hash
//   and replays never see it, so tick may emit commands too.
import type { Program, Tok } from "./parse";
import { op, type Module, type Slot } from "./wasm";

export const HOST_CAP = 8192; // ponytail: fixed queue bytes; a few hundred commands between takes
const F: Slot = "f32", I: Slot = "i32";

// fact name → slot. Screen: CSS pixels of the canvas, seconds of wall clock (mod 3600), safe-area insets,
// fullscreen 1 on / 0 off / -1 unavailable, reduced-motion 1, saved 1 when persisted data was found at start,
// audio-blocked 1 when sound could not start. Controls (runtime/controls.ts): touch 1, deck 1, gamepad 1 pad /
// -1 Deck keys or mouse / 0 neither, held (button bits), last-button, the pad's sticks, hot/down (the on-screen
// button id under the pointer / pressed), pointer 1 while the mouse aims over the canvas at px py, and the two
// touch thumbs: start left-x left-y (-1 when none) and current left-u left-v.
export const FACTS: Record<string, Slot> = {
  width: F, height: F, seconds: F, "inset-left": F, "inset-top": F, "inset-right": F, "inset-bottom": F,
  fullscreen: I, "reduced-motion": I, saved: I, "audio-blocked": I,
  touch: I, deck: I, gamepad: I, held: I, "last-button": I, "stick-x": F, "stick-y": F, "aim-x": F, "aim-y": F,
  hot: I, down: I, pointer: I, px: F, py: F,
  "left-x": F, "left-y": F, "left-u": F, "left-v": F, "right-x": F, "right-y": F, "right-u": F, "right-v": F,
};
// command name → its input shape (slots, or a type name). What the runtime does with each: runtime/platform.ts
export const COMMANDS: Record<string, { shape: string; ok: (types: string[], slots: Slot[]) => boolean }> = {
  live: { shape: "( on:bool -- )", ok: (_, s) => s.length === 1 && s[0] === I },
  "toggle-fullscreen": { shape: "( -- )", ok: (_, s) => !s.length },
  "lock-landscape": { shape: "( -- )", ok: (_, s) => !s.length },
  exit: { shape: "( -- )", ok: (_, s) => !s.length },
  "clear-input": { shape: "( -- )", ok: (_, s) => !s.length },
  rebind: { shape: "( -- )", ok: (_, s) => !s.length },
  cursor: { shape: "( style:i32 -- )", ok: (_, s) => s.length === 1 && s[0] === I },
  announce: { shape: "( text:Text -- ) or ( text:Str -- )", ok: t => t.length === 1 && (t[0] === "Text" || t[0] === "Str") },
  mix: { shape: "( muted:bool master:f32 music:f32 sfx:f32 -- )", ok: (_, s) => s.join() === [I, F, F, F].join() },
  listener: { shape: "( at:v2 -- ) or ( at:v3 -- )", ok: (_, s) => (s.length === 2 || s.length === 3) && s.every(x => x === F) },
};
export type HostLayout = { at: number; cap: number };

export function makePlatform(prog: Program, m: Module, fail: (code: string, tok: Tok, fix: string) => Error) {
  const used = prog.layers.some(l => l.entries.some(e => e.handler.text === "host"));
  const base = used ? m.globals.push(I) - 1 : -1, end = used ? m.globals.push(I) - 1 : -1; // queue start, write cursor
  let layout: HostLayout | undefined;
  const list = (o: Record<string, unknown>) => Object.keys(o).join(" ");
  return {
    is: (h: string) => h === "host",
    // "fact" or "command", or K100 naming what the runtime knows
    check(dev: string, name: string, types: string[], ins: Slot[], outs: Slot[], tok: Tok): "fact" | "command" {
      if (!ins.length && outs.length === 1) {
        if (!(name in FACTS)) throw fail("K100", tok, `the host handler fills these facts: ${list(FACTS)}; rename ${dev}.${name}, or use the arg handler for a value your own code sets`);
        if (FACTS[name] !== outs[0]) throw fail("K100", tok, `${dev}.${name} is ( -- ${FACTS[name]} )`);
        return "fact";
      }
      const c = COMMANDS[name];
      if (outs.length || !c) throw fail("K100", tok, `the host handler knows the facts ${list(FACTS)} ( -- f32/i32 ) and the commands ${list(COMMANDS)} ( ins -- ); rename ${dev}.${name}`);
      if (!c.ok(types, ins)) throw fail("K100", tok, `${dev}.${name} must be shaped ${c.shape}`);
      return "command";
    },
    // a command: the draw-list record code (src/assets.ts drawPort, cursor global `end`), dropped when the queue is full
    command: (code: number[], bytes: number) => [
      ...op.gget(end), ...op.i32(bytes), 0x6a, ...op.gget(base), ...op.i32(HOST_CAP), 0x6a, 0x4b, 0x04, 0x40, 0x0f, 0x0b, ...code],
    cursor: end,
    testReset: () => base < 0 ? [] : [...op.gget(base), ...op.gset(end)],
    place(at: number) {
      if (base < 0) return at;
      at = Math.ceil(at / 16) * 16;
      m.ginit[base] = m.ginit[end] = at;
      m.exports.push(["host_end", 3, end]);
      layout = { at, cap: HOST_CAP };
      return at + HOST_CAP;
    },
    layout: () => layout,
  };
}
