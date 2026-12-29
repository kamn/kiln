// Optional browser check for the Kiln review. Uses the repo's Playwright dependency.
// Each page runs from a temporary directory in a fresh, isolated browser context.
import { mkdtempSync, rmSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { pack, project } from "../../../kiln/src/project"

const { chromium } = createRequire(new URL("../../../kiln/package.json", import.meta.url))("playwright")
const game = `const MAX-ENTITIES 1
use std.canvas
layer Host Canvas draw-list ;
resource Run persist { points:i32 }
resource Bonus persist i32
: tick ( World -- World ) +Run +Bonus
  Run.points 1 i+ Run.set-points  Bonus.get 1 i+ Bonus.set ;
: draw ( World -- World ) +Canvas
  320.0 180.0 v2 Canvas.size
  0.0 0.0 v2 320.0 180.0 v2 0x101827ffu Canvas.rect ;
: bindings ( World -- World ) ;
: pointer ( World -- World ) ;
: steer ( World -- World ) ;
: navigate ( World -- World ) ;
export tick draw bindings pointer steer navigate
`
const browser = await chromium.launch({ args: ["--enable-unsafe-swiftshader", "--enable-webgl"] })
const root = mkdtempSync(join(tmpdir(), "kiln-persist-"))
try {
  for (const renderer of ["2d", "webgl2", "canvas"]) {
    const dir = join(root, renderer)
    const manifest = {
      name: "review", renderer, session: { entities: 1, per_tick: ["tick"] },
      ...(renderer === "canvas" && { raster: "std.raster", page: "page.html" })
    }
    await Bun.write(join(dir, "game.kiln"), game)
    await Bun.write(join(dir, "kiln.json"), JSON.stringify(manifest))
    await Bun.write(join(dir, "page.html"),
      '<!doctype html><title>Review</title><canvas id="gl"></canvas><nav id="actions"></nav><!--KILN-->')
    const result = await pack(await project(dir, join(dir, "out")))
    const page = await browser.newPage()
    const errors: string[] = []
    page.on("pageerror", (e: Error) => errors.push(e.message))
    const sample = async () => {
      await page.waitForFunction(() => (window as any).kilnGame?.session.tick >= 5)
      return page.evaluate(() => {
        const g = (window as any).kilnGame, r = g.bind.resources
        return { ticks: g.session.tick, points: r["Run.points"], bonus: r.Bonus }
      })
    }
    await page.goto(pathToFileURL(resolve(result.out)).href)
    const first = await sample()
    const autoKeys = await page.evaluate(() => Object.keys(localStorage).sort())
    const saved = await page.evaluate(() => {
      const g = (window as any).kilnGame
      if (!g.save) return null
      g.save("manual")
      return g.bind.resources["Run.points"]
    })
    await page.reload()
    const second = await sample()
    const loaded = saved === null ? null : await page.evaluate(() => {
      const g = (window as any).kilnGame
      return g.load("manual") ? g.bind.resources["Run.points"] : null
    })
    await page.close()
    if (errors.length) throw new Error(errors.join("\n"))
    // Both counters increment once per tick. Subtract the new ticks to isolate restored progress.
    console.log(JSON.stringify({
      renderer, first, autoKeys, second, carriedPoints: second.points - second.ticks,
      carriedBonus: second.bonus - second.ticks, saved, loaded
    }))
  }
} finally {
  await browser.close()
  rmSync(root, { recursive: true, force: true })
}
