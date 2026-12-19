#pragma once
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <vector>

namespace kiln {
// Stateless particle positions match runtime/kinds/particles.ts. Only the
// recent bursts are kept, outside Kiln memory, never in saves or hashes.
class Particles {
    using u32 = uint32_t;
    struct Burst {
        float x, y, z, vx, vy, vz;
        int32_t count;
        u32 seed, color;
        float speed, life, gravity, size;
        u32 flags, unused[2];
    };
    static_assert(sizeof(Burst) == abi::fxRecord);
    struct Live {
        Burst b;
        u32 born;
    };
    std::vector<Live> live;
    u32 tick = 0, last = 0;

    static float random(u32 s) {
        u32 x = s * 747796405u + 2891336453u;
        x = ((x >> ((x >> 28) + 4)) ^ x) * 277803737u;
        return float((x >> 22) ^ x) / 4294967296.f;
    }

  public:
    void feed(const uint8_t *p) {
        tick++;
        u32 n, sequence;
        std::memcpy(&n, p, 4);
        std::memcpy(&sequence, p + 4, 4);
        if (last != sequence) {
            last = sequence;
            for (u32 i = 0; i < std::min(abi::fxCap, n); i++) {
                Burst b;
                std::memcpy(&b, p + 16 + i * sizeof(Burst), sizeof(Burst));
                if (!(b.flags & 1) || b.count <= 0 || !(b.life > 0)) continue;
                b.count = std::min(1024, b.count);
                u32 h = b.seed ^ (tick * 0x9e3779b1u) ^ ((i + 1) * 0x85ebca77u);
                h = (h ^ (h >> 16)) * 0x7feb352du;
                b.seed = h ^ (h >> 15);
                live.push_back({b, tick});
            }
        }
        live.erase(std::remove_if(live.begin(), live.end(), [&](const Live &l) {
            return (tick - l.born) * abi::dt >= l.b.life;
        }), live.end());
        int budget = 65536;
        for (auto i = live.rbegin(); i != live.rend(); ++i)
            if ((budget -= i->b.count) < 0) {
                live.erase(live.begin(), i.base());
                break;
            }
    }
    template <typename Paint> void draw(float fraction, Paint paint) const {
        for (const auto &l : live) {
            const auto &b = l.b;
            const float t = float((tick - l.born + fraction) * abi::dt);
            for (int i = 0; i < b.count; ++i) {
                const u32 h = b.seed ^ (i * 2654435761u);
                const float fade = 1.f - t / (b.life * (.55f + .45f * random(h)));
                if (!(fade > 0)) continue;
                const float a = random(h + 1) * 6.2831853f;
                const float speed = b.speed * (.25f + .75f * random(h + 3));
                const float x = b.x + t * (b.vx + speed * std::cos(a));
                const float y = b.y + t * (b.vy + speed * std::sin(a) - .5f * b.gravity * t);
                paint(x, y, b.size * (.35f + .65f * fade), b.color, fade);
            }
        }
    }
};
} // namespace kiln
