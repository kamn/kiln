# Kiln shaders for WebGL 2

A shader is a Kiln module targeting the GPU. It uses the usual words,
stack signatures, `:>` locals, records, quotations and `use` declarations.
Begin each file with its stage. The compiler checks all definitions, links
libraries once and emits GLSL ES 3.00 for the reachable words. The
browser compiles the result on the device and links each material pair.

## An example

In `model.vert.kiln`, pass the texture coordinates from the mesh to the fragment stage.

```kiln file=model.vert.kiln
shader vertex
record Inputs { position:v3 uv:v2 }
record Uniforms { projection:m4 model:m4 }
record Outputs { st:v2 }
: main ( -- )
  uv set> st
  projection model n* position 1.0 v4 n* set> clipPosition ;
```

In `light.kiln`, define a reusable GPU word.

```kiln file=light.kiln
shader library
: light ( color:v3 -- v3 ) color 1.15 n* 0.0 1.0 clamp ;
```

In `paint.frag.kiln`, sample a texture and optionally brighten it.

```kiln file=paint.frag.kiln
shader fragment
use "light.kiln"
record Inputs { st:v2 }
record Uniforms { diffuse:texture2 }
record Features { BRIGHT:bool }
record Outputs { color:v4 }
: main ( -- )
  diffuse st sample :> texel
  texel.a 0.05 n< [ discard ] when
  BRIGHT [ texel.rgb light ] [ texel.rgb ] if texel.a v4 set> color ;
```

Declare the two entry stages in the client.

```kiln file=client.kiln
asset modelVS "model.vert.kiln"
asset paintFS "paint.frag.kiln"
```

Pair the handles with `Programs.pair` from [std.materials](../std/materials.kiln).
Paths to shader source are relative to the declaring module. Both the
project packager and [linked web clients](web-client.md) can use
`compiled.shaders`, keyed by the paths in the asset metadata. Library files
enter through `use` and need no asset handles. Raw `.vert`, `.frag` and
`.glsl` assets retain their existing include behavior.

```sh
kiln check light.kiln
kiln check paint.frag.kiln
kiln build paint.frag.kiln -o build/paint.frag
kiln check client.kiln
```

`compileSource` in [compile.ts](../src/compile.ts) and the language server
recognize either target. A checked shader has `shader.stage` and
`shader.source`. A normal `compile` produces a Wasm program and checks
all its shader assets. The dependency list includes their libraries.
`kiln test --all` runs the Wasm test suites and skips GPU modules.

## Stage interface and values

- A vertex or fragment file defines `: main ( -- )`. A library can
  declare helpers and bindings. Keep each binding unique after linking.
- `Inputs` and `Outputs` declare scalar or vector ports. Match the
  vertex outputs with the fragment inputs by name and type.
  `Uniforms` declares values set by the host. A bool in `Features`
  is true when the material defines the corresponding symbol.
- Write `clipPosition:v4` and optionally `pointSize:f32` in vertex
  main. Fragment words can read `pixel:v4`, `pointUV:v2` and
  `frontFace:bool`.
- Use scalar `f32`, `i32`, `bool`, float vectors `v2` through `v4`,
  integer vectors `iv2` through `iv4`, square matrices `m2` through `m4`
  and samplers `texture2` or `texture3`. Use a decimal point for floats.
  Scalar conversions include `i>f`, `f>i` and `bool>f`.
- Vector constructors take enough scalars and vectors to fill their
  components. For example `uv 0.0 1.0 v4` creates a four-vector.
  `splat2`, `splat3` and `splat4` repeat a single float. Construct a
  matrix from column vectors, scalar components or another matrix.
- Other records are values constructed in field order. Read fields
  with `point.x` or `point .x`. Vector swizzles support `.xyzw`,
  `.rgba` and `.stpq`. Write each destination component at most once.
- `joint:m4[64]` declares a fixed array. Construct small arrays with
  `0.0 0.5 1.0 f32[3]`. Use `joint index at` for a zero-based array
  element, matrix column or vector component. Keep dynamic indices in
  range. The compiler checks literal indices.

## Words and control flow

- Give parameters names. A word returns zero or one value and can
  leave its result on the stack or exit early with `return`.
  Recursion and host effects are unavailable on the GPU.
- `value :> name` binds a local. `value set> name` replaces it.
  `+>`, `->`, `*>` and `/>` add, subtract, multiply or divide in
  place. Only `main` writes stage outputs.
- Use `condition [ ... ] when`, `unless` or `condition [ ... ] [ ... ] if`.
  Each quotation has its own local scope. Both arms of a statement
  must balance their stacks. Two pure expressions of the same type
  can instead yield one value. `8 [ :> i ... ] times` takes an
  integer count and supplies a zero-based index. Inside a loop,
  `break` and `continue` control iteration. `discard` ends a fragment.
- Use `n+`, `n-`, `n*`, `n/`, `nneg` for arithmetic, including compatible
  scalar broadcasts and matrix products. Compare scalars with
  `n=`, `n!=`, `n<`, `n<=`, `n>`, `n>=`. Combine booleans with
  `and`, `or` and `not`.
- Math includes `sin`, `cos`, `atan2`, `dot`, `cross`, `normalize`,
  `length`, `min`, `max`, `clamp`, `mix`, `step` and `smoothstep`.
  See the [GPU type rules](../src/shader-types.ts) for the full table.
- Texture operations take a sampler and coordinates, followed by
  the extra arguments for `sampleLod`, `sampleBias` or `sampleGrad`.
  `textureSize` takes a sampler and integer level. Derivatives
  `dFdx`, `dFdy`, `fwidth` and biased sampling require a fragment stage.

Test the final pairs on a WebGL 2 device. The driver checks stage
interfaces, resource limits and feature combinations at link time.
[Compiler tests](../test/shader.test.ts) cover type and stack errors,
module resolution and both output stages.
