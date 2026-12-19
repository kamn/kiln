#include "runtime.hpp"

#if KILN_PHYSICS
// As in src/physics.ts, the release build only asks WASI for profiling
// time (always zero) and has no console output.
extern "C" u32 w2c_wasi__snapshot__preview1_clock_time_get(
    w2c_wasi__snapshot__preview1 *w, u32, u64, u32 out) {
    if (uint64_t(out) + 8 > w->mem->size) return 21; // EFAULT
    std::memset(w->mem->data + out, 0, 8);
    return 0;
}
extern "C" u32 w2c_wasi__snapshot__preview1_fd_write(
    w2c_wasi__snapshot__preview1 *, u32, u32, u32, u32) {
    return 0;
}
#endif
