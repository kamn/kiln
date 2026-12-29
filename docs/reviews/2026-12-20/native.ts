// Optional C++17 unit check. Uses the player's exact Preferences class, with generated
// field names and offsets. No SDL app, display, device, or real user profile is involved.
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { project, compileGame } from "../../../kiln/src/project"
import { Session } from "../../../kiln/runtime/session"
import { header } from "../../../kiln/native/abi"

const dir = mkdtempSync(join(tmpdir(), "kiln-prefs-"))
const run = (cmd: string[]) => {
  const r = Bun.spawnSync(cmd, { cwd: dir, stdout: "pipe", stderr: "pipe" })
  if (r.exitCode !== 0) throw Error(r.stderr.toString())
  return r.stdout.toString()
}

try {
  const player = await Bun.file(new URL("../../../kiln/native/src/player.cpp", import.meta.url)).text()
  const prefs = player.match(/struct Preferences \{[\s\S]*?\n\};/)?.[0]
  if (!prefs) throw Error("Could not locate Preferences in player.cpp")

  await Bun.write(join(dir, "kiln.json"), JSON.stringify({
    name: "review", renderer: "2d", session: { entities: 1, per_tick: ["tick"] }
  }))
  await Bun.write(join(dir, "game.kiln"), `const MAX-ENTITIES 1
device Canvas { size ( v2 -- ) rect ( v2 v2 u32 -- ) }
layer Host Canvas draw-list ;
resource Run persist { points:i32 lives:i32 }
: tick ( World -- World ) +Run  Run.points 1 i+ Run.set-points ;
: draw ( World -- World ) +Canvas  320.0 180.0 v2 Canvas.size ;
export tick draw
`)
  const p = await project(dir, join(dir, "out"))
  const g = await compileGame(p.main)
  const s = await Session.open(g.c.bytes!, g.meta, p.config.session)
  await Bun.write(join(dir, "layout.hpp"), header(p, s, 0))
  const profile = Bun.file(new URL("../../../kiln/native/src/profile.hpp", import.meta.url))
  if (await profile.exists()) await Bun.write(join(dir, "profile.hpp"), profile)
  // Use zero-initialized memory, local file I/O and a stub for the host's "saved" flag.
  await Bun.write(join(dir, "test.cpp"), `#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <vector>
#include "layout.hpp"
#if __has_include("profile.hpp")
#include "profile.hpp"
using kiln::Profile;
#endif
#define KILN_ERR(...) std::fprintf(stderr, __VA_ARGS__)
static char* SDL_GetPrefPath(const char*,const char*) { return strdup("./"); }
static void SDL_free(char* p) { std::free(p); }
static bool SDL_RenamePath(const char* a,const char* b) { return std::rename(a,b)==0; }
namespace abi { void configure(int* game,Visit v) { *game=v.saved; } }
struct Machine { unsigned char* memory; int game; };
template<class T> T load(const unsigned char* p) { T v; std::memcpy(&v,p,sizeof v); return v; }
` + prefs + `
int main() {
    std::vector<unsigned char> memory(abi::ram);
    Machine vm{memory.data(), 0};
    Preferences prefs(vm);
    auto v=Preferences::read(vm);
    std::printf("[%d,%d,%d]", vm.game, v.at(0), v.at(1));
    ++v.at(0);
    std::memcpy(vm.memory+abi::persistent.at(0), &v[0], sizeof v[0]);
    prefs.persist(vm);
}
`)
  run(["c++", "-std=c++17", "test.cpp", "-o", "inspect"])
  for (const [label, data] of [
    ["current", "Run.points 37\nRun.lives 3\n"],
    ["reordered", "Run.lives 3\nRun.points 37\n"],
    ["before lives was added", "Run.points 37\n"]
  ]) {
    const file = join(dir, "profile")
    await Bun.write(file, data)
    const [saved, points, lives] = JSON.parse(run([join(dir, "inspect")]))
    console.log(JSON.stringify({ label, saved, points, lives, afterIncrement: await Bun.file(file).text() }))
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}
