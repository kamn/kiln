#pragma once
#include "audio.hpp"
#include <set>
#include <string_view>

namespace kiln {
struct Sample {
    std::array<float, 4> sticks{};
    u32 held = 0, down = 0;
    bool changed = false;
};

// SDL's named buttons -> the portable order used by Kiln on the web.
// Keep independent stick ownership when Steam reconnects a virtual pad.
class Pads {
    struct Slot {
        SDL_Gamepad *handle;
        Sample prev{};
    };
    std::map<SDL_JoystickID, Slot> opened;
    SDL_JoystickID owners[2]{};
    SDL_JoystickID buttons = 0;

  public:
    void add(SDL_JoystickID id);
    bool remove(SDL_JoystickID id);
    Sample poll();
    ~Pads();
};
class Controls {
    struct Binding {
        int key = -1;
        std::string action;
    };
    std::map<std::string, Binding> bindings;
    std::set<std::string> keys, edges, releasedKeys;
    u32 lastHeld = 0;
    abi::V pointerAt{-1,-1};
    void mapped(const Sample &pad);
    std::vector<abi::Canvas_button> buttons;
    using Action = std::pair<std::string, int>;
    abi::Focus focus{};
    abi::V movement{};
    bool triggerOnly = false;
    // Non-null only for interactive play in a game that asks for UTC.
    uint8_t *utc = nullptr;
    Machine &vm;
    Audio &audio;
    void bind();
    void clearRecord();
    void write(std::string_view name, float x = 1, float y = 0, bool edge = true);
    Action navigate(int key);
    void tick();

  public:
    abi::View view = initialView();
    Status status;
    bool exit = false, fullscreen = false;
    Controls(Machine &sim, Audio &sound, bool realtime = false);
    void sync(const Graphics &gfx);
    void update(const Sample &pad);
    void key(const std::string &code, bool down);
    void pointer(float x, float y) { pointerAt = {x,y}; }
    void motion(float x, float y);
    void blur(bool unplugged = false);
    std::string selected() const;
    bool manual() const { return triggerOnly; }
};
} // namespace kiln
