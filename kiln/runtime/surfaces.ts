// Optional WebGL2 material API for custom passes. One geometry can have
// multiple surfaces, each with a different texture, sampler and index range.
// CPU inputs are plain descriptors. Streams can point directly into the
// Kiln buffers device. Targets and GPU objects are local to this context.
import type { GLCtx } from "./render";

export type Wrap = "clamp" | "repeat" | "mirror";
export type Sampler = {
  x?: Wrap; y?: Wrap; z?: Wrap;
  filter?: "nearest" | "linear" | "mipmap"; anisotropy?: number;
};
export type Texture = Sampler & {
  width: number; height: number; layers?: number; channels?: 1 | 2 | 3 | 4;
  pixels?: TexImageSource | Uint8Array; version?: number; depth?: boolean;
};
export class Target {
  readonly color: Texture;
  readonly depth?: Texture;
  constructor(public width: number, public height: number, sampler: Sampler = {}, depth = true) {
    this.color = { ...sampler, width, height };
    if (depth) this.depth = { width, height, filter: "nearest", depth: true };
  }
  resize(width: number, height: number) {
    this.width = this.color.width = width; this.height = this.color.height = height;
    if (this.depth) { this.depth.width = width; this.depth.height = height; }
  }
}

export type Stream = {
  data: Float32Array; stride: number; perInstance?: boolean;
  // Increment version when changed. A live prefix limits uploads for pools.
  version?: number; live?: number;
};
export type Attribute = { stream: Stream; size: number; offset: number };
export type Geometry = {
  attributes: Record<string, Attribute>;
  indices?: Uint16Array | Uint32Array;
  instanceCount?: number; points?: boolean;
};
export type Uniform = number | boolean | Float32List | Texture | null;
export type Uniforms = Record<string, Uniform>;
export type Material = {
  vertex: string; fragment: string; defines?: Record<string, string | number>;
  cull?: "front" | "back" | "none"; depthTest?: boolean; depthWrite?: boolean;
  blend?: "alpha" | "add"; alpha?: "preserve" | "add";
};
export type Range = { start?: number; count?: number };
export function stream(data: Float32Array, fields: Record<string, number>, perInstance = false) {
  const stride = Object.values(fields).reduce((a, b) => a + b, 0);
  if (!stride || data.length % stride) throw Error("invalid vertex stride " + stride);
  const source: Stream = { data, stride, perInstance };
  const attrs: Record<string, Attribute> = {};
  let offset = 0;
  for (const [key, size] of Object.entries(fields)) {
    if (!Number.isInteger(size) || size < 1 || size > 4) throw Error("invalid attribute width for " + key);
    attrs[key] = { stream: source, size, offset };
    offset += size;
  }
  return attrs;
}

type Binding = { name: string; set(v: Uniform): void };
type Program = { handle: WebGLProgram; attributes: [string, number][]; bindings: Binding[] };
type Image = { handle: WebGLTexture; width: number; height: number; version?: number };
type Mesh = { vao: WebGLVertexArrayObject; streams: Stream[]; count: number };
type Upload = { handle: WebGLBuffer; version?: number };
const source = (text: string, flags = "") =>
  text.startsWith("#version") ? text.replace(/^.*\n/, line => line + flags) : "#version 300 es\n" + flags + text;

export class Surfaces {
  private gl: WebGL2RenderingContext;
  private programs = new Map<string, Program>();
  private compiled = new WeakMap<Material, Program>();
  private images = new Map<Texture, Image>();
  private buffers = new Map<Stream | Uint16Array | Uint32Array, Upload>();
  private meshes = new Map<Geometry, Map<Program, Mesh>>();
  private targets = new Map<Target, WebGLFramebuffer>();
  private target: Target | null = null;
  private anisotropic: EXT_texture_filter_anisotropic | null = null;
  private maxFilter = 1;
  get maxAnisotropy() { return this.maxFilter; }
  readonly stats = { calls: 0, triangles: 0, points: 0 };
  get memory() { return { textures: this.images.size, geometries: this.meshes.size, programs: this.programs.size }; }

  constructor(private ctx: GLCtx) {
    this.gl = ctx.gl;
    this.connect();
  }

  private connect() {
    const gl = this.gl;
    const ext = this.anisotropic = gl.getExtension("EXT_texture_filter_anisotropic");
    this.maxFilter = ext ? gl.getParameter(ext.MAX_TEXTURE_MAX_ANISOTROPY_EXT) : 1;
  }

  private image(t: Texture): WebGLTexture {
    const gl = this.gl, { width, height, pixels } = t;
    let im = this.images.get(t);
    if (im && im.width === width && im.height === height && im.version === t.version) return im.handle;
    if (!im) {
      im = { handle: gl.createTexture()!, width: 0, height: 0 };
      this.images.set(t, im);
    }
    const kind = t.layers ? gl.TEXTURE_3D : gl.TEXTURE_2D;
    gl.bindTexture(kind, im.handle);
    const wrap = (v?: Wrap) => v === "mirror" ? gl.MIRRORED_REPEAT : v === "repeat" ? gl.REPEAT : gl.CLAMP_TO_EDGE;
    gl.texParameteri(kind, gl.TEXTURE_WRAP_S, wrap(t.x));
    gl.texParameteri(kind, gl.TEXTURE_WRAP_T, wrap(t.y));
    if (t.layers) gl.texParameteri(kind, gl.TEXTURE_WRAP_R, wrap(t.z));
    const mag = t.filter === "nearest" ? gl.NEAREST : gl.LINEAR;
    gl.texParameteri(kind, gl.TEXTURE_MAG_FILTER, mag);
    gl.texParameteri(kind, gl.TEXTURE_MIN_FILTER, t.filter === "mipmap" ? gl.LINEAR_MIPMAP_LINEAR : mag);
    const ext = this.anisotropic;
    if (ext && t.anisotropy) gl.texParameterf(kind, ext.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(this.maxAnisotropy, Math.max(1, t.anisotropy)));
    const n = (t.channels ?? 4) - 1;
    const fmt = [gl.RED, gl.RG, gl.RGB, gl.RGBA][n], internal = [gl.R8, gl.RG8, gl.RGB8, gl.RGBA8][n];
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    if (t.depth) gl.texImage2D(kind, 0, gl.DEPTH_COMPONENT24, width, height, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);
    else if (t.layers) gl.texImage3D(kind, 0, internal, width, height, t.layers, 0, fmt, gl.UNSIGNED_BYTE, pixels as Uint8Array ?? null);
    else if (!pixels || pixels instanceof Uint8Array) gl.texImage2D(kind, 0, internal, width, height, 0, fmt, gl.UNSIGNED_BYTE, pixels ?? null);
    else gl.texImage2D(kind, 0, internal, fmt, gl.UNSIGNED_BYTE, pixels);
    if (pixels && t.filter === "mipmap") gl.generateMipmap(kind);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    im.width = width; im.height = height; im.version = t.version;
    return im.handle;
  }

  upload(t: Texture) { this.image(t); }
  release(t: Texture) {
    const image = this.images.get(t);
    if (image) { this.gl.deleteTexture(image.handle); this.images.delete(t); }
  }
  private sampler(location: WebGLUniformLocation, unit: number, dim: number) {
    const gl = this.gl;
    return (value: Uniform) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(dim, value ? this.image(value as Texture) : null);
      gl.uniform1i(location, unit);
    };
  }
  private binding(info: WebGLActiveInfo, p: WebGLProgram, next: () => number): Binding {
    const gl = this.gl, at = gl.getUniformLocation(p, info.name)!;
    const name = info.name.replace(/\[0\]$/, "");
    let set: (v: any) => void;
    switch (info.type) {
      case gl.FLOAT: set = info.size > 1 ? v => gl.uniform1fv(at, v) : v => gl.uniform1f(at, v); break;
      case gl.BOOL: case gl.INT: set = v => gl.uniform1i(at, v); break;
      case gl.FLOAT_VEC2: set = v => gl.uniform2fv(at, v); break;
      case gl.FLOAT_VEC3: set = v => gl.uniform3fv(at, v); break;
      case gl.FLOAT_VEC4: set = v => gl.uniform4fv(at, v); break;
      case gl.FLOAT_MAT3: set = v => gl.uniformMatrix3fv(at, false, v); break;
      case gl.FLOAT_MAT4: set = v => gl.uniformMatrix4fv(at, false, v); break;
      case gl.SAMPLER_2D: set = this.sampler(at, next(), gl.TEXTURE_2D); break;
      case gl.SAMPLER_3D: set = this.sampler(at, next(), gl.TEXTURE_3D); break;
      default: throw Error("unsupported uniform " + name + " (" + info.type + ")");
    }
    return { name, set };
  }

  prepare(mat: Material): Program {
    const old = this.compiled.get(mat);
    if (old) return old;
    const gl = this.gl;
    const flags = Object.entries(mat.defines ?? {}).map(([k, v]) => "#define " + k + " " + v + "\n").join("");
    const key = flags + "\0" + mat.vertex + "\0" + mat.fragment;
    let pipeline = this.programs.get(key);
    if (!pipeline) {
      const p = this.ctx.program(source(mat.vertex, flags), source(mat.fragment, flags));
      let unit = 0;
      const attributes: [string, number][] = [], bindings: Binding[] = [];
      for (let i = 0, n = gl.getProgramParameter(p, gl.ACTIVE_ATTRIBUTES); i < n; i++) {
        const { name } = gl.getActiveAttrib(p, i)!;
        const at = gl.getAttribLocation(p, name);
        if (at >= 0) attributes.push([name, at]);
      }
      for (let i = 0, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i < n; i++)
        bindings.push(this.binding(gl.getActiveUniform(p, i)!, p, () => unit++));
      pipeline = { handle: p, attributes, bindings };
      this.programs.set(key, pipeline);
    }
    this.compiled.set(mat, pipeline);
    return pipeline;
  }

  private uploadStream(s: Stream, bind: boolean) {
    const gl = this.gl;
    let b = this.buffers.get(s);
    if (!b) {
      b = { handle: gl.createBuffer()!, version: s.version };
      gl.bindBuffer(gl.ARRAY_BUFFER, b.handle);
      gl.bufferData(gl.ARRAY_BUFFER, s.data, s.version === undefined ? gl.STATIC_DRAW : gl.DYNAMIC_DRAW);
      this.buffers.set(s, b);
    } else {
      if (bind || b.version !== s.version) gl.bindBuffer(gl.ARRAY_BUFFER, b.handle);
      if (b.version !== s.version) {
        if (s.live !== 0) gl.bufferSubData(gl.ARRAY_BUFFER, 0, s.data, 0, s.live ?? s.data.length);
        b.version = s.version;
      }
    }
  }
  private mesh(geo: Geometry, program: Program) {
    let variants = this.meshes.get(geo);
    if (!variants) this.meshes.set(geo, variants = new Map());
    const gl = this.gl, cached = variants.get(program);
    if (cached) {
      gl.bindVertexArray(cached.vao);
      for (const s of cached.streams) this.uploadStream(s, false);
      return cached;
    }
    const vao = gl.createVertexArray()!, streams = new Set<Stream>();
    gl.bindVertexArray(vao);
    let count = Infinity;
    for (const [name, location] of program.attributes) {
      const attr = geo.attributes[name];
      if (!attr) continue; // default (0, 0, 0, 1)
      const { stream: s, size, offset } = attr;
      this.uploadStream(s, true);
      if (s.version !== undefined) streams.add(s);
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location, size, gl.FLOAT, false, 4 * s.stride, 4 * offset);
      if (s.perInstance) gl.vertexAttribDivisor(location, 1);
      else count = Math.min(count, s.data.length / s.stride);
    }
    const idx = geo.indices;
    if (idx) {
      const b = this.buffers.get(idx);
      if (b) gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, b.handle);
      else {
        const handle = gl.createBuffer()!;
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, handle);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
        this.buffers.set(idx, { handle });
      }
      count = idx.length;
    }
    const mesh = { vao, streams: [...streams], count };
    variants.set(program, mesh);
    return mesh;
  }

  private framebuffer(target: Target) {
    const gl = this.gl;
    const color = this.image(target.color), depth = target.depth && this.image(target.depth);
    let fbo = this.targets.get(target);
    if (!fbo) {
      fbo = gl.createFramebuffer()!;
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, color, 0);
      if (depth) gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, depth, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw Error("incomplete WebGL target");
      this.targets.set(target, fbo);
    }
    return fbo;
  }
  begin(target: Target | null, clear: [number, number, number, number] | null = [0, 0, 0, 1]) {
    const gl = this.gl;
    this.target = target;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target ? this.framebuffer(target) : null);
    gl.viewport(0, 0, target?.width ?? gl.drawingBufferWidth, target?.height ?? gl.drawingBufferHeight);
    gl.depthFunc(gl.LEQUAL);
    if (clear) {
      gl.depthMask(true);
      gl.clearColor(...clear);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    }
  }
  end() {
    const gl = this.gl, t = this.target;
    gl.bindVertexArray(null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (t?.color.filter === "mipmap") {
      gl.bindTexture(gl.TEXTURE_2D, this.image(t.color));
      gl.generateMipmap(gl.TEXTURE_2D);
    }
    this.target = null;
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    gl.activeTexture(gl.TEXTURE0);
  }
  read(target: Target, x: number, y: number, width: number, height: number, data: Uint8Array) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer(target));
    gl.readPixels(x, y, width, height, gl.RGBA, gl.UNSIGNED_BYTE, data);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.target ? this.framebuffer(this.target) : null);
  }
  draw(geo: Geometry, mat: Material, values: Uniforms, range: Range = {}, shared?: Uniforms) {
    const gl = this.gl, program = this.prepare(mat);
    const mesh = this.mesh(geo, program), first = range.start ?? 0;
    const count = Math.min(mesh.count - first, range.count ?? Infinity);
    const copies = geo.instanceCount ?? 1;
    if (copies <= 0 || count <= 0) return;
    if (!Number.isFinite(count)) throw Error("draw requires a vertex count or vertex attribute");
    gl.useProgram(program.handle);
    for (const b of program.bindings) {
      const v = values[b.name] !== undefined ? values[b.name] : shared?.[b.name];
      if (v === undefined) throw Error("missing uniform " + b.name);
      b.set(v);
    }
    if (mat.depthTest === false) gl.disable(gl.DEPTH_TEST);
    else gl.enable(gl.DEPTH_TEST);
    gl.depthMask(mat.depthWrite !== false);
    if (mat.cull === "none") gl.disable(gl.CULL_FACE);
    else { gl.enable(gl.CULL_FACE); gl.cullFace(mat.cull === "front" ? gl.FRONT : gl.BACK); }
    if (mat.blend) {
      gl.enable(gl.BLEND);
      gl.blendFuncSeparate(gl.SRC_ALPHA, mat.blend === "add" ? gl.ONE : gl.ONE_MINUS_SRC_ALPHA,
        mat.alpha === "preserve" ? gl.ZERO : gl.ONE, mat.alpha ? gl.ONE : gl.ONE_MINUS_SRC_ALPHA);
    } else gl.disable(gl.BLEND);
    const mode = geo.points ? gl.POINTS : gl.TRIANGLES;
    const idx = geo.indices;
    if (idx) {
      const type = idx instanceof Uint16Array ? gl.UNSIGNED_SHORT : gl.UNSIGNED_INT;
      gl.drawElementsInstanced(mode, count, type, first * idx.BYTES_PER_ELEMENT, copies);
    } else gl.drawArraysInstanced(mode, first, count, copies);
    this.stats.calls++;
    if (geo.points) this.stats.points += count * copies;
    else this.stats.triangles += Math.floor(count / 3) * copies;
  }
  reset() { this.stats.calls = this.stats.points = this.stats.triangles = 0; }

  // A restored WebGL context has no live names or extensions. The CPU
  // descriptions are still valid. Re-upload streams and images on demand.
  private forget() {
    this.target = null;
    this.targets.clear(); this.meshes.clear(); this.buffers.clear(); this.programs.clear(); this.images.clear();
    this.compiled = new WeakMap();
    this.reset();
  }
  restore() {
    this.forget();
    this.connect();
  }
  destroy() {
    const gl = this.gl;
    for (const variants of this.meshes.values()) for (const m of variants.values()) gl.deleteVertexArray(m.vao);
    for (const b of this.buffers.values()) gl.deleteBuffer(b.handle);
    for (const im of this.images.values()) gl.deleteTexture(im.handle);
    for (const fbo of this.targets.values()) gl.deleteFramebuffer(fbo);
    for (const p of this.programs.values()) gl.deleteProgram(p.handle);
    this.forget();
  }
}
