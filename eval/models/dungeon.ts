// An independent TypeScript model of eval/tasks/dungeon/spec.md, written from the spec (not from the Kiln
// reference). A* follows std.grid's documented rules (skill/modules-std.md): 4-connected, unit cost, Manhattan
// heuristic, the open cell with the lowest f, then h, then cell number; neighbours relaxed north, east, south,
// west; a neighbour's parent changes only on a strictly lower g; closed cells are final.
const W = 16, H = 12;
export const MAP = [
  "################",
  "#@...#....g....#",
  "#.##.#.##.###..#",
  "#.#..#..#...#..#",
  "#.#.###.#.#.##.#",
  "#...p.#k..#....#",
  "###.#.#####.####",
  "#...#...g..p...#",
  "#.#####.###+####",
  "#..s....#......#",
  "#.p.....#.o..>.#",
  "################",
];
const enum It { Potion, Key, Sword }
const cell = (x: number, y: number) => y * W + x;
const ch = (i: number) => MAP[Math.floor(i / W)][i % W];
const DOOR = cell(11, 8), EXIT = cell(13, 10), START = cell(1, 1);

// model mutants (for checking that the held-out suite catches plausible misreadings): set MUT.x = true
export const MUT: Record<string, boolean> = {};

export function astar(walls: (i: number) => boolean, start: number, goal: number): { next: number; cost: number; prev?: number } | null {
  if (walls(start) || walls(goal)) return null;
  const g = new Map<number, number>(), parent = new Map<number, number>(), closed = new Set<number>(), open = new Set<number>([start]);
  g.set(start, 0); parent.set(start, start);
  const h = (i: number) => Math.abs((i % W) - (goal % W)) + Math.abs(Math.floor(i / W) - Math.floor(goal / W));
  while (open.size) {
    let b = -1;
    for (const k of open) if (b < 0 || g.get(k)! + h(k) < g.get(b)! + h(b) || (g.get(k)! + h(k) === g.get(b)! + h(b) && (h(k) < h(b) || (h(k) === h(b) && (MUT.tieHigh ? k > b : k < b))))) b = k;
    if (b === goal) break;
    open.delete(b); closed.add(b);
    const x = b % W, y = Math.floor(b / W);
    for (const [dx, dy] of [[0, -1], [1, 0], [0, 1], [-1, 0]]) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      const nb = cell(nx, ny);
      if (walls(nb) || closed.has(nb)) continue;
      const ng = g.get(b)! + 1;
      if (!open.has(nb) || ng < g.get(nb)!) { g.set(nb, ng); parent.set(nb, b); open.add(nb); }
    }
  }
  if (!g.has(goal) || !(open.has(goal) || goal === start)) return null;
  let k = goal;
  while (parent.get(k) !== start && k !== start) k = parent.get(k)!;
  return { next: k, cost: g.get(goal)!, prev: parent.get(goal) };
}

type Enemy = { at: number; hp: number; dmg: number; alive: boolean };
export type State = {
  time: number; runs: number; ended: number; hero: number; hp: number; bag: It[]; turn: number; kills: number; state: number;
  door: boolean; enemies: Enemy[]; items: { at: number; it: It }[]; hits: number; foes: number;
};
function fresh(time: number, runs: number): State {
  const enemies: Enemy[] = [], items: { at: number; it: It }[] = [];
  for (let i = 0; i < W * H; i++) {
    const c = ch(i);
    if (c === "g") enemies.push({ at: i, hp: 2, dmg: 1, alive: true });
    if (c === "o") enemies.push({ at: i, hp: 4, dmg: 2, alive: true });
    if (c === "p") items.push({ at: i, it: It.Potion });
    if (c === "k") items.push({ at: i, it: It.Key });
    if (c === "s") items.push({ at: i, it: It.Sword });
  }
  return { time, runs, ended: 0, hero: START, hp: 6, bag: [], turn: 0, kills: 0, state: 0, door: true, enemies, items, hits: 0, foes: 3 };
}
export const reset = (): State => fresh(0, 0);
export type Input = { up?: boolean; right?: boolean; down?: boolean; left?: boolean; drink?: boolean };
const take = (bag: It[], it: It) => { const k = bag.indexOf(it); if (k < 0) return false; bag.splice(k, 1); return true; };

export function step(s: State, inp: Input) {
  s.time++;
  s.hits = 0;
  if (s.state !== 0) {
    if (s.time === s.ended + (MUT.restart59 ? 59 : MUT.restart61 ? 61 : 60)) { const door = s.door, n = fresh(s.time, s.runs + 1); Object.assign(s, n); if (MUT.doorStays) s.door = door; }
  } else {
    let turn = false, won = false;
    let dir = inp.drink ? "drink" : inp.up ? [0, -1] : inp.right ? [1, 0] : inp.down ? [0, 1] : inp.left ? [-1, 0] : null;
    if (MUT.lastWins) dir = inp.left ? [-1, 0] : inp.down ? [0, 1] : inp.right ? [1, 0] : inp.up ? [0, -1] : inp.drink ? "drink" : null;
    if (dir === "drink") {
      if (take(s.bag, It.Potion)) { s.hp = MUT.noCap ? s.hp + 3 : Math.min(s.hp + 3, 6); turn = true; }
    } else if (dir) {
      const t = cell((s.hero % W) + dir[0], Math.floor(s.hero / W) + dir[1]), foe = s.enemies.find(e => e.alive && e.at === t);
      if (ch(t) === "#") { if (MUT.wallTurn) turn = true; }
      else if (t === DOOR && s.door) { if (take(s.bag, It.Key)) { s.door = false; turn = true; if (MUT.doorMoves) s.hero = t; } }
      else if (foe) {
        s.hits++; turn = true;
        foe.hp -= s.bag.includes(It.Sword) && !MUT.noSword ? 2 : 1;
        if (foe.hp <= 0) { foe.alive = MUT.deadActs; s.kills++; (foe as any).dead = true; (foe as any).diedAt = s.time; }
      } else {
        s.hero = t; turn = true;
        const k = s.items.findIndex(i => i.at === t);
        if (k >= 0 && s.bag.length < 4) { s.bag.push(s.items[k].it); s.items.splice(k, 1); }
        else if (k >= 0 && MUT.fullDestroys) s.items.splice(k, 1);
        if (t === EXIT) { s.state = 1; won = !MUT.actsOnExit; }
      }
    }
    if (turn) s.turn++;
    if ((turn || MUT.alwaysAct) && !won && s.state !== 2) {
      for (const e of s.enemies) (e as any).was = e.alive ? e.at : -1;
      const walls = (i: number) => ch(i) === "#" || (i === DOOR && s.door && !MUT.doorOpen);
      for (const e of s.enemies) {
        if (!e.alive) continue;
        const d = Math.abs((e.at % W) - (s.hero % W)) + Math.abs(Math.floor(e.at / W) - Math.floor(s.hero / W));
        if (d === 1) { s.hits++; s.hp -= e.dmg; continue; }
        let p = astar(walls, e.at, s.hero);
        if (MUT.swapped && p) { const q = astar(walls, s.hero, e.at); p = q && { next: q.prev!, cost: q.cost }; }
        const sight = MUT.sight9 ? 9 : MUT.sight7 ? 7 : 8;
        if (p && p.cost <= sight && (MUT.noBlock || !s.enemies.some(o => (o.alive || (MUT.deadBlocks && (o as any).dead && (o as any).diedAt === s.time)) && o !== e && (MUT.simultaneous ? (o as any).was : o.at) === p.next))) e.at = p.next;
      }
      for (const e of s.enemies) if ((e as any).dead && MUT.deadActs) e.alive = false;
      if (s.hp <= 0) s.state = 2;
    }
    if (s.state !== 0) s.ended = s.time;
  }
  s.foes = s.enemies.filter(e => e.alive).length;
}

export const columns = (s: State) => ({
  "@Hud.x": s.hero % W, "@Hud.y": Math.floor(s.hero / W), "@Hud.hp": s.hp, "@Hud.bag": s.bag.length, "@Hud.turn": s.turn, "@Hud.kills": s.kills,
  "@Hud.foes": s.foes, "@Hud.state": s.state, "@Hud.time": s.time, "@Hud.runs": s.runs, "!Hit": s.hits,
});

export const tickInput = (i: Input, k: number): Input => (k === 0 ? i : {});

const ACT: Record<string, Input> = { U: { up: true }, R: { right: true }, D: { down: true }, L: { left: true }, P: { drink: true } };
export function randomScript(r: () => number) {
  const segs: { ticks: number; input: Input }[] = [];
  const keys = "URDLURDLURDLP";
  for (let t = 0; t < 900;) {
    const x = r(), ticks = 1 + (x < 0.6 ? 0 : Math.floor(r() * 30));
    const input: Input = r() < 0.15 ? { ...ACT[keys[Math.floor(r() * keys.length)]], ...ACT[keys[Math.floor(r() * keys.length)]] } : ACT[keys[Math.floor(r() * keys.length)]];
    segs.push({ ticks, input }); t += ticks;
  }
  return segs;
}

// a path string: U R D L P (drink) one tick each, "." an idle tick, "9." nine idle ticks
export function moves(path: string) {
  const out: { ticks: number; input?: Input }[] = [];
  for (const m of path.matchAll(/(\d*)([URDLP.])/g)) {
    const n = m[1] ? +m[1] : 1;
    if (m[2] === ".") out.push({ ticks: n });
    else for (let k = 0; k < n; k++) out.push({ ticks: 1, input: ACT[m[2]] });
  }
  return out;
}
const ticksOf = (path: string) => moves(path).reduce((a, s) => a + s.ticks, 0);
export { ticksOf };

// scenario helper: the move string that walks the hero to each target cell in turn (BFS over walls and the
// locked door, re-planned every tick; an enemy in the way gets attacked, since moving into it is an attack).
// "P" in targets drinks; "+" bumps the door from the cell next to it.
export function plan(targets: ([number, number] | "P")[], prefix = "") {
  const s = reset();
  for (const seg of moves(prefix)) for (let k = 0; k < seg.ticks; k++) step(s, tickInput(seg.input ?? {}, k));
  let out = prefix;
  for (const t of targets) {
    if (t === "P") { step(s, { drink: true }); out += "P"; continue; }
    const goal = cell(t[0], t[1]);
    for (let guard = 0; s.hero !== goal && s.state === 0 && guard < 200; guard++) {
      const prev = new Map<number, number>([[s.hero, -1]]), q = [s.hero];
      while (q.length) { const c = q.shift()!; for (const [dx, dy] of [[0, -1], [1, 0], [0, 1], [-1, 0]]) { const nb = cell(c % W + dx, Math.floor(c / W) + dy); if (ch(nb) === "#" || prev.has(nb)) continue; prev.set(nb, c); q.push(nb); } }
      let k = goal; while (prev.get(k) !== s.hero) k = prev.get(k)!;
      const d = k - s.hero, m = d === -W ? "U" : d === 1 ? "R" : d === W ? "D" : "L";
      step(s, ACT[m]); out += m;
    }
  }
  return out;
}

// held-out scenarios (eval/models/build.ts fills in the expected values). Routes come from plan(); see the ticks
// printed by `bun eval/models/build.ts dungeon`.
const DOOR_ROUTE = "RRRDDLDDRRDDDDRRRRRRUUUULLLLDDLLRRUURRDDDDDDDD";       // two goblins, the key, the door, dies to the ogre at t46
const SWORD_ROUTE = "DDDDRRDDLLDDRRDLURRRRRUURRRRUUUULLLDDLLRRRUURRDDDDDDDDDRRD"; // sword first: one-hit goblins, wins at t58
const seq = (...parts: ({ ticks: number; input?: Input }[] | string)[]) => parts.flatMap(p => typeof p === "string" ? moves(p) : p);
const both = (a: Input, b: Input) => [{ ticks: 1, input: { ...a, ...b } }];
export const SCENARIOS = [
  { file: "basics", name: "start values; a wall bump, an empty drink and a blocked first action take no turn; moves do",
    script: seq(".", "U", both({ up: true }, { right: true }), both({ drink: true }, { right: true }), "P", "R", "L", both({ left: true }, { down: true }), "3."),
    checks: [["start-x", 0, "@Hud.x"], ["start-y", 0, "@Hud.y"], ["start-hp", 0, "@Hud.hp"], ["start-foes", 0, "@Hud.foes"], ["start-bag", 0, "@Hud.bag"], ["start-state", 0, "@Hud.state"],
      ["idle-tick-counts", 1, "@Hud.time"], ["idle-no-turn", 1, "@Hud.turn"], ["wall-no-turn", 2, "@Hud.turn"], ["wall-no-move", 2, "@Hud.y"],
      ["up-first-blocks-right", 3, "@Hud.x"], ["up-first-no-turn", 3, "@Hud.turn"], ["drink-first-blocks-right", 4, "@Hud.x"], ["empty-drink-no-turn", 5, "@Hud.turn"],
      ["moves-right", 6, "@Hud.x"], ["move-is-a-turn", 6, "@Hud.turn"], ["moves-left", 7, "@Hud.x"], ["left-before-down-blocked", 8, "@Hud.y"], ["left-blocked-no-turn", 8, "@Hud.turn"],
      ["no-hits", 8, "!Hit"], ["time-at-11", 11, "@Hud.time"]] },
  { file: "goblin", name: "a potion, then a goblin chases from 8 steps away; two hits kill it; a killed goblin doesn't strike back",
    script: seq("RRRDDLD", "DRRDD", "3."),
    checks: [["not-chasing-yet", 6, "@Hud.hp"], ["potion-picked", 9, "@Hud.bag"], ["goblin-adjacent-no-hit", 10, "!Hit"], ["exchange-hits", 11, "!Hit"], ["hero-hurt", 11, "@Hud.hp"],
      ["still-3-foes", 11, "@Hud.foes"], ["kill", 12, "@Hud.kills"], ["foes-after-kill", 12, "@Hud.foes"], ["dead-goblin-no-hit", 12, "!Hit"], ["hp-after-kill", 12, "@Hud.hp"],
      ["hero-stays-on-attack", 12, "@Hud.y"], ["turns", 12, "@Hud.turn"], ["quiet-after", 13, "!Hit"]] },
  { file: "door", name: "both goblins, the key, the door (opens, the hero stays), then the ogre kills the hero",
    script: seq(DOOR_ROUTE, "4."),
    checks: [["second-potion", 20, "@Hud.bag"], ["second-goblin-fight", 25, "!Hit"], ["second-kill", 26, "@Hud.kills"], ["one-foe-left", 26, "@Hud.foes"], ["key-picked", 32, "@Hud.bag"],
      ["at-door", 42, "@Hud.y"], ["door-opens-hero-stays", 43, "@Hud.y"], ["key-used", 43, "@Hud.bag"], ["door-is-a-turn", 43, "@Hud.turn"], ["through-door", 44, "@Hud.y"],
      ["ogre-hits-2", 45, "@Hud.hp"], ["ogre-and-hero-hit", 45, "!Hit"], ["dead-at-46", 46, "@Hud.state"], ["hp-0", 46, "@Hud.hp"], ["ogre-alive", 46, "@Hud.foes"], ["frozen-after-death", 50, "@Hud.turn"]] },
  { file: "restart", name: "the floor restarts on the 60th tick after the death tick; input during the pause and on the restart tick is ignored",
    script: seq(plan([[11, 7]], DOOR_ROUTE + "10.RRUP45.RR"), "DD2."),
    checks: [["lost", 46, "@Hud.state"], ["pause-ignores-input", 60, "@Hud.x"], ["pause-no-turns", 60, "@Hud.turn"], ["still-lost-105", 105, "@Hud.state"], ["runs-0-at-105", 105, "@Hud.runs"],
      ["restarted-106", 106, "@Hud.state"], ["runs-1", 106, "@Hud.runs"], ["back-at-start-x", 106, "@Hud.x"], ["back-at-start-y", 106, "@Hud.y"], ["hp-back", 106, "@Hud.hp"],
      ["foes-back", 106, "@Hud.foes"], ["bag-empty", 106, "@Hud.bag"], ["kills-cleared", 106, "@Hud.kills"], ["turns-cleared", 106, "@Hud.turn"], ["time-keeps-counting", 106, "@Hud.time"],
      ["first-move-after", 107, "@Hud.x"], ["turn-after", 107, "@Hud.turn"], ["goblin-again", 119, "@Hud.kills"], ["ogre-locked-in-hp", 126, "@Hud.hp"], ["ogre-locked-in-x", 126, "@Hud.x"], ["door-locked-again", 127, "@Hud.y"],
      ["locked-door-no-turn", 128, "@Hud.turn"]] },
  // mined with `bun eval/models/mine.ts dungeon <mutant>` (purposeful random walks), cut after the differences
  { file: "chase-a", name: "two goblins in a corridor: the second waits behind the first; a goblin killed this turn neither acts nor blocks",
    script: moves("DDDDRRDDLLDDRRRRRRUURRRRUURRRUUULRDDD3.D3.DL3.LLDDDD"),
    checks: [["hp-35", 35, "@Hud.hp"], ["one-hit-36", 36, "!Hit"], ["hp-36", 36, "@Hud.hp"], ["y-37", 37, "@Hud.y"], ["kills-37", 37, "@Hud.kills"], ["foes-37", 37, "@Hud.foes"], ["hp-40", 40, "@Hud.hp"]] },
  { file: "chase-b", name: "A* ties go to the lower f, then h, then cell number: the goblin's step decides when it strikes",
    script: moves("DDDDRRDDL3.L3.DDRDRRRPURRUURRRRUUUULLLLUUL3.LPRRRR"),
    checks: [["hp-38", 38, "@Hud.hp"], ["hits-39", 39, "!Hit"], ["hp-39", 39, "@Hud.hp"], ["hp-42", 42, "@Hud.hp"]] },
  { file: "door-wall", name: "the locked door is a wall for A*: the ogre stays in its room",
    script: moves("DDDDRRRRDDDDRRRRRRRRPP2."),
    checks: [["x-18", 18, "@Hud.x"], ["hp-18", 18, "@Hud.hp"], ["hits-18", 18, "!Hit"], ["x-19", 19, "@Hud.x"], ["hp-19", 19, "@Hud.hp"]] },
  { file: "drink", name: "drinking at 4 hp next to the ogre: capped at 6, then the ogre's hit",
    script: seq(DOOR_ROUTE.slice(0, 44), "P", "P", "P", "2."),
    checks: [["before-drink", 44, "@Hud.hp"], ["drink-capped-then-hit", 45, "@Hud.hp"], ["one-hit-only", 45, "!Hit"], ["potion-gone", 45, "@Hud.bag"], ["second-drink", 46, "@Hud.hp"],
      ["no-potion-left", 46, "@Hud.bag"], ["empty-drink-no-turn", 47, "@Hud.turn"], ["empty-drink-no-hit", 47, "!Hit"]] },
  { file: "sword", name: "the sword first: goblins die in one hit, a full bag, the door, the ogre in two hits, the exit",
    script: seq(SWORD_ROUTE, "5."),
    checks: [["sword-picked", 14, "@Hud.bag"], ["one-hit-kill", 33, "@Hud.kills"], ["follower-strikes", 33, "@Hud.hp"], ["bag-full", 39, "@Hud.bag"], ["sword-kills-second", 40, "@Hud.kills"],
      ["door-frees-a-slot", 51, "@Hud.bag"], ["ogre-two-hits", 54, "@Hud.kills"], ["no-foes", 54, "@Hud.foes"], ["won-at-58", 58, "@Hud.state"], ["won-hp", 58, "@Hud.hp"],
      ["won-frozen", 63, "@Hud.turn"]] },
  { file: "full-bag", name: "a full bag leaves a potion on the floor; after a drink the same potion is picked up",
    script: seq(SWORD_ROUTE.slice(0, 44), plan([[4, 5]], SWORD_ROUTE.slice(0, 44)).slice(44), "P", "L", "R", "2."),
    checks: [["bag-full-before", 58, "@Hud.bag"], ["full-bag-leaves-potion", 59, "@Hud.bag"], ["on-the-potion", 59, "@Hud.x"], ["drink-frees-a-slot", 60, "@Hud.bag"],
      ["drink-capped", 60, "@Hud.hp"], ["walked-off", 61, "@Hud.x"], ["picked-up-on-return", 62, "@Hud.bag"]] },
];

// the misreadings `bun eval/models/build.ts dungeon --mutants` checks the suite against
export const MUTANTS: Record<string, string> = {
  tieHigh: "A* breaks f/h ties toward the higher cell number",
  doorOpen: "the locked door is not a wall for A*", doorStays: "a restart leaves the door open", sight9: "chase at path length <= 9", sight7: "chase at path length < 8",
  noBlock: "enemies may share a cell", deadActs: "a goblin killed this turn still acts", deadBlocks: "a goblin killed this turn still blocks",
  simultaneous: "enemies block on start-of-turn cells", alwaysAct: "enemies act every tick, turn or not",
  restart59: "restart 59 ticks after", restart61: "restart 61 ticks after", lastWins: "the last pressed action counts", wallTurn: "a wall bump is a turn",
  noCap: "drinking is not capped at 6", doorMoves: "opening the door moves the hero into it", fullDestroys: "a full bag destroys the item", noSword: "the sword adds nothing",
};

// purposeful random scripts (mine.ts, crosscheck): walk to random floor cells, sometimes drink or wait
export function mineScript(r: () => number) {
  const floor: [number, number][] = [];
  for (let i = 0; i < W * H; i++) if (ch(i) !== "#") floor.push([i % W, Math.floor(i / W)]);
  const targets: ([number, number] | "P")[] = [];
  for (let k = 0; k < 14; k++) targets.push(r() < 0.15 ? "P" : floor[Math.floor(r() * floor.length)]);
  const path = plan(targets);
  return moves(path.replace(/([URDL])/g, m => (r() < 0.1 ? "3." : "") + m));
}
