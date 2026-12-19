// An independent TypeScript model of eval/tasks/platformer/spec.md, written from the spec (not from the Kiln
// reference). eval/crosscheck.ts plays it and a Kiln candidate on the same scripts and compares the fixed
// columns every tick; the held-out scenarios' expected values were computed with it.
export const MAP = [
  "################",
  "#..............#",
  "#.............G#",
  "#.......o..#####",
  "#......####....#",
  "#..............#",
  "#..o..===..##..#",
  "#P.........##..#",
  "####o###########",
  "####.###########",
];
const T = 16, W = 10, H = 14, RUN = 2, MAXFALL = 6, JUMP = 9, COYOTE = 6, BUFFER = 8, X0 = 20, Y0 = 114, COINS = 3;
const tile = (c: number, r: number) => (r < 0 || r >= MAP.length || c < 0 || c >= 16 ? "." : MAP[r][c]);
const overlaps = (x: number, y: number, c: number, r: number) => x < T * c + T && x + W > T * c && y < T * r + T && y + H > T * r;
// tiles the box covers
const cover = (x: number, y: number) => {
  const out: [number, number][] = [];
  for (let r = Math.floor(y / T); r <= Math.floor((y + H - 1) / T); r++) for (let c = Math.floor(x / T); c <= Math.floor((x + W - 1) / T); c++) out.push([c, r]);
  return out;
};

export type State = { x: number; y: number; vy: number; coins: number; won: number; deaths: number; coyote: number; buffer: number; taken: Set<string> };
export type Input = { left?: boolean; right?: boolean; jump?: boolean };
export const reset = (): State => ({ x: X0, y: Y0, vy: 0, coins: 0, won: 0, deaths: 0, coyote: 0, buffer: 0, taken: new Set() });
export const columns = (s: State) => ({ "Player.x": s.x, "Player.y": s.y, "Player.vy": s.vy, "Player.coins": s.coins, "Player.won": s.won, "Player.deaths": s.deaths });

export function step(s: State, i: Input) {
  // 1-2 buffer and jump
  if (i.jump) s.buffer = BUFFER; else if (s.buffer > 0) s.buffer--;
  if (s.buffer > 0 && s.coyote > 0) { s.vy = -JUMP; s.buffer = 0; s.coyote = 0; }
  // 3 horizontal
  const vx = i.right && !i.left ? RUN : i.left && !i.right ? -RUN : 0;
  s.x += vx;
  for (const [c, r] of cover(s.x, s.y)) if (tile(c, r) === "#") { s.x = vx > 0 ? T * c - W : T * c + T; break; }
  // 4-5 gravity, vertical
  s.vy = Math.min(s.vy + 1, MAXFALL);
  const oldBottom = s.y + H;
  s.y += s.vy;
  let grounded = false;
  if (s.vy > 0) {
    for (const [c, r] of cover(s.x, s.y)) {
      const t = tile(c, r);
      if (t === "#" || (t === "=" && oldBottom <= T * r && s.y + H > T * r)) { s.y = T * r - H; s.vy = 0; grounded = true; break; }
    }
  } else if (s.vy < 0) {
    for (const [c, r] of cover(s.x, s.y)) if (tile(c, r) === "#") { s.y = T * r + T; s.vy = 0; break; }
  }
  // 6 coyote
  if (grounded) s.coyote = COYOTE; else if (s.coyote > 0) s.coyote--;
  // 7 pit
  if (s.y >= T * MAP.length) { s.deaths++; s.x = X0; s.y = Y0; s.vy = 0; s.coyote = 0; s.buffer = 0; }
  // 8-9 coins, goal
  for (let r = 0; r < MAP.length; r++) for (let c = 0; c < 16; c++) {
    if (MAP[r][c] === "o" && !s.taken.has(`${c},${r}`) && overlaps(s.x, s.y, c, r)) { s.taken.add(`${c},${r}`); s.coins++; }
    if (MAP[r][c] === "G" && s.coins === COINS && overlaps(s.x, s.y, c, r)) s.won = 1;
  }
}

// random scripts for eval/crosscheck.ts: runs of held keys, with a jump press now and then
export function randomScript(r: () => number) {
  const segs: { ticks: number; input: Input }[] = [];
  for (let t = 0; t < 900;) {
    const ticks = 1 + Math.floor(r() * 24), k = r();
    segs.push({ ticks, input: { left: k < 0.3 || k > 0.9, right: k > 0.55, jump: r() < 0.5 } });
    t += ticks;
  }
  return segs;
}

// the input for tick k of a script segment: held keys every tick, a press only on the first (as kiln grade does)
export const tickInput = (i: Input, k: number): Input => (k === 0 ? i : { ...i, jump: false });

// held-out scenarios (eval/models/build.ts fills in the expected values)
const R = { right: true }, L = { left: true }, J = { jump: true }, RJ = { right: true, jump: true };
// from reset: jump for coin a, clear the pit, land on the one-way platform from above, jump past the ledge's
// side onto it (coin b), bump the ceiling, land on the goal platform, walk into the goal (118 ticks)
const ROUTE = [{ ticks: 10, input: R }, { ticks: 20, input: RJ }, { ticks: 12, input: RJ }, { ticks: 3, input: L }, { ticks: 30, input: RJ }, { ticks: 20, input: RJ }, { ticks: 23, input: R }];
export const SCENARIOS = [
  { file: "move", name: "stand, jump straight up, run right, both keys, run into the left wall",
    script: [{ ticks: 3 }, { ticks: 1, input: J }, { ticks: 20 }, { ticks: 10, input: R }, { ticks: 5, input: { left: true, right: true } }, { ticks: 30, input: L }],
    checks: [["start-x", 0, "Player.x"], ["start-y", 0, "Player.y"], ["stands-still", 3, "Player.y"], ["stands-vy-0", 3, "Player.vy"],
      ["jump-launches-y", 4, "Player.y"], ["jump-launches-vy", 4, "Player.vy"], ["apex-y", 12, "Player.y"], ["apex-vy", 12, "Player.vy"],
      ["fall-speed-capped", 19, "Player.vy"], ["airborne-at-20", 20, "Player.y"], ["lands-on-floor", 21, "Player.y"], ["landing-stops-fall", 21, "Player.vy"],
      ["runs-right", 34, "Player.x"], ["both-keys-cancel", 39, "Player.x"], ["left-wall-stops", 69, "Player.x"]] },
  { file: "buffer-start", name: "jump pressed on the first tick (still in the air after reset) is buffered: jumps on tick 2",
    script: [{ ticks: 1, input: J }, { ticks: 5 }],
    checks: [["no-jump-on-tick-1", 1, "Player.vy"], ["buffered-jump-tick-2", 2, "Player.vy"]] },
  { file: "buffer-edge", name: "pressed 7 ticks before the first tick it can jump: the buffered jump happens",
    script: [{ ticks: 3 }, { ticks: 1, input: J }, { ticks: 10 }, { ticks: 1, input: J }, { ticks: 20 }],
    checks: [["lands-first", 21, "Player.y"], ["buffered-jump-fires", 22, "Player.vy"], ["buffered-jump-rises", 22, "Player.y"], ["buffered-jump-apex", 30, "Player.y"]] },
  { file: "buffer-expired", name: "pressed 8 ticks before the first tick it can jump: the buffer has run out",
    script: [{ ticks: 3 }, { ticks: 1, input: J }, { ticks: 9 }, { ticks: 1, input: J }, { ticks: 12 }],
    checks: [["expired-no-jump", 22, "Player.vy"], ["expired-stays-down", 25, "Player.y"]] },
  { file: "coyote-ok", name: "run off the edge into the pit, jump on the 6th tick after the last grounded tick",
    script: [{ ticks: 26, input: R }, { ticks: 1, input: RJ }, { ticks: 20, input: R }],
    checks: [["walks-off-edge", 22, "Player.y"], ["coyote-jump", 27, "Player.vy"], ["coyote-jump-rises", 27, "Player.y"], ["survives", 47, "Player.deaths"]] },
  { file: "coyote-late", name: "jump 7 ticks after the last grounded tick: too late; fall, die, respawn with the pit coin; the buffered press is dropped",
    script: [{ ticks: 27, input: R }, { ticks: 1, input: RJ }, { ticks: 8, input: R }, { ticks: 10 }],
    checks: [["late-no-jump", 28, "Player.vy"], ["pit-coin", 25, "Player.coins"], ["alive-at-31", 31, "Player.deaths"], ["dies-at-32", 32, "Player.deaths"],
      ["respawn-x", 32, "Player.x"], ["respawn-y", 32, "Player.y"], ["coin-kept", 32, "Player.coins"], ["buffer-cleared", 34, "Player.vy"], ["buffer-cleared-y", 36, "Player.y"]] },
  { file: "oneway", name: "jump up through the one-way platform, land on it, stand on it, walk off it",
    script: [{ ticks: 10, input: R }, { ticks: 1, input: RJ }, { ticks: 28, input: R }, { ticks: 1, input: J }, { ticks: 20 }, { ticks: 10, input: L }, { ticks: 20 }],
    checks: [["under-platform", 39, "Player.x"], ["passes-up-through", 42, "Player.y"], ["apex-above-platform", 48, "Player.y"], ["still-falling-at-50", 50, "Player.y"],
      ["lands-on-top", 51, "Player.y"], ["stands-on-it", 60, "Player.vy"], ["walks-off-falls", 66, "Player.y"], ["back-on-floor", 73, "Player.y"]] },
  { file: "ledge", name: "jump under the solid ledge: up through the one-way, head bump, land on the one-way",
    script: [{ ticks: 10, input: R }, { ticks: 1, input: RJ }, { ticks: 46, input: R }, { ticks: 1, input: J }, { ticks: 20 }],
    checks: [["below-ledge", 63, "Player.y"], ["head-bump-snaps", 64, "Player.y"], ["head-bump-stops", 64, "Player.vy"], ["falls-after-bump", 65, "Player.y"], ["lands-on-oneway", 66, "Player.y"]] },
  { file: "route", name: "the long route with 2 coins: the side of the ledge blocks, ceiling bump, goal without all coins",
    script: ROUTE,
    checks: [["coin-a", 11, "Player.coins"], ["crosses-pit-lands-oneway", 42, "Player.y"], ["blocked-by-ledge-side", 48, "Player.x"], ["on-ledge", 57, "Player.y"],
      ["coin-b", 60, "Player.coins"], ["ceiling-bump", 82, "Player.y"], ["on-goal-platform", 88, "Player.y"], ["at-goal", 110, "Player.x"],
      ["goal-needs-all-coins", 118, "Player.won"], ["right-wall", 118, "Player.x"]] },
  { file: "win", name: "fall in the pit for coin c, then the long route: all three coins, the goal is reached",
    script: [{ ticks: 32, input: R }, { ticks: 2 }, ...ROUTE, { ticks: 30, input: L }],
    checks: [["died-once", 34, "Player.deaths"], ["coin-c", 34, "Player.coins"], ["all-coins", 141, "Player.coins"], ["not-won-before-goal", 141, "Player.won"],
      ["won-on-touching-goal", 142, "Player.won"], ["won-stays", 182, "Player.won"], ["still-moves-after-win", 182, "Player.x"]] },
];
