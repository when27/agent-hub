# Shaders: HLSL, GLSL, WGSL

Check: `glslangValidator file.frag` or `glslc`, `dxc -T ps_6_0 -E main file.hlsl`, `naga file.wgsl`. Engines (Unity, Unreal, Godot, Three.js) wrap the code: check inside the engine too.

**Names**

| | HLSL | GLSL | WGSL |
| --- | --- | --- | --- |
| Vector, matrix | `float4`, `float4x4` | `vec4`, `mat4` | `vec4f`, `mat4x4f` |
| Mix | `lerp` | `mix` | `mix` |
| Fraction | `frac` | `fract` | `fract` |
| Derivatives | `ddx`, `ddy` | `dFdx`, `dFdy` | `dpdx`, `dpdy` |
| Clamp to 0..1 | `saturate(x)` | `clamp(x, 0.0, 1.0)` | `saturate(x)` |
| `atan2` | `atan2(y, x)` | `atan(y, x)` | `atan2(y, x)` |
| Matrix times vector | `mul(M, v)` | `M * v` | `M * v` |
| Drop a pixel | `discard`, `clip(x)` | `discard` | `discard` |
| Read a texture | `tex.Sample(s, uv)` | `texture(tex, uv)` | `textureSample(t, s, uv)` |
| Remainder | `fmod` keeps the sign of x | `mod` is never negative for y > 0 | `%` keeps the sign of x |

**Traps**
- `mat[0]` is a row in HLSL and a column in GLSL and WGSL. Constructors fill rows in HLSL, columns in GLSL.
- Constant buffers: a `float3` takes 16 bytes next to a `float3`. HLSL never lets a vector cross a 16-byte line, std140 rounds array elements up to 16 bytes. The layout on the CPU side must match exactly.
- Clip depth: 0..1 in Direct3D, Vulkan, Metal and WebGPU, -1..1 in OpenGL. Y points down in Vulkan clip space. Texture origin is at the bottom in OpenGL, at the top elsewhere.
- Do lighting in linear space. Color textures are sRGB, normal, roughness and mask textures are not.
- Interpolated normals are no longer unit length: normalize again. Normals need the inverse transpose matrix when the scale is uneven.
- `pow` of a negative number, `sqrt(-x)`, `normalize(0)` and division by 0 give NaN, which spreads through bloom and temporal effects. Use `max(x, 1e-5)`.
- Texture reads with automatic mip level need derivatives: not inside branches that differ between pixels, and not in vertex or compute shaders. Use the `Level` or `Lod` form.
- Mobile: `mediump` in GLSL and `half` in Unity really are 16 bits. Too small for world positions and time.
- `discard` and writing depth turn off early depth tests.
- WGSL: no implicit conversion between `i32`, `u32` and `f32`, and `let` cannot be changed (`var`).

**Unity:** `UnityObjectToClipPos` in the built-in pipeline, `TransformObjectToHClip` in URP. URP needs all material values in `CBUFFER_START(UnityPerMaterial)` for the SRP batcher. **Godot:** `shader_type spatial;`, results go to `ALBEDO`, `ROUGHNESS`; `VERTEX` in `fragment()` is in view space.
