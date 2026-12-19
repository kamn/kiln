#!/usr/bin/env bash
# freeze-compiler.sh <dest-dir>: snapshot the Kiln compiler for one eval run, so solvers and the scorer don't
# depend on the working tree (in run 2 a merge left conflict markers in kiln/src/cli.ts mid-run).
#
# Copies kiln/src (cli.ts and everything it imports, incl. grade.ts), kiln/runtime (cli.ts imports audio.ts),
# kiln/runner (grade.ts imports cubes.ts), kiln/std (use std.*, resolved next to src/), kiln/fonts (ui.ts resolves fonts next to src/) and
# physics/box3d/box3d-kiln.wasm (host.ts, for Physics programs) into <dest-dir>/kiln/..., keeping the relative
# layout. None of these import anything outside node:/bun built-ins, so no node_modules are needed.
# Also copies the wrapper to <dest-dir>/kiln-logged.sh (the path to give solvers), and the solver docs (kiln/SKILL.md and
# kiln/skill/, the core guide and its topic files) to <dest-dir>/solver-docs/, so every run dir gets the docs of the
# frozen commit: cp -R <dest-dir>/solver-docs/. <run-dir>/
# Writes <dest-dir>/FROZEN.json {commit, dirty, frozenAt} and compiles + tests a reference with the copy.
# <dest-dir> must be outside the repo working tree.
set -euo pipefail
dest=${1:?usage: eval/freeze-compiler.sh <dest-dir>   (outside the repo, e.g. ~/kiln-eval-runs/v3/compiler)}
repo=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p "$dest"
dest=$(cd "$dest" && pwd)
case "$dest/" in "$repo/"*) echo "refusing: $dest is inside the repo working tree ($repo)" >&2; exit 2;; esac
[ -e "$dest/kiln" ] && { echo "refusing: $dest/kiln already exists (freeze once per run, into a fresh dir)" >&2; exit 2; }

mkdir -p "$dest/kiln" "$dest/physics/box3d"
cp -R "$repo/kiln/src" "$repo/kiln/runtime" "$repo/kiln/runner" "$repo/kiln/std" "$repo/kiln/fonts" "$repo/kiln/package.json" "$dest/kiln/"
cp "$repo/physics/box3d/box3d-kiln.wasm" "$dest/physics/box3d/"
cp "$repo/eval/kiln-logged.sh" "$dest/"   # solvers call $dest/kiln-logged.sh: it finds the frozen copy next to itself
mkdir -p "$dest/solver-docs" && cp -R "$repo/kiln/SKILL.md" "$repo/kiln/skill" "$dest/solver-docs/"

commit=$(git -C "$repo" rev-parse HEAD)
dirty=$([ -z "$(git -C "$repo" status --porcelain -- kiln/src kiln/runtime kiln/runner kiln/std kiln/fonts kiln/SKILL.md kiln/skill)" ] && echo false || echo true)
jq -n --arg commit "$commit" --argjson dirty "$dirty" --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  '{commit:$commit, dirty:$dirty, frozenAt:$at}' > "$dest/FROZEN.json"

# smoke test: the frozen CLI compiles and tests a reference, from a directory outside the repo
ref=$(mktemp -d)
trap 'rm -rf "$ref"' EXIT
cp "$repo/eval/reference/garden.kiln" "$ref/"
(cd "$ref" && "$dest/kiln-logged.sh" check garden.kiln >/dev/null && "$dest/kiln-logged.sh" test garden.kiln | tail -1 | grep -q '"failed":0') \
  || { echo "frozen compiler at $dest failed to check/test eval/reference/garden.kiln" >&2; exit 1; }
cat "$dest/FROZEN.json"
echo "frozen: KILN_FROZEN=$dest" >&2
