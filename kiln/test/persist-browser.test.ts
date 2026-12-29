import { test, expect } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { pack, project } from "../src/project";

const pw = await import("playwright").catch(() => null);
const source = `const MAX-ENTITIES 1
use std.canvas
device Visit { saved ( -- i32 ) }
layer Host Canvas draw-list Visit host ;
const LANES 4
record Progress { best:i32 history:i32[LANES] }
resource Run persist { points:i32 progress:Progress }
resource Bonus persist i32
resource Seen { saved:i32 calls:i32 }
: configure ( World -- World ) +Visit +Seen +Run
  Visit.saved Seen.set-saved Seen.calls 1 i+ Seen.set-calls
  Run.progress.best [ Run.progress.best ] i32[LANES] Progress Run.set-progress ;
: tick ( World -- World ) +Run +Bonus
  Run.points 1 i+ Run.set-points  Bonus.get 1 i+ Bonus.set
  Run.progress Run.points >>best Run.set-progress ;
: draw ( World -- World ) +Canvas
  320.0 180.0 v2 Canvas.size
  0.0 0.0 v2 320.0 180.0 v2 0x101827ffu Canvas.rect ;
: bindings ( World -- World ) ;
: pointer ( World -- World ) ;
: steer ( World -- World ) ;
: navigate ( World -- World ) ;
export tick configure draw bindings pointer steer navigate
`;

test.skipIf(!pw || !existsSync(pw.chromium.executablePath()))(
  "packed games restore persist before configure on reload and restart, separately from slots and clean sessions",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "kiln-persist-"));
    const browser = await pw!.chromium.launch({ args: ["--enable-unsafe-swiftshader", "--enable-webgl"] });
    try {
      for (const renderer of ["2d", "webgl2", "canvas"]) {
        const dir = join(root, renderer);
        await Bun.write(join(dir, "game.kiln"), source);
        await Bun.write(join(dir, "kiln.json"), JSON.stringify({
          name: "prefs", renderer, session: { entities: 1, per_tick: ["tick"] },
          ...(renderer === "canvas" && { raster: "std.raster", page: "page.html" }),
        }));
        await Bun.write(join(dir, "page.html"),
          '<!doctype html><title>Test</title><canvas id="gl"></canvas><nav id="actions"></nav><!--KILN-->');
        const result = await pack(await project(dir, join(dir, "out")));
        const page = await browser.newPage({ offline: true });
        const errors: string[] = [];
        page.on("pageerror", e => errors.push(e.message));
        const sample = async () => {
          await page.waitForFunction(() => (window as any).kilnGame?.session.tick >= 3, null, { timeout: 8000 });
          return page.evaluate(() => {
            const g = (window as any).kilnGame, r = g.bind.resources;
            return { ticks: g.session.tick, points: r["Run.points"], bonus: r.Bonus, progress: r["Run.progress"],
              saved: r["Seen.saved"], calls: r["Seen.calls"], keys: Object.keys(localStorage).sort() };
          });
        };
        await page.goto(pathToFileURL(resolve(result.out)).href);
        const a = await sample();
        expect(a).toMatchObject({ saved: 0, calls: 1, points: a.ticks, bonus: a.ticks,
          keys: ["kiln.prefs.Bonus", "kiln.prefs.Run"] });
        await page.reload();
        const b = await sample();
        expect(b).toMatchObject({ saved: 1, calls: 1, bonus: b.points });
        expect(b.points - b.ticks).toBeGreaterThanOrEqual(a.points);
        expect(b.progress).toEqual({ best: b.points, history: [b.points - b.ticks] });
        const restart = await page.evaluate(async () => {
          const g = (window as any).kilnGame, before = g.bind.resources.Bonus;
          let clean = 0;
          if (g.platform) g.platform.restart();
          else {
            g.paused = true;
            g.save("manual");
            g.bind.resources.Bonus = 0;
            if (!g.load("manual") || g.bind.resources.Bonus !== before) throw Error("slot restore failed");
            const fresh = await g.open();
            clean = fresh.sim.u32[g.meta.resources.Bonus.at / 4];
            await g.restart();
          }
          const r = g.bind.resources;
          return { before, clean, bonus: r.Bonus, points: r["Run.points"], saved: r["Seen.saved"], calls: r["Seen.calls"] };
        });
        expect(restart).toMatchObject({ clean: 0, bonus: restart.before, points: restart.before, saved: 1, calls: 1 });
        expect(errors).toEqual([]);
        await page.close();
      }
    } finally {
      await browser.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 45_000);
