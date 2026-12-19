#pragma once
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <stdexcept>
#include <string>
#include <vector>

#include <SDL3/SDL.h>

#include "layout.hpp"

// Android discards stderr; its errors go to logcat.
#ifdef __ANDROID__
#define KILN_ERR(...) SDL_LogError(SDL_LOG_CATEGORY_APPLICATION, __VA_ARGS__)
#else
#define KILN_ERR(...) fprintf(stderr, __VA_ARGS__)
#endif

namespace kiln {
using abi::u32;
using Bytes = std::vector<uint8_t>;
using Clock = std::chrono::steady_clock;
inline double elapsed(Clock::time_point start) {
    return std::chrono::duration<double, std::milli>(Clock::now() - start).count();
}
inline void check(bool ok, const std::string &reason) {
    if (!ok) throw std::runtime_error(reason);
}
// SDL reads plain files and, on Android, files inside the APK assets.
inline Bytes readFile(const std::string &path) {
    SDL_IOStream *io = SDL_IOFromFile(path.c_str(), "rb");
    const Sint64 n = io ? SDL_GetIOSize(io) : -1;
    if (!(n > 0 && n <= 64 * 1024 * 1024)) {
        if (io) SDL_CloseIO(io);
        throw std::runtime_error("Bad file or missing data at " + path);
    }
    Bytes bytes(static_cast<size_t>(n));
    const bool full = SDL_ReadIO(io, bytes.data(), bytes.size()) == bytes.size();
    SDL_CloseIO(io);
    check(full, "Short read at " + path);
    return bytes;
}

template <class T> T load(const uint8_t *ptr) {
    T v;
    std::memcpy(&v, ptr, sizeof(v));
    return v;
}
inline uint32_t word(const uint8_t *ptr) {
    return load<uint32_t>(ptr);
}
} // namespace kiln
