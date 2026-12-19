// Pipes PostToolUse hook JSON into the command configured in ../.claude/settings.json (scripts/kiln-hook.ts).
import { test, expect, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("../..", import.meta.url).pathname; // the project root that holds .claude/
const settings = await Bun.file(join(root, ".claude/settings.json")).json();
const entry = settings.hooks.PostToolUse.find((h: { matcher: string }) => h.matcher === "Edit|Write");
const command: string = entry.hooks[0].command;

// fixtures live inside the project (kiln/build is git-ignored): the hook ignores files outside $CLAUDE_PROJECT_DIR
mkdirSync(join(root, "kiln/build"), { recursive: true });
const tmp = mkdtempSync(join(root, "kiln/build/hook-")), outside = mkdtempSync(join(tmpdir(), "kiln-hook-"));
afterAll(() => { rmSync(tmp, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); });
const file = (name: string, src: string, dir = tmp) => { const p = join(dir, name); writeFileSync(p, src); return p; };
const good = file("good.kiln", ": double ( f32 -- f32 )  2.0 f* ;\ntest d { 1.5 } [ double ] => { 3.0 } ;\n");
const bad = file("bad.kiln", "device Time { dt ( -- f32 ) }\nlayer Host Time arg ;\n: fall ( y:f32 -- f32 )  y Time.dt f- ;\n");
const red = file("red.kiln", ": double ( f32 -- f32 )  2.0 f* ;\ntest d { 1.5 } [ double ] => { 4.0 } ;\n");
const ts = file("notes.ts", "this is not kiln (((");
const elsewhere = file("bad.kiln", "device Time { dt ( -- f32 ) }\nlayer Host Time arg ;\n: fall ( y:f32 -- f32 )  y Time.dt f- ;\n", outside);

const run = async (payload: object | string) => {
  const p = Bun.spawn(["sh", "-c", command], {
    stdin: new TextEncoder().encode(typeof payload === "string" ? payload : JSON.stringify(payload)),
    stdout: "pipe", stderr: "pipe", env: { ...process.env, CLAUDE_PROJECT_DIR: root },
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
};
const hook = (tool: string, path: string) => ({ hook_event_name: "PostToolUse", tool_name: tool, tool_input: { file_path: path }, tool_response: { filePath: path, success: true }, cwd: tmp });

test("settings.json wires a PostToolUse command hook on Edit|Write", () => {
  expect(command).toContain("kiln/scripts/kiln-hook.ts");
});

test("good .kiln file: exit 0, ok line on stdout, nothing on stderr", async () => {
  const r = await run(hook("Write", good));
  expect(r.code).toBe(0);
  expect(r.err).toBe("");
  expect(JSON.parse(r.out)).toEqual({ ok: true, file: good, tests: 1 });
});

test("check error: exit 2, K-coded JSON on stderr", async () => {
  const r = await run(hook("Edit", bad));
  expect(r.code).toBe(2);
  const lines = r.err.trim().split("\n");
  expect(JSON.parse(lines[0])).toEqual({ file: bad, step: "check" });
  const e = JSON.parse(lines[1]);
  expect(e.error).toBe("K102 missing-need");
  expect(e.fix).toBe("add +Time to the signature of fall");
  expect(lines.at(-1)).toContain("kiln/skill/errors.md");
});

test("failing Kiln test: exit 2, expected and actual on stderr", async () => {
  const r = await run(hook("Edit", red));
  expect(r.code).toBe(2);
  const lines = r.err.trim().split("\n").slice(0, -1).map(l => JSON.parse(l));
  expect(lines).toEqual([{ file: red, step: "test", passed: 0, failed: 1 }, { test: "d", status: "fail", expected: [4], actual: [3] }]);
});

test("relative file_path resolves against the hook's cwd", async () => {
  expect((await run(hook("Edit", "bad.kiln"))).code).toBe(2);
});

test("non-.kiln file, missing file and junk stdin: exit 0, silent", async () => {
  for (const payload of [hook("Write", ts), hook("Write", join(tmp, "gone.kiln")), "not json"]) {
    const r = await run(payload);
    expect([r.code, r.out, r.err]).toEqual([0, "", ""]);
  }
});

test("a broken .kiln file outside $CLAUDE_PROJECT_DIR (an eval solver's directory): exit 0, silent", async () => {
  for (const payload of [hook("Write", elsewhere), { ...hook("Edit", "bad.kiln"), cwd: outside }]) {
    const r = await run(payload);
    expect([r.code, r.out, r.err]).toEqual([0, "", ""]);
  }
});
