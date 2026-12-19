// End-to-end Android check: builds APKs, inspects them, and runs one on a
// device or emulator when adb lists one. Needs the Android SDK and a JDK.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { project, scaffold } from "../src/project";
import { buildNative } from "../native/build";

const root = resolve(import.meta.dir, "..");
const tmp = mkdtempSync(join(tmpdir(), "kiln-android-"));
const out = join(tmp, "out");
const sh = (cmd: string[], env?: Record<string, string>) => {
  const r = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
  return { code: r.exitCode, text: r.stdout.toString() + r.stderr.toString() };
};
const ok = (cmd: string[]) => {
  const r = sh(cmd);
  assert.equal(r.code, 0, cmd.join(" ") + "\n" + r.text);
  return r.text;
};
const tools: Record<string, string> = JSON.parse(
  ok(["python3", "-c", "import sys,json;sys.path.insert(0,'native');import sdk;print(json.dumps({k:str(v) for k,v in sdk.android_tools().items()}))"]),
);
const bt = (t: string) => join(tools.build, t);
const llvm = (t: string) => join(tools.clang, "..", t);
const adb = join(tools.build, "../../platform-tools/adb");

async function build(dir: string, title?: string) {
  const p = await project(dir, out);
  if (title) p.title = title;
  const t0 = performance.now();
  const r = await buildNative(p, "android");
  return { ...r, apk: resolve(r.archive), seconds: (performance.now() - t0) / 1000 };
}

// Packaging: alignment, signature, stored libraries, one exported activity, nothing beside the APK.
function inspect(apk: string) {
  ok([bt("zipalign"), "-c", "-P", "16", "4", apk]);
  ok([bt("apksigner"), "verify", apk]);
  const entries = ok(["unzip", "-v", apk]);
  for (const so of ["libmain.so", "libSDL3.so"])
    assert.match(entries, new RegExp(`Stored.*lib/arm64-v8a/${so}`), so + " must be stored uncompressed");
  assert.match(entries, / classes\.dex\n/);
  assert.match(entries, / assets\/licenses\/SDL3\.txt\n/);
  const xml = ok([bt("aapt2"), "dump", "xmltree", apk, "--file", "AndroidManifest.xml"]);
  assert.equal(xml.match(/E: activity/g)?.length, 1);
  assert.match(xml, /exported\(0x01010010\)=true/);
  assert.doesNotMatch(xml, /E: uses-permission|:debuggable\(0x/);
  const dir = join(tmp, "elf");
  rmSync(dir, { recursive: true, force: true });
  for (const so of ["libmain.so", "libSDL3.so"]) {
    ok(["unzip", "-q", "-o", apk, "lib/arm64-v8a/" + so, "-d", dir]);
    const loads = ok([llvm("llvm-readelf"), "-l", join(dir, "lib/arm64-v8a", so)]).split("\n").filter((l) => l.trim().startsWith("LOAD"));
    assert.ok(loads.length > 0, so + " has LOAD segments");
    for (const line of loads) assert.match(line, /0x4000$/, so + " 16 KB page alignment");
  }
  assert.deepEqual(readdirSync(join(apk, "..")).filter((f) => !f.startsWith(".")), [apk.split("/").pop()]);
  return xml;
}

try {
  const starter = join(tmp, "starter");
  await scaffold(starter, true);
  const games = [starter, join(root, "examples/asteroids"), join(root, "examples/physics2d"), join(root, "templates/3d")];
  const sizes: Record<string, number> = {}, apks: Record<string, string> = {};
  for (const g of games) {
    const r = await build(g);
    inspect(r.apk);
    sizes[r.project] = r.bytes;
    apks[r.project] = r.apk;
  }
  const again = await build(join(root, "examples/asteroids"));
  console.log(JSON.stringify({ apkBytes: sizes, cachedRebuildSeconds: +again.seconds.toFixed(1) }));
  assert.ok(sizes.asteroids < 5e6, "Asteroids APK under 5 MB");

  // A title cannot change the manifest's structure.
  const evil = 'x" android:debuggable="true';
  const xml = inspect((await build(starter, evil)).apk);
  assert.ok(xml.includes(`(Raw: "${evil}")`), "label is the literal title");

  // A missing release keystore fails before signing, and the password is never echoed.
  const secret = "kiln-test-secret-91f3";
  Object.assign(process.env, { KILN_ANDROID_KEYSTORE: join(tmp, "missing.jks"), KILN_ANDROID_KEY_ALIAS: "k", KILN_ANDROID_KEYSTORE_PASS: secret });
  try {
    await assert.rejects(build(starter), (e: any) => {
      assert.equal(e.report?.error, "native-link");
      assert.ok(!JSON.stringify(e.report).includes(secret));
      assert.ok(!readFileSync(resolve(e.report.log), "utf8").includes(secret));
      return true;
    });
  } finally {
    for (const k of ["KILN_ANDROID_KEYSTORE", "KILN_ANDROID_KEY_ALIAS", "KILN_ANDROID_KEYSTORE_PASS"]) delete process.env[k];
  }

  // Device: launch, stay alive, accept a tap, and quit on back when Escape is unbound.
  const device = sh([adb, "devices"]).text.split("\n").slice(1).some((l) => /\tdevice$/.test(l));
  if (!device) console.log(JSON.stringify({ device: "skipped" }));
  else {
    // Android's one-time "Viewing full screen" card would take the first back press.
    ok([adb, "shell", "settings", "put", "secure", "immersive_mode_confirmations", "confirmed"]);
    const run = async (apk: string, pkg: string) => {
      ok([adb, "install", "-r", apk]);
      ok([adb, "logcat", "-c"]);
      const start = ok([adb, "shell", "am", "start", "-W", "-n", pkg + "/org.libsdl.app.SDLActivity"]);
      await Bun.sleep(5000);
      const pid = sh([adb, "shell", "pidof", pkg]).text.trim();
      const log = ok([adb, "logcat", "-d"]);
      assert.ok(pid, pkg + " is running");
      assert.doesNotMatch(log, new RegExp(`FATAL EXCEPTION|E SDL/APP|Fatal signal.*${pid}`));
      return { pid, coldStartMs: +(start.match(/TotalTime: (\d+)/)?.[1] ?? -1) };
    };
    const asteroids = await run(apks.asteroids, "local.kiln.asteroids");
    ok([adb, "shell", "am", "force-stop", "local.kiln.asteroids"]);
    const s = await run((await build(starter)).apk, "local.kiln.starter");
    ok([adb, "shell", "input", "tap", "500", "500"]);
    await Bun.sleep(1000);
    assert.equal(sh([adb, "shell", "pidof", "local.kiln.starter"]).text.trim(), s.pid, "tap does not crash");
    ok([adb, "shell", "input", "keyevent", "KEYCODE_BACK"]);
    await Bun.sleep(2000);
    // Android may keep the process cached; the player's main returning is the quit.
    assert.match(ok([adb, "logcat", "-d"]), /Finished main function/, "back quits a game with no Escape binding");
    console.log(JSON.stringify({ device: "ok", asteroidsColdStartMs: asteroids.coldStartMs }));
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
