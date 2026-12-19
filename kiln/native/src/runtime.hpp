#pragma once
#include "game.h"
#include "support.hpp"
#include "particles.hpp"
#if KILN_RASTER || KILN_PHYSICS
struct w2c_env {
    wasm_rt_memory_t memory{};
};
#endif
#if KILN_PHYSICS
#include "Physics.h"
struct w2c_wasi__snapshot__preview1 {
    wasm_rt_memory_t *mem;
};
#endif

namespace kiln {
struct Environment {
    Environment() { wasm_rt_init(); }
    ~Environment() { wasm_rt_free(); }
};
struct Machine {
    w2c_game game{};
#if KILN_PHYSICS
    w2c_env env;
    w2c_Physics physics{};
    w2c_wasi__snapshot__preview1 wasi{&env.memory};
    u32 sp;
#endif
    Particles particles;
    uint8_t *memory;
    static constexpr auto name = "wasm2c";
    Machine() {
#if KILN_PHYSICS
        constexpr u32 pages = abi::ram / 65536;
        auto *mem = &env.memory;
        wasm_rt_allocate_memory(mem, pages, pages, false, 65536);
        wasm2c_Physics_instantiate(&physics, &env, &wasi);
        w2c_Physics_0x5Finitialize(&physics);
        wasm2c_game_instantiate(&game, &physics, &env);
        w2c_Physics_kiln_bind(&physics, abi::posAt, abi::rotAt, abi::bodyAt, abi::maxBodies);
        if constexpr (abi::extended) w2c_Physics_kiln_ext(&physics, abi::alive);
        sp = w2c_Physics_kiln_stack(&physics);
#else
        wasm2c_game_instantiate(&game);
        auto *mem = w2c_game_memory(&game);
#endif
        check(mem->size == abi::ram, "Unexpected game memory size");
        memory = mem->data;
        abi::init(&game);
        std::memcpy(memory + abi::stateAt, &abi::capacity, 4);
    }
    ~Machine() {
        wasm2c_game_free(&game);
#if KILN_PHYSICS
        wasm2c_Physics_free(&physics);
        wasm_rt_free_memory(&env.memory);
#endif
    }
    void tick() {
        abi::step(&game);
        if constexpr (abi::fxCap) particles.feed(memory + abi::fx);
    }
    Machine(const Machine &) = delete;
    Machine &operator=(const Machine &) = delete;
};
} // namespace kiln
