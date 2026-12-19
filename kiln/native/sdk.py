"""Fetch pinned build tools into build/ only. No system installs."""

import concurrent.futures
import fcntl
import functools
import hashlib
import io
import json
import os
import platform
import re
import shutil
import subprocess
import tarfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
BUILD = Path(os.environ.get("KILN_NATIVE_CACHE", ROOT.parent / "build/native-sdk")).resolve()
TOOLS = BUILD / "tools"
TARGET = (platform.system(), platform.machine())
TOOLS_BY_PLATFORM = {
    ("Darwin", "arm64"): {
        "wabt": (
            "WebAssembly/wabt/1.0.42/wabt-1.0.42-macos-arm64.tar.gz",
            "3f654779b436c628db3ca4323c51538815f5fbc887a6d5f3bb1c18d36281e240",
        ),
        "wasmtime": (
            "bytecodealliance/wasmtime/v51.0.2/wasmtime-v51.0.2-aarch64-macos-c-api.tar.xz",
            "74f4af5c75168c6ddd10003459519e2bbb5dcb783fc51c25faa400d0a83e899c",
        ),
    },
    ("Linux", "x86_64"): {
        "wabt": (
            "WebAssembly/wabt/1.0.42/wabt-1.0.42-linux-x64.tar.gz",
            "84895407a6bbb80e918f33b16b2fb2206021c150b6bc9ff6f761263a745ab131",
        ),
        "wasmtime": (
            "bytecodealliance/wasmtime/v51.0.2/wasmtime-v51.0.2-x86_64-linux-c-api.tar.xz",
            "f3ba9833ebf8de262d21e1fa0c3ad584911d4525719d17c4ad912edf3efdfd72",
        ),
    },
}


def fetch(url, digest):
    TOOLS.mkdir(parents=True, exist_ok=True)
    path = TOOLS / url.rsplit("/", 1)[1]
    if not path.exists():
        temp = path.with_suffix(".part")
        subprocess.run(
            [
                "curl",
                "-fsSL",
                "--retry",
                "2",
                "--max-time",
                "180",
                "--proto",
                "=https",
                url,
                "-o",
                str(temp),
            ],
            check=True,
        )
        if hashlib.sha256(temp.read_bytes()).hexdigest() != digest:
            raise ValueError(f"Checksum mismatch for {temp.name}")
        temp.replace(path)
    if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
        raise ValueError(f"Checksum mismatch for {path.name}")
    return path


SIMDE_SHA = "ed2a3268658f2f2a9b5367628a85ccd4cf9516460ed8604eed369653d49b25fb"


def simde():
    """Header-only implementation of the SIMD operations in Box3D's Wasm."""
    path = fetch(
        "https://codeload.github.com/simd-everywhere/simde/tar.gz/refs/tags/v0.8.2",
        SIMDE_SHA,
    )
    dest = TOOLS / "simde-0.8.2"
    stamp = dest / ".version"
    if not stamp.exists() or stamp.read_text() != SIMDE_SHA:
        with tarfile.open(path) as src:
            for entry in src:
                if (
                    entry.isfile()
                    and entry.name.startswith(dest.name + "/")
                    and entry.name.endswith((".h", "/COPYING"))
                ):
                    src.extract(entry, TOOLS, filter="data")
        stamp.write_text(SIMDE_SHA)
    return dest


def install(name):
    if TARGET not in TOOLS_BY_PLATFORM:
        raise SystemExit(f"No pinned tools for {TARGET}")
    spec, digest = TOOLS_BY_PLATFORM[TARGET][name]
    org, project, version, filename = spec.split("/")
    dest = TOOLS / name
    archive = fetch(f"https://github.com/{org}/{project}/releases/download/{version}/{filename}", digest)
    stamp = dest / ".version"
    if stamp.exists() and stamp.read_text() == digest:
        return
    dest.mkdir(exist_ok=True)
    with tarfile.open(archive) as src:
        for entry in src:
            if not entry.isfile():
                continue
            rel = entry.name.split("/", 1)[1]
            if name == "wabt" and not rel.startswith(("include/", "share/wabt/wasm2c/", "bin/wasm2c")):
                continue
            if name == "wasmtime" and rel.endswith(".a"):
                continue
            entry.name = rel
            src.extract(entry, dest, filter="data")
    stamp.write_text(digest)


SDK = BUILD / "linux"
SYS = SDK / "sysroot"
LIB = SYS / "usr/lib/x86_64-linux-gnu"
SDL = TOOLS / "SDL3-3.4.22"
DEBS = json.loads((ROOT / "linux.lock.json").read_text())
VM = ("linux-image-6.1.0-50-cloud-amd64", "busybox-static", "libc6", "libgcc-s1")


def package(name):
    url, sha = DEBS[name]
    return fetch("https://deb.debian.org/debian/" + url, sha)


def unpack_deb(path):
    # Debian ar archives contain a data.tar member. Only keep development
    # headers, shared-library metadata and the few files for the test VM.
    data = path.read_bytes()
    assert data[:8] == b"!<arch>\n"
    p = 8
    while p < len(data):
        n = int(data[p + 48 : p + 58])
        if data[p : p + 8] == b"data.tar":
            break
        p += 60 + n + n % 2
    else:
        raise ValueError(path)
    with tarfile.open(fileobj=io.BytesIO(data[p + 60 : p + 60 + n])) as archive:
        for f in archive:
            name = f.name.removeprefix("./")
            if not name.startswith(
                (
                    "usr/include/",
                    "usr/lib/x86_64-linux-gnu/",
                    "lib/x86_64-linux-gnu/",
                    "usr/share/pkgconfig/",
                    "usr/share/doc/libwebp-dev/copyright",
                    "bin/busybox",
                    "boot/vmlinuz-",
                    "usr/share/X11/xkb/",
                    "usr/bin/Xvfb",
                    "usr/bin/xkbcomp",
                )
            ):
                continue
            if not (f.isfile() or f.issym()):
                continue
            if name.endswith(".a") and not name.endswith(("libwebpdecoder.a", "libwebp.a")):
                continue
            if f.issym() and f.linkname.startswith("/"):
                f.linkname = os.path.relpath(SYS / f.linkname[1:], (SYS / name).parent)
            archive.extract(f, SYS, filter="data")


def sysroot(vm=False):
    names = [k for k in DEBS if (k in VM) == vm]
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        for path in pool.map(package, names):
            unpack_deb(path)


def sdl_sources():
    archive = fetch(
        "https://github.com/libsdl-org/SDL/releases/download/release-3.4.22/SDL3-3.4.22.tar.gz",
        "60311d7eb782ba4db8dcf29c01c25e04071973a464a31dd96016dcdbe3ec9427",
    )
    if not SDL.is_dir():
        with tarfile.open(archive) as src:
            src.extractall(TOOLS, filter="data")


TRIPLE = "x86_64-linux-gnu.2.31"


def run(cmd, **kw):
    subprocess.run(list(map(str, cmd)), check=True, cwd=ROOT, **kw)


def linux_sdl():
    if (SDK / "sdl/libSDL3.a").is_file() and (LIB / "libwebp.a").is_file():
        return
    sysroot()
    sdl_sources()
    for name, command in (("cc", f"cc -target {TRIPLE}"), ("ar", "ar"), ("ranlib", "ranlib")):
        wrapper = SDK / name
        wrapper.write_text(f'#!/bin/sh\nexec zig {command} "$@"\n')
        wrapper.chmod(0o755)
    tool = SDK / "toolchain.cmake"
    tool.write_text(f"""set(CMAKE_SYSTEM_NAME Linux)
set(CMAKE_SYSTEM_PROCESSOR x86_64)
set(CMAKE_C_COMPILER "{SDK}/cc")
set(CMAKE_AR "{SDK}/ar")
set(CMAKE_RANLIB "{SDK}/ranlib")
set(CMAKE_C_FLAGS_INIT "-isystem {SYS}/usr/include/x86_64-linux-gnu -isystem {SYS}/usr/include")
set(CMAKE_FIND_ROOT_PATH "{SYS}")
set(CMAKE_FIND_ROOT_PATH_MODE_PROGRAM NEVER)
set(CMAKE_FIND_ROOT_PATH_MODE_PACKAGE ONLY)
set(CMAKE_FIND_ROOT_PATH_MODE_LIBRARY ONLY)
set(CMAKE_FIND_ROOT_PATH_MODE_INCLUDE ONLY)
set(CMAKE_LIBRARY_PATH "{LIB};{SYS}/lib/x86_64-linux-gnu")
""")
    env = dict(
        os.environ,
        PKG_CONFIG_PATH="",
        PKG_CONFIG_LIBDIR=f"{LIB}/pkgconfig:{SYS}/usr/share/pkgconfig",
        PKG_CONFIG_SYSROOT_DIR=str(SYS),
    )
    args = [
        "-DSDL_" + k + "=OFF"
        for k in (
            "SHARED",
            "TEST_LIBRARY",
            "TESTS",
            "EXAMPLES",
            "INSTALL",
            "WAYLAND",
            "KMSDRM",
            "PIPEWIRE",
            "JACK",
            "SNDIO",
            "HIDAPI_LIBUSB",
            "LIBUSB",
            "IBUS",
            "FCITX",
            "LIBURING",
            "VULKAN",
            "GPU",
            "RENDER_GPU",
            "CAMERA",
            "OPENGLES",
            "UNIX_CONSOLE_BUILD",
            "AVX512F",
            "X11_XTEST",
            "DBUS",
        )
    ]
    run(
        [
            "cmake",
            "-S",
            SDL,
            "-B",
            SDK / "sdl",
            "-DCMAKE_BUILD_TYPE=MinSizeRel",
            "-DCMAKE_TOOLCHAIN_FILE=" + str(tool),
            "-DSDL_STATIC=ON",
            "-DSDL_X11=ON",
            "-DSDL_DEPS_SHARED=ON",
            "-DSDL_ALSA=ON",
            "-DSDL_PULSEAUDIO=ON",
            *args,
        ],
        env=env,
    )
    run(["cmake", "--build", SDK / "sdl", "--parallel", "4", "--target", "SDL3-static"], env=env)


def windows_sdl():
    """Build the Windows x64 library from the same pinned sources as Linux."""
    sdk = BUILD / "windows"
    out = sdk / "static"
    if (out / "libSDL3.a").is_file():
        return out
    sdl_sources()
    sdk.mkdir(exist_ok=True, parents=True)
    for name, args in (
        ("cc", "cc -target x86_64-windows-gnu"),
        ("cxx", "c++ -target x86_64-windows-gnu"),
        ("ar", "ar"),
        ("ranlib", "ranlib"),
        ("rc", "rc /:auto-includes gnu"),
    ):
        p = sdk / name
        p.write_text(f'#!/bin/sh\nexec zig {args} "$@"\n')
        p.chmod(0o755)
    tool = sdk / "toolchain.cmake"
    tool.write_text(f"""set(CMAKE_SYSTEM_NAME Windows)
set(CMAKE_SYSTEM_PROCESSOR AMD64)
set(CMAKE_C_COMPILER "{sdk}/cc")
set(CMAKE_CXX_COMPILER "{sdk}/cxx")
set(CMAKE_AR "{sdk}/ar")
set(CMAKE_RANLIB "{sdk}/ranlib")
set(CMAKE_RC_COMPILER "{sdk}/rc")
set(CMAKE_TRY_COMPILE_TARGET_TYPE STATIC_LIBRARY)
""")
    args = [
        "-DSDL_" + k + "=OFF"
        for k in (
            "TESTS",
            "TEST_LIBRARY",
            "INSTALL",
            "EXAMPLES",
            "VULKAN",
            "GPU",
            "RENDER_GPU",
            "CAMERA",
            "AVX512F",
        )
    ]
    run(
        [
            "cmake",
            "-S",
            SDL,
            "-B",
            out,
            "-DCMAKE_BUILD_TYPE=MinSizeRel",
            "-DCMAKE_TOOLCHAIN_FILE=" + str(tool),
            "-DSDL_SHARED=OFF",
            "-DSDL_STATIC=ON",
            *args,
        ]
    )
    run(["cmake", "--build", out, "--parallel", "4", "--target", "SDL3-static"])
    return out


ANDROID_API = 26  # minSdk: AAudio, and nearly every active device


# Android: the installed SDK provides the NDK, build-tools, a platform jar
# and a JDK. Nothing is downloaded except the pinned SDL sources.
@functools.cache
def android_tools():
    def newest(d, pattern="*"):
        found = sorted(d.glob(pattern), key=lambda p: [int(x) for x in re.findall(r"\d+", p.name)])
        return found[-1] if found else None

    home = next(
        (Path(v).expanduser() for v in (os.getenv("ANDROID_HOME"), os.getenv("ANDROID_SDK_ROOT")) if v),
        Path("~/Library/Android/sdk" if platform.system() == "Darwin" else "~/Android/Sdk").expanduser(),
    )
    ndk = Path(os.environ["ANDROID_NDK_HOME"]) if os.getenv("ANDROID_NDK_HOME") else newest(home / "ndk")
    build = newest(home / "build-tools")
    jar = newest(home / "platforms", "android-*")
    missing = [
        (name, pkg)
        for name, pkg, ok in (
            ("Android NDK", "ndk;28.2.13676358", ndk and (ndk / "build/cmake/android.toolchain.cmake").is_file()),
            ("Android build-tools", "build-tools;36.1.0", build and (build / "aapt2").is_file()),
            ("Android platform", "platforms;android-36", jar and (jar / "android.jar").is_file()),
        )
        if not ok
    ]
    if missing:
        name, pkg = missing[0]
        raise RuntimeError(
            f"{name} not found under {home}. Install it with: sdkmanager '{pkg}' "
            "(or set ANDROID_HOME / ANDROID_NDK_HOME)"
        )
    java_home = os.getenv("JAVA_HOME")
    jdk = {}
    for t in ("javac", "keytool"):
        path = Path(java_home, "bin", t) if java_home else shutil.which(t)
        # macOS ships a /usr/bin/javac stub that only prompts to install Java.
        if not path or subprocess.run([str(path), "-version" if t == "javac" else "-help"], capture_output=True).returncode:
            raise RuntimeError(f"{t} not found. Install a JDK 17 or later, or set JAVA_HOME")
        jdk[t] = Path(path)
    host = "darwin-x86_64" if platform.system() == "Darwin" else "linux-x86_64"  # universal on Apple Silicon
    return {
        "ndk": ndk,
        "clang": ndk / f"toolchains/llvm/prebuilt/{host}/bin/clang",
        "build": build,
        "jar": jar / "android.jar",
        "target_api": int(re.findall(r"\d+", jar.name)[0]),  # targetSdk: the installed platform
        **jdk,
    }


@functools.cache
def android_sdl():
    """libSDL3.so and SDL's Java as classes.dex, built once per SDL, NDK and platform."""
    tools = android_tools()
    out = BUILD / "android" / f"{SDL.name}-{tools['ndk'].name}-{tools['target_api']}"
    so, dex = out / "lib/libSDL3.so", out / "classes.dex"
    if so.is_file() and dex.is_file():
        return out
    sdl_sources()
    off = ["-DSDL_" + k + "=OFF" for k in ("STATIC", "TESTS", "TEST_LIBRARY", "INSTALL", "EXAMPLES", "VULKAN", "GPU", "RENDER_GPU", "CAMERA", "ANDROID_JAR")]
    run(
        [
            "cmake", "-S", SDL, "-B", out / "cmake",
            "-DCMAKE_BUILD_TYPE=MinSizeRel",
            "-DCMAKE_TOOLCHAIN_FILE=" + str(tools["ndk"] / "build/cmake/android.toolchain.cmake"),
            "-DANDROID_ABI=arm64-v8a",
            f"-DANDROID_PLATFORM=android-{ANDROID_API}",
            "-DCMAKE_SHARED_LINKER_FLAGS=-Wl,-z,max-page-size=16384",
            "-DSDL_SHARED=ON",
            *off,
        ]
    )
    run(["cmake", "--build", out / "cmake", "--parallel", "4", "--target", "SDL3-shared"])
    so.parent.mkdir(parents=True, exist_ok=True)
    run([tools["clang"].parent / "llvm-strip", "--strip-unneeded", out / "cmake/libSDL3.so", "-o", so])
    classes = out / "classes"
    java = sorted((SDL / "android-project/app/src/main/java/org/libsdl/app").glob("*.java"))
    run([tools["javac"], "-source", "8", "-target", "8", "-nowarn", "-Xlint:-options", "-bootclasspath", tools["jar"], "-d", classes, *java])
    run([tools["build"] / "d8", "--release", "--min-api", ANDROID_API, "--lib", tools["jar"], "--output", out, *sorted(classes.rglob("*.class"))])
    return out


def android_keystore(tools):
    """A debug key generated once in the cache. Its password is not a secret."""
    store = BUILD / "android/debug.keystore"
    store.parent.mkdir(parents=True, exist_ok=True)
    with (BUILD / ".sdk.lock").open("a") as lock:  # concurrent first builds share one key
        fcntl.flock(lock, fcntl.LOCK_EX)
        if not store.is_file():
            temp = store.with_suffix(".part")
            temp.unlink(missing_ok=True)
            run([tools["keytool"], "-genkeypair", "-keystore", temp, "-alias", "kiln-debug", "-keyalg", "RSA",
                 "-keysize", "2048", "-validity", "10000", "-dname", "CN=Kiln Debug", "-storepass", "android", "-keypass", "android"])
            temp.replace(store)
    return store
