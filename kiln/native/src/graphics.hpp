#pragma once
#include "raster.hpp"
#include "spatial.hpp"
#include <SDL3/SDL.h>
#include <cmath>
#include <algorithm>
#include <map>
#include <memory>
#include <tuple>

namespace kiln {
inline void sdl(bool success) {
    if (!success) throw std::runtime_error(SDL_GetError());
}
inline int pixel(float n) {
    return int(std::floor(n + 0.5f));
}
inline bool ends(const std::string &p, const std::string &ext) {
    return p.size() >= ext.size() && p.compare(p.size() - ext.size(), ext.size(), ext) == 0;
}
using Surface = std::unique_ptr<SDL_Surface, decltype(&SDL_DestroySurface)>;
using Texture = std::unique_ptr<SDL_Texture, decltype(&SDL_DestroyTexture)>;
using Renderer = std::unique_ptr<SDL_Renderer, decltype(&SDL_DestroyRenderer)>;
using Window = std::unique_ptr<SDL_Window, decltype(&SDL_DestroyWindow)>;

// Headless tests and live presentation share one project-sized art surface.
class Graphics {
    using StampKey = std::tuple<u32, int, float, float, int, u32>;
    struct Stamp {
        Texture image;
        int x, y;
    };
    using GradientKey = std::tuple<int, u32, u32, u32, float, float, float, int, int>;
    Surface target{nullptr, SDL_DestroySurface};
    Renderer renderer{nullptr, SDL_DestroyRenderer};
#if KILN_3D
    Spatial spatial;
#endif
#if KILN_RASTER
    Raster raster;
    std::map<u32, Raster::Slots> stacks;
#endif
    std::map<u32, Surface> sources;
    std::map<u32, Texture> images;
    std::map<StampKey, Stamp> stamps;
    std::map<GradientKey, Texture> gradients;
    float opacity = 1;
    int dx = 0, dy = 0;
    Texture texture(SDL_Surface *surface);
    SDL_Texture *image(u32 id, int w = 0, int h = 0);
    void brush(u32 color);
    void rect(int x, int y, int w, int h);
    void blit(SDL_Texture *image, abi::V pos, abi::V size, SDL_FRect *crop = nullptr, u32 tint = 0);
    void stack(const abi::Canvas_stack &d);
    SDL_Texture *gradient(GradientKey key);
    void paint(Record r);

  public:
    static constexpr int width = abi::width, height = abi::height;
    int cursor = 0;
    std::vector<abi::Canvas_button> buttons;
    size_t projections = 0, stackDraws = 0, groups = 0;
    explicit Graphics(const std::string &root);
    void draw(Machine &vm, const abi::View &view, float fraction = 1);
    void save(const std::string &name) { sdl(SDL_SavePNG(target.get(), name.c_str())); }
    void upload(SDL_Texture *frame) { sdl(SDL_UpdateTexture(frame, nullptr, target->pixels, target->pitch)); }
    void checkPresentation(SDL_Renderer *display) const;
    uint32_t digest() const;
};
inline abi::View initialView() {
    abi::View v;
    v.deck = abi::deck;
    v.width = abi::width * abi::scale;
    v.height = abi::height * abi::scale;
    v.hot = v.down = v.last_button = v.fullscreen = -1;
    v.left_x = v.left_y = v.right_x = v.right_y = -1;
    return v;
}
} // namespace kiln
