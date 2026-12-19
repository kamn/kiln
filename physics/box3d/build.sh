#!/bin/sh
# Builds box3d/box3d-simd.wasm and box3d/box3d-scalar.wasm from vendor/box3d + shim.c with Emscripten.
# Flags mirror Box3D's CMake (C17, -ffp-contract=off, -msimd128 -msse2 for the SIMD path) minus pthreads:
# single-threaded, standalone wasm (WASI imports only), so Bun, browsers and wasmtime load the same file.
set -e
cd "$(dirname "$0")"
SRC=../vendor/box3d
COMMON="-O3 -std=gnu17 -ffp-contract=off -DNDEBUG -I$SRC/include -I$SRC/src
  -sSTANDALONE_WASM --no-entry -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=64MB
  -sEXPORTED_FUNCTIONS=_world_create,_world_step,_world_sync,_world_resting,_world_destroy,_cols_alloc,_malloc,_free"
emcc $COMMON -msimd128 -msse2 shim.c $SRC/src/*.c -o box3d-simd.wasm
emcc $COMMON -DBOX3D_DISABLE_SIMD shim.c $SRC/src/*.c -o box3d-scalar.wasm
ls -l *.wasm
