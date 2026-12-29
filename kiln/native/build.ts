// Native packaging. The game's only runtime dependency is its own data
// folder (and the SDL library bundled inside the macOS app).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { compileGame, pack, project, rasterPath, type Project } from "../src/project";
import { Session } from "../runtime/session";
import { meshAsset, scenePackage, wants3D } from "../src/spatial";
import { Raster } from "../runtime/canvas2d";
import { header, settings } from "./abi";
import { requireNative } from "./ports";

const targets = ["linux", "macos", "windows", "android", "web"];
const usage = "kiln build <project> --target linux|macos|windows|android|web [--out directory]";
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

function localFile(path: string) {
  requireNative(
    typeof path === "string" &&
      !/[\\:\0\r\n]/.test(path) &&
      path.split("/").every((part) => part && part !== "." && part !== ".."),
    `Invalid asset path ${path}`,
  );
  return path;
}

export async function prepare(p: Project, target: string, work: string) {
  const cfg = p.config;
  const g = await compileGame(p.main, { drawCursor: true }),
    m = g.meta;
  const wasm = g.c.bytes!;
  const imports = WebAssembly.Module.imports(new WebAssembly.Module(wasm as BufferSource));
  const physics = imports.some((i) => i.module === "Physics");
  const missing = imports.filter(
    (i) => i.module !== "Physics" && !(physics && i.module === "env" && i.name === "memory"),
  );
  requireNative(
    !missing.length,
    "Unresolved native imports: " + missing.map((i) => i.module + "." + i.name).join(", "),
  );
  requireNative(
    !cfg.kinds && (!cfg.camera || cfg.camera === "Camera.look") && !["webgpu", "webgl2", "none"].includes(cfg.renderer),
    "Native targets support portable 2D and 3D draw commands. Use --target web for GPU render passes.",
  );
  const opts = { ...(m.exports.tick && { per_tick: ["tick"] }), ...cfg.session };
  const box3d = physics
    ? await Bun.file(join(import.meta.dir, "../../physics/box3d/box3d-kiln.wasm")).bytes()
    : undefined;
  const s = await Session.open(wasm, m, opts, { box3d });
  if (box3d) await Bun.write(join(work, "Physics.wasm"), box3d);
  const n = settings(p, s);
  const spatial = cfg.renderer === "3d" || wants3D(m);
  let raster: Raster | undefined,
    pages = 0;
  const rasterFile = rasterPath(p, m);
  if (rasterFile) {
    const r = (await compileGame(rasterFile)).c;
    pages = r.memory!.pages;
    raster = new Raster(new WebAssembly.Module(r.bytes! as BufferSource), pages);
    if (m.records?.some((r) => r.device === "Canvas" && r.port === "triangle"))
      requireNative(typeof raster.wasm.triangle === "function", "Missing raster export triangle");
    for (const f of ["buffers_alloc", "prepare", "decode", "compose", "oval", "stroke", "arc", "glyph", "paint-order"])
      requireNative(typeof (raster.wasm as any)[f] === "function", "Missing raster export " + f);
    await Bun.write(join(work, "raster.wasm"), r.bytes!);
  }
  const paths: Record<string, string> = Object.create(null);
  mkdirSync(join(work, "data"), { recursive: true });
  let webp = false;
  for (const a of m.assets ?? []) {
    const path = localFile(a.path),
      file = Bun.file(join(g.dir, path));
    requireNative(await file.exists(), "Missing asset " + path);
    if (spatial && meshAsset(a.kind)) continue;
    requireNative(
      /\.(png|webp|wav|gif)$/.test(path),
      "Native 2D supports PNG, WebP, WAV and GIF stacks. Unsupported asset " + path,
    );
    let bytes = await file.bytes();
    let name = path;
    if (path.endsWith(".gif")) {
      requireNative(raster, "GIF stacks need a Kiln raster module");
      raster.decode(bytes);
    } else if (path.endsWith(".webp")) {
      if (target === "windows" || target === "android") {
        // Use SDL's PNG loader without adding a WebP decoder dependency.
        bytes = await new Bun.Image(bytes).png().bytes();
        name += ".png";
      } else webp = true;
    }
    requireNative(!Object.values(paths).includes(name) || paths[path] === name, "Duplicate packaged asset " + name);
    paths[path] = name;
    await Bun.write(join(work, "data", name), bytes);
  }
  if (spatial) {
    const scene = await scenePackage(m, g.dir, n.width, n.height);
    await Bun.write(join(work, "spatial.wasm"), scene.wasm);
    await Bun.write(join(work, "data/scene.kbin"), scene.meshes);
  }
  // Include optional project documentation and library artwork. Destinations
  // are deliberately separate from the executable and the managed data tree.
  const extras = cfg.native?.extras ?? {};
  requireNative(
    typeof extras === "object" && !Array.isArray(extras),
    "native.extras maps packaged paths to source files",
  );
  const reserved = new Set([
    "data",
    "licenses",
    "sha256sums",
    n.executable.toLowerCase(),
    n.executable.toLowerCase() + ".exe",
  ]);
  const destinations = new Set<string>();
  for (const [dest, source] of Object.entries(extras)) {
    const path = localFile(dest).toLowerCase();
    requireNative(
      typeof source === "string" && !reserved.has(path.split("/")[0]) && !destinations.has(path),
      `Invalid or reserved extra file ${dest}`,
    );
    destinations.add(path);
    const f = Bun.file(join(p.dir, source));
    requireNative(await f.exists(), "Missing packaged file " + source);
    await Bun.write(join(work, "extras", dest), f);
  }
  const bundle = n.folder + (target === "macos" ? ".app" : "");
  // Android publishes one APK at the root of <out>/android/<folder>.
  const apk = p.name + "-android-arm64.apk";
  const binary = target === "android" ? apk : join(
    bundle,
    target === "macos" ? "Contents/MacOS" : "",
    n.executable + (target === "windows" ? ".exe" : ""),
  );
  const archive = target === "android" ? apk :
    p.name + "-" + target + (target === "linux" ? "-x64.tar.gz" : target === "windows" ? "-x64.zip" : ".zip");
  const plan = {
    target,
    name: p.name,
    title: p.title,
    bundle,
    binary,
    archive,
    package: n.package,
    orientation: n.orientation,
    webp,
    raster: !!raster,
    physics: box3d ? sha(box3d) : false,
    spatial,
    game: sha(wasm),
    width: n.width,
    height: n.height,
    record: m.record,
    seed: s.seed,
    assets: m.assets?.length ?? 0,
  };
  await Bun.write(join(work, "game.wasm"), wasm);
  await Bun.write(join(work, "layout.hpp"), header(p, s, pages, paths, n));
  await Bun.write(join(work, "plan.json"), JSON.stringify(plan, null, 2));
  return plan;
}

export async function buildNative(p: Project, target: string) {
  requireNative(targets.includes(target) && target !== "web", usage);
  const { folder } = settings(p);
  const dest = join(p.out, target, folder);
  const tag = ".kiln-native.json";
  if (existsSync(dest)) {
    const saved = await Bun.file(join(dest, tag))
      .json()
      .catch(() => null);
    requireNative(
      saved?.name === p.name && saved?.target === target,
      "Choose another --out directory. Existing output is not managed by this project.",
    );
  }
  mkdirSync(dirname(dest), { recursive: true });
  const work = mkdtempSync(join(dirname(dest), ".kiln-"));
  try {
    const plan = await prepare(p, target, work);
    const log = join(work, "build.log");
    const proc = Bun.spawn(["python3", join(import.meta.dir, "link.py"), work], {
      stdout: Bun.file(log),
      stderr: "pipe",
      env: process.env, // signing settings set at runtime reach link.py
    });
    const [rc, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    if (rc !== 0) {
      const logFile = join(dirname(dest), p.name + ".build.log");
      await Bun.write(logFile, (await Bun.file(log).text()) + "\n" + stderr);
      throw Object.assign(new Error("Native link failed"), {
        report: {
          error: "native-link",
          target,
          log: relative(process.cwd(), logFile),
          message: stderr.slice(-2000),
        },
      });
    }
    const published = join(work, "publish");
    await Bun.write(join(published, tag), JSON.stringify(plan, null, 2) + "\n");
    const file = Bun.file(join(published, plan.archive));
    const bytes = file.size,
      digest = sha(await file.bytes());
    const previous = join(work, "previous");
    if (existsSync(dest)) renameSync(dest, previous);
    try {
      renameSync(published, dest);
    } catch (e) {
      if (existsSync(previous)) renameSync(previous, dest);
      throw e;
    }
    return {
      ok: true,
      project: p.name,
      target,
      out: relative(process.cwd(), join(dest, plan.binary)),
      archive: relative(process.cwd(), join(dest, plan.archive)),
      bytes,
      sha256: digest,
      assets: plan.assets,
      width: plan.width,
      height: plan.height,
      game: plan.game,
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export async function main(args: string[]) {
  const out = (v: object) => console.log(JSON.stringify(v));
  let where = ".";
  try {
    let target = "",
      dir: string | undefined,
      file: string | undefined;
    for (let i = 0; i < args.length; i++) {
      const x = args[i];
      if (x === "--target" || x === "--out") {
        const value = args[++i];
        if (!value || value.startsWith("-")) throw { usage };
        if (x === "--target") target = value;
        else dir = value;
      } else if (!x.startsWith("-") && !file) file = x;
      else throw { usage };
    }
    if (!targets.includes(target)) throw { usage };
    const p = await project(file ?? ".", dir);
    where = relative(process.cwd(), p.main);
    out(target === "web" ? { ...(await pack(p)), target } : await buildNative(p, target));
    return 0;
  } catch (e: any) {
    if (e.errors) for (const err of e.errors) out({ file: where, ...err });
    else if (e.usage) {
      out({ error: "usage", fix: e.usage });
      return 2;
    } else out(e.report ?? { error: "native-build", file: where, message: e.message ?? String(e) });
    return 1;
  }
}
