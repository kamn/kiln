#include "headless.hpp"
#if defined(_WIN32) || defined(__ANDROID__)
#include <SDL3/SDL_main.h>
#endif

using namespace kiln;
void smoke(Machine &, Graphics &, Audio &);

namespace {
// Save only fields declared persist, in the project-specific SDL directory.
struct Preferences {
    std::string file;
    using Saved = std::array<int32_t, std::size(abi::persistent)>;
    Saved previous{};
    static Saved read(Machine &vm) {
        Saved values{};
        for (size_t i = 0; i < values.size(); ++i)
            values[i] = load<int32_t>(vm.memory + abi::persistent[i]);
        return values;
    }
    explicit Preferences(Machine &vm) {
        if constexpr (abi::persistent.empty()) {
            abi::configure(&vm.game, {0, 0});
            return;
        }
        char *path = SDL_GetPrefPath("Kiln", abi::profile);
        if (path) {
            file = std::string(path) + "profile";
            SDL_free(path);
        }
        std::ifstream in(file);
        Saved values{};
        std::string key;
        bool complete = !file.empty();
        for (size_t i = 0; i < values.size() && complete; ++i)
            complete = (in >> key >> values[i]) && key == abi::persistNames[i];
        if (complete)
            for (size_t i = 0; i < values.size(); ++i)
                std::memcpy(vm.memory + abi::persistent[i], &values[i], sizeof(values[i]));
        abi::configure(&vm.game, {int(complete), 0});
        previous = read(vm);
    }
    void persist(Machine &vm) {
        if (file.empty()) return;
        const auto s = read(vm);
        if (s == previous) return;
        std::ofstream out(file + ".new");
        for (size_t i = 0; i < s.size(); ++i)
            out << abi::persistNames[i] << ' ' << s[i] << '\n';
        out.close();
        if (out && SDL_RenamePath((file + ".new").c_str(), file.c_str()))
            previous = s;
        else
            KILN_ERR("Could not save preferences\n");
    }
};
std::string code(SDL_Scancode s) {
    if (s >= SDL_SCANCODE_A && s <= SDL_SCANCODE_Z) return "Key" + std::string(1, 'A' + s - SDL_SCANCODE_A);
    if (s >= SDL_SCANCODE_1 && s <= SDL_SCANCODE_9) return "Digit" + std::string(1, '1' + s - SDL_SCANCODE_1);
    if (s == SDL_SCANCODE_0) return "Digit0";
    if (s >= SDL_SCANCODE_F1 && s <= SDL_SCANCODE_F12) return "F" + std::to_string(1 + s - SDL_SCANCODE_F1);
    switch (s) {
    case SDL_SCANCODE_TAB: return "Tab";
    case SDL_SCANCODE_BACKSPACE: return "Backspace";
    case SDL_SCANCODE_LALT: return "AltLeft";
    case SDL_SCANCODE_RALT: return "AltRight";
    case SDL_SCANCODE_COMMA: return "Comma";
    case SDL_SCANCODE_PERIOD: return "Period";
    case SDL_SCANCODE_SLASH: return "Slash";
    case SDL_SCANCODE_SEMICOLON: return "Semicolon";
    case SDL_SCANCODE_MINUS: return "Minus";
    case SDL_SCANCODE_EQUALS: return "Equal";
    case SDL_SCANCODE_KP_ENTER: return "NumpadEnter";
    case SDL_SCANCODE_UP:
        return "ArrowUp";
    case SDL_SCANCODE_DOWN:
        return "ArrowDown";
    case SDL_SCANCODE_LEFT:
        return "ArrowLeft";
    case SDL_SCANCODE_RIGHT:
        return "ArrowRight";
    case SDL_SCANCODE_LSHIFT:
        return "ShiftLeft";
    case SDL_SCANCODE_RSHIFT:
        return "ShiftRight";
    case SDL_SCANCODE_LCTRL:
        return "ControlLeft";
    case SDL_SCANCODE_RCTRL:
        return "ControlRight";
    case SDL_SCANCODE_RETURN:
        return "Enter";
    case SDL_SCANCODE_SPACE:
        return "Space";
    case SDL_SCANCODE_ESCAPE:
#ifdef __ANDROID__
    case SDL_SCANCODE_AC_BACK: // the system back button
#endif
        return "Escape";
    default:
        return "";
    }
}

struct Display {
    Window window{nullptr, SDL_DestroyWindow};
    Renderer renderer{nullptr, SDL_DestroyRenderer};
    Texture frame{nullptr, SDL_DestroyTexture};
    bool captured = false;
    explicit Display(bool test) {
        Uint64 flags = test ? SDL_WINDOW_HIDDEN : SDL_WINDOW_RESIZABLE;
        if (!test && abi::fullscreen) flags |= SDL_WINDOW_FULLSCREEN;
#ifdef __ANDROID__
        flags |= SDL_WINDOW_FULLSCREEN; // immersive: hides the system bars
        // A resizable window would otherwise follow the user's rotation setting.
        SDL_SetHint(SDL_HINT_ORIENTATIONS,
                    abi::width >= abi::height ? "LandscapeLeft LandscapeRight" : "Portrait PortraitUpsideDown");
#endif
        window.reset(SDL_CreateWindow(abi::title, abi::width * abi::scale, abi::height * abi::scale, flags));
        sdl(bool(window));
        renderer.reset(SDL_CreateRenderer(window.get(), nullptr));
        sdl(bool(renderer));
        sdl(SDL_SetRenderLogicalPresentation(renderer.get(), abi::width, abi::height, SDL_LOGICAL_PRESENTATION_LETTERBOX));
        frame.reset(
            SDL_CreateTexture(renderer.get(), SDL_PIXELFORMAT_RGBA32, SDL_TEXTUREACCESS_STREAMING, abi::width, abi::height));
        sdl(bool(frame));
        sdl(SDL_SetTextureScaleMode(frame.get(), SDL_SCALEMODE_NEAREST));
        sdl(SDL_SetTextureBlendMode(frame.get(), SDL_BLENDMODE_NONE));
    }
    void show(Graphics &gfx, bool audit = false) {
        gfx.upload(frame.get());
        sdl(SDL_RenderClear(renderer.get()));
        sdl(SDL_RenderTexture(renderer.get(), frame.get(), nullptr, nullptr));
        if (audit) gfx.checkPresentation(renderer.get());
        sdl(SDL_RenderPresent(renderer.get()));
    }
    void mouse(bool live) {
        if (live != captured) captured = SDL_SetWindowRelativeMouseMode(window.get(), live) && live;
    }
};

void play(Machine &vm, Graphics &gfx, Audio &audio, Display &screen) {
    Preferences saves(vm);
    Controls controls(vm, audio);
    controls.view.audio_blocked = !audio.opened();
    Pads pads;
    int n = 0;
    SDL_JoystickID *ids = SDL_GetGamepads(&n);
    for (int i = 0; i < n; i++)
        pads.add(ids[i]);
    SDL_free(ids);
    const uint64_t step = uint64_t(1000000000 * abi::dt);
    const uint64_t epoch = SDL_GetTicksNS();
    auto due = epoch;
    bool background = false;
    if (abi::deck) SDL_HideCursor();
    while (!controls.exit) {
        SDL_Event e;
        while (SDL_PollEvent(&e)) {
            switch (e.type) {
            case SDL_EVENT_QUIT:
            case SDL_EVENT_WINDOW_CLOSE_REQUESTED:
                return;
            case SDL_EVENT_GAMEPAD_ADDED:
                pads.add(e.gdevice.which);
                break;
            case SDL_EVENT_GAMEPAD_REMOVED:
                if (pads.remove(e.gdevice.which)) controls.blur(true);
                break;
            case SDL_EVENT_WINDOW_FOCUS_LOST:
            case SDL_EVENT_WILL_ENTER_BACKGROUND:
                background = true;
                controls.blur();
                screen.mouse(false);
                break;
            case SDL_EVENT_WINDOW_FOCUS_GAINED:
            case SDL_EVENT_DID_ENTER_FOREGROUND:
                background = false;
                due = SDL_GetTicksNS();
                break;
            case SDL_EVENT_KEY_DOWN:
            case SDL_EVENT_KEY_UP:
                if (!background && !e.key.repeat) {
                    if (!abi::keymap && e.key.down && code(e.key.scancode) == "Escape" &&
                        std::none_of(abi::defaultBindings.begin(), abi::defaultBindings.end(),
                                     [](const auto &b){return !strcmp(b.code, "Escape");})) return;
                    if (e.key.down && e.key.scancode == SDL_SCANCODE_F11)
                        SDL_SetWindowFullscreen(
                            screen.window.get(),
                            !(SDL_GetWindowFlags(screen.window.get()) & SDL_WINDOW_FULLSCREEN));
                    else
                        controls.key(code(e.key.scancode), e.key.down);
                }
                break;
            case SDL_EVENT_MOUSE_BUTTON_DOWN:
            case SDL_EVENT_MOUSE_BUTTON_UP:
                if (!background && !abi::keymap) {
                    sdl(SDL_ConvertEventToRenderCoordinates(screen.renderer.get(), &e));
                    controls.pointer(e.button.x, e.button.y);
                }
                if (!background && controls.status.state.live &&
                    (e.button.button == SDL_BUTTON_LEFT || e.button.button == SDL_BUTTON_RIGHT))
                    controls.key(e.button.button == SDL_BUTTON_LEFT ? "Mouse0" : "Mouse2", e.button.down);
                break;
            case SDL_EVENT_MOUSE_MOTION:
                if (!background && controls.status.state.live) {
                    if (abi::keymap) controls.motion(e.motion.xrel, e.motion.yrel);
                    else {
                        sdl(SDL_ConvertEventToRenderCoordinates(screen.renderer.get(), &e));
                        controls.pointer(e.motion.x, e.motion.y);
                    }
                }
                break;
            }
        }
        if (background) {
            pads.poll();
            SDL_Delay(20);
            continue;
        }
        const auto now = SDL_GetTicksNS();
        if (now < due) {
            SDL_DelayPrecise(due - now);
            continue;
        }
        if (now - due > 4 * step) due = now;
        do {
            controls.update(pads.poll());
            due += step;
        } while (due <= now && controls.status.state.live);
        saves.persist(vm);
        if (controls.fullscreen) {
            SDL_SetWindowFullscreen(screen.window.get(),
                                    !(SDL_GetWindowFlags(screen.window.get()) & SDL_WINDOW_FULLSCREEN));
            controls.fullscreen = false;
        }
        controls.view.seconds = float(((now - epoch) / 1000000) % 3600000) * .001f;
        screen.mouse(abi::deck && controls.status.state.live);
        audio.pump();
        gfx.draw(vm, controls.view);
        controls.sync(gfx);
        screen.show(gfx);
    }
}
struct SDLSystem {
    SDLSystem(bool test, bool virtualX) {
        if (test) {
            SDL_SetHintWithPriority(SDL_HINT_VIDEO_DRIVER, virtualX ? "x11" : "dummy", SDL_HINT_OVERRIDE);
            // The isolated Linux guest explicitly supplies an ALSA null sink.
            if (!virtualX || !SDL_getenv("ALSA_CONFIG_PATH"))
                SDL_SetHintWithPriority(SDL_HINT_AUDIO_DRIVER, "dummy", SDL_HINT_OVERRIDE);
            else
                SDL_SetHintWithPriority(SDL_HINT_AUDIO_DRIVER, "alsa", SDL_HINT_OVERRIDE);
            SDL_SetHintWithPriority(SDL_HINT_JOYSTICK_ALLOW_BACKGROUND_EVENTS, "1", SDL_HINT_OVERRIDE);
        }
#ifdef __ANDROID__
        SDL_SetHint(SDL_HINT_ANDROID_TRAP_BACK_BUTTON, "1"); // back arrives as AC_BACK
#endif
        sdl(SDL_Init(SDL_INIT_VIDEO | SDL_INIT_GAMEPAD));
        if (!SDL_InitSubSystem(SDL_INIT_AUDIO) && test) sdl(false);
    }
    ~SDLSystem() { SDL_Quit(); }
};
} // namespace

int main(int argc, char **argv) try {
    const bool virtualX = argc == 2 && !strcmp(argv[1], "--self-test-x11");
    const bool test = virtualX || (argc == 2 && !strcmp(argv[1], "--self-test"));
    const bool headless = argc >= 3 && !strcmp(argv[1], "--headless");
    check(argc == 1 || test || headless, "Usage: game [--self-test | --headless TICKS [--inputs FILE] [--hold CODE] [--capture PNG]]");
    SDLSystem system(test || headless, virtualX);
#ifdef __ANDROID__
    const std::string root = "data"; // SDL resolves relative paths inside the APK assets
#else
    const char *base = SDL_GetBasePath();
    sdl(base != nullptr);
    const auto root = std::string(base) + "data";
#endif
    Environment env;
    Machine vm;
    Graphics gfx(root);
    Audio audio(root, !headless);
    if (headless) return runHeadless(vm, gfx, audio, argc, argv);
    Display d(test);
    if (test) {
        smoke(vm, gfx, audio);
        d.show(gfx, true);
        fprintf(stderr, "video=%s renderer=%s audio=%s readback=%dx%d\n", SDL_GetCurrentVideoDriver(),
                SDL_GetRendererName(d.renderer.get()), SDL_GetCurrentAudioDriver(),
                abi::width * abi::scale, abi::height * abi::scale);
    } else
        play(vm, gfx, audio, d);
} catch (const std::exception &e) {
    KILN_ERR("%s: %s\n", abi::title, e.what());
    return 1;
}
