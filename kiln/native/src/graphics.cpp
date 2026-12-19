#include "graphics.hpp"
#if KILN_WEBP
#include <webp/decode.h>
#endif

namespace kiln {
using namespace abi;
static Uint8 alpha(float n) {
    return Uint8(std::clamp(pixel(n), 0, 255));
}
static SDL_Color unpack(u32 c) {
    return {Uint8(c >> 24), Uint8(c >> 16), Uint8(c >> 8), Uint8(c)};
}

Graphics::Graphics(const std::string &root) {
    target.reset(SDL_CreateSurface(width, height, SDL_PIXELFORMAT_RGBA32));
    sdl(bool(target));
    renderer.reset(SDL_CreateSoftwareRenderer(target.get()));
    sdl(bool(renderer));
    sdl(SDL_SetRenderDrawBlendMode(renderer.get(), SDL_BLENDMODE_BLEND));
#if KILN_3D
    spatial.load(root);
#endif
#if KILN_RASTER
    raster.ink.rect = [this](int x, int y, int w, int h) { rect(x, y, w, h); };
    raster.queue.show = [this](const w2c_Queue::Group &group, int x, int y) {
        dx += x;
        dy += y;
        for (auto r : group.ops)
            paint(r);
        dx -= x;
        dy -= y;
    };
#endif
    for (const auto &a : assets) {
        const std::string path = root + "/" + a.path;
        if (ends(path, ".gif")) {
#if KILN_RASTER
            raster.decode(stacks[a.id], readFile(path));
#else
            throw std::runtime_error("Missing GIF raster module");
#endif
        } else if (ends(path, ".png")) {
            Surface s(SDL_LoadPNG(path.c_str()), SDL_DestroySurface);
            sdl(bool(s));
            sources.emplace(a.id, std::move(s));
#if KILN_WEBP
        } else if (ends(path, ".webp")) {
            auto bytes = readFile(path);
            int w = 0, h = 0;
            check(WebPGetInfo(bytes.data(), bytes.size(), &w, &h) && w <= 8192 && h <= 8192, path);
            Surface s(SDL_CreateSurface(w, h, SDL_PIXELFORMAT_RGBA32), SDL_DestroySurface);
            sdl(bool(s));
            check(WebPDecodeRGBAInto(bytes.data(), bytes.size(), (uint8_t *)s->pixels, h * s->pitch,
                                     s->pitch) != nullptr,
                  "WebP decode failed: " + path);
            sources.emplace(a.id, std::move(s));
#endif
        }
    }
}
Texture Graphics::texture(SDL_Surface *surface) {
    Texture image(SDL_CreateTextureFromSurface(renderer.get(), surface), SDL_DestroyTexture);
    sdl(bool(image));
    sdl(SDL_SetTextureScaleMode(image.get(), SDL_SCALEMODE_NEAREST));
    sdl(SDL_SetTextureBlendMode(image.get(), SDL_BLENDMODE_BLEND));
    return image;
}
// Repeated software scaling of a large alpha texture can allocate a new
// intermediate surface on every frame. Scale once per requested image size.
SDL_Texture *Graphics::image(u32 id, int w, int h) {
    auto *src = sources.at(id).get();
    auto i = images.find(id);
    if (!w || !h) {
        w = src->w;
        h = src->h;
    }
    if (i != images.end() && i->second->w == w && i->second->h == h) return i->second.get();
    Surface scaled(nullptr, SDL_DestroySurface);
    if (w != src->w || h != src->h) {
        scaled.reset(SDL_ScaleSurface(src, w, h, SDL_SCALEMODE_NEAREST));
        sdl(bool(scaled));
        src = scaled.get();
    }
    return images.insert_or_assign(id, texture(src)).first->second.get();
}
void Graphics::brush(u32 color) {
    const auto c = unpack(color);
    const Uint8 a = alpha(opacity * c.a);
    sdl(SDL_SetRenderDrawBlendMode(renderer.get(), a == 255 ? SDL_BLENDMODE_NONE : SDL_BLENDMODE_BLEND));
    sdl(SDL_SetRenderDrawColor(renderer.get(), c.r, c.g, c.b, a));
}
void Graphics::rect(int x, int y, int w, int h) {
    if (w < 0) {
        x += w;
        w = -w;
    }
    if (h < 0) {
        y += h;
        h = -h;
    }
    if (!w || !h) return;
    SDL_FRect box{float(dx + x), float(dy + y), float(w), float(h)};
    sdl(SDL_RenderFillRect(renderer.get(), &box));
}
void Graphics::blit(SDL_Texture *image, V pos, V size, SDL_FRect *crop, u32 tint) {
    if (size.x <= 0 || size.y <= 0) return;
    const auto c = unpack(tint ? tint : 0xffffffff);
    sdl(SDL_SetTextureColorMod(image, c.r, c.g, c.b));
    sdl(SDL_SetTextureAlphaMod(image, alpha(c.a * opacity)));
    SDL_FRect dst{float(dx + pixel(pos.x)), float(dy + pixel(pos.y)), float(pixel(size.x)),
                  float(pixel(size.y))};
    sdl(SDL_RenderTexture(renderer.get(), image, crop, &dst));
}
#if KILN_RASTER
void Graphics::stack(const Canvas_stack &d) {
    stackDraws++;
    const StampKey key{d.id, d.frame, d.angle, d.pitch, d.detail, d.flash};
    auto found = stamps.find(key);
    if (found == stamps.end()) {
        projections++;
        auto [m, pixels, count] = raster.compose(stacks.at(d.id), d);
        const int l = m[4], t = m[5], w = int(m[6]) - l + 1, h = int(m[7]) - t + 1;
        check(l >= 0 && t >= 0 && w > 0 && h > 0 && l + w <= int(m[9]) && t + h <= int(m[10]) &&
                  size_t(m[9]) * m[10] <= count,
              "Bad raster crop");
        Surface surface(
            SDL_CreateSurfaceFrom(w, h, SDL_PIXELFORMAT_RGBA32, pixels + 4 * (t * m[9] + l), 4 * m[9]),
            SDL_DestroySurface);
        sdl(bool(surface));
        if (stamps.size() >= 1800) stamps.erase(stamps.begin());
        found = stamps.emplace(key, Stamp{texture(surface.get()), int(m[11]) - l, int(m[12]) - t}).first;
    }
    const auto &s = found->second;
    if (d.clip > 0) {
        SDL_Rect clip{dx, dy, width, pixel(d.clip)};
        sdl(SDL_SetRenderClipRect(renderer.get(), &clip));
    }
    blit(s.image.get(), {d.at.x - s.x * d.scale, d.at.y - s.y * d.scale},
         {s.image->w * d.scale, s.image->h * d.scale});
    if (d.clip > 0) sdl(SDL_SetRenderClipRect(renderer.get(), nullptr));
}

#endif
// Cache the three-stop Canvas gradients as small textures. Positions, radii,
// colour stops, blend mode and strength all come from the Kiln draw stream.
SDL_Texture *Graphics::gradient(GradientKey key) {
    auto it = gradients.find(key);
    if (it != gradients.end()) return it->second.get();
    const auto [mode, a, b, c, inner, outer, stop, tw, th] = key;
    const int w = std::min(tw, 256), h = std::min(th, 256);
    Surface surface(SDL_CreateSurface(w, h, SDL_PIXELFORMAT_RGBA32), SDL_DestroySurface);
    sdl(bool(surface));
    auto lerp = [](SDL_Color p, SDL_Color q, float t) {
        return SDL_Color{alpha(p.r + (q.r - p.r) * t), alpha(p.g + (q.g - p.g) * t),
                         alpha(p.b + (q.b - p.b) * t), alpha(p.a + (q.a - p.a) * t)};
    };
    for (int y = 0; y < h; ++y)
        for (int x = 0; x < w; ++x) {
            const float u = (x + .5f) / w, v = (y + .5f) / h;
            const float z = mode == 2 ? std::hypot(2 * u - 1, 2 * v - 1) : mode == 0 ? u : v;
            const float t = std::clamp((z - inner) / std::max(.0001f, outer - inner), 0.f, 1.f);
            const auto color = t < stop ? lerp(unpack(a), unpack(b), t / stop)
                                        : lerp(unpack(b), unpack(c), (t - stop) / std::max(.0001f, 1 - stop));
            auto *p = static_cast<uint8_t *>(surface->pixels) + y * surface->pitch + 4 * x;
            std::memcpy(p, &color, 4);
        }
    if (tw > w || th > h) {
        surface.reset(SDL_ScaleSurface(surface.get(), tw, th, SDL_SCALEMODE_NEAREST));
        sdl(bool(surface));
    }
    if (gradients.size() >= 48) gradients.erase(gradients.begin());
    return gradients.emplace(key, texture(surface.get())).first->second.get();
}

void Graphics::paint(Record r) {
#if KILN_3D
    if (abi::isSpatial(r.tag)) return; // Already in the depth-tested pass
#endif
#if KILN_RASTER
    auto *b = &raster.vm;
#endif
    switch (r.tag) {
    case Screen_clear::id_tag:
        brush(r.as<Screen_clear>().color);
        sdl(SDL_RenderClear(renderer.get()));
        break;
    case Screen_box::id_tag: {
        auto d = r.as<Screen_box>();
        brush(d.color);
        rect(pixel(d.pos.x - d.size.x * .5f), pixel(d.pos.y - d.size.y * .5f),
             pixel(d.size.x), pixel(d.size.y));
        break;
    }
    case Canvas_size::id_tag: {
        auto d = r.as<Canvas_size>();
        check(d.size.x == width && d.size.y == height, "Canvas.size differs from native.width and native.height");
        dx = dy = 0;
        opacity = 1;
        break;
    }
    case Canvas_alpha::id_tag:
        opacity = r.as<Canvas_alpha>().opacity;
        break;
    case Canvas_move::id_tag: {
        auto d = r.as<Canvas_move>();
        dx = pixel(d.offset.x);
        dy = pixel(d.offset.y);
        break;
    }
    case Canvas_rect::id_tag: {
        auto d = r.as<Canvas_rect>();
        brush(d.ink);
        rect(pixel(d.at.x), pixel(d.at.y), pixel(d.size.x), pixel(d.size.y));
        break;
    }
#if KILN_RASTER
#if KILN_TRIANGLE
    case Canvas_triangle::id_tag: {
        auto d = r.as<Canvas_triangle>();
        brush(d.ink);
        w2c_raster_triangle(b, 1, d.a.x, d.a.y, d.b.x, d.b.y, 0, d.c.x, d.c.y);
        break;
    }
#endif
    case Canvas_oval::id_tag: {
        auto d = r.as<Canvas_oval>();
        brush(d.ink);
        w2c_raster_oval(b, 1, d.center.x, d.center.y, d.radius.x, d.radius.y, 0, 0, 0);
        break;
    }
    case Canvas_arc::id_tag: {
        auto d = r.as<Canvas_arc>();
        brush(d.ink);
        w2c_raster_arc(b, 1, d.center.x, d.center.y, d.radius.x, d.radius.y, pixel(d.weight), d.start, d.end);
        break;
    }
#endif
    case Canvas_line::id_tag: {
        auto d = r.as<Canvas_line>();
        brush(d.ink);
#if KILN_RASTER
        w2c_raster_stroke(b, 1, d.start.x, d.start.y, d.end.x, d.end.y, pixel(d.weight), 0, 0);
#else
        int weight = std::clamp(pixel(d.weight), 1, 64);
        bool horizontal = std::abs(d.end.x - d.start.x) > std::abs(d.end.y - d.start.y);
        for (int i = 0; i < weight; ++i) {
            float offset = float(i - weight / 2);
            float x = dx + (horizontal ? 0 : offset), y = dy + (horizontal ? offset : 0);
            sdl(SDL_RenderLine(renderer.get(), x + d.start.x, y + d.start.y, x + d.end.x, y + d.end.y));
        }
#endif
        break;
    }
#if KILN_RASTER
    case Canvas_glyph::id_tag: {
        auto d = r.as<Canvas_glyph>();
        brush(d.ink);
        w2c_raster_glyph(b, 1, d.code, d.at.x, d.at.y, d.scale, d.bold);
        break;
    }
    case Canvas_stack::id_tag:
        stack(r.as<Canvas_stack>());
        break;
#endif
    case Canvas_image::id_tag: {
        auto d = r.as<Canvas_image>();
        blit(image(d.id, pixel(d.size.x), pixel(d.size.y)), d.at, d.size);
        break;
    }
    case Canvas_tile::id_tag: {
        auto d = r.as<Canvas_tile>();
        SDL_FRect src{d.src.x, d.src.y, d.crop.x, d.crop.y};
        blit(image(d.id), d.at, d.size, &src, d.ink);
        break;
    }
    case Canvas_fade::id_tag: {
        auto d = r.as<Canvas_fade>();
        // A linear fade repeats one row or column, even at the largest HUD sizes.
        blit(gradient({d.horizontal ? 0 : 1, d.a, d.b, d.c, 0, 1, .5f, d.horizontal ? 256 : 1,
                       d.horizontal ? 1 : 256}),
             d.at, d.size);
        break;
    }
    case Canvas_radial::id_tag: {
        auto d = r.as<Canvas_radial>();
        const bool large = d.scale.x > 160 || d.scale.y > 160;
        auto *tex = gradient({2, d.a, d.b, d.c, d.inner, d.outer, d.stop, large ? pixel(2 * d.scale.x) : 128,
                              large ? pixel(2 * d.scale.y) : 128});
        sdl(SDL_SetTextureBlendMode(tex, d.additive ? SDL_BLENDMODE_ADD : SDL_BLENDMODE_BLEND));
        const float old = opacity;
        opacity *= d.alpha;
        blit(tex, {d.center.x - d.scale.x, d.center.y - d.scale.y}, {d.scale.x * 2, d.scale.y * 2});
        opacity = old;
        break;
    }
    case Canvas_button::id_tag:
        buttons.push_back(r.as<Canvas_button>());
        break;
    default:
        throw std::runtime_error("Unexpected Canvas command");
    }
}

void Graphics::draw(Machine &vm, const View &view, float fraction) {
    buttons.clear();
    opacity = 1;
    dx = dy = 0;
    abi::paint(&vm.game, view);
#if KILN_3D
    sdl(SDL_FlushRenderer(renderer.get()));
    spatial.render(vm, fraction, static_cast<uint8_t *>(target->pixels), target->pitch);
#else
    sdl(SDL_SetRenderDrawColor(renderer.get(), 0, 0, 0, 255));
    sdl(SDL_RenderClear(renderer.get()));
#endif
#if KILN_RASTER
    auto &pending = raster.queue.groups;
    records(vm, [&](Record r) {
        if (r.tag == Canvas_group::id_tag) {
            auto d = r.as<Canvas_group>();
#if KILN_GROUP_PREV
            if (fraction < 1) {
                d.position.x = d.prev_position.x + fraction * (d.position.x - d.prev_position.x);
                d.position.y = d.prev_position.y + fraction * (d.position.y - d.prev_position.y);
            }
#endif
            pending.push_back({d, {}});
            groups++;
        } else if (r.tag == Canvas_flush::id_tag) {
            w2c_raster_paint0x2Dorder(&raster.vm, 1, u32(pending.size()));
            pending.clear();
        } else if (!pending.empty())
            pending.back().ops.push_back(r);
        else
            paint(r);
    });
    check(pending.empty(), "Missing Canvas.flush");
#else
    records(vm, [&](Record r) { paint(r); });
#endif
    if constexpr (abi::fxCap) {
        sdl(SDL_SetRenderDrawBlendMode(renderer.get(), SDL_BLENDMODE_ADD));
        vm.particles.draw(fraction, [&](float x, float y, float size, u32 color, float fade) {
            const auto c = unpack(color);
            const int w = std::max(1, pixel(size));
            sdl(SDL_SetRenderDrawColor(renderer.get(), c.r, c.g, c.b, alpha(c.a * fade)));
            rect(pixel(x - w * .5f), pixel(y - w * .5f), w, w);
        });
    }
    cursor = 0;
    takeShell(vm, [this](Record r) { cursor = r.as<Shell_cursor>().style; });
    sdl(SDL_RenderPresent(renderer.get()));
}
// Read back the actual scaled window target. Test the corners and a regular
// grid of samples. Window drivers can discard alpha, so compare RGB only.
void Graphics::checkPresentation(SDL_Renderer *display) const {
    Surface output(SDL_RenderReadPixels(display, nullptr), SDL_DestroySurface);
    sdl(bool(output));
    check(output->w == width * abi::scale && output->h == height * abi::scale, "Wrong output resolution");
    auto sample = [](SDL_Surface *s, int x, int y) {
        SDL_Color c;
        sdl(SDL_ReadSurfacePixel(s, x, y, &c.r, &c.g, &c.b, &c.a));
        return (u32(c.r) << 16) | (u32(c.g) << 8) | c.b;
    };
    for (int row = 0; row <= 20; ++row)
        for (int col = 0; col <= 32; ++col) {
            const int x = col * (width - 1) / 32, y = row * (height - 1) / 20;
            const auto rgb = sample(target.get(), x, y);
            check(rgb == sample(output.get(), x * abi::scale, y * abi::scale) &&
                      rgb == sample(output.get(), (x + 1) * abi::scale - 1, (y + 1) * abi::scale - 1),
                  "Texture upload or scaling changed a sampled pixel");
        }
}
uint32_t Graphics::digest() const {
    uint32_t h = 0x811c9dc5;
    for (int y = 0; y < height; y++) {
        auto *p = static_cast<const uint8_t *>(target->pixels) + y * target->pitch;
        for (int x = 0; x < width; x++)
            h = (h ^ word(p + x * 4)) * 0x01000193;
    }
    return h;
}
} // namespace kiln
