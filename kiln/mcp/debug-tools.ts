// kiln_debug_* tools: the debugger core (debug/session.ts) over MCP. server.ts passes its tool() helper.
// Debug sessions are separate from kiln_load sessions: each owns an input log and a snapshot ring.
import { z } from "zod";
import { open, type Debugger } from "../debug/session";

type Tool = <S extends z.ZodRawShape>(name: string, description: string, shape: S, fn: (a: z.infer<z.ZodObject<S>>) => unknown) => void;

export function debugTools(tool: Tool) {
  const sessions = new Map<string, Debugger>();
  const get = (name: string) => {
    const d = sessions.get(name);
    if (!d) throw new Error(`no debug session "${name}"; call kiln_debug_open first. Open: ${[...sessions.keys()].join(" ") || "(none)"}`);
    return d;
  };
  const session = z.string().default("main").describe("debug session name");
  const tick = z.number().int().min(0);
  const expr = z.string().describe("condition per entity over column names: `Pos.y < 0`, `!finite(Vel.x)`, `nonfinite` (any f32 column), `scene == GameOver && Game.score >= 3`. Also i, n, tick, state slots; finite abs min max sqrt floor");
  const range = z.tuple([z.number().int(), z.number().int()]);

  tool("kiln_debug_open", "Compile a .kiln file and open a debug session: an instance, an input log (one record per tick) and a ring of snapshots (every `every` ticks, `capacity` kept, tick 0 always). Replaces a session of the same name.",
    {
      path: z.string().describe("path to a .kiln file"), session,
      entities: z.number().int().optional().describe("n passed to every export (default 100, or the capacity if smaller)"),
      seed: z.number().int().optional(), init: z.string().optional().describe('"reset", "cubes", "none" or an export name; same default as kiln_load'),
      per_tick: z.array(z.string()).optional(), viewport: z.tuple([z.number(), z.number()]).optional(), dt: z.number().optional(),
      every: z.number().int().min(1).optional().describe("snapshot interval in ticks (default 10)"),
      capacity: z.number().int().min(1).optional().describe("snapshots kept besides tick 0 (default 256); the oldest go first"),
    },
    async ({ path, session: name, ...o }) => {
      const d = await open(path, o);
      sessions.set(name, d);
      return { session: name, tick: 0, hash: d.hash(), entities: d.n, init: d.init, per_tick: d.perTick, every: d.every, capacity: d.capacity,
        columns: d.m.columns, ...(d.m.scenes.length && { scenes: d.m.scenes }), slots: d.layout.state.slots,
        inputs: [...d.actions.values()].map(a => `${a.name}:${a.kind}`) };
    });

  tool("kiln_debug_step", "Advance the cursor. Without inputs it replays recorded ticks, then extends the log with the sticky input. With inputs (even []) it branches: the recorded future after the cursor is dropped, inputs[i] is the record for tick i (held/axis/point stay, pressed/released last one tick).",
    { session, ticks: z.number().int().min(0).optional().describe("default inputs.length, min 1"), inputs: z.array(z.record(z.string(), z.any())).optional() },
    ({ session: name, ticks, inputs }) => get(name).step(ticks, inputs));

  tool("kiln_debug_rewind", "Seek to any recorded tick (0..end): restore the nearest snapshot at or before it, then re-simulate from the input log. Exact: the hash equals the original run's.",
    { session, tick }, ({ session: name, tick }) => get(name).rewind(tick));

  tool("kiln_debug_state", "State at the cursor: hash, scene, state slots (n, scene, handler state), the input record that produced this tick, and columns (name or prefix) for entities in range [a, b) (default first 8) or indices.",
    { session, columns: z.array(z.string()).optional(), range: range.optional(), indices: z.array(z.number().int()).optional(), at: tick.optional().describe("rewind here first") },
    ({ session: name, at, ...q }) => { const d = get(name); if (at !== undefined) d.rewind(at); return d.state(q); });

  tool("kiln_debug_diff", "What changed between two recorded ticks: changed slots, per-column counts of changed entities, and up to `limit` entities with [before, after] per changed column. The cursor is put back.",
    { session, a: tick, b: tick, columns: z.array(z.string()).optional(), limit: z.number().int().min(0).optional().describe("entities listed (default 20)") },
    ({ session: name, a, b, columns, limit }) => get(name).diff(a, b, { columns, limit }));

  tool("kiln_debug_watch", "Run forward until the condition becomes true for some entity (or, with no column in it, at all). Replays the log, then extends it with the sticky input. Reports the tick, the entities and their values. The cursor stays on the hit.",
    { session, expr, max: z.number().int().min(1).optional().describe("ticks to run at most (default: to the end of the log, or 600 past it)") },
    ({ session: name, expr, max }) => get(name).watch(expr, max));

  tool("kiln_debug_bisect", "Binary-search the first tick in (from, to] where the condition holds for any entity, given it is false at from and true at to (default 0 and the end of the log). Exact when the condition stays true once true. The cursor is left on that tick.",
    { session, expr, from: tick.optional(), to: tick.optional() },
    ({ session: name, expr, from, to }) => get(name).bisect(expr, from, to));

  tool("kiln_debug_history", "One entity's values of some columns (names or prefixes) at every tick from..to (recorded ticks only). The cursor is put back.",
    { session, entity: z.number().int().min(0), columns: z.array(z.string()), from: tick, to: tick },
    ({ session: name, entity, columns, from, to }) => get(name).history(entity, columns, from, to));
}
