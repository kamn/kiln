// Scenes: game states with their own tick and draw words.
//
//   scene Title     tick title ;
//   scene Play      tick play  draw play-draw ;
//   scene GameOver  tick over ;
//
// The declarations desugar to ordinary Kiln before checking, so types, effects and layers work as usual:
//   enum Scene { Title | Play | GameOver }               (in declaration order; the first is the start)
//   device Scene { go ( Scene -- )  current ( -- Scene ) }   needs no layer entry, like Ui
//   : tick ( World -- World ) +<union of the tick words' needs> +Scene
//     Scene.current { Title [ title ] Play [ play ] GameOver [ over ] } match  scene/apply ;
//   : draw ( World -- World ) ...the same over draw words (a scene without one draws nothing but its UI)
// Scene.go stores the next scene; scene/apply (end of tick) makes it current. Both live in the
// snapshot state block, so the scene is part of every snapshot and hash.
import type { Node, Program, Tok, Word } from "./parse";
import { op, type Module } from "./wasm";
import type { Snap } from "./snap";

export type SceneDecl = { name: string; tok: Tok; tick?: Tok; draw?: Tok };

export function parseScene(next: () => Tok, peek: () => Tok, fail: (t: Tok, msg: string, fix: string) => Error): SceneDecl {
  const n = next(), d: SceneDecl = { name: n.text, tok: n };
  while (peek().text !== ";") {
    const k = next();
    if (k.text !== "tick" && k.text !== "draw") throw fail(k, `unexpected "${k.text}" in scene ${n.text}`, "write scene Name tick word [ draw word ] ;");
    d[k.text] = next();
  }
  next();
  if (!d.tick) throw fail(n, `scene ${n.text} has no tick word`, `write scene ${n.text} tick ${n.text.toLowerCase()}-tick ;`);
  return d;
}

// report(tok, code, fix)
export function desugarScenes(prog: Program, report: (code: string, tok: Tok, fix: string) => void) {
  const ss = prog.scenes;
  if (!ss.length) return;
  const at = ss[0].tok, t = (text: string, tok = at): Tok => ({ ...tok, text });
  for (const name of ["tick", "draw"]) {
    const w = prog.words.find(w => w.name === name);
    if (w) report("K100", w.tok, `scenes generate ${name}; rename this word and name it in a scene: scene ${ss[0].name} ${name} <word> ;`);
  }
  if (prog.devices.some(d => d.name === "Scene")) report("K100", prog.devices.find(d => d.name === "Scene")!.tok, "Scene is the built-in scene device; rename your device");
  prog.typedefs.push({ kind: "enum", name: "Scene", tok: at, variants: ss.map(s => ({ name: s.name, tok: s.tok, fields: [] })) });
  const sig = (ins: string[], outs: string[]) => ({ ins: ins.map(type => ({ type, tok: at })), outs: outs.map(type => ({ type, tok: at })), needs: [], fails: [] });
  prog.devices.push({ name: "Scene", tok: at, ports: [{ name: "go", tok: at, sig: sig(["Scene"], []) }, { name: "current", tok: at, sig: sig([], ["Scene"]) }] });

  const gen = (name: "tick" | "draw", extra: Node[]) => {
    const used = ss.filter(s => s[name]);
    if (!used.length) return;
    const needs = new Map<string, Tok>([["Scene", t("Scene")]]), fails = new Map<string, Tok>();
    for (const s of used) {
      const w = prog.words.find(w => w.name === s[name]!.text);
      if (!w) continue; // the arm reports K110 unknown word
      const types = (ps: Word["sig"]["ins"]) => ps.map(p => p.type).join(" ");
      if (types(w.sig.ins) !== "World" || types(w.sig.outs) !== "World")
        report("K101", s[name]!, `a scene's ${name} word must be ( World -- World ); ${w.name} is ( ${types(w.sig.ins)} -- ${types(w.sig.outs)} )`);
      for (const n of w.sig.needs) needs.set(n.text, t(n.text, s[name]!));
      for (const f of w.sig.fails) fails.set(f.text, t(f.text, s[name]!));
    }
    const arms = ss.map(s => ({ tok: s.tok, body: s[name] ? [{ kind: "word" as const, tok: s[name]! }] : [] }));
    prog.words.push({
      kind: "word", name, tok: t(name),
      sig: { ...sig(["World"], ["World"]), needs: [...needs.values()], fails: [...fails.values()] },
      body: [{ kind: "word", tok: t("Scene.current") }, { kind: "arms", tok: at, arms }, { kind: "word", tok: t("match") }, ...extra],
    });
  };
  gen("tick", [{ kind: "word", tok: t("scene/apply") }]);
  gen("draw", []);
}

// state slots and port code; word() handles scene/apply
export function sceneRuntime(prog: Program, m: Module, snap: Snap, portCode: Map<string, number[]>) {
  if (!prog.scenes.length) return { word: () => false };
  const cur = snap.alloc("scene", "i32"), nxt = snap.alloc("scene.next", "i32");
  const go = m.funcs.push({ type: m.type(["i32"], []), nparams: 1, locals: ["i32"], code: snap.store(nxt, "i32", op.get(0)) }) - 1;
  portCode.set("Scene.go", op.call(go));
  portCode.set("Scene.current", snap.load(cur, "i32"));
  return { word: (x: string, emit: (c: number[]) => void) => x === "scene/apply" && (emit(snap.store(cur, "i32", snap.load(nxt, "i32"))), true) };
}
