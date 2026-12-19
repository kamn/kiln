#include "raster.hpp"

#if KILN_RASTER || KILN_PHYSICS
extern "C" wasm_rt_memory_t *w2c_env_memory(w2c_env *p) {
    return &p->memory;
}
#endif

#if KILN_RASTER
extern "C" {
void w2c_Ink_rect(w2c_Ink *s, u32 x, u32 y, u32 w, u32 h) {
    s->rect(x, y, w, h);
}
f32 w2c_Queue_depth(w2c_Queue *q, u32 i) {
    return q->groups.at(i).anchor.current.y;
}
wasm_multi_ffffff w2c_Queue_anchor(w2c_Queue *q, u32 i) {
    const auto &p = q->groups.at(i).anchor;
    return {p.position.x, p.position.y, p.current.x, p.current.y, p.scale.x, p.scale.y};
}
void w2c_Queue_show(w2c_Queue *q, u32 i, u32 x, u32 y) {
    q->show(q->groups.at(i), x, y);
}
void w2c_Queue_overflow(w2c_Queue *) {
    throw std::runtime_error("Kiln paint queue overflow");
}
}
#endif
