#!/bin/sh
# Builds box3d/box3d-kiln.wasm: Box3D (SIMD) + kiln.c, the extern handler for Kiln's `device Physics`.
# Same compiler flags as build.sh (C17, -ffp-contract=off, -msimd128 -msse2, no pthreads), plus:
#   IMPORTED_MEMORY    the module imports env.memory, which the host shares with the Kiln module
#   GLOBAL_BASE        its data, stack and heap start at KILN_BASE (16 MB); Kiln's layout must end below it
#   no memory growth   a fixed 160 MB memory, so JS views never go stale (the guide's fixed-memory rule)
#   kiln_mv.c          compiled on its own with clang's experimental multivalue ABI: its exports (ray, overlap-*,
#                      walk) return several values, as the Kiln ports that import them expect
set -e
cd "$(dirname "$0")"
SRC=../vendor/box3d
BASE=16777216
FLAGS="-O3 -std=gnu17 -ffp-contract=off -DNDEBUG -msimd128 -msse2 -I$SRC/include -I$SRC/src -DKILN_BASE=$BASE"
emcc $FLAGS -mmultivalue -Xclang -target-abi -Xclang experimental-mv -c kiln_mv.c -o kiln_mv.o
emcc $FLAGS \
  -sSTANDALONE_WASM --no-entry -sIMPORTED_MEMORY -sGLOBAL_BASE=$BASE -sSTACK_SIZE=1MB \
  -sINITIAL_MEMORY=160MB -sALLOW_MEMORY_GROWTH=0 \
  kiln.c kiln_mv.o $SRC/src/*.c -o box3d-kiln.wasm
rm kiln_mv.o
ls -l box3d-kiln.wasm
