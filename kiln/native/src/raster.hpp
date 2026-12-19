#pragma once
#include "records.hpp"
#if KILN_RASTER
#include "raster.h"
#include <algorithm>
#include <array>
#include <functional>

// Import the modules declared by raster.kiln. None of these functions
// know a GIF's palette, the sprite projection, the font or the sort order.
struct w2c_Ink {
    std::function<void(int, int, int, int)> rect;
};
struct w2c_Queue {
    struct Group {
        abi::Canvas_group anchor;
        std::vector<kiln::Record> ops;
    };
    std::vector<Group> groups;
    std::function<void(const Group &, int, int)> show;
};

namespace kiln {
struct Raster {
    w2c_raster vm{};
    w2c_env env;
    w2c_Ink ink;
    w2c_Queue queue;
    Raster() {
        wasm_rt_allocate_memory(&env.memory, abi::pages, abi::pages, false, 65536);
        wasm2c_raster_instantiate(&vm, &ink, &queue, &env);
    }
    ~Raster() {
        wasm2c_raster_free(&vm);
        wasm_rt_free_memory(&env.memory);
    }
    // Kiln owns the fixed buffer arena. Save the descriptor table per GIF,
    // as the Canvas host does. Compose can grow a stack's output allocation.
    struct Slot { u32 address, length, width, capacity; };
    using Slots = std::array<Slot, 64>;
    using Meta = std::array<u32, 16>;
    static_assert(sizeof(Slots) == 64 * 16);
    struct Image { Meta meta; uint8_t *pixels; u32 count; };

    uint8_t *range(u32 offset, size_t bytes) {
        check(offset <= env.memory.size && bytes <= env.memory.size - offset, "Invalid raster range");
        return env.memory.data + offset;
    }
    uint8_t *table() { return range(*w2c_raster_buffers(&vm), sizeof(Slots)); }
    uint8_t *buffer(const Slot &s, u32 width, size_t minLength) {
        check(s.width == width && s.length >= minLength, "Invalid raster slot");
        return range(s.address, size_t(s.length) * width);
    }
    Meta metadata(const Slots &slots) {
        Meta result;
        std::memcpy(result.data(), buffer(slots[1], 4, result.size()), sizeof(result));
        return result;
    }
    void decode(Slots &slots, const Bytes &bytes) {
        std::memset(table(), 0, sizeof(Slots));
        w2c_raster_buffers_alloc(&vm, 0, u32(bytes.size()), 1);
        w2c_raster_buffers_alloc(&vm, 1, 16, 4);
        std::memcpy(slots.data(), table(), sizeof(Slots));
        std::memcpy(buffer(slots[0], 1, bytes.size()), bytes.data(), bytes.size());
        w2c_raster_decode(&vm, 1);
        const auto m = metadata(slots);
        check(!m[8] && m[2], "Invalid GIF stack");
        w2c_raster_prepare(&vm, 1);
        std::memcpy(slots.data(), table(), sizeof(Slots));
    }
    Image compose(Slots &slots, const abi::Canvas_stack &d) {
        std::memcpy(table(), slots.data(), sizeof(Slots));
        w2c_raster_compose(&vm, 1, d.frame, d.angle, d.pitch, d.detail, d.flash);
        std::memcpy(slots.data(), table(), sizeof(Slots));
        return {metadata(slots), buffer(slots[12], 4, 1), slots[12].length};
    }
};
} // namespace kiln
#endif
