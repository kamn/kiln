// An independent TypeScript model of eval/tasks/convoy/spec.md, written from the spec (not from the Kiln
// reference). Entity slots are only counted (a spawn needs a slot free since the start of the tick), never
// numbered: the grader reads entity 0 and the Shot count.
import { rng } from "../../kiln/runner/cubes";
export const MUT: Record<string, boolean> = {};
type Truck = { x: number; y: number; hp: number; alive: boolean };
type Turret = { truck: number; lx: number; ly: number; reload: number };
type Raider = { k: number; x: number; y: number; hp: number };
export type State = {
  money: number; kills: number; lost: number; shots: number; refused: number; state: number; time: number;
  trucks: Truck[]; turrets: Turret[]; raiders: Raider[]; used: number; fired: number; counts: { trucks: number; turrets: number; raiders: number };
};
export function reset(): State {
  const trucks = [{ x: 40, y: 100, hp: 3, alive: true }, { x: 40, y: 200, hp: 3, alive: true }];
  return { money: 40, kills: 0, lost: 0, shots: 0, refused: 0, state: 0, time: 0, trucks,
    turrets: [{ truck: 0, lx: 0, ly: -12, reload: 0 }, { truck: 1, lx: 0, ly: 12, reload: 0 }], raiders: [], used: 5, fired: 0,
    counts: { trucks: 2, turrets: 2, raiders: 0 } };
}
export type Input = { cursor?: [number, number]; build?: boolean };
const inBox = (t: Truck, x: number, y: number) => Math.abs(x - t.x) <= 16 && Math.abs(y - t.y) <= 16;

export function step(s: State, inp: Input) {
  s.time++; s.fired = 0;
  if (s.state !== 0) return;
  let free = 14 - s.used; // slots free since the start of the tick
  const gone = new Set<object>();
  // 2. drive (turret positions are derived: truck + local)
  for (const t of s.trucks) if (t.alive) t.x++;
  const tpos = (u: Turret) => { const t = s.trucks[u.truck]; return MUT.staleTurret ? [t.x - 1 + u.lx, t.y + u.ly] : [t.x + u.lx, t.y + u.ly]; };
  // 3. raiders move
  for (const r of s.raiders) r.x -= 3;
  // 4. shoot: all pick from the same raiders, then the shots land
  const hits: Raider[] = [];
  for (const u of s.turrets) {
    if (u.reload > 0) u.reload--;
    if (u.reload > 0) continue;
    const [px, py] = tpos(u);
    let best: Raider | null = null, bd = 0;
    for (const r of s.raiders) {
      const d = (r.x - px) ** 2 + (r.y - py) ** 2;
      if (MUT.strictRange ? d >= 10000 : d > 10000) continue;
      if (!best || d < bd || (d === bd && (MUT.tieLater ? r.k > best.k : r.k < best.k))) { best = r; bd = d; }
    }
    if (!best) continue;
    hits.push(best); u.reload = MUT.reload16 ? 16 : 15; s.shots++; s.fired++;
    if (MUT.sequential) { best.hp--; if (best.hp <= 0) { s.raiders = s.raiders.filter(r => r !== best); gone.add(best); s.money += 5; s.kills++; } }
  }
  if (!MUT.sequential) {
    for (const r of hits) r.hp--;
    for (const r of s.raiders) if (r.hp <= 0) { gone.add(r); s.money += 5; s.kills++; }
    if (!MUT.deadRams) s.raiders = s.raiders.filter(r => r.hp > 0);
  }
  // 5. rams
  for (const r of [...s.raiders]) {
    const t = s.trucks.find(t => t.alive && inBox(t, r.x, r.y));
    if (!t) continue;
    if (MUT.deadRams && r.hp <= 0) { /* a killed raider rams too */ }
    s.raiders = s.raiders.filter(q => q !== r); gone.add(r); s.lost++; t.hp--;
    if (t.hp <= 0 && t.alive) {
      t.alive = MUT.deadTruckBuild ? true : false; (t as any).dying = true; gone.add(t);
      const ti = s.trucks.indexOf(t);
      for (const u of s.turrets.filter(u => u.truck === ti)) gone.add(u);
      s.turrets = s.turrets.filter(u => u.truck !== ti || MUT.orphans);
    }
  }
  if (MUT.deadRams) s.raiders = s.raiders.filter(r => r.hp > 0);
  // 6. build
  if (inp.build && inp.cursor) {
    const [x, y] = inp.cursor, ti = s.trucks.findIndex(t => t.alive && inBox(t, x, y));
    if (ti >= 0 && s.turrets.filter(u => u.truck === ti).length < 3 && s.money >= 20) {
      if (free > 0 || MUT.reuseNow && free + gone.size > 0) { free--; s.money -= 20; s.turrets.push({ truck: ti, lx: Math.floor(x) - s.trucks[ti].x, ly: Math.floor(y) - s.trucks[ti].y, reload: 0 }); }
      else { s.refused++; if (MUT.refusedPays) s.money -= 20; }
    }
  }
  for (const t of s.trucks) if ((t as any).dying) { t.alive = false; if (!MUT.orphans) s.turrets = s.turrets.filter(u => u.truck !== s.trucks.indexOf(t)); }
  // 7. spawn
  const k = (s.time - 20) / 20;
  if (Number.isInteger(k) && k >= 0 && k <= 16) {
    if (free > 0 || MUT.reuseNow && free + gone.size > 0) { free--; s.raiders.push({ k, x: 700, y: k % 2 ? 210 : 90, hp: 3 }); }
    else s.refused++;
  }
  // 8. end
  const trucks = s.trucks.filter(t => t.alive).length;
  s.counts = { trucks, turrets: MUT.countDying ? s.turrets.length + [...gone].filter(g => "lx" in (g as object)).length : s.turrets.length, raiders: s.raiders.length };
  s.used = 1 + trucks + s.turrets.length + s.raiders.length;
  if (trucks === 0) s.state = 2;
  else if (s.trucks.find(t => t.alive)!.x >= 400) s.state = 1;
}

export const columns = (s: State) => ({
  "Base.money": s.money, "Base.kills": s.kills, "Base.lost": s.lost, "Base.trucks": s.counts.trucks, "Base.turrets": s.counts.turrets,
  "Base.raiders": s.counts.raiders, "Base.shots": s.shots, "Base.refused": s.refused, "Base.state": s.state, "Base.time": s.time, "!Shot": s.fired,
});
export const tickInput = (i: Input, k: number): Input => (k === 0 ? i : { ...i, build: false });

// random scripts: clicks near the trucks (where they will be) or anywhere
export function randomScript(r: () => number) {
  const segs: { ticks: number; input: Input }[] = [];
  for (let t = 0; t < 420;) {
    const ticks = 1 + Math.floor(r() * 25), near = r() < 0.7, x = 40 + t + 1, y = r() < 0.5 ? 100 : 200;
    segs.push({ ticks, input: { cursor: near ? [x + r() * 40 - 20, y + r() * 40 - 20] : [r() * 960, r() * 540], build: r() < 0.6 } });
    t += ticks;
  }
  return segs;
}

export const MUTANTS: Record<string, string> = {
  staleTurret: "turrets shoot from last tick's position", strictRange: "range is < 10000",
  reload16: "reload 16", sequential: "turrets fire one after another (no overkill)", deadRams: "a raider killed this tick still rams",
  deadTruckBuild: "a truck destroyed this tick can still get a turret", orphans: "a destroyed truck's turrets stay",
  reuseNow: "slots freed this tick are reused at once", refusedPays: "a refused build still costs 20", countDying: "turrets of a truck destroyed this tick still count",
};

// scenario helper: clicks [tick, "A" | "B" | [x, y], dx, dy] on a truck's box (its position on that tick is
// (40 + tick, 100 | 200) while it drives) or at a fixed point; idle until `end`
export function clicks(list: [number, "A" | "B" | [number, number], number?, number?][], end: number) {
  const segs: { ticks: number; input?: Input }[] = [];
  let t = 0;
  for (const [at, who, dx = 0, dy = 0] of list) {
    if (at - 1 > t) segs.push({ ticks: at - 1 - t });
    const p: [number, number] = Array.isArray(who) ? who : [40 + at + dx, (who === "A" ? 100 : 200) + dy];
    segs.push({ ticks: 1, input: { cursor: p, build: true } });
    t = at;
  }
  if (end > t) segs.push({ ticks: end - t });
  return segs;
}

// held-out scenarios (eval/models/build.ts fills in the expected values)
export const SCENARIOS = [
  { file: "idle", name: "no input: the first turrets alone; raiders ram, truck A goes down with its turret, then B; lost; then only the clock",
    script: clicks([], 300),
    checks: [["start-money", 0, "Base.money"], ["start-trucks", 0, "Base.trucks"], ["start-turrets", 0, "Base.turrets"], ["start-raiders", 0, "Base.raiders"],
      ["no-raider-19", 19, "Base.raiders"], ["first-raider-20", 20, "Base.raiders"], ["no-shot-155", 155, "Base.shots"], ["first-shot-156", 156, "!Shot"],
      ["two-shots-171", 171, "!Shot"], ["shots-171", 171, "Base.shots"], ["no-ram-175", 175, "Base.lost"], ["first-ram", 176, "Base.lost"], ["rams-221", 221, "Base.lost"],
      ["a-destroyed", 236, "Base.trucks"], ["its-turret-gone", 236, "Base.turrets"], ["raiders-236", 236, "Base.raiders"], ["still-driving-250", 250, "Base.state"],
      ["lost-251", 251, "Base.state"], ["no-trucks", 251, "Base.trucks"], ["no-turrets", 251, "Base.turrets"], ["frozen-lost", 300, "Base.lost"], ["frozen-raiders", 300, "Base.raiders"],
      ["clock-runs", 300, "Base.time"]] },
  { file: "build", name: "building: a click in a box (the edge counts), no money, outside a box, a fourth turret refused by the 3-per-truck cap",
    script: clicks([[1, "A", 5, 8], [2, "B", 16, -16], [3, "A"], [4, "A", 17, 0], [168, "B", 0, 0], [186, "A", 0, -16], [187, "A", -16, 0], [216, "A", 3, 3], [230, "A", 0, 0]], 380),
    checks: [["built-a", 1, "Base.turrets"], ["paid", 1, "Base.money"], ["edge-builds", 2, "Base.turrets"], ["broke", 3, "Base.turrets"], ["broke-money", 3, "Base.money"],
      ["kills-by-170", 170, "Base.kills"], ["money-170", 170, "Base.money"], ["late-build", 187, "Base.turrets"], ["cap-3", 216, "Base.turrets"], ["cap-money", 216, "Base.money"],
      ["no-losses", 360, "Base.lost"], ["arrived", 360, "Base.state"], ["not-yet-359", 359, "Base.state"], ["kills-360", 360, "Base.kills"], ["shots-360", 360, "Base.shots"],
      ["frozen-shots", 380, "Base.shots"]] },
  { file: "pool", name: "the 14 slots: a raider and builds refused while full; a slot freed this tick is free only from the next",
    script: clicks([[1, "A", 5, 8], [165, "B"], [170, "B"], [171, "B"]], 200),
    checks: [["used-up-160", 160, "Base.raiders"], ["build-refused", 165, "Base.refused"], ["refused-keeps-money", 165, "Base.money"], ["refused-no-turret", 165, "Base.turrets"],
      ["freed-this-tick", 170, "Base.refused"], ["kill-170", 170, "Base.kills"], ["built-171", 171, "Base.turrets"], ["paid-171", 171, "Base.money"], ["raider-refused-180", 180, "Base.refused"],
      ["raiders-180", 180, "Base.raiders"]] },
  { file: "wreck", name: "a truck destroyed this tick takes its turret along, can't be built on in the same tick; the other truck can",
    script: clicks([[236, "A"], [237, "B"]], 300),
    checks: [["a-down", 236, "Base.trucks"], ["turrets-236", 236, "Base.turrets"], ["no-build-on-wreck", 236, "Base.money"], ["b-builds", 237, "Base.turrets"], ["b-paid", 237, "Base.money"],
      ["b-holds-251", 251, "Base.state"], ["kills-300", 300, "Base.kills"], ["lost-300", 300, "Base.lost"], ["state-300", 300, "Base.state"]] },
  // mined with `bun eval/models/mine.ts convoy <mutant>` (random clicks near the trucks), cut after the differences
  { file: "aim", name: "turrets shoot from where their truck is this tick (after the drive)", script: fromSeed(326, 190),
    checks: [["shot-152", 152, "!Shot"], ["shots-152", 152, "Base.shots"], ["no-shot-153", 153, "!Shot"], ["kill-158", 158, "Base.kills"], ["raiders-158", 158, "Base.raiders"], ["shots-182", 182, "Base.shots"]] },
  { file: "range", name: "range is inclusive: dx^2 + dy^2 = 10000 is in range", script: fromSeed(101, 190),
    checks: [["shots-153", 153, "Base.shots"], ["shot-153", 153, "!Shot"], ["no-shot-154", 154, "!Shot"], ["shots-183", 183, "Base.shots"]] },
  { file: "overkill", name: "turrets pick their targets together: two may shoot the same raider on one tick", script: fromSeed(599, 185),
    checks: [["shots-on-171", 171, "!Shot"], ["shots-171", 171, "Base.shots"], ["shots-177", 177, "Base.shots"], ["money-185", 185, "Base.money"]] },
  { file: "no-ram", name: "a raider shot dead this tick doesn't ram", script: fromSeed(156, 190),
    checks: [["kills-176", 176, "Base.kills"], ["lost-176", 176, "Base.lost"], ["lost-180", 180, "Base.lost"], ["raiders-176", 176, "Base.raiders"]] },
  { file: "cascade", name: "a destroyed truck's turrets go with it (and stop shooting)", script: fromSeed(597, 250),
    checks: [["trucks-236", 236, "Base.trucks"], ["turrets-236", 236, "Base.turrets"], ["turrets-240", 240, "Base.turrets"], ["shots-250", 250, "Base.shots"]] },
];

// a random script as mine.ts and crosscheck.ts make it (seed s), cut after `ticks` ticks: for mined scenarios
export function fromSeed(seed: number, ticks: number) {
  const r = rng(seed * 7919); for (let k = 0; k < 20; k++) r();
  const out: { ticks: number; input?: Input }[] = [];
  let t = 0;
  for (const seg of randomScript(r)) { if (t >= ticks) break; const n = Math.min(seg.ticks, ticks - t); out.push({ ...seg, ticks: n }); t += n; }
  return out;
}
