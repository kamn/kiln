// The eval's task sets: v4 is run 3's six tasks, v5 the four added for run 4. score.ts and setup-run.ts take
// --set <name> (or --tasks a,b).
export const SETS: Record<string, string[]> = {
  v4: ["bouncer", "paddle", "swarm", "garden", "platformer", "towers"],
  v5: ["dungeon", "shop", "convoy", "pegs"],
};
SETS.all = [...SETS.v4, ...SETS.v5];
