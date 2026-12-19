// kiln_reload: hot-reload a session's source (src/reload.ts) and keep its state. Registered by server.ts:
//   reloadTools(tool, { session, load })
// The session object is server.ts's Session (runtime/session.ts); rebind() moves it to the new instance.
import { z } from "zod";
import { describe, swap } from "../src/reload";
import { summary } from "../src/migrate";

type Tool = (name: string, description: string, shape: z.ZodRawShape, fn: (a: any) => unknown) => void;

export function reloadTools(tool: Tool, { session, load }: { session: (name: string) => any; load: (path: string) => Promise<any> }) {
  tool("kiln_reload",
    "Hot reload: re-read the session's .kiln file (or `path`, a new one), recompile, and swap the new code into the session keeping its state. Columns and handler/scene state match by name; new columns start at zero; a changed column type is converted if exact, else zeroed and reported; a removed scene falls back to the first. On compile errors the session keeps running the old code. Returns the migration report. Snapshots taken with kiln_snapshot are dropped (they hold the old memory layout).",
    { session: z.string().default("main").describe("session name"), path: z.string().optional().describe("a .kiln file to switch to; default: the session's own file, re-read from disk") },
    async ({ session: name, path }) => {
      const s = session(name);
      const p = await load(path ?? s.p.path); // throws on compile errors: the session is untouched
      s.setN(s.n); // n as the session sees it, even before the first tick
      const { sim, report } = await swap(s.sim, describe(s.p.prog, s.p.c), { compiled: p.c, meta: describe(p.prog, p.c) });
      s.p = p; s.rebind(sim, p.meta);
      for (const k of Object.keys(s.pad)) if (!s.actions.has(k)) delete s.pad[k];
      const dropped = [...s.snaps.keys()];
      s.snaps.clear();
      return { session: name, path: p.path, tick: s.tick, hash: s.hashHex(), summary: summary(report), report, per_tick: s.perTick, ...(dropped.length && { snapshotsDropped: dropped }) };
    });
}
