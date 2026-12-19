// An independent TypeScript model of eval/tasks/towers/spec.md, written from the spec (not from the Kiln
// reference). eval/crosscheck.ts compares it with a Kiln candidate; eval/models/build.ts computes the held-out
// scenarios' expected values with it.
const WAYPOINTS = [[20, 60], [220, 60], [220, 220], [380, 220], [380, 100], [460, 100]];
const LENGTH = 720, COST = 20, RANGE2 = 3600, RELOAD = 10, LIVES = 5, MONEY = 60;
// tick -> [hp, speed, bounty]
const WAVES: Record<number, [number, number, number]> = {};
for (const t of [20, 40, 60, 80]) WAVES[t] = [3, 2, 4];
for (const t of [300, 315, 330, 345]) WAVES[t] = [6, 3, 6];
for (const t of [347, 362]) WAVES[t] = [1, 4, 10];
const TOTAL = Object.keys(WAVES).length;

export function pos(d: number) { // the point at distance d along the path
  for (let k = 0; k < WAYPOINTS.length - 1; k++) {
    const [ax, ay] = WAYPOINTS[k], [bx, by] = WAYPOINTS[k + 1], len = Math.abs(bx - ax) + Math.abs(by - ay);
    if (d <= len) return [ax + Math.sign(bx - ax) * d, ay + Math.sign(by - ay) * d];
    d -= len;
  }
  return WAYPOINTS[WAYPOINTS.length - 1];
}
// cells the path runs through
const PATH = new Set<string>();
for (let k = 0; k < WAYPOINTS.length - 1; k++) for (let d = 0; d <= 200; d += 20) {
  const [ax, ay] = WAYPOINTS[k], [bx, by] = WAYPOINTS[k + 1], len = Math.abs(bx - ax) + Math.abs(by - ay);
  if (d > len) break;
  PATH.add(`${Math.floor((ax + Math.sign(bx - ax) * d) / 40)},${Math.floor((ay + Math.sign(by - ay) * d) / 40)}`);
}

type Enemy = { d: number; hp: number; speed: number; bounty: number; id: number };
type Tower = { cx: number; cy: number; cool: number };
export type State = { money: number; lives: number; kills: number; spawned: number; time: number; state: number; towers: number; alive: number; enemies: Enemy[]; built: Tower[] };
export type Input = { cursor?: [number, number]; place?: boolean };
export const reset = (): State => ({ money: MONEY, lives: LIVES, kills: 0, spawned: 0, time: 0, state: 0, towers: 0, alive: 0, enemies: [], built: [] });
export const columns = (s: State) => ({ "Base.money": s.money, "Base.lives": s.lives, "Base.kills": s.kills, "Base.spawned": s.spawned, "Base.time": s.time, "Base.state": s.state, "Base.towers": s.towers, "Base.alive": s.alive });

export function step(s: State, i: Input) {
  s.time++;
  if (s.state !== 0) return;
  // move; leaks
  for (const e of s.enemies) e.d += e.speed;
  s.lives -= s.enemies.filter(e => e.d >= LENGTH).length;
  s.enemies = s.enemies.filter(e => e.d < LENGTH);
  // towers: reload, pick targets (all from the same state), then all shots land, then the dead go
  const shots: Enemy[] = [];
  for (const t of s.built) {
    if (t.cool > 0) t.cool--;
    if (t.cool > 0) continue;
    const [tx, ty] = [40 * t.cx + 20, 40 * t.cy + 20];
    const inRange = s.enemies.filter(e => { const [x, y] = pos(e.d); return (x - tx) ** 2 + (y - ty) ** 2 <= RANGE2; });
    if (!inRange.length) continue;
    shots.push(inRange.reduce((a, b) => (b.d > a.d || (b.d === a.d && b.id < a.id) ? b : a)));
    t.cool = RELOAD;
  }
  for (const e of shots) e.hp--;
  for (const e of s.enemies) if (e.hp <= 0) { s.money += e.bounty; s.kills++; }
  s.enemies = s.enemies.filter(e => e.hp > 0);
  // build
  if (i.place && i.cursor) {
    const [x, y] = i.cursor, cx = Math.floor(x / 40), cy = Math.floor(y / 40);
    if (x >= 0 && y >= 0 && cx < 12 && cy < 8 && !PATH.has(`${cx},${cy}`) && !s.built.some(t => t.cx === cx && t.cy === cy) && s.money >= COST) {
      s.money -= COST; s.towers++; s.built.push({ cx, cy, cool: 0 });
    }
  }
  // spawn
  const w = WAVES[s.time];
  if (w) { s.enemies.push({ d: 0, hp: w[0], speed: w[1], bounty: w[2], id: s.spawned }); s.spawned++; }
  // end
  s.alive = s.enemies.length;
  if (s.lives <= 0) s.state = 2;
  else if (s.spawned === TOTAL && s.alive === 0) s.state = 1;
}

// the input for tick k of a script segment: the point every tick, a press only on the first (as kiln grade does)
export const tickInput = (i: Input, k: number): Input => (k === 0 ? i : { ...i, place: false });

// random scripts for eval/crosscheck.ts: clicks at random spots (half of them on the grid), long waits
export function randomScript(r: () => number) {
  const segs: { ticks: number; input: Input }[] = [];
  for (let t = 0; t < 900;) {
    const ticks = 1 + Math.floor(r() * 40), grid = r() < 0.7;
    segs.push({ ticks, input: { cursor: grid ? [r() * 480, r() * 320] : [r() * 960 - 20, r() * 540 - 20], place: r() < 0.6 } });
    t += ticks;
  }
  return segs;
}

// held-out scenarios (eval/models/build.ts fills in the expected values)
const at = (x: number, y: number) => ({ cursor: [x, y] as [number, number], place: true });
export const SCENARIOS = [
  { file: "idle", name: "no towers: every enemy leaks; lost on the tick lives reach 0; then only the clock runs",
    script: [{ ticks: 620 }],
    checks: [["start-money", 0, "Base.money"], ["start-lives", 0, "Base.lives"], ["nothing-before-20", 19, "Base.spawned"], ["first-spawn-20", 20, "Base.spawned"],
      ["alive-after-spawn", 20, "Base.alive"], ["wave-1-spawned", 80, "Base.spawned"], ["all-spawned", 370, "Base.spawned"],
      ["no-leak-at-379", 379, "Base.lives"], ["leak-at-380", 380, "Base.lives"], ["wave-1-leaked", 440, "Base.lives"], ["still-playing-526", 526, "Base.state"],
      ["lost-at-527", 527, "Base.state"], ["lives-at-527", 527, "Base.lives"], ["alive-at-527", 527, "Base.alive"],
      ["frozen-lives", 620, "Base.lives"], ["frozen-alive", 620, "Base.alive"], ["clock-runs", 620, "Base.time"]] },
  { file: "build", name: "placing: path cells, off-grid, x just below 0, no pointer, a free cell, an occupied cell, the last cell, money",
    script: [{ ticks: 1, input: at(100, 60) }, { ticks: 1, input: at(480, 100) }, { ticks: 1, input: at(-0.5, 100) }, { ticks: 1, input: { place: true } },
      { ticks: 1, input: at(100, 100) }, { ticks: 1, input: at(119.5, 80) }, { ticks: 1, input: at(479.5, 319.5) }, { ticks: 1, input: at(200, 0) },
      { ticks: 1, input: at(300, 300) }, { ticks: 5 }],
    checks: [["path-cell-refused", 1, "Base.towers"], ["right-of-grid-refused", 2, "Base.money"], ["negative-x-refused", 3, "Base.towers"], ["no-pointer-refused", 4, "Base.towers"],
      ["free-cell-builds", 5, "Base.towers"], ["build-costs-20", 5, "Base.money"], ["occupied-refused", 6, "Base.towers"], ["last-cell-builds", 7, "Base.towers"],
      ["exact-money-builds", 8, "Base.towers"], ["money-spent", 8, "Base.money"], ["broke-refused", 9, "Base.towers"]] },
  { file: "fire", name: "one tower by the start: reloads every 10 ticks, shoots the enemy furthest along, kills pay the bounty",
    script: [{ ticks: 1, input: at(70, 10) }, { ticks: 460 }],
    checks: [["first-kill-not-yet", 40, "Base.kills"], ["first-kill-41", 41, "Base.kills"], ["bounty-paid", 41, "Base.money"], ["alive-after-kill", 41, "Base.alive"],
      ["second-kill-not-yet", 70, "Base.kills"], ["second-kill-71", 71, "Base.kills"], ["third-kill-not-yet", 100, "Base.kills"], ["third-kill-101", 101, "Base.kills"],
      ["fourth-escapes", 440, "Base.lives"], ["kills-after-wave-1", 440, "Base.kills"]] },
  { file: "late-build", name: "a tower placed while an enemy is in range fires from the next tick on",
    script: [{ ticks: 24 }, { ticks: 1, input: at(70, 10) }, { ticks: 40 }],
    checks: [["no-kill-at-45", 45, "Base.kills"], ["money-at-45", 45, "Base.money"], ["kill-at-46", 46, "Base.kills"], ["money-at-46", 46, "Base.money"]] },
  { file: "overkill", name: "two towers shoot the same furthest enemy on the same tick: the second shot is wasted",
    script: [{ ticks: 99 }, { ticks: 1, input: at(260, 60) }, { ticks: 8 }, { ticks: 1, input: at(180, 20) }, { ticks: 60 }],
    checks: [["one-kill-at-120", 120, "Base.kills"], ["kills-at-130", 130, "Base.kills"], ["money-at-130", 130, "Base.money"], ["alive-at-130", 130, "Base.alive"], ["kills-at-150", 150, "Base.kills"]] },
  { file: "tie", name: "two enemies at the same distance: the one spawned first is the target",
    script: [{ ticks: 351 }, { ticks: 1, input: at(20, 20) }, { ticks: 20 }],
    checks: [["tie-shot-no-kill", 353, "Base.kills"], ["tie-money", 353, "Base.money"], ["scout-killed-363", 363, "Base.kills"], ["money-at-363", 363, "Base.money"]] },
  { file: "carry", name: "one tower after the first corner: a kill one tick before the end, leaks at exact distances, lost when lives reach exactly 0",
    script: [{ ticks: 1, input: at(260, 140) }, { ticks: 620 }],
    checks: [["kill-before-the-end", 439, "Base.kills"], ["lives-at-539", 539, "Base.lives"], ["speed-3-leak-at-540", 540, "Base.lives"], ["alive-at-540", 540, "Base.alive"],
      ["leak-at-555", 555, "Base.lives"], ["playing-at-569", 569, "Base.state"], ["lost-at-zero-lives", 570, "Base.state"], ["lives-zero", 570, "Base.lives"], ["frozen-after-loss", 620, "Base.lives"]] },
  { file: "range", name: "a tower exactly 60 px from the path's first corner: in range at distance 60 (inclusive)",
    script: [{ ticks: 1, input: at(250, 50) }, { ticks: 200 }],
    checks: [["kill-at-130", 130, "Base.kills"], ["no-kill-at-129", 129, "Base.kills"], ["money-at-130", 130, "Base.money"]] },
];
