// Exercise the same C++ reader/writer as the SDL player without using a real
// preference directory, a display, an Android device or the native SDK.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { header } from "../native/abi";
import { compileGame, project } from "../src/project";
import { Session } from "../runtime/session";

test.skipIf(!Bun.which("c++") || process.platform === "win32")("native profiles survive updates and preserve bad or newer saves", async () => {
  const root = mkdtempSync(join(tmpdir(), "kiln-profiles-"));
  const run = (...cmd: string[]) => {
    const r = Bun.spawnSync(cmd, { cwd: root, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw Error(r.stderr.toString());
    return r.stdout.toString().trim();
  };
  try {
    await Bun.write(join(root, "kiln.json"), JSON.stringify({ name: "test", session: { entities: 1, per_tick: ["tick"] } }));
    await Bun.write(join(root, "game.kiln"), `const MAX-ENTITIES 1
device Canvas { size ( v2 -- ) rect ( v2 v2 u32 -- ) }
layer Host Canvas draw-list ;
enum Mode { Play | Idle }
resource Run persist { points:i32 lives:i32 3 mode:Mode }
resource Sound persist bool true
resource Bonus persist f32
resource Hidden i32
: tick ( World -- World ) ;
: draw ( World -- World ) +Canvas  320.0 180.0 v2 Canvas.size ;
export tick draw`);
    const p = await project(root, join(root, "out")), g = await compileGame(p.main);
    const s = await Session.open(g.c.bytes!, g.meta, p.config.session);
    await Bun.write(join(root, "layout.hpp"), header(p, s, 0));
    await Bun.write(join(root, "main.cpp"), `#include <cstdio>
#include "profile.hpp"
int main(int argc, char**) {
    kiln::Profile profile;
    kiln::Profile::Saved v{0, 3, 0, 1, 0};
    bool loaded = profile.load("profile", v);
    std::printf("%d %d %d %d %d %d", loaded, v[0], v[1], v[2], v[3], v[4]);
    ++v[0];
    profile.save(v, [argc](const char* from, const char* to) {
        return argc == 1 && std::rename(from, to) == 0;
    });
}`);
    run("c++", "-std=c++17", "-Wall", "-Wextra", "-I", root, "-I", join(import.meta.dir, "../native/src"), "main.cpp", "-o", "check");
    const saved = Bun.file(join(root, "profile")), backup = Bun.file(join(root, "profile.bak"));
    const write = (data: string) => Bun.write(join(root, "profile"), data);
    expect(run("./check")).toBe("0 0 3 0 1 0");
    expect(run("./check")).toBe("1 1 3 0 1 0");
    // Unversioned v0, different order, a bare scalar and a new defaulted field.
    const old = "Bonus 1056964608\nSound 0\nRun.mode 1\nRun.points 37\n";
    await write(old);
    expect(run("./check", "fail-rename")).toBe("1 37 3 1 0 1056964608");
    expect(await saved.text()).toBe(old);
    expect(run("./check")).toBe("1 37 3 1 0 1056964608");
    expect(await backup.text()).toBe(old);
    const current = await saved.text();
    expect(current).toContain("Run.points i32 38");
    expect(current).toContain("Run.mode Mode Idle");
    expect(current).not.toContain("Hidden");
    expect(run("./check")).toBe("1 38 3 1 0 1056964608");
    await write("Run.lives 4\nRun.points 37\n");
    expect(run("./check")).toBe("1 37 4 0 1 0");
    for (const data of ["", "Run.points 20\nRun.lives x\n", "Run.points 0\nRun.points 2\n", "Sound 2\n",
      "Run.points 2147483648\n", "Bonus 2139095040\n", "Bonus 2143289344\n", "Unknown 4\n", current.replace("Mode Idle", "Mode Removed"),
      current.replace("i32 38", "f32 38"), current.replace("KILN-PROFILE 1", "KILN-PROFILE 2"),
      current.split("\n").slice(0, -2).join("\n") + "\n", current.slice(0, -1), current + "Run.lives i32 0\n"]) {
      await write(data);
      expect(run("./check")).toBe("0 0 3 0 1 0");
      expect(await saved.text()).toBe(data);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 15000);

test.skipIf(!Bun.which("c++") || process.platform === "win32")("native structured profiles use named leaves and validate nested array lengths across upgrades", async () => {
  const root = mkdtempSync(join(tmpdir(), "kiln-profile-arrays-"));
  const run = (...cmd: string[]) => {
    const r = Bun.spawnSync(cmd, { cwd: root, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw Error(r.stderr.toString());
    return r.stdout.toString().trim();
  };
  try {
    await Bun.write(join(root, "kiln.json"), JSON.stringify({ name: "test", session: { entities: 1, per_tick: ["tick"] } }));
    await Bun.write(join(root, "main.cpp"), `#include <cstdio>
#include "profile.hpp"
int main() {
    kiln::Profile p;
    kiln::Profile::Saved v{};
    bool loaded = p.load("profile", v);
    bool saved = p.save(v, [](const char *a, const char *b) { return std::rename(a, b) == 0; });
    std::printf("%d %d", loaded, saved);
}`);
    const build = async (n: number) => {
      await Bun.write(join(root, "game.kiln"), `const MAX-ENTITIES 1
const LANES ${n}
device Canvas { size ( v2 -- ) rect ( v2 v2 u32 -- ) }
layer Host Canvas draw-list ;
enum Mode { Active | Idle }
record Pilot { mode:Mode hp:i32[LANES] pos:v2 }
resource Run persist { points:i32 team:Pilot[2] }
: tick ( World -- World ) ;
: draw ( World -- World ) +Canvas  320.0 180.0 v2 Canvas.size ;
export tick draw`);
      const p = await project(root, join(root, "out")), g = await compileGame(p.main);
      const s = await Session.open(g.c.bytes!, g.meta, p.config.session);
      await Bun.write(join(root, "layout.hpp"), header(p, s, 0));
      run("c++", "-std=c++17", "-Wall", "-Wextra", "-I", root, "-I", join(import.meta.dir, "../native/src"), "main.cpp", "-o", "check");
    };
    await build(2);
    const path = join(root, "profile"), file = Bun.file(path);
    const old = "KILN-PROFILE 1 9\nRun.points i32 6\nRun.team.len len:2 1\nRun.team.0.mode Mode Idle\n" +
      "Run.team.0.pos.x f32 1065353216\nRun.team.0.pos.y f32 0\nRun.team.0.hp.len len:3 3\n" +
      "Run.team.0.hp.0 i32 34\nRun.team.0.hp.1 i32 0\nRun.team.0.hp.2 i32 20\n";
    await Bun.write(path, old);
    expect(run("./check")).toBe("1 1");
    const smaller = await file.text();
    expect(smaller).toContain("KILN-PROFILE 1 8\n");
    expect(smaller).toContain("Run.team.0.hp.len len:2 2\n");
    expect(smaller).toContain("Run.team.0.hp.0 i32 34\n");
    expect(smaller).toContain("Run.team.0.pos.x f32 1065353216\n");
    expect(smaller).not.toContain("Run.team.0.hp.2");
    expect(smaller).not.toContain("Run.team.1.");
    expect(await Bun.file(path + ".bak").text()).toBe(old);
    await build(4);
    expect(run("./check")).toBe("1 1");
    expect(await file.text()).toBe(smaller.replace("len:2 2", "len:4 2"));
    for (const bad of [old.replace("len:3 3", "len:3 4"), old.replace("len:3 3", "len:3 -1"),
      old.replace("len:3", "len:3x"), old.replace("len:2 1", "len:2 2"), old.replace("len:2 1", "len:2 0"),
      old.replace("Mode Idle", "Mode Gone"), old.replace("hp.1 i32", "hp.5 i32")]) {
      await Bun.write(path, bad);
      expect(run("./check")).toBe("0 0");
      expect(await file.text()).toBe(bad);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 15000);

test.skipIf(!Bun.which("c++") || process.platform === "win32")("a longer native table takes its new slots from reset, and a list keeps its length", async () => {
  const root = mkdtempSync(join(tmpdir(), "kiln-profile-grow-"));
  const run = (...cmd: string[]) => {
    const r = Bun.spawnSync(cmd, { cwd: root, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw Error(r.stderr.toString());
    return r.stdout.toString().trim();
  };
  try {
    await Bun.write(join(root, "kiln.json"), JSON.stringify({ name: "test", session: { entities: 1, per_tick: ["tick"] } }));
    await Bun.write(join(root, "game.kiln"), `const MAX-ENTITIES 1
device Canvas { size ( v2 -- ) rect ( v2 v2 u32 -- ) }
layer Host Canvas draw-list ;
resource Save persist { tree:i32[4] list:i32[4] }
: tick ( World -- World ) ;
: draw ( World -- World ) +Canvas  320.0 180.0 v2 Canvas.size ;
export tick draw`);
    const p = await project(root, join(root, "out")), g = await compileGame(p.main);
    const s = await Session.open(g.c.bytes!, g.meta, p.config.session);
    await Bun.write(join(root, "layout.hpp"), header(p, s, 0));
    await Bun.write(join(root, "main.cpp"), `#include <cstdio>
#include "profile.hpp"
int main() {
    kiln::Profile p;
    kiln::Profile::Saved v{4, 7, 7, 7, 7, 0};
    std::printf("%d", p.load("profile", v));
    for (int x : v) std::printf(" %d", x);
}`);
    run("c++", "-std=c++17", "-Wall", "-Wextra", "-I", root, "-I", join(import.meta.dir, "../native/src"), "main.cpp", "-o", "check");
    const rows = (len: string) => `KILN-PROFILE 1 6\nSave.tree.len ${len} 2\nSave.tree.0 i32 1\nSave.tree.1 i32 2\nSave.list.len len:2 2\nSave.list.0 i32 6\nSave.list.1 i32 6\n`;
    await Bun.write(join(root, "profile"), rows("len:2"));
    expect(run("./check")).toBe("1 4 1 2 7 7 2 6 6 0 0");
    await Bun.write(join(root, "profile"), rows("len:3"));
    expect(run("./check")).toBe("1 2 1 2 0 0 2 6 6 0 0");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 15000);
