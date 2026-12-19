// eval/tasks/pegs/spec.md has no TypeScript model: Box3D can't be predicted exactly outside Box3D. Its held-out
// scenarios are written here by hand from the spec and the geometry, and every check is robust to how the
// solver builds its world (body creation order, its own counters): exact counts where the geometry decides them
// (a ball dropped in a free outer column falls without touching anything; the paddle at x = -4 is under a ball
// dropped at x = -4), the order of events relative to a mark (score one tick after the step with the contact),
// conditions that must never hold (a refused drop leaves no body behind, so nothing ever touches the top peg),
// and determinism (the state hash after a snapshot restore and replay equals the first pass).
// `bun eval/models/pegs.ts` writes eval/heldout/pegs/*.scenario.json.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const B = (f: string) => `Board.${f}`;
const at = (label: string, t: number, f: string, value: number, op = "==") => ({ label, at: t, column: B(f), entities: 0, op, value });
const after = (label: string, mark: string, t: number, f: string, value: number, op = "==") => ({ label, after: mark, at: t, column: B(f), entities: 0, op, value });
const mark = (name: string, f: string, value: number, op = ">=", afterMark?: string, t = 0) => ({ mark: name, column: B(f), entities: 0, op, value, ...(afterMark && { after: afterMark, at: t }) });
const never = (label: string, f: string, value: number, op = ">=") => ({ label, never: true, column: B(f), entities: 0, op, value });
const drop = (aim: number, move = 0) => ({ ticks: 1, input: { drop: true, aim, move } });
const hold = (ticks: number, move: number, aim = 0) => ({ ticks, input: { move, aim } });

// x = 5.5 * aim: six free columns outside the pegs (|x| >= 3.85, inside the walls), and the top peg (x = 0)
const COLUMNS = [0.7, -0.7, 0.8363636, -0.8363636, 0.9727273, -0.9727273];
export const SCENARIOS = [
  { file: "pool", name: "six balls in the free outer columns fill the 16 slots; a 7th drop (over the top peg) is refused and leaves nothing behind; all six drain untouched",
    script: [...COLUMNS.map(a => drop(a)), drop(0), { ticks: 200 }],
    expect: [at("start-pegs", 0, "pegs", 8), at("start-balls", 0, "balls", 0), at("start-score", 0, "score", 0), at("one-dropped", 1, "dropped", 1), at("one-ball", 1, "balls", 1),
      at("six-balls", 6, "balls", 6), at("six-dropped", 6, "dropped", 6), at("none-refused-6", 6, "refused", 0), at("refused-7", 7, "refused", 1), at("still-six-7", 7, "dropped", 6),
      at("balls-7", 7, "balls", 6), mark("all-drained", "drained", 6), after("empty-at-drain", "all-drained", 0, "balls", 0), after("no-score", "all-drained", 0, "score", 0),
      after("pegs-kept", "all-drained", 0, "pegs", 8), after("none-lit", "all-drained", 0, "lit", 0), after("none-caught", "all-drained", 0, "caught", 0),
      never("nothing-touches", "contacts", 1), never("never-lit", "lit", 1)] },
  { file: "lag", name: "a ball off the top peg's centre: the score and the lit peg show one tick after the step with the first contact",
    script: [hold(1, 1), drop(0.05, 1), hold(300, 1)],
    expect: [mark("touch", "contacts", 1), after("no-score-on-contact-tick", "touch", 0, "score", 0), after("unlit-on-contact-tick", "touch", 0, "lit", 0),
      after("scored-next-tick", "touch", 1, "score", 10), after("lit-next-tick", "touch", 1, "lit", 1), after("ball-in-play", "touch", 1, "balls", 1),
      mark("dropped", "dropped", 1), mark("empty", "balls", 0, "==", "dropped", 1), after("cleared-lit", "empty", 0, "lit", 0), after("pegs-removed", "empty", 0, "pegs", 7, "<="),
      after("scored", "empty", 0, "score", 10, ">="), after("one-gone", "empty", 1, "dropped", 1), never("never-two-dropped", "dropped", 2)] },
  { file: "catch", name: "the paddle slid to x = -4 catches a ball dropped at x = -4: +50 one tick after the contact, the ball leaves play at once",
    script: [hold(30, -1), drop(-0.7272727, -1), hold(150, -1)],
    expect: [mark("touch", "contacts", 1), after("not-caught-on-contact-tick", "touch", 0, "caught", 0), after("ball-still-in-play", "touch", 0, "balls", 1),
      after("caught-next-tick", "touch", 1, "caught", 1), after("bonus", "touch", 1, "score", 50), after("out-of-play", "touch", 1, "balls", 0), after("not-drained", "touch", 30, "drained", 0),
      after("pegs-untouched", "touch", 30, "pegs", 8), after("still-caught-1", "touch", 30, "caught", 1), after("score-stays", "touch", 30, "score", 50), never("never-drains", "drained", 1)] },
  { file: "clamp", name: "the paddle stops at x = 4: held right for 60 ticks it still catches a ball dropped at x = 4",
    script: [hold(60, 1), drop(0.7272727, 1), hold(150, 1)],
    expect: [mark("dropped", "dropped", 1), mark("empty", "balls", 0, "==", "dropped", 1), after("caught", "empty", 0, "caught", 1), after("not-drained", "empty", 0, "drained", 0),
      after("score-50", "empty", 0, "score", 50), never("never-drains", "drained", 1)] },
  { file: "relit", name: "two balls dropped 4 ticks apart over the top peg: the first lights it (+10), the second lands on it lit (+1)",
    script: [drop(0.05), { ticks: 3 }, drop(0.05), { ticks: 120 }],
    expect: [mark("first-lit", "lit", 1), after("first-scores-10", "first-lit", 0, "score", 10), mark("relit", "score", 11, ">=", "first-lit", 1),
      after("lit-peg-scores-1", "relit", 0, "score", 11), after("still-one-lit", "relit", 0, "lit", 1), mark("two-lit", "lit", 2),
      after("second-peg-scores-10", "two-lit", 0, "score", 21)] },
  { file: "refuse", name: "with the 16 slots full, three drops over the pegs are refused and leave no body behind: nothing is ever touched",
    script: [...COLUMNS.map(a => drop(a)), drop(0.05), drop(-0.3), drop(0.4), { ticks: 150 }],
    expect: [at("refused-3", 9, "refused", 3), at("dropped-6", 9, "dropped", 6), never("no-contact", "contacts", 1), never("no-score", "score", 1)] },
  { file: "rollback", name: "three balls among the pegs: a snapshot taken mid-run, restored and replayed, gives the same state hash",
    script: [drop(0.05), drop(-0.3), drop(0.4), { ticks: 40 }, { ticks: 60, save: "mid" }, { ticks: 60, restore: "mid" }, { ticks: 30 }],
    expect: [at("three", 3, "dropped", 3), { label: "same-hash-after-restore", at: 163, hash_of: 103 }, at("touched-by-103", 103, "score", 10, ">="), at("lit-by-103", 103, "lit", 1, ">=")] },
];

if (import.meta.main) for (const sc of SCENARIOS)
  writeFileSync(join(import.meta.dir, "..", "heldout", "pegs", `${sc.file}.scenario.json`), JSON.stringify({ name: sc.name, script: sc.script, expect: sc.expect }, null, 1) + "\n");
