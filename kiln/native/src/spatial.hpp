#pragma once
#include "runtime.hpp"

#if KILN_3D
#include "spatial.h"

namespace kiln {
// std.raster3d is a separate Wasm instance. Its only inputs are the
// immutable layout and meshes, plus a copy of this frame's commands.
struct Spatial {
    w2c_spatial vm{};
    uint8_t *image{}, *commands{};

    uint8_t *allocate(u32 slot, u32 bytes) {
        check(bytes % 4 == 0, "Unaligned 3D buffer");
        w2c_spatial_buffers_alloc(&vm, slot, bytes / 4, 4);
        auto *mem = w2c_spatial_memory(&vm);
        const auto addr = word(mem->data + *w2c_spatial_buffers(&vm) + slot * 16);
        check(addr <= mem->size && bytes <= mem->size - addr, "Invalid 3D buffer");
        return mem->data + addr;
    }
    Spatial() {
        wasm2c_spatial_instantiate(&vm);
        constexpr u32 pixels = abi::width * abi::height;
        image = allocate(0, pixels * 4);
        allocate(1, pixels * 4);
        commands = allocate(2, abi::input - abi::draw);
        std::memcpy(allocate(3, sizeof(abi::sceneFormat)), abi::sceneFormat.data(), sizeof(abi::sceneFormat));
        allocate(4, 512 * 512 * 4);
    }
    ~Spatial() { wasm2c_spatial_free(&vm); }
    void load(const std::string &root) {
        auto meshes = readFile(root + "/scene.kbin");
        std::memcpy(allocate(5, u32(meshes.size())), meshes.data(), meshes.size());
    }
    void render(Machine &game, float alpha, uint8_t *dest, int pitch) {
        const u32 end = *w2c_game_draw_end(&game.game);
        check(end >= abi::draw && end <= abi::input && !(end % 4), "Invalid 3D draw list");
        const u32 bytes = end - abi::draw;
        std::memcpy(commands, game.memory + abi::draw, bytes);
        w2c_spatial_render(&vm, 1, abi::width, abi::height, abi::tagged, bytes / 4, alpha);
        constexpr int row = abi::width * 4;
        for (int y = 0; y < abi::height; ++y)
            std::memcpy(dest + y * pitch, image + y * row, row);
    }
};
} // namespace kiln
#endif
