#include "input.hpp"

namespace kiln {
using namespace abi;
using Button = SDL_GamepadButton;
static constexpr Button order[] = {
    SDL_GAMEPAD_BUTTON_SOUTH,      SDL_GAMEPAD_BUTTON_EAST,          SDL_GAMEPAD_BUTTON_WEST,
    SDL_GAMEPAD_BUTTON_NORTH,      SDL_GAMEPAD_BUTTON_LEFT_SHOULDER, SDL_GAMEPAD_BUTTON_RIGHT_SHOULDER,
    SDL_GAMEPAD_BUTTON_INVALID,    SDL_GAMEPAD_BUTTON_INVALID,       SDL_GAMEPAD_BUTTON_BACK,
    SDL_GAMEPAD_BUTTON_START,      SDL_GAMEPAD_BUTTON_LEFT_STICK,    SDL_GAMEPAD_BUTTON_RIGHT_STICK,
    SDL_GAMEPAD_BUTTON_DPAD_UP,    SDL_GAMEPAD_BUTTON_DPAD_DOWN,     SDL_GAMEPAD_BUTTON_DPAD_LEFT,
    SDL_GAMEPAD_BUTTON_DPAD_RIGHT, SDL_GAMEPAD_BUTTON_GUIDE};
void Pads::add(SDL_JoystickID id) {
    if (!opened.count(id))
        if (auto *p = SDL_OpenGamepad(id)) opened.emplace(id, Slot{p});
}
bool Pads::remove(SDL_JoystickID id) {
    auto it = opened.find(id);
    if (it == opened.end()) return false;
    const bool active = id == owners[0] || id == owners[1] || id == buttons;
    for (auto &o : owners)
        if (o == id) o = 0;
    if (buttons == id) buttons = 0;
    SDL_CloseGamepad(it->second.handle);
    opened.erase(it);
    return active;
}
Pads::~Pads() {
    while (!opened.empty())
        remove(opened.begin()->first);
}
Sample Pads::poll() {
    Sample now;
    const auto before = owners[0];
    for (auto &[id, slot] : opened) {
        auto *p = slot.handle;
        auto &old = slot.prev;
        for (int i = 0; i < 2; i++) {
            const int j = i * 2;
            auto axis = [&](int k) {
                return std::max(-1.f, SDL_GetGamepadAxis(p, SDL_GamepadAxis(k)) / 32767.f);
            };
            const float x = axis(j), y = axis(j + 1), a = old.sticks[j], b = old.sticks[j + 1];
            const float threshold = i ? .24f : .18f;
            if (std::hypot(x, y) > threshold &&
                (std::hypot(a, b) <= threshold || std::hypot(x - a, y - b) > .09f || !owners[i]))
                owners[i] = id;
            old.sticks[j] = x;
            old.sticks[j + 1] = y;
        }
        u32 bits = 0;
        for (size_t k = 0; k < std::size(order); k++) {
            const bool down = k == 6 || k == 7
                                  ? SDL_GetGamepadAxis(p, k == 6 ? SDL_GAMEPAD_AXIS_LEFT_TRIGGER
                                                                 : SDL_GAMEPAD_AXIS_RIGHT_TRIGGER) > 9000
                                  : SDL_GetGamepadButton(p, order[k]);
            if (down) bits |= 1u << k;
        }
        if (bits & ~old.held) {
            buttons = id;
            now.down |= bits & ~old.held;
        }
        old.held = bits;
    }
    if (buttons) now.held = opened.at(buttons).prev.held;
    for (int i = 0; i < 4; i++)
        if (owners[i / 2]) now.sticks[i] = opened.at(owners[i / 2]).prev.sticks[i];
    now.changed = before != owners[0];
    return now;
}

static constexpr bool clockInput(const abi::Input &a) {
    return a.kind == point && std::string_view(a.name) == "clock-utc";
}

// One atomic sample. A single f32 Unix time would lose minutes, and a signed
// i32 second would roll over in 2038. 86400 * 128 fits exactly in 24 bits.
static V utcNow() {
    SDL_Time ns;
    if (!SDL_GetCurrentTime(&ns) || ns < 0) return {-1, -1};
    constexpr int64_t day = 86400LL * SDL_NS_PER_SECOND;
    return {float(ns / day), float((ns % day) / (SDL_NS_PER_SECOND / 128)) / 128.f};
}

Controls::Controls(Machine &sim, Audio &sound, bool realtime) : vm(sim), audio(sound) {
    if (realtime)
        for (const auto &a : actions)
            if (clockInput(a)) utc = vm.memory + abi::input + a.offset;
    status.read(vm);
    focus.deck = abi::deck;
    bind();
}
void Controls::bind() {
    if constexpr (!abi::keymap) return;
    abi::bindings(&vm.game, focus);
    bindings.clear();
    records(vm, [&](Record r) {
        if (r.tag == Keymap_bind::id_tag) {
            auto d = r.as<Keymap_bind>();
            bindings[text(d.code)] = {d.id, text(d.action)};
        } else if (r.tag == Keymap_play::id_tag) {
            auto d = r.as<Keymap_play>();
            bindings[text(d.code)].action = text(d.action);
        } else if (r.tag == Keymap_trigger_only::id_tag)
            triggerOnly = r.as<Keymap_trigger_only>().enabled;
    });
}
void Controls::clearRecord() {
    std::memset(vm.memory + abi::input, 0, abi::record);
    const V unset{-1, -1};
    for (auto a : actions)
        if (a.kind == point) std::memcpy(vm.memory + abi::input + a.offset, &unset, sizeof(unset));
}
void Controls::write(std::string_view name, float x, float y, bool edge) {
    for (auto a : actions)
        if (name == a.name) {
            uint8_t *p = vm.memory + abi::input + a.offset;
            if (a.kind == axis)
                std::memcpy(p, &x, 4);
            else if (a.kind == point) {
                V v{x, y};
                std::memcpy(p, &v, sizeof(v));
            } else if (a.kind == held || edge) {
                const u32 bits = word(p) | a.mask;
                std::memcpy(p, &bits, 4);
            }
            return;
        }
    // Optional platform facts are supplied only when the game declares them.
}
void Controls::sync(const Graphics &gfx) {
    buttons = gfx.buttons;
    focus.live = status.state.live;
    focus.count = int(buttons.size());
    focus.index = -1;
    for (int i = 0; i < focus.count; i++)
        if (buttons[i].id == view.hot) focus.index = i;
    if (!focus.live && focus.count && focus.index < 0) {
        focus.index = 0;
        view.hot = buttons.front().id;
    }
}
std::string Controls::selected() const {
    return focus.index >= 0 && focus.index < int(buttons.size()) ? text(buttons[focus.index].key) : "";
}
void Controls::key(const std::string &code, bool down) {
    if (code.empty() || (abi::keymap && !bindings.count(code))) return;
    if (down) {
        if (keys.insert(code).second) edges.insert(code);
    } else if (keys.erase(code)) releasedKeys.insert(code);
    view.gamepad = -1;
    if (abi::keymap) view.last_button = bindings.at(code).key;
}
void Controls::motion(float x, float y) {
    movement.x += x;
    movement.y += y;
}
Controls::Action Controls::navigate(int key) {
    focus.key = key;
    if (key < 0)
        abi::steer(&vm.game, focus);
    else
        abi::navigate(&vm.game, focus);
    Action selected;
    records(vm, [&](Record r) {
        switch (r.tag) {
        case Keymap_tilt::id_tag:
            focus.tilt = r.as<Keymap_tilt>().direction;
            break;
        case Keymap_focus::id_tag:
            focus.index = r.as<Keymap_focus>().index;
            view.hot = buttons.at(focus.index).id;
            break;
        case Keymap_confirm::id_tag: {
            const auto &b = buttons.at(r.as<Keymap_confirm>().index);
            selected = {text(b.key), b.value};
            break;
        }
        case Keymap_activate::id_tag:
            selected.first = text(r.as<Keymap_activate>().action);
            break;
        case Keymap_click::id_tag: {
            auto id = r.as<Keymap_click>().action;
            for (auto &b : buttons)
                if (b.key == id) selected = {text(b.key), b.value};
            break;
        }
        default:
            throw std::runtime_error("Unhandled navigation event");
        }
    });
    return selected;
}
void Controls::tick() {
    // Both control paths reach here after building the record. Raw playback
    // goes straight to Machine::tick and always uses its recorded sample.
    if (utc) {
        const auto sample = utcNow();
        std::memcpy(utc, &sample, sizeof(sample));
    }
    vm.tick();
    status.read(vm);
    audio.accept(vm, status.mix);
    exit |= status.exit;
    fullscreen ^= status.fullscreen;
    if (status.rebind) bind();
    if (status.clear) {
        keys.clear();
        edges.clear();
        releasedKeys.clear();
        buttons.clear();
        view.hot = -1;
        focus.count = 0;
        focus.index = -1;
        focus.live = status.state.live;
        movement = {};
    }
}
void Controls::blur(bool unplugged) {
    keys.clear();
    edges.clear();
    releasedKeys.clear();
    pointerAt = {-1,-1};
    lastHeld = 0;
    movement = {};
    focus.tilt = 0;
    if (abi::keymap && status.state.live) {
        clearRecord();
        write(unplugged ? "pad-lost" : "focus-lost");
        tick();
    }
    audio.silence();
}
// Standard input devices use kiln.json keys or the same defaults as the
// browser. Actions with several bindings share one bit, including fast taps.
void Controls::mapped(const Sample &pad) {
    clearRecord();
    std::array<int, actions.size()> direction{};
    for (auto &b : defaultBindings) {
        const auto &action = actions[b.index];
        const std::string code(b.code);
        bool down, edge, up;
        if (code.rfind("pad:", 0) == 0) {
            const u32 mask = 1u << std::stoi(code.substr(4));
            down = (pad.held & mask) != 0;
            edge = (pad.down & mask) != 0;
            up = (lastHeld & mask) && !down;
        } else {
            down = keys.count(code);
            edge = edges.count(code);
            up = releasedKeys.count(code);
        }
        if (action.kind == axis) {
            if (down) direction[b.index] |= b.sign > 0 ? 1 : 2;
        } else if (action.kind == pressed ? edge : action.kind == released ? up : down) {
            write(action.name);
        }
    }
    for (size_t i = 0; i < actions.size(); ++i) {
        const auto &action = actions[i];
        if (action.kind == axis) {
            const float stick = action.stick >= 0 ? pad.sticks[action.stick] : 0;
            float x = direction[i] == 1 ? 1.f : direction[i] == 2 ? -1.f : 0.f;
            if (!x && std::abs(stick) >= .15f) x = stick;
            write(action.name, x);
        } else if (action.kind == point && !clockInput(action)) {
            write(action.name, pointerAt.x, pointerAt.y);
        }
    }
    lastHeld = pad.held;
    edges.clear();
    releasedKeys.clear();
    movement = {};
    tick();
}

void Controls::update(const Sample &pad) {
    const bool live = status.state.live;
    if (abi::keymap && !live && buttons.empty()) return;
    view.held = pad.held;
    view.stick_x = focus.stick_x = pad.sticks[0];
    view.stick_y = focus.stick_y = pad.sticks[1];
    view.aim_x = pad.sticks[2];
    view.aim_y = pad.sticks[3];
    if (pad.changed) focus.tilt = 0;
    if (pad.down || pad.changed) view.gamepad = 1;
    if (!abi::keymap) { mapped(pad); return; }
    navigate(-1);
    clearRecord();
    Action choice;
    auto route = [&](const std::string &code, bool down, bool edge) {
        auto i = bindings.find(code);
        if (i == bindings.end()) return;
        auto &b = i->second;
        if (live && !b.action.empty()) {
            if (down || edge) write(b.action, 1, 0, edge);
        } else if (edge && b.key >= 0 && choice.first.empty())
            choice = navigate(b.key);
    };
    for (u32 i = 0; i < std::size(order); i++) {
        u32 mask = 1u << i;
        if (pad.down & mask) view.last_button = int(i);
        if ((pad.held | pad.down) & mask) route("pad:" + std::to_string(i), pad.held & mask, pad.down & mask);
    }
    for (auto &k : edges)
        route(k, keys.count(k), true);
    for (auto &k : keys)
        if (!edges.count(k)) route(k, true, false);
    edges.clear();
    releasedKeys.clear();
    if (!choice.first.empty()) write(choice.first);
    if (live) {
        write("screen");
        if (abi::deck) write("deck");
        write("viewport", Graphics::width, Graphics::height);
        write("stick-x", view.stick_x);
        write("stick-y", view.stick_y);
        write("aim-x", view.aim_x);
        write("aim-y", view.aim_y);
        if (triggerOnly) write("trigger-only");
        if (movement.x || movement.y) {
            write("moved");
            write("motion", movement.x, movement.y);
        }
        movement = {};
    }
    if (live || !choice.first.empty()) tick();
}
} // namespace kiln
