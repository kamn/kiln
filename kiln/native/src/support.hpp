#pragma once
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <stdexcept>
#include <string>
#include <vector>

#include "layout.hpp"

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
inline Bytes readFile(const std::string &path) {
    std::ifstream in(path, std::ios::binary | std::ios::ate);
    auto n = in.tellg();
    check(n > 0 && n <= 64 * 1024 * 1024, "Bad file or missing data at " + path);
    Bytes bytes(static_cast<size_t>(n));
    in.seekg(0);
    check(bool(in.read(reinterpret_cast<char *>(bytes.data()), n)), "Short read at " + path);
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
