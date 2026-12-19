#include "audio.hpp"

namespace kiln {
Audio::Audio(const std::string &root, bool playback) {
    SDL_AudioSpec mono{SDL_AUDIO_F32, 1, rate};
    for (auto a : abi::assets) {
        if (!ends(a.path, ".wav")) continue;
        SDL_AudioSpec spec;
        Uint8 *src = nullptr, *out = nullptr;
        Uint32 n = 0;
        int size = 0;
        sdl(SDL_LoadWAV((root + "/" + a.path).c_str(), &spec, &src, &n));
        bool ok = SDL_ConvertAudioSamples(&spec, src, int(n), &mono, &out, &size);
        SDL_free(src);
        sdl(ok);
        auto &clip = clips[a.id];
        clip.resize(size / sizeof(float));
        std::memcpy(clip.data(), out, clip.size() * sizeof(float));
        SDL_free(out);
        check(!clip.empty(), "Empty sound");
    }
    SDL_AudioSpec stereo{SDL_AUDIO_F32, 2, rate};
    if (playback && abi::audioCap) {
        device.reset(SDL_OpenAudioDeviceStream(SDL_AUDIO_DEVICE_DEFAULT_PLAYBACK, &stereo, nullptr, nullptr));
        if (device)
            sdl(SDL_ResumeAudioStreamDevice(device.get()));
        else
            fprintf(stderr, "Audio unavailable: %s\n", SDL_GetError());
    }
}
void Audio::accept(const Machine &vm, const Mix &listener) {
    if constexpr (!abi::audioCap) return;
    mix = listener;
    auto p = vm.memory + abi::audio;
    if (word(p + 4) == sequence) return;
    sequence = word(p + 4);
    const u32 count = word(p);
    std::map<uint64_t, Voice> pending;
    check(count <= abi::audioCap, "Audio list overflow");
    const Clip *track = nullptr;
    for (u32 i = 0; i < count; i++) {
        auto event = load<Event>(p + 16 + sizeof(Event) * i);
        const auto *clip = &clips.at(event.asset);
        if (event.kind == 3) {
            track = clip;
            musicGain = event.volume;
            continue;
        }
        check(event.kind == 1 || event.kind == 2, "Unknown audio record");
        const float x = (event.x - mix.listener.x) * abi::audioScale, y = (event.y - mix.listener.y) * abi::audioScale;
        const float pan = std::clamp(x * .4f, -1.f, 1.f);
        const float gain = event.volume / std::max(1.f, std::hypot(x, y));
        Voice v{clip, 0, std::clamp(event.pitch, .1f, 4.f), gain * std::sqrt((1 - pan) / 2),
                gain * std::sqrt((1 + pan) / 2)};
        if (event.kind == 1) {
            ++events;
            if (voices.size() >= 32) voices.erase(voices.begin());
            voices.push_back(v);
        } else {
            // Field 2 of a voice is the entity ID. Preserve the playhead only
            // while the game continues to request this entity/asset pair.
            uint64_t key = (uint64_t(event.tick) << 32) | event.asset;
            if (auto prior = loops.find(key); prior != loops.end()) v.cursor = prior->second.cursor;
            pending[key] = v;
        }
    }
    if (pending.size() > abi::maxVoices) {
        std::vector<std::pair<float, uint64_t>> ranked;
        for (const auto &[key, v] : pending)
            ranked.emplace_back(std::hypot(v.left, v.right) * (loops.count(key) ? 1.5f : 1.f), key);
        std::sort(ranked.rbegin(), ranked.rend());
        for (size_t i = abi::maxVoices; i < ranked.size(); ++i) pending.erase(ranked[i].second);
    }
    loops.swap(pending);
    if (music != track) {
        music = track;
        cursor = 0;
    }
}
void Audio::render() {
    output.fill(0);
    if (music)
        for (int i = 0; i < frames; i++) {
            const float s = (*music)[cursor] * musicGain * mix.music;
            output[2 * i] = output[2 * i + 1] = s;
            if (++cursor == music->size()) cursor = 0;
        }
    for (auto &entry : loops) {
        auto &v = entry.second;
        for (int i = 0; i < frames; i++) {
            const float sample = (*v.clip)[size_t(v.cursor)] * mix.sfx;
            output[2 * i] += sample * v.left;
            output[2 * i + 1] += sample * v.right;
            v.cursor += v.pitch;
            while (v.cursor >= v.clip->size()) v.cursor -= v.clip->size();
        }
    }
    for (auto &v : voices) {
        for (int i = 0; i < frames && v.cursor < v.clip->size(); i++, v.cursor += v.pitch) {
            const float s = (*v.clip)[size_t(v.cursor)] * mix.sfx;
            output[2 * i] += s * v.left;
            output[2 * i + 1] += s * v.right;
        }
    }
    voices.erase(std::remove_if(voices.begin(), voices.end(),
                                [](const Voice &v) { return v.cursor >= v.clip->size(); }),
                 voices.end());
    for (float &s : output) {
        s = mix.muted ? 0 : s * mix.master;
        // Soft knee when several spatial effects coincide on one channel.
        if (std::abs(s) > .8f) s = std::copysign(1.f - .2f / (1.f + (std::abs(s) - .8f) * 5), s);
        peak = std::max(peak, std::abs(s));
    }
    blocks++;
    if (device) sdl(SDL_PutAudioStreamData(device.get(), output.data(), sizeof(output)));
}
void Audio::pump() {
    if (!device) return;
    int queued = SDL_GetAudioStreamQueued(device.get());
    sdl(queued >= 0);
    // Cover one scheduling interval plus the next device read.
    for (; queued < 2 * int(sizeof(output)); queued += int(sizeof(output)))
        render();
}
void Audio::silence() {
    voices.clear();
    loops.clear();
    music = nullptr;
    cursor = 0;
    if (device) sdl(SDL_ClearAudioStream(device.get()));
}
} // namespace kiln
