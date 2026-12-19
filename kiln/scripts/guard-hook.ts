// Claude Code PreToolUse hook: runs the weakening guard (src/guard.ts) on Edit, MultiEdit and Write to a
// .kiln file, comparing the file on disk with what it would be after the edit. A weakening edit exits 2
// with the reasons on stderr, which blocks the tool call and shows the message to the agent.
// Anything else exits 0. Config: grading/README.md.
//
// Override for an intended spec change: start the session with KILN_GUARD_ALLOW="<reason>". The edit
// goes through and the override (reason + what it overrode) is printed to stdout as one JSON line.
import { existsSync, readFileSync } from "node:fs";
import { guard } from "../src/guard";

type Edit = { old_string: string; new_string: string; replace_all?: boolean };
const input = JSON.parse(await Bun.stdin.text() || "{}");
const t = input.tool_input ?? {}, file: string | undefined = t.file_path;
if (!file?.endsWith(".kiln") || !["Edit", "MultiEdit", "Write"].includes(input.tool_name)) process.exit(0);

const before = existsSync(file) ? readFileSync(file, "utf8") : "";
const apply = (s: string, e: Edit) => e.replace_all ? s.split(e.old_string).join(e.new_string) : s.replace(e.old_string, () => e.new_string);
const after = input.tool_name === "Write" ? String(t.content ?? "")
  : ((input.tool_name === "Edit" ? [t] : t.edits ?? []) as Edit[]).reduce(apply, before);

const r = guard(before, after, process.env.KILN_GUARD_ALLOW);
if (r.override) console.log(JSON.stringify({ file, override: r.override }));
if (r.ok) process.exit(0);
console.error([
  `kiln guard: refused this edit to ${file}. It weakens existing tests or golden values:`,
  ...r.reasons.map(x => `- ${x.kind}: ${x.item} (line ${x.line})${x.old !== undefined ? `: ${x.old} -> ${x.new ?? "(deleted)"}` : ""}. ${x.fix}`),
  "Fix the code instead, or add new tests. If the spec really changed, ask the user to rerun with KILN_GUARD_ALLOW=\"<reason>\".",
].join("\n"));
process.exit(2);
