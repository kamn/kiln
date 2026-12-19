#pragma once
#include "runtime.hpp"
#include <iterator>

namespace kiln {
inline const char *text(abi::u32 id) {
    if (id >= std::size(abi::strings)) throw std::runtime_error("Invalid string handle");
    return abi::strings[id];
}

// A port record is temporary. A later export reuses the same list.
struct Record {
    const uint8_t *data;
    abi::u32 tag;
    template <class T> T as() const {
        if (tag != T::id_tag) throw std::runtime_error("Wrong port decoder");
        return load<T>(data);
    }
};
template <class Fn> void visitRecords(Machine &vm, abi::u32 start, abi::u32 end, abi::u32 limit, Fn visit) {
    check(end >= start && end <= limit, "Record queue overflow");
    for (auto p = start; p < end;) {
        check(end - p >= 4, "Truncated port record");
        const auto tag = abi::tagged ? word(vm.memory + p) : 1u;
        if (!tag || tag >= std::size(abi::sizes) || abi::sizes[tag] > end - p)
            throw std::runtime_error("Invalid port record");
        visit(Record{vm.memory + p, tag});
        p += abi::sizes[tag];
    }
}
template <class Fn> void records(Machine &vm, Fn visit) {
    visitRecords(vm, abi::draw, *w2c_game_draw_end(&vm.game), abi::input, visit);
}
// Shell commands accumulate across exports until the host consumes them.
template <class Fn> void takeShell(Machine &vm, Fn visit) {
#if KILN_SHELL
    auto *end = w2c_game_host_end(&vm.game);
    visitRecords(vm, abi::shell, *end, abi::shell + abi::shellBytes, visit);
    *end = abi::shell;
#else
    (void)vm;
    (void)visit;
#endif
}

struct Mix : abi::Shell_mix {
    abi::V listener{abi::width * .5f, abi::height * .5f};
    Mix() : abi::Shell_mix{} { master = music = sfx = 1; }
};

struct Status {
    struct State {
        abi::u32 scene{};
        bool live = true;
    } state;
    Mix mix{};
    bool clear = false, rebind = false, exit = false, fullscreen = false;
    std::string announcement;

    void read(Machine &vm) {
        using namespace abi;
        if constexpr (scenes.size() > 0) {
            state.scene = word(vm.memory + sceneSlot);
            check(state.scene < scenes.size(), "Unknown scene");
        }
        clear = rebind = exit = fullscreen = false;
        abi::report(&vm.game);
        takeShell(vm, [&](Record r) {
            switch (r.tag) {
            case Shell_live::id_tag:
                state.live = r.as<Shell_live>().on;
                break;
            case Shell_clear_input::id_tag:
                clear = true;
                break;
            case Shell_rebind::id_tag:
                rebind = true;
                break;
            case Shell_exit::id_tag:
                exit = true;
                break;
            case Shell_toggle_fullscreen::id_tag:
                fullscreen = true;
                break;
            case Shell_lock_landscape::id_tag:
                break; // A fixed landscape presentation.
            case Shell_mix::id_tag:
                static_cast<Shell_mix &>(mix) = r.as<Shell_mix>();
                break;
            case Shell_listener::id_tag:
                mix.listener = r.as<Shell_listener>().at;
                break;
            case Shell_announce::id_tag: {
                const auto t = r.as<Shell_announce>().text;
                check(t.at <= ram && t.bytes <= ram - t.at, "Invalid status text");
                announcement.assign(reinterpret_cast<const char *>(vm.memory + t.at), t.bytes);
                break;
            }
            default:
                throw std::runtime_error("Unknown tick or report command");
            }
        });
    }
};
} // namespace kiln
