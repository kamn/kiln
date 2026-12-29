---
title: Android Native Build Target - Plan
type: feat
date: 2026-12-18
artifact_contract: ce-unified-plan/v1
artifact_readiness: implementation-ready
product_contract_source: ce-plan-bootstrap
execution: code
---

# Android Native Build Target - Plan

## Goal Capsule

- **Objective:** `kiln build <project> --target android` produces a signed, installable APK that runs the game in the native SDL3 player, and desktop native builds keep working unchanged.
- **Means:** Extend the existing native pipeline (`kiln/native/build.ts` → `kiln/native/link.py` → `kiln/native/src/`) with an Android branch that uses the installed Android SDK command-line tools and no Gradle (KTD1, KTD4).
- **Authority:** Product Contract Requirements win on behavior. KTDs win on mechanism. Units override neither.
- **Execution profile:** Smoke-first. Packaging and toolchain work is proven by building real APKs and checking them with `zipalign -c` and `apksigner verify`. On-device behavior is proven on the local arm64 emulator, which is required for done on the development Mac (CI and other hosts may skip the device step).
- **Stop conditions:** Stop and report if SDL 3.4.22's Android Java sources cannot be compiled with `javac` and `d8` outside Gradle, or if the SDL player cannot open APK assets through `SDL_LoadFile`. Both are load-bearing for KTD4 and KTD6.
- **Tail ownership:** The caller (LFG) owns review, commit, and PR.

---

## Product Contract

### Summary

Add `android` as a native target beside `linux`, `macos`, and `windows`. The build compiles the same wasm2c output and the same SDL3 player into `libmain.so`, packs it with a cached `libSDL3.so` and SDL's Java sources, compiled and dexed once and cached, into an APK, then aligns and signs it. The first release covers arm64-v8a and games that use keyboard, gamepad, or pointer input.

### Problem Frame

Android games are now wrapped in Capacitor around the web build. That path pulls in Gradle, AndroidX, and a WebView, and the web build inlines every asset as base64 (`kiln/src/project.ts:155-200`). The Linux and Steam Deck target already shows a leaner shape: ahead-of-time C linked into one SDL3 player with raw data files. The user wants Android to be a target they can build directly in the same way, to save APK size and install time.

### Key Decisions

- **Android uses the native SDL3 player as a first-class `kiln build --target android`.** Governs R1, R2, R5. (session-settled: user-directed — chosen over keeping the Capacitor/WebView wrap of the web build: the user wants a target they can build directly, like Linux/Steam Deck, to save space and install time.)

### Requirements

**Command and output**

- R1. `kiln build <project> --target android [--out dir]` is accepted by `kiln/native/build.ts` and `kiln/src/cli.ts`, and prints the same one-line JSON result shape as other native targets (`ok`, `target`, `out`, `archive`, `bytes`, `sha256`).
- R2. The output is one APK at `<out>/android/<folder>/<name>-android-arm64.apk`, with no loose files beside it, signed with APK Signature Scheme v2 or later, that passes `apksigner verify` and `zipalign -c -P 16 4`.
- R3. Native libraries in the APK are 16 KB page aligned and stored uncompressed.
- R4. The build needs no Gradle, no Capacitor, and no per-game Java code.

**Runtime behavior**

- R5. The APK launches the game full screen on an arm64 Android 8.0+ device and plays with the same simulation, art, and sound as the Linux build of the same project.
- R6. Taps reach the game as pointer input, and a paired gamepad or keyboard works through the existing bindings in `kiln.json`.
- R7. The Android back button acts as Escape: games that bind Escape receive it, and games that do not bind it quit, as on desktop.
- R8. Persisted fields survive app restarts, and the game pauses while the app is in the background.

**Toolchain and signing**

- R9. The build finds the Android SDK, NDK, build-tools, and a platform jar from `ANDROID_HOME`, `ANDROID_SDK_ROOT`, `ANDROID_NDK_HOME`, or the default SDK location. If any tool is missing, it fails with a `native-link` JSON error whose message names the missing tool and the `sdkmanager` package that provides it.
- R10. Without configuration, the build signs with a debug key generated once in the native cache. `KILN_ANDROID_KEYSTORE`, `KILN_ANDROID_KEYSTORE_PASS`, and `KILN_ANDROID_KEY_ALIAS` select a release key instead.
- R11. The Android package name defaults to `local.kiln.<name>`. An optional `native.package` in `kiln.json` overrides it and is validated as an Android application ID.

**Compatibility**

- R12. Desktop native targets (`linux`, `macos`, `windows`) produce the same behavior after the shared player changes.
- R13. Projects the native player already rejects (GPU render passes, custom kinds) are rejected for `android` with the same message.

### Success Criteria

- A cached rebuild of Asteroids for `android` finishes in under 30 seconds on the development Mac.
- The build reports the APK byte count. For Asteroids, the APK is under 5 MB.
- On the emulator, Asteroids launches, draws frames, and plays sound with no crash in `logcat`.

### Scope Boundaries

- No changes to the web target or to Capacitor setups outside this repo.
- No iOS target.

### Deferred to Follow-Up Work

- On-screen touch controls (virtual thumbs and buttons from `kiln/runtime/controls.ts`). Until then, the `touch` fact stays 0 on Android, and games that need thumbsticks are not playable by touch alone.
- AAB output via `bundletool` for Google Play.
- x86_64 and armeabi-v7a ABIs.
- Safe-area insets from `SDL_GetWindowSafeArea` into the `inset-*` facts.
- Launcher icon and `versionCode`/`versionName` from `kiln.json`. The first release uses the system default icon and `versionCode` 1.
- Fetching a pinned Android SDK through `kiln/native/sdk.py`.
- A measured APK size and cold-start comparison against the Capacitor build. The Capacitor project is not in this repository.

---

## Planning Contract

### Key Technical Decisions

- KTD1. **Compile with NDK clang, not `zig cc`.** The NDK sysroot (`liblog`, `libandroid`, `libGLESv2`, `libaaudio`) is needed in either case. No verified recipe exists for `zig cc` building Android shared libraries, and SDL's CMake build already supports the NDK toolchain file. Linux and Windows keep using Zig.
- KTD2. **Detect an installed SDK instead of downloading one.** The development Mac has `~/Library/Android/sdk` with NDK 28.2.13676358, build-tools 36.1.0, platform `android-36`, and a JDK 21. Downloading the SDK means accepting Google's license and fetching gigabytes. Resolve each tool once: newest NDK under `ndk/`, newest `build-tools/`, newest `platforms/android-*/android.jar`, and `javac`, `java`, `keytool` from `JAVA_HOME` or `PATH`.
- KTD3. **Build `libSDL3.so` once per SDL version and NDK.** Use SDL 3.4.22's CMake with `$NDK/build/cmake/android.toolchain.cmake`, `ANDROID_ABI=arm64-v8a`, and `ANDROID_PLATFORM=android-26`. Cache it in `KILN_NATIVE_CACHE` under a key of SDL version, NDK version, and flags, as `kiln/native/link.py:physics_object` already does for Box3D.
- KTD4. **Use `org.libsdl.app.SDLActivity` directly, with one cached `classes.dex`.** SDLActivity loads `libSDL3.so` then `libmain.so` by default. Compile SDL's `android-project/app/src/main/java/org/libsdl/app/*.java` once with `javac` against `android.jar`, dex it with `d8 --min-api 26`, and cache it with the SDL library. Games add no Java.
- KTD5. **Assemble the APK with `aapt2 link` plus Python `zipfile`.** `aapt2 link` turns the generated `AndroidManifest.xml` into a base APK. Python then adds `classes.dex`, `lib/arm64-v8a/*.so` (`ZIP_STORED`), and `assets/data/**`. Then `zipalign -P 16 -f 4` and `apksigner sign`. The manifest sets `android:extractNativeLibs="false"`. This keeps all packaging in `link.py`, as the existing targets do.
- KTD6. **Read data through SDL on every platform.** Replace `std::ifstream` in `kiln/native/src/support.hpp:readFile` with `SDL_LoadFile`. On Android the data root is the relative path `data`, which SDL resolves inside the APK assets. SDL 3.4.22 returns `./` from `SDL_GetBasePath` on Android, and `std::ifstream` cannot read APK assets.
- KTD7. **Link with `-Wl,-z,max-page-size=16384`.** Google Play requires 16 KB page alignment for native libraries on Android 15+ devices. NDK r28 defaults to it already. The explicit flag keeps it true on older NDKs.
- KTD8. **Convert WebP to PNG at packaging, as for Windows.** This reuses the branch in `kiln/native/build.ts:prepare` and avoids building libwebp for Android.
- KTD9. **Use C++ statically (`-static-libstdc++`).** `libmain.so` does not need `libc++_shared.so` in the APK. SDL is C and needs no C++ runtime.
- KTD10. **Use SDL's default touch-to-mouse events for input.** SDL synthesizes mouse events from the first finger, so taps reach the existing `controls.pointer` and `Mouse0` paths in `kiln/native/src/player.cpp`. For back, the player sets `SDL_HINT_ANDROID_TRAP_BACK_BUTTON` to `1` before `SDL_Init`, maps `SDL_SCANCODE_AC_BACK` to `"Escape"` in `code()`, and treats `AC_BACK` like `ESCAPE` in the unbound-Escape quit check in `play()`. The manifest sets `android:enableOnBackInvokedCallback="false"`, because apps targeting API 36 get predictive back and would not receive `KEYCODE_BACK` otherwise.
- KTD11. **Lock orientation from the native size.** The manifest uses `sensorLandscape` when `width >= height` and `sensorPortrait` otherwise. It also declares the full `configChanges` set, so rotation and keyboard changes do not restart the activity.
- KTD13. **Generate the manifest with `xml.etree.ElementTree`.** The label comes from the `kiln.json` title, which agents write. A serializer escapes every attribute value, so a title cannot add attributes or elements. A title that starts with `@` or `?` is prefixed with `\` so aapt2 does not read it as a resource reference. The launcher `SDLActivity` is the only component and is `android:exported="true"`, which API 31+ requires for an activity with an intent filter. The manifest declares no permissions.
- KTD12. **Target the installed platform.** `minSdkVersion` is 26, because SDL uses AAudio there and that covers almost all active devices. `targetSdkVersion` is the API level of the `android.jar` the build found.

### High-Level Technical Design

The diagram shows the data flow. It is directional, not a specification. Boxes marked "cached" are built once per SDL/NDK version and reused across games.

```mermaid
flowchart TB
  K[game.kiln + kiln.json] --> P[build.ts prepare: wasm, layout.hpp, data/, plan.json]
  P --> W[link.py: wasm2c game.c raster.c ...]
  W --> C[NDK clang -shared: libmain.so]
  S[SDL 3.4.22 source] --> SO[CMake + NDK: libSDL3.so cached]
  S --> J[javac + d8: classes.dex cached]
  M[generated AndroidManifest.xml] --> A2[aapt2 link: base.apk]
  A2 --> Z[zipfile: + classes.dex, lib/arm64-v8a/*.so stored, assets/data/**]
  C --> Z
  SO --> Z
  J --> Z
  Z --> ZA[zipalign -P 16 4]
  ZA --> SG[apksigner sign: debug key cached or KILN_ANDROID_KEYSTORE]
  SG --> OUT[name-android-arm64.apk]
```

The runtime split inside the APK:

| APK path | Producer | Loaded by |
|---|---|---|
| `classes.dex` | SDL Java, cached | Android runtime, starts `SDLActivity` |
| `lib/arm64-v8a/libSDL3.so` | SDL CMake, cached | `SDLActivity.loadLibraries` |
| `lib/arm64-v8a/libmain.so` | game + player | `SDLActivity`, calls `SDL_main` |
| `assets/data/**` | `prepare` data folder | `SDL_LoadFile("data/...")` |

### Assumptions

- The Linux/Windows `-DKILN_*` flag set and the wasm2c runtime compile unchanged for `aarch64-linux-android26`.
- SDL 3.4.22's release tarball includes `android-project/`, and its Java compiles against `android-36` `android.jar` with no AndroidX dependency.
- `SDL_LoadFile` with a relative `data/...` path finds APK assets in SDL 3.4.22. This is checked first in U1 on the emulator.
- The local `Medium_Phone_API_36.1` arm64 AVD can run headless on the development Mac for the smoke test.

### Risks

| Risk | Mitigation |
|---|---|
| `SDLActivity` needs classes or resources from SDL's Gradle project (for example `HIDDeviceManager` or a theme). | Compile every Java file in `org/libsdl/app/`. Use the platform theme `@android:style/Theme.NoTitleBar.Fullscreen` in the manifest. |
| The emulator is slow or unavailable in CI. | Run the emulator step only when `adb devices` lists a device. Packaging checks always run. |
| Release keystore passwords leak into logs. | Pass passwords to `apksigner` as `env:` or `file:` sources, never on the command line, and never write them to `build.log` or the `native-link` JSON message. |
| The player exits via `return` from `main` on Escape, which on Android ends the activity. | Accept it for R7: back quits a game with no Escape binding, which matches desktop. |
| Android discards stdout and stderr, so player errors are invisible. | On `__ANDROID__`, report the `main` catch-block message and the preferences-save failure through `SDL_Log`, which reaches logcat. |

---

## Implementation Units

### U1. Make the shared player load data through SDL and start on Android

- **Goal:** The player reads data and starts correctly on Android without changing desktop behavior.
- **Requirements:** R5, R7, R8, R12. KTD6, KTD10.
- **Dependencies:** none.
- **Files:** `kiln/native/src/support.hpp`, `kiln/native/src/player.cpp`, `kiln/native/src/spatial.hpp`, `kiln/native/src/graphics.cpp`.
- **Approach:** Replace `readFile`'s `std::ifstream` with `SDL_LoadFile`, keeping the 64 MiB limit and the error text. Include `SDL3/SDL_main.h` under `_WIN32 || __ANDROID__`. On `__ANDROID__`, use `data` as the data root instead of `SDL_GetBasePath() + "data"`. Apply the back handling from KTD10. On `__ANDROID__`, always add `SDL_WINDOW_FULLSCREEN` to the window flags so SDL uses immersive mode, and send error messages through `SDL_Log`. The existing `SDL_EVENT_WILL_ENTER_BACKGROUND` handling already pauses, and `Preferences::persist` already writes to `SDL_GetPrefPath`, so R8 needs no new code. Verify that on device in U5.
- **Patterns:** existing `readFile` callers in `graphics.cpp` and `spatial.hpp`. Existing `_WIN32` guard on `SDL_main.h`.
- **Test scenarios:**
  - Happy path: `bun run native:test` builds the starter and Asteroids for the host, and the state hash, pixel digest, and sound checks still pass.
  - Error path: a build whose data file is missing at runtime prints `Bad file or missing data at <path>` and exits 1, as before.
  - Integration (in U5): on the emulator, Asteroids loads its WAV assets from `assets/data/` and `logcat` shows no missing-data error.
- **Verification:** `bun test ./test/native.test.ts` and `bun run native:test` pass on the Mac. The Android half of this unit (assets load from the APK, back, full screen) is proven by the first `android:test` device run after U4. If assets do not load there, stop per the Goal Capsule before further packaging work.

### U2. Locate the Android toolchain and build the cached SDL pieces

- **Goal:** `kiln/native/sdk.py` can return paths to every Android tool and to cached `libSDL3.so`, `classes.dex`, and a debug keystore.
- **Requirements:** R4, R9, R10. KTD1, KTD2, KTD3, KTD4, KTD12.
- **Dependencies:** none.
- **Files:** `kiln/native/sdk.py`.
- **Approach:** Add `android_tools()` to resolve the SDK root, NDK, build-tools (newest by version sort), `android.jar` and its API level (parse the number from `platforms/android-<N>` names that may carry suffixes), and the JDK tools. It raises an error naming the first missing tool and the `sdkmanager` package that provides it. Add `android_sdl()`: fetch SDL 3.4.22 through the existing `fetch` and SHA check, configure CMake with the NDK toolchain file (`SDL_SHARED=ON`, `SDL_STATIC=OFF`, `-Wl,-z,max-page-size=16384`), build `SDL3-shared`, and compile and dex the Java. Store all outputs in one directory keyed by SDL version, NDK version, and API level. Add `android_keystore()`, which runs `keytool -genkeypair` once into the cache with a fixed debug alias and password, passing `-dname`, `-storepass`, and `-keypass` so it runs non-interactively. Configure SDL with `SDL_TESTS`, `SDL_EXAMPLES`, and `SDL_INSTALL` off, as `linux_sdl` does. Compile the Java with `javac -source 8 -target 8 -bootclasspath android.jar` and dex with `d8 --lib android.jar --min-api 26`.
- **Patterns:** `sdk.linux_sdl()` and `sdk.windows_sdl()` for fetch, configure, and the cache layout. The `fcntl` lock in `link.link` for concurrent builds.
- **Test scenarios:**
  - Happy path: on the Mac, `android_tools()` finds NDK 28.2.13676358, build-tools 36.1.0, and API 36.
  - Happy path: a second call to `android_sdl()` returns the cached files without running CMake.
  - Error path: with `ANDROID_HOME` pointing at an empty directory and no default SDK, the build fails with a message that names the missing NDK.
  - Edge case: with two NDK versions installed, the newest one is chosen unless `ANDROID_NDK_HOME` names one.
- **Verification:** the U5 integration build runs end to end. A second build logs no SDL CMake step.

### U3. Accept the android target and plan its outputs

- **Goal:** `kiln build --target android` reaches `link.py` with a correct plan.
- **Requirements:** R1, R11, R13. KTD8.
- **Dependencies:** none.
- **Files:** `kiln/native/build.ts`, `kiln/native/abi.ts`, `kiln/src/cli.ts`, `kiln/test/native.test.ts`.
- **Approach:** Add `android` to `targets` and to both usage strings. In `prepare`, convert WebP to PNG for `android` as for `windows`. For `android`, `binary` and `archive` are both `<name>-android-arm64.apk` at the publish root, with no bundle prefix, because `buildNative` already renames the publish directory to `<out>/android/<folder>`. Add `package` to the plan. In `settings`, read optional `native.package`. Validate it as dot-separated segments that each start with a letter and contain only `[A-Za-z0-9_]`, with at least two segments. Derive the default from `local.kiln.` plus the project name, with `-` mapped to `_` and a leading digit prefixed with `g`, so the default passes the same validator. Add `orientation` (`landscape` or `portrait`) from the native width and height.
- **Patterns:** the existing per-target branches in `prepare` and the validation style in `abi.ts:settings`.
- **Test scenarios:**
  - Happy path: `prepare` for a starter project with `target` `android` writes a plan with `archive` `<name>-android-arm64.apk`, the default package `local.kiln.<name>`, and `orientation` `landscape`.
  - Edge case: project name `my-game` produces package `local.kiln.my_game`. A name such as `1abc` produces `local.kiln.g1abc`, which passes the validator.
  - Error path: `native.package` set to `bad..id`, `1abc.x`, or `single` fails with a `native-build` error naming `native.package`.
  - Error path: an unknown target such as `--target ios` still returns the usage error, and the usage text lists `android`.
  - Edge case: a project with a WebP asset packages `<asset>.webp.png` for `android`, and `plan.webp` stays false.
  - Error path: a project with `renderer: "webgpu"` is rejected for `android` with the existing message.
- **Verification:** `bun test ./test/native.test.ts` passes, with new cases in the existing "reject unsafe extras, invalid targets..." and "derive a project..." tests or beside them.

### U4. Compile, package, align, and sign the APK

- **Goal:** `link.py` turns a prepared work directory into a signed APK.
- **Requirements:** R2, R3, R4, R10. KTD5, KTD7, KTD9, KTD11, KTD12.
- **Dependencies:** U1, U2, U3.
- **Files:** `kiln/native/link.py`.
- **Approach:** In `link()`, add an `android` compiler branch: `$NDK/toolchains/llvm/prebuilt/<host>/bin/clang --target=aarch64-linux-android26`, where `<host>` is `darwin-x86_64` on macOS for any CPU (a universal binary) and `linux-x86_64` on Linux, the same `flags`, SDL include path, and link flags `-shared -static-libstdc++ -Wl,-z,max-page-size=16384 -Wl,-soname,libmain.so -s` plus `libSDL3.so -llog -landroid -lGLESv2 -lm`. Link `libmain.so` to a path inside the work directory, not to `plan.binary`. In `main()`, add an `android` branch that skips the desktop install layout: `data/`, licenses, and `native.extras` are staged in the work directory and packed into the APK under `assets/`, and only the APK is written to `publish/`. It writes the manifest per KTD13 (package, label from `title`, exported SDLActivity, launcher intent filter, orientation from the plan, `configChanges`, `extractNativeLibs="false"`, `enableOnBackInvokedCallback="false"`, GLES 2 feature, `hasCode="true"`), runs `aapt2 link -I android.jar --manifest ... --min-sdk-version 26 --target-sdk-version <api>`, and appends to aapt2's output, keeping `resources.arsc` stored, `classes.dex`, both `.so` files as `ZIP_STORED`, `assets/data/**`, and `assets/licenses/**` with fixed timestamps. Then it runs `zipalign -P 16 -f 4` and `apksigner sign` with the debug or env keystore, followed by `apksigner verify`. Licenses go under `assets/licenses/` and include SDL3, WABT, and the NDK toolchain notice (`$NDK/NOTICE.toolchain`, covering the statically linked libc++), plus SIMDe and Box3D when physics is used.
- **Patterns:** `link.link` compile pool and `physics_object` cache. The deterministic `ZipInfo` dates in the Windows/macOS archive branch.
- **Test scenarios:**
  - Happy path: building the 2D starter produces an APK in which `zipalign -c -P 16 4` and `apksigner verify` both pass.
  - Happy path: `lib/arm64-v8a/libmain.so` and `libSDL3.so` have `compress_type == ZIP_STORED`, and `assets/data/` holds every packaged asset.
  - Happy path: `llvm-readelf -l libmain.so` shows `LOAD` segment alignment of `0x4000`.
  - Integration: `examples/physics2d` (raster + physics2d) and the 3D template (Box3D + spatial) build to APKs. This covers the raster, Physics, and spatial wasm2c modules.
  - Error path: with `KILN_ANDROID_KEYSTORE` set to a missing file, the build fails with a `native-link` error, and neither `build.log` nor the JSON message contains the keystore password.
  - Edge case: a title of `x" android:debuggable="true` produces a manifest whose label is that literal text and which has no debuggable flag (`aapt2 dump xmltree`).
  - Happy path: `aapt2 dump xmltree` shows exactly one activity, with `exported` true, and no permissions.
  - Happy path: the publish directory holds only the APK.
  - Edge case: a rebuild into the same `--out` replaces the managed directory, as for other targets.
- **Verification:** the U5 script passes.

### U5. Add the Android integration check

- **Goal:** One command proves APKs build and, when a device is present, run.
- **Requirements:** R2, R3, R5, R6, R7, R8, success criteria.
- **Dependencies:** U4.
- **Files:** `kiln/scripts/test-android.ts`, `kiln/package.json`.
- **Approach:** Add `bun run android:test`. It builds the starter, Asteroids, Dropworks (`examples/physics2d`), and Knockdown (the 3D template) for `android` into a temp directory, then runs the zipalign, apksigner, stored-library, and ELF-alignment checks from U4. It prints the APK byte counts and the cached rebuild time. If `adb devices` lists a device, it installs Asteroids, launches it with `am start -W` (recording TotalTime), waits 5 seconds, checks the process is alive and `logcat` has no `FATAL` lines and no `SDL_Log` error from the player, sends `KEYCODE_BACK`, and checks the process exits. If no device is present, it reports the device step as skipped.
- **Execution note:** Smoke-first. Run `native:test` after U1 lands. Run this script as soon as U4 produces an APK, and on every packaging change after that.
- **Patterns:** `kiln/scripts/test-native.ts` for temp-directory builds and asserts.
- **Test scenarios:**
  - Happy path: with the emulator running, all four APKs pass the checks, Asteroids stays alive for 5 seconds, and back exits it.
  - Edge case: with no device, the script passes the packaging checks and reports `device: skipped`.
  - Integration: a tap via `adb shell input tap` on a pointer-driven starter reaches the game without crashing.
- **Verification:** `bun run android:test` exits 0 on the development Mac with the emulator running.

### U6. Document the target

- **Goal:** Users and agents can find and use the Android target.
- **Requirements:** R1, R9, R10, R11.
- **Dependencies:** U4.
- **Files:** `kiln/native/README.md`, `README.md`, `kiln/src/cli.ts`.
- **Approach:** Add `android` to the "Build hosts and targets" table (output: signed arm64 APK. Requirements: Android SDK with NDK, build-tools, a platform, and a JDK). Add a short section on signing env vars, `native.package`, `adb install`, and the touch limitation. Add an "Android (arm64 APK via SDL3) | preview" row to the root README status table. Update the CLI help line.
- **Test expectation:** none -- documentation only.
- **Verification:** `kiln --help` lists `android`.

---

## Verification Contract

| Gate | Command (from `kiln/`) | Proves |
|---|---|---|
| Unit | `bun test ./test/native.test.ts` | R1, R11, R13, U3 plan shape |
| Full unit suite | `bun test` | no regressions elsewhere |
| Desktop regression | `bun run native:test` | R12 after U1 |
| Android packaging and device | `bun run android:test` | R2–R8, success criteria |

The device part of `android:test` needs a running emulator or a connected device. Start the local AVD with `~/Library/Android/sdk/emulator/emulator -avd Medium_Phone_API_36.1 -no-window -no-audio`.

---

## Definition of Done

- `kiln build examples/asteroids --target android` prints `ok: true` with an APK path, and the APK passes `apksigner verify` and `zipalign -c -P 16 4`.
- All four Verification Contract gates pass on the development Mac, with the device step run, not skipped.
- `android:test` output records the APK sizes, the cached rebuild time, and the cold-start TotalTime.
- Desktop native outputs pass `native:test` unchanged.
- No experimental or abandoned code paths remain in the diff, and no keystore secrets appear in logs or committed files.

---

## Sources

- SDL3 Android README: https://wiki.libsdl.org/SDL3/README-android (SDLActivity, asset access, base path).
- SDL change "Use a base path of ./ on Android" (base-path behavior in 3.4.x).
- NDK with other build systems: https://developer.android.com/ndk/guides/other_build_systems (clang `--target`, `-soname`).
- Command-line APK without Gradle: https://hereket.github.io/posts/android_from_command_line (aapt2, d8, zipalign, apksigner order).
- Local code: `kiln/native/build.ts:27` (`prepare`), `kiln/native/link.py:113` (`link`), `kiln/native/src/support.hpp:23` (`readFile`), `kiln/native/src/player.cpp:253` (`main`).
