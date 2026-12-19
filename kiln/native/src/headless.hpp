#pragma once
#include "input.hpp"

namespace kiln {
inline uint32_t simulationHash(Machine &vm) {
    uint32_t h = 0x811c9dc5;
    auto hash = [&](u32 start, u32 end) {
        check(start <= end && end <= abi::ram && !(end % 4), "Invalid state range");
        for (u32 i = start; i < end; i += 4)
            h = (h ^ word(vm.memory + i)) * 0x01000193;
    };
    for (const auto &r : abi::ranges) hash(r[0], r[1]);
#if KILN_PHYSICS
    // Same order as snapshot.ts. Ignore the inactive stack between calls.
    auto *p = &vm.physics;
    check(w2c_Physics_kiln_stack(p) == vm.sp, "Physics call in progress");
    hash(w2c_Physics_kiln_base(p), w2c_Physics_kiln_stack_end(p));
    hash(vm.sp, w2c_Physics_kiln_heap_top(p));
#endif
    return h;
}

// An input file is N consecutive Session.record() values from this build.
// The raw path bypasses navigation, exactly like Session.stepBytes. --hold
// exercises the production desktop/gamepad mapping, including menu edges.
inline int runHeadless(Machine &vm, Graphics &gfx, Audio &audio, int argc, char **argv) {
    char *end = nullptr;
    const long ticks = std::strtol(argv[2], &end, 10);
    check(*argv[2] && !*end && ticks >= 0 && ticks <= 10000000, "Invalid tick count");
    std::string capture;
    std::ifstream inputs;
    Sample pad;
    std::vector<std::string> keys;
    for (int i = 3; i < argc; i += 2) {
        check(i + 1 < argc, "Missing headless option value");
        const std::string flag = argv[i], v = argv[i + 1];
        if (flag == "--capture") capture = v;
        else if (flag == "--inputs") {
            check(!inputs.is_open(), "Supply only one input file");
            inputs.open(v, std::ios::binary | std::ios::ate);
            check(inputs && inputs.tellg() == std::streamoff(ticks) * abi::record,
                  "Supply one complete input record per tick");
            inputs.seekg(0);
        }
        else if (flag == "--hold") {
            if (v.rfind("pad:",0) == 0) {
                const long btn = std::strtol(v.c_str()+4, &end, 10);
                check(v.size() > 4 && !*end && btn >= 0 && btn <= 16, "Invalid gamepad button");
                pad.held |= 1u << btn;
            } else keys.push_back(v);
        } else throw std::runtime_error("Unknown option " + flag);
    }
    if (inputs.is_open()) {
        check(keys.empty() && !pad.held, "Use either --inputs or --hold");
        // A recording starts immediately after the configured session init.
        // Never restore preferences, route buttons or synthesize extra ticks.
        Status status;
        status.read(vm);
        for (long t = 0; t < ticks; ++t) {
            auto *record = reinterpret_cast<char *>(vm.memory + abi::input);
            check(bool(inputs.read(record, abi::record)), "Truncated replay");
            vm.tick();
            status.read(vm);
            if constexpr (abi::audioCap) {
                audio.accept(vm, status.mix);
                audio.render();
            }
        }
        auto view = initialView();
        view.seconds = float(ticks * abi::dt);
        gfx.draw(vm, view);
    } else {
        abi::configure(&vm.game, {0, 0});
        Controls controls(vm, audio);
        auto paint = [&] {
            gfx.draw(vm, controls.view);
            controls.sync(gfx);
        };
        paint();
        for (auto &k : keys) controls.key(k, true);
        pad.down = pad.held;
        for (long t = 0; t < ticks; ++t) {
            controls.update(pad);
            pad.down = 0;
            if constexpr (abi::audioCap) audio.render();
            controls.view.seconds = float((t + 1) * abi::dt);
            if (abi::keymap && !controls.status.state.live) paint();
        }
        paint();
    }
    if (!capture.empty()) gfx.save(capture);
    printf(R"({"ticks":%ld,"hash":"%08x","frame":"%08x","sounds":%zu,"peak":%.4f,"width":%d,"height":%d})"
           "\n", ticks, simulationHash(vm), gfx.digest(), audio.events, audio.peak, abi::width, abi::height);
    return 0;
}
} // namespace kiln
