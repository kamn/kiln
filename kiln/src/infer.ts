// Effect inference for private words, and effects groups.
//
// Inference: a `private :` word that declares no +Need and no !Fail (and has no quotation input or type
// variable, and is not exported) gets the needs and fails its body uses, transitively. compile() runs the
// checker to a fixpoint: pass k compiles every such word with the sets pass k-1 found (none at first), as if
// they were written in its signature, and records what each body actually used. The sets only grow (more
// callee effects can only add caller effects), so it ends; the last pass is an ordinary compile of the
// program with those signatures written in, which is why nothing else (scenes, layers, provide, catch,
// per-layer copies, the optimizer) needs to know about inference. A program with no such word compiles once,
// exactly as before. Callers that are not inferred (public words, systems, pairs, exports, handlers, tests)
// keep their explicit, checked signatures; a K102/K103 there that comes through an inferred word says which
// chain of words brought the effect in ("via").
//
// Groups: `effects Combat +Cmd +Run +Audio !NoEntity ;` names a set of needs/fails (members may be groups).
// `+Combat` in a signature is a bound, not a list: the word's needs are its explicit ones plus the members
// its body actually uses, found by the same fixpoint. So a member it never uses is not K104 and does not
// reach its callers (or an export's arg parameters and list resets), a use outside the bound is K102 as
// before, and a group none of whose members is used is K104 on the group. An exported word can't use a
// group (K100): exports keep a written-out signature (the host reads it, runtime/meta.ts).
import type { Program, Tok, Word } from "./parse";

export type EffectsDecl = { name: string; tok: Tok; members: Tok[]; names: string[] }; // members keep their + or !; names: without it (src/modules.ts keeps what they name)
type At = { tok: Tok; stack: string[] };
type Used = { needs: Map<string, At>; fails: Map<string, At> };
type Sets = { needs: string[]; fails: string[] };
export type InferState = {
  given: Map<string, Sets>;  // what each inferred or bounded word is compiled with this pass (beyond what it writes)
  seen: Map<string, Used>;   // what its body used this pass
  eligible: Set<string>;     // private words that declare nothing
  bounded: Map<string, { explicit: Sets; members: Set<string>; groups: Map<string, { use: Tok; members: Set<string> }> }>; // members: "+Cmd", "!NoEntity"
};
type Err = { code: string; tok: Tok; fix: string };
export const inferState = (): InferState => ({ given: new Map(), seen: new Map(), eligible: new Set(), bounded: new Map() });

export function parseEffects(next: () => Tok, peek: () => Tok, fail: (t: Tok, msg: string, fix: string) => Error): EffectsDecl {
  const n = next(), d: EffectsDecl = { name: n.text, tok: n, members: [], names: [] };
  if (!/^(?:[A-Za-z_][\w-]*\.)*[A-Z][\w-]*$/.test(n.text)) throw fail(n, `an effects group is named like a device, found "${n.text}"`, "write effects Combat +Cmd +Audio ;");
  for (let k = next(); k.text !== ";"; k = next()) {
    if (!/^[+!](?:[A-Za-z_][\w-]*\.)*[A-Z][\w-]*$/.test(k.text)) throw fail(k, `an effects group lists +Need and !Fail names, found "${k.text}"`, `write effects ${n.text} +Cmd +Audio !NoEntity ;`);
    d.members.push(k);
    d.names.push(k.text.slice(1));
  }
  if (!d.members.length) throw fail(n, `effects ${n.text} is empty`, `list its members: effects ${n.text} +Cmd +Audio ;`);
  return d;
}

const template = (w: Word) => !!w.sig.vars || [...w.sig.ins, ...w.sig.outs].some(p => p.type.startsWith("["));

// find the inferred and bounded words and write this pass's sets into their signatures
export function prepare(prog: Program, st: InferState, report: (e: Err) => void) {
  const groups = new Map(prog.effects.map(g => [g.name, g])), exported = new Set(prog.exports.map(e => e.text));
  const needs = new Set([...prog.devices.map(d => d.name), ...prog.resources.map(r => r.name), ...prog.events.map(e => e.name), ...prog.inputs.map(i => i.name), "World", "Ui", ...(prog.scenes.length ? ["Scene"] : [])]);
  const fails = new Set([...prog.errors.map(e => e.text), "NoEntity", "PoolFull", "Full", "Empty"]);
  for (const g of groups.values()) {
    if (needs.has(g.name)) report({ code: "K100", tok: g.tok, fix: `${g.name} is already a device, resource, event or input; rename the effects group` });
    for (const m of g.members) if (!(m.text[0] === "+" ? needs.has(m.text.slice(1)) || groups.has(m.text.slice(1)) : fails.has(m.text.slice(1))))
      report({ code: "K110", tok: m, fix: m.text[0] === "+" ? `unknown device ${m.text.slice(1)} in effects ${g.name}; list devices, resources, events, inputs or other groups` : `unknown error ${m.text.slice(1)} in effects ${g.name}; declare it with error ${m.text.slice(1)}` });
  }
  const expand = (g: EffectsDecl, path: string[]): string[] => {
    if (path.includes(g.name)) { report({ code: "K100", tok: g.tok, fix: `effects groups can't contain themselves: ${[...path, g.name].join(" -> ")}` }); return []; }
    return g.members.flatMap(m => m.text[0] === "+" && groups.has(m.text.slice(1)) ? expand(groups.get(m.text.slice(1))!, [...path, g.name]) : [m.text]);
  };
  const with_ = (w: Word, extra: Sets) => {
    w.sig.needs.push(...extra.needs.map(text => ({ ...w.tok, text })));
    w.sig.fails.push(...extra.fails.map(text => ({ ...w.tok, text })));
  };
  for (const w of prog.words) {
    const used = w.sig.needs.filter(t => groups.has(t.text));
    if (!used.length) continue;
    w.sig.needs = w.sig.needs.filter(t => !groups.has(t.text));
    if (exported.has(w.name)) {
      const all = [...new Set(used.flatMap(t => expand(groups.get(t.text)!, [])))];
      report({ code: "K100", tok: used[0], fix: `an exported word lists its needs and fails itself (the host reads them); replace +${used[0].text} with the ones ${w.name} uses, from: ${all.join(" ")}` });
      continue;
    }
    const gs = new Map(used.map(t => [t.text, { use: t, members: new Set(expand(groups.get(t.text)!, [])) }]));
    st.bounded.set(w.name, { explicit: { needs: w.sig.needs.map(t => t.text), fails: w.sig.fails.map(t => t.text) }, members: new Set([...gs.values()].flatMap(g => [...g.members])), groups: gs });
    const g = st.given.get(w.name);
    if (g) with_(w, g);
  }
  st.eligible = new Set(prog.words.filter(w => w.kind === "word" && w.private && !w.sig.needs.length && !w.sig.fails.length && !st.bounded.has(w.name) && !exported.has(w.name) && !template(w)).map(w => w.name));
  for (const w of prog.words) if (st.eligible.has(w.name) && st.given.has(w.name)) with_(w, st.given.get(w.name)!);
}

// after src/contracts.ts split an inferred word into a wrapper and w/body: the body is inferred too
export function inheritEligible(prog: Program, st: InferState) {
  for (const w of prog.words) {
    const base = w.name.endsWith("/body") ? w.name.slice(0, -5) : undefined;
    if (!base || !st.eligible.has(base)) continue;
    st.eligible.add(w.name);
    const g = st.given.get(w.name);
    if (g) { w.sig.needs.push(...g.needs.map(text => ({ ...w.tok, text }))); w.sig.fails.push(...g.fails.map(text => ({ ...w.tok, text }))); }
  }
}

// K104 for a group none of whose members the body of w used
export function unusedGroups(w: string, st: InferState, used: Used) {
  return [...st.bounded.get(w)?.groups ?? []].filter(([, g]) => ![...g.members].some(m => (m[0] === "+" ? used.needs : used.fails).has(m.slice(1)))).map(([name, g]) => ({ name, use: g.use }));
}

// the sets this pass found, for the next one; undefined when they equal the given ones (the fixpoint)
export function advance(st: InferState): InferState["given"] | undefined {
  const next = new Map(st.given);
  for (const [w, u] of st.seen) {
    const b = st.bounded.get(w), keep = (sigil: string, xs: Iterable<string>) => [...xs].filter(x => !b || (b.members.has(sigil + x) && !(sigil === "+" ? b.explicit.needs : b.explicit.fails).includes(x))).sort();
    next.set(w, { needs: keep("+", u.needs.keys()), fails: keep("!", u.fails.keys()) });
  }
  const key = (m: InferState["given"]) => JSON.stringify([...m].filter(([, v]) => v.needs.length || v.fails.length).sort());
  return key(next) === key(st.given) ? undefined : next;
}

// what each inferred and bounded word ended up needing
export const effective = (st: InferState) => Object.fromEntries([...st.eligible, ...st.bounded.keys()].sort().map(w => {
  const b = st.bounded.get(w), g = st.given.get(w) ?? { needs: [], fails: [] };
  return [w, b ? { needs: [...new Set([...b.explicit.needs, ...g.needs])].sort(), fails: [...new Set([...b.explicit.fails, ...g.fails])].sort() } : g];
}));

type KErr = { error: string; fix: string; word?: unknown; at?: { line: number; col: number; token: string }; [k: string]: unknown };
const loc = (t: Tok) => ({ ...(t.file ? { file: t.file } : {}), line: t.line, col: t.col, token: t.text });

// K102/K103 on a call of an inferred word: add the chain of words the effect comes through, and on a word's
// first such error, every need it is missing
export function annotate(errors: KErr[], st: InferState) {
  const first = new Map<unknown, KErr>();
  for (const e of errors) {
    const code = e.error.split(" ")[0], tok = e.at?.token;
    if ((code !== "K102" && code !== "K103") || !tok || !st.eligible.has(tok)) continue;
    const m = /add ([+!])(\S+) to the signature/.exec(e.fix) ?? /needs (\S+)$/.exec(String(e.message ?? ""));
    if (!m) continue;
    const eff = m.length === 3 ? m[2] : m[1], kind = code === "K102" ? "needs" : "fails";
    const via: object[] = [];
    for (let w: string | undefined = tok, seen = new Set<string>(); w && st.eligible.has(w) && !seen.has(w);) {
      seen.add(w);
      const at = st.seen.get(w)?.[kind].get(eff);
      if (!at) break;
      via.push({ word: w, ...loc(at.tok) });
      w = at.tok.text;
    }
    if (!via.length) continue;
    const path = via.map((v: any) => v.word).join(" -> "), last = via.at(-1) as any;
    e.via = via;
    e.fix += ` (${tok} is private and inferred: ${path} uses ${last.token} at ${last.file ? last.file + ":" : "line "}${last.line})`;
    if (code === "K102") first.set(e.word, e);
  }
  // a word with such an error: its first K102 also gets one fix that clears them all
  for (const w of first.keys()) {
    const mine = errors.filter(x => x.word === w && x.error.startsWith("K102")), all = [...new Set(mine.map(x => /add \+(\S+) to the signature/.exec(x.fix)?.[1]).filter(Boolean))];
    if (all.length > 1) { mine[0].missing = all.map(n => "+" + n); mine[0].fix = mine[0].fix.replace(/^add \+\S+ to the signature of \S+/, `add ${all.map(n => "+" + n).join(" ")} to the signature of ${w}`); }
  }
}
