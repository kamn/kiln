#pragma once
#include "graphics.hpp"
#include <array>

namespace kiln {
// Pull Kiln's audio list exactly once per tick. The simulator never waits
// on the device. Offline checks use the same mixer with no speaker attached.
class Audio {
    static constexpr int rate = 48000;
    static constexpr int frames = int(rate * abi::dt + .5);
    using Clip = std::vector<float>;
    struct Voice {
        const Clip *clip;
        double cursor;
        float pitch, left, right;
    };
    struct Event {
        u32 kind, tick, asset;
        float x, y, z, volume, pitch;
    };
    static_assert(sizeof(Event) == abi::audioRecord);
    std::unique_ptr<SDL_AudioStream, decltype(&SDL_DestroyAudioStream)> device{nullptr,
                                                                               SDL_DestroyAudioStream};
    std::map<u32, Clip> clips;
    std::vector<Voice> voices;
    std::map<uint64_t, Voice> loops;
    u32 sequence = 0;
    std::array<float, frames * 2> output{};
    const Clip *music = nullptr;
    float musicGain = 0;
    size_t cursor = 0;
    Mix mix{};

  public:
    size_t events = 0, blocks = 0;
    float peak = 0;
    explicit Audio(const std::string &root, bool playback);
    void accept(const Machine &vm, const Mix &listener);
    void render();
    void pump();
    void silence();
    bool opened() const { return bool(device); }
};
} // namespace kiln
