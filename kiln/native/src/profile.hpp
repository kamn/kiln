#pragma once
#include "layout.hpp"
#include <algorithm>
#include <charconv>
#include <cerrno>
#include <cstdio>
#include <fstream>
#include <map>
#include <sstream>
#include <string>
#include <string_view>
#include <utility>

namespace kiln {
// One profile per game. The old format was a list of "key signed-bits"
// pairs in declaration order. V1 adds a row count and the logical type.
// Keep exact numeric bits, but encode enums by name so reordering is safe.
class Profile {
  public:
    using Saved = std::array<int32_t, abi::persistent.size()>;

    // Start from the actual initial state (including reset). Only publish the
    // result once all rows pass. A missing file is writable, a failed read isn't.
    bool load(const std::string &path, Saved &values) {
        file.clear();
        backup.clear();
        errno = 0;
        std::ifstream in(path, std::ios::binary);
        if (!in) {
            if (errno == ENOENT) file = path;
            return false;
        }
        std::string data;
        if (!std::getline(in, data, '\0') || !in.eof() || data.back() != '\n') return false;
        std::istringstream rows(data);
        std::string line, key, extra;
        size_t count = 0;
        const bool legacy = data.rfind("KILN-PROFILE ", 0) != 0;
        if (!legacy) {
            std::getline(rows, line);
            std::istringstream header(line);
            int version;
            if (!(header >> key >> version >> count) || version != 1 || header >> extra) return false;
        }
        struct Entry { std::string type, value; };
        std::map<std::string, Entry> fields;
        while (std::getline(rows, line)) {
            std::istringstream row(line);
            Entry entry;
            if (!(row >> key) || (!legacy && !(row >> entry.type)) ||
                !(row >> entry.value) || row >> extra || !fields.emplace(key, entry).second)
                return false;
        }
        if (!legacy && fields.size() != count) return false;
        Saved next = values;
        size_t matched = 0, expected = 0;
        bool resized = false;
        for (size_t i = 0; i < next.size(); ++i) {
            const auto it = fields.find(abi::persistNames[i]);
            // Layout order visits an array's length before its contents.
            if (!active(i, next)) {
                if (it != fields.end()) return false;
                next[i] = 0;
                continue;
            }
            ++expected;
            if (it == fields.end()) continue; // New field keeps its initial value.
            const auto &entry = it->second;
            const auto parent = abi::persistParent[i];
            if (parent >= 0 && !fields.count(abi::persistNames[parent])) return false;
            const int cap = capacity(abi::persistTypes[i]);
            if (cap) {
                const int oldCap = capacity(entry.type);
                std::istringstream bits(entry.value);
                int32_t len;
                if (!oldCap || !(bits >> len) || bits >> extra || len < 0 || len > oldCap) return false;
                // Full then and full at reset now: a table, not a list, so its
                // new slots keep their reset values. As in runtime/values.ts.
                const bool table = parent < 0 && len == oldCap && cap > oldCap && values[i] == cap;
                next[i] = table ? cap : std::min<int32_t>(len, cap);
                resized |= cap != oldCap;
                // A saved element must have at least one row, even if all of
                // its fields have since been renamed or removed.
                const auto prefix = it->first.substr(0, it->first.size() - 3);
                for (int32_t k = 0; k < len; ++k) {
                    const auto key = prefix + std::to_string(k);
                    const auto row = fields.lower_bound(key);
                    if (row == fields.end() || (row->first != key && row->first.rfind(key + ".", 0) != 0))
                        return false;
                }
            } else if (!legacy && entry.type != abi::persistTypes[i]) return false;
            else if (!legacy && *abi::persistVariants[i]) {
                if (!variant(i, next[i], entry.value)) return false;
            } else {
                std::istringstream bits(entry.value);
                if (!(bits >> next[i]) || bits >> extra || !valid(i, next[i])) return false;
            }
            ++matched;
        }
        if (!matched) return false;
        if (legacy || resized || matched != fields.size() || matched != expected) backup = std::move(data);
        values = next;
        file = path;
        return true;
    }

    bool writable() const { return !file.empty(); }

    // Publish only complete files. Preserve the last pre-upgrade bytes before
    // replacing the original, including fields the new version no longer uses.
    template <class Rename> bool save(const Saved &values, Rename rename) {
        if (!writable()) return false;
        std::ostringstream data;
        size_t count = 0;
        for (size_t i = 0; i < values.size(); ++i) count += active(i, values);
        data << "KILN-PROFILE 1 " << count << '\n';
        for (size_t i = 0; i < values.size(); ++i) {
            if (!active(i, values)) continue;
            if (!valid(i, values[i])) return false;
            data << abi::persistNames[i] << ' ' << abi::persistTypes[i] << ' ';
            if (*abi::persistVariants[i]) data << variantName(i, values[i]);
            else data << values[i];
            data << '\n';
        }
        const auto publish = [&](const std::string &path, const std::string &text) {
            const auto tmp = path + ".new";
            std::ofstream out(tmp, std::ios::binary);
            if (!out) return false;
            out << text;
            out.close();
            if (out && rename(tmp.c_str(), path.c_str())) return true;
            std::remove(tmp.c_str());
            return false;
        };
        if (!backup.empty() && !publish(file + ".bak", backup)) return false;
        backup.clear();
        return publish(file, data.str());
    }

  private:
    std::string file, backup;

    static bool active(size_t i, const Saved &values) {
        for (auto parent = abi::persistParent[i]; parent >= 0; parent = abi::persistParent[i]) {
            if (abi::persistIndex[i] >= values[parent]) return false;
            i = size_t(parent);
        }
        return true;
    }
    static int capacity(std::string_view type) {
        if (type.substr(0, 4) != "len:") return 0;
        int n;
        const char *end = type.data() + type.size();
        const auto r = std::from_chars(type.data() + 4, end, n);
        return r.ec == std::errc() && r.ptr == end && n > 0 && n <= 4096 ? n : 0;
    }
    static bool variant(size_t i, int32_t &tag, const std::string &name) {
        std::istringstream names(abi::persistVariants[i]);
        std::string s;
        tag = 0;
        while (names >> s) {
            if (s == name) return true;
            ++tag;
        }
        return false;
    }
    static std::string variantName(size_t i, int32_t tag) {
        std::istringstream names(abi::persistVariants[i]);
        std::string s;
        while (names >> s) if (tag-- == 0) return s;
        return {};
    }
    static bool valid(size_t i, int32_t bits) {
        if (*abi::persistVariants[i]) return bits >= 0 && !variantName(i, bits).empty();
        const std::string_view type = abi::persistTypes[i];
        if (const auto cap = capacity(type)) return bits >= 0 && bits <= cap;
        if (type == "bool") return bits == 0 || bits == 1;
        if (type == "f32") return (uint32_t(bits) & 0x7f800000u) != 0x7f800000u; // no NaN or infinity
        return true;
    }
};
} // namespace kiln
