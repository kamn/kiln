"""Link the shared SDL player with one project's ahead-of-time Kiln modules."""

import concurrent.futures
import fcntl
import gzip
import hashlib
import json
import os
import platform
import plistlib
import re
import shlex
import shutil
import subprocess
import sys
import tarfile
import tempfile
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

import sdk

SRC = sdk.ROOT / "src"
WABT = sdk.TOOLS / "wabt"
RT = WABT / "share/wabt/wasm2c"


def run(*args):
    subprocess.run([str(a) for a in args], check=True)


def query(*args):
    return subprocess.check_output([str(a) for a in args], text=True).strip()


def mac_libraries(install, webp, licenses):
    if platform.system() != "Darwin":
        raise RuntimeError("Build the macOS target on macOS with the Apple command line tools")
    frameworks = install / "Contents/Frameworks"
    frameworks.mkdir(parents=True)
    lib = Path(query("pkg-config", "--variable=libdir", "sdl3")) / "libSDL3.0.dylib"
    target = frameworks / lib.name
    shutil.copyfile(lib, target)
    run("install_name_tool", "-id", "@executable_path/../Frameworks/" + lib.name, target)
    run("codesign", "--force", "--sign", "-", target)
    libs = [target]
    packages = ["sdl3"]
    if webp:
        packages.append("libwebpdecoder")
        webp_lib = Path(query("pkg-config", "--variable=libdir", "libwebpdecoder"))
        libs.append(webp_lib / "libwebpdecoder.a")
        shutil.copyfile(webp_lib.resolve().parent / "COPYING", licenses / "WebP.txt")
    shutil.copyfile(lib.resolve().parent.parent / "LICENSE.txt", licenses / "SDL3.txt")
    return shlex.split(query("pkg-config", "--cflags", *packages)), libs


def cross_libraries(target, webp, licenses):
    if target == "windows":
        win = sdk.windows_sdl()
        system = "kernel32 user32 gdi32 winmm imm32 ole32 oleaut32 version uuid advapi32 setupapi shell32 dinput8"
        libs = [win / "libSDL3.a", *("-l" + n for n in system.split())]
    else:
        sdk.linux_sdl()
        libs = [sdk.SDK / "sdl/libSDL3.a", "-ldl", "-lpthread"]
    includes = [sdk.SDL / "include"]
    if webp:
        # Keep Zig's target libc headers ahead of all sysroot headers.
        root = sdk.SDK / "include"
        if not (root / "webp").is_dir():
            shutil.copytree(sdk.SYS / "usr/include/webp", root / "webp", dirs_exist_ok=True)
        includes.append(root)
        libs.append(sdk.LIB / "libwebp.a")
        shutil.copyfile(sdk.SYS / "usr/share/doc/libwebp-dev/copyright", licenses / "WebP.txt")
    shutil.copyfile(sdk.SDL / "LICENSE.txt", licenses / "SDL3.txt")
    zig = Path(shutil.which("zig")).resolve().parent
    lib = Path(re.search(r'lib_dir[" ]*[:=] *"([^"]+)"', query("zig", "env"))[1])
    for name in ("libcxx", "libcxxabi", "libunwind"):
        shutil.copyfile(lib / name / "LICENSE.TXT", licenses / (name + ".txt"))
    license_file = next(p for p in [zig / "LICENSE", zig.parent / "LICENSE"] if p.is_file())
    shutil.copyfile(license_file, licenses / "Zig.txt")
    return ["-I" + str(i) for i in includes], libs


def physics_object(source, cc, flags):
    # Compiling the unchanging 11 MB of SIMD C dominates a fresh build.
    # Share only the external solver. Gameplay and layout always rebuild.
    flags = [f for f in flags if f != "-I" + str(source.parent) and not f.startswith("-DKILN_WEBP=")]
    identity = [
        cc,
        query(*cc, "--version"),
        platform.machine(),
        flags,
        (WABT / ".version").read_text(),
        sdk.SIMDE_SHA,
        os.getenv("MACOSX_DEPLOYMENT_TARGET"),
        os.getenv("SDKROOT"),
    ]
    key = hashlib.sha256(json.dumps(identity).encode())
    key.update(source.read_bytes())
    key.update(source.with_suffix(".h").read_bytes())
    cache = sdk.BUILD / "physics"
    cache.mkdir(exist_ok=True)
    obj = cache / (key.hexdigest() + ".o")
    with obj.with_suffix(".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if not obj.exists():
            with tempfile.TemporaryDirectory(dir=cache) as tmp:
                built = Path(tmp) / obj.name
                run(*cc, *flags, "-c", source, "-o", built)
                built.replace(obj)
    return obj


def link(work, plan, install, binary, assets):
    target = plan["target"]
    # Different projects may build concurrently. Serialize only downloads
    # and SDK configuration, then compile independently in the staging dirs.
    sdk.BUILD.mkdir(parents=True, exist_ok=True)
    with (sdk.BUILD / ".sdk.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        sdk.install("wabt")
        licenses = assets / "licenses"
        licenses.mkdir(parents=True)
        wabt_license = sdk.fetch(
            "https://raw.githubusercontent.com/WebAssembly/wabt/1.0.42/LICENSE",
            "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30",
        )
        (licenses / "WABT.txt").write_text(
            "wasm2c runtime, WABT 1.0.42\nCopyright 2018 WebAssembly Community Group participants\n"
            + wabt_license.read_text()
        )
        flags = [
            "-O2",
            "-ffp-contract=off",
            "-DNDEBUG",
            "-DKILN_AOT",
            "-DWASM_RT_USE_MMAP=0",
            "-DWASM_RT_MEMCHECK_BOUNDS_CHECK=1",
            "-DKILN_WEBP=" + str(int(plan["webp"])),
        ]
        flags += ["-I" + str(i) for i in (work, WABT / "include", RT)]
        if plan.get("physics"):
            simde = sdk.simde()
            flags.append("-I" + str(simde))
            shutil.copyfile(simde / "COPYING", licenses / "SIMDe.txt")
            shutil.copyfile(sdk.ROOT / "Box3D-LICENSE.txt", licenses / "Box3D.txt")
        if target == "macos":
            cc, cxx = ["cc"], ["c++"]
            cflags, libs = mac_libraries(install, plan["webp"], licenses)
            ldflags = []
        elif target == "android":
            tools = sdk.android_tools()
            sdl = sdk.android_sdl(tools)
            triple = f"--target=aarch64-linux-android{sdk.ANDROID_API}"
            cc, cxx = [str(tools["clang"]), triple], [str(tools["clang"].with_name("clang++")), triple]
            flags.append("-fPIC")  # every object goes into libmain.so
            cflags = ["-I" + str(sdk.SDL / "include")]
            libs = [sdl / "lib/libSDL3.so", "-llog", "-landroid", "-lm"]
            # SDLActivity loads libmain.so; Play requires 16 KB pages on Android 15+.
            ldflags = ["-shared", "-static-libstdc++", "-Wl,-soname,libmain.so", "-Wl,-z,max-page-size=16384", "-s"]
            shutil.copyfile(sdk.SDL / "LICENSE.txt", licenses / "SDL3.txt")
            shutil.copyfile(tools["ndk"] / "NOTICE.toolchain", licenses / "NDK-toolchain.txt")
        else:
            triple = sdk.TRIPLE if target == "linux" else "x86_64-windows-gnu"
            cc, cxx = ["zig", "cc", "-target", triple], ["zig", "c++", "-target", triple]
            cflags, libs = cross_libraries(target, plan["webp"], licenses)
            ldflags = ["-O2", "-s"]
            if target == "windows":
                ldflags.append("-Wl,--subsystem,windows")
    sources = [RT / "wasm-rt-impl.c", RT / "wasm-rt-mem-impl.c"]
    # The module name is the import namespace. wasm2c gives the exports
    # exactly the symbols the game calls, including multi-value returns.
    for module in ["game", *(m for m in ("raster", "Physics", "spatial") if plan.get(m.lower()))]:
        path = work / (module + ".c")
        run(WABT / "bin/wasm2c", "-n", module, work / (module + ".wasm"), "-o", path)
        sources.append(path)
    sources += sorted(SRC.glob("*.cpp"))

    def build(source):
        if source.name == "Physics.c":
            return physics_object(source, cc, flags)
        dest = work / (source.name + ".o")
        compiler = [*cxx, "-std=c++17", "-Wall", "-Wextra"] if source.suffix == ".cpp" else cc
        run(*compiler, *flags, *cflags, "-c", source, "-o", dest)
        return dest

    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        objs = list(pool.map(build, sources))
    binary.parent.mkdir(parents=True, exist_ok=True)
    run(*cxx, *ldflags, *objs, *libs, "-o", binary)


def manifest(plan, api):
    """The launcher manifest. ElementTree escapes every value, so a title cannot add markup."""
    A = "{http://schemas.android.com/apk/res/android}"
    ET.register_namespace("android", A[1:-1])
    root = ET.Element("manifest", {"package": plan["package"], A + "versionCode": "1", A + "versionName": "1.0"})
    ET.SubElement(root, "uses-sdk", {A + "minSdkVersion": str(sdk.ANDROID_API), A + "targetSdkVersion": str(api)})
    ET.SubElement(root, "uses-feature", {A + "glEsVersion": "0x00020000", A + "required": "true"})
    title = plan["title"]
    app = ET.SubElement(root, "application", {
        A + "label": "\\" + title if title[:1] in "@?" else title,  # not a resource reference
        A + "hasCode": "true",
        A + "extractNativeLibs": "false",
        A + "enableOnBackInvokedCallback": "false",  # deliver KEYCODE_BACK to SDL
        A + "theme": "@android:style/Theme.NoTitleBar.Fullscreen",
    })
    activity = ET.SubElement(app, "activity", {
        A + "name": "org.libsdl.app.SDLActivity",
        A + "exported": "true",
        A + "screenOrientation": "sensorLandscape" if plan["orientation"] == "landscape" else "sensorPortrait",
        A + "configChanges": "layoutDirection|locale|grammaticalGender|fontScale|fontWeightAdjustment|orientation|uiMode|screenLayout|screenSize|smallestScreenSize|keyboard|keyboardHidden|navigation|density",
        A + "launchMode": "singleInstance",
    })
    intent = ET.SubElement(activity, "intent-filter")
    ET.SubElement(intent, "action", {A + "name": "android.intent.action.MAIN"})
    ET.SubElement(intent, "category", {A + "name": "android.intent.category.LAUNCHER"})
    return ET.tostring(root, encoding="utf-8", xml_declaration=True)


def android(work, plan):
    """One signed APK: aapt2 links the manifest, then the code, libraries and data are added."""
    stage = work / "apk"
    assets = stage / "assets"
    shutil.copytree(work / "data", assets / "data")
    if (work / "extras").is_dir():
        shutil.copytree(work / "extras", assets, dirs_exist_ok=True)
    lib = stage / "lib/arm64-v8a"
    link(work, plan, stage, lib / "libmain.so", assets)
    tools = sdk.android_tools()
    sdl = sdk.android_sdl(tools)
    shutil.copyfile(sdl / "lib/libSDL3.so", lib / "libSDL3.so")
    (work / "AndroidManifest.xml").write_bytes(manifest(plan, tools["api"]))
    base, unsigned, aligned = work / "base.apk", work / "unsigned.apk", work / "aligned.apk"
    build = tools["build"]
    run(build / "aapt2", "link", "-o", base, "-I", tools["jar"], "--manifest", work / "AndroidManifest.xml")
    with zipfile.ZipFile(base) as src, zipfile.ZipFile(unsigned, "w") as out:
        for item in src.infolist():  # keeps resources.arsc stored, as API 30+ requires
            out.writestr(item, src.read(item))
        files = [(sdl / "classes.dex", "classes.dex")]
        files += [(f, f.relative_to(stage).as_posix()) for f in sorted(stage.rglob("*")) if f.is_file()]
        for f, name in files:
            item = zipfile.ZipInfo(name, (1980, 1, 1, 0, 0, 0))
            item.compress_type = zipfile.ZIP_STORED if name.endswith(".so") else zipfile.ZIP_DEFLATED
            out.writestr(item, f.read_bytes())
    run(build / "zipalign", "-P", "16", "-f", "4", unsigned, aligned)
    # A release key comes from the environment; passwords reach apksigner only as env: sources.
    store = os.getenv("KILN_ANDROID_KEYSTORE")
    env = dict(os.environ)
    if store:
        if not Path(store).is_file():
            raise RuntimeError("KILN_ANDROID_KEYSTORE does not name a keystore file")
        alias = os.getenv("KILN_ANDROID_KEY_ALIAS")
        if not alias or not os.getenv("KILN_ANDROID_KEYSTORE_PASS"):
            raise RuntimeError("Set KILN_ANDROID_KEY_ALIAS and KILN_ANDROID_KEYSTORE_PASS with KILN_ANDROID_KEYSTORE")
    else:
        store, alias = sdk.android_keystore(tools), "kiln-debug"
        env["KILN_ANDROID_KEYSTORE_PASS"] = "android"
    apk = work / "publish" / plan["archive"]
    apk.parent.mkdir(parents=True, exist_ok=True)
    pw = "env:KILN_ANDROID_KEYSTORE_PASS"
    subprocess.run([str(build / "apksigner"), "sign", "--ks", str(store), "--ks-key-alias", alias,
                    "--ks-pass", pw, "--key-pass", pw, "--v4-signing-enabled", "false", "--out", str(apk), str(aligned)], check=True, env=env)
    run(build / "apksigner", "verify", apk)
    run(build / "zipalign", "-c", "-P", "16", "4", apk)


def main(work):
    plan = json.loads((work / "plan.json").read_text())
    target = plan["target"]
    if target == "android":
        return android(work, plan)
    install = work / "publish" / plan["bundle"]
    assets = install / "Contents/Resources" if target == "macos" else install
    binary = work / "publish" / plan["binary"]
    assets.mkdir(exist_ok=True, parents=True)
    shutil.copytree(work / "data", assets / "data")
    if (work / "extras").is_dir():
        shutil.copytree(work / "extras", assets, dirs_exist_ok=True)
    link(work, plan, install, binary, assets)
    if target == "macos":
        plist = {
            "CFBundleIdentifier": "local.kiln." + plan["name"].replace("_", "-"),
            "CFBundleExecutable": binary.name,
            "CFBundleName": plan["title"],
            "CFBundlePackageType": "APPL",
            "CFBundleVersion": "1",
            "NSHighResolutionCapable": True,
        }
        (install / "Contents/Info.plist").write_bytes(plistlib.dumps(plist))
        run("codesign", "--force", "--sign", "-", install)
        run("codesign", "--verify", "--deep", "--strict", install)
    elif target == "linux":
        files = [p for p in sorted(install.rglob("*")) if p.is_file()]
        (install / "SHA256SUMS").write_text(
            "".join(
                f"{hashlib.sha256(p.read_bytes()).hexdigest()}  {p.relative_to(install)}\n"
                for p in files
            )
        )
    archive = work / "publish" / plan["archive"]
    if target == "linux":

        def portable(member):
            member.uid = member.gid = member.mtime = 0
            member.uname = member.gname = ""
            member.mode = 0o755 if member.isdir() or member.name == plan["binary"] else 0o644
            return member

        with (
            archive.open("wb") as file,
            gzip.GzipFile(filename="", fileobj=file, mode="wb", mtime=0) as gz,
            tarfile.open(fileobj=gz, mode="w") as out,
        ):
            out.add(install, arcname=install.name, filter=portable)
    else:
        with zipfile.ZipFile(archive, "w") as out:
            for f in sorted(install.rglob("*")):
                if f.is_file():
                    item = zipfile.ZipInfo.from_file(f, f.relative_to(install.parent))
                    item.date_time = (1980, 1, 1, 0, 0, 0)
                    out.writestr(item, f.read_bytes(), compress_type=zipfile.ZIP_DEFLATED)


if __name__ == "__main__":
    main(Path(sys.argv[1]).resolve())
