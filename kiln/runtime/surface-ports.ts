// WebGL2 adapter for std.surfaces. The application owns the scene graph,
// shaders, cameras and pass order. Handles are local to one canvas.
import { Library, Handles } from "./library";
import { Stage, View, Vec, Node, Paint, type Point } from "./stage";
import { Surfaces, Target, stream, type Geometry, type Material, type Texture, type Uniform } from "./surfaces";
import type { Asset } from "./assets";
import type { Bindings } from "./bind";
import type { Ports } from "./client";

type Lens = { eye: Point; aim: Point; fovy: number; near: number; far: number; half: number; shift: number };

export const quad: Geometry = {
  attributes: stream(new Float32Array([
    -1, 1, 0, 0, 1, -1, -1, 0, 0, 0, 1, 1, 0, 1, 1, 1, -1, 0, 1, 0,
  ]), { position: 3, uv: 2 }),
  indices: new Uint16Array([0, 1, 2, 1, 3, 2]),
};

function layout(spec: string) {
  const fields: Record<string, number> = Object.create(null);
  for (const entry of spec.trim().split(/\s+/)) {
    const [name, count] = entry.split(":");
    if (!/^\w+$/.test(name) || fields[name]) throw Error("invalid vertex layout " + spec);
    fields[name] = Number(count);
  }
  return fields;
}
function slice(source: Float32Array, start: number, size: number) {
  if (start < 0 || size < 0 || start + size > source.length) throw RangeError("invalid surface buffer range");
  return source.subarray(start, start + size);
}
function strip(pairs: number) {
  const out = new (pairs > 32768 ? Uint32Array : Uint16Array)((pairs - 1) * 6);
  for (let j = 0; j < pairs - 1; j++) {
    const a = j * 2;
    out.set([a, a + 1, a + 2, a + 1, a + 2, a + 3], j * 6);
  }
  return out;
}

export class SurfacePorts {
  readonly nodes = new Handles<Node>();
  readonly paints = new Handles<Paint>();
  readonly cameras = new Handles<View>();
  readonly targets = new Handles<Target>();
  readonly programs = new Map<string, Material>();
  readonly filtered = new Map<number, () => void>();
  private ids = new WeakMap<Node, number>();
  private shapes = new WeakMap<Geometry, number>();
  private materials = new WeakMap<Paint, number>();
  private output = new WeakMap<Texture, number>();
  private stage!: Stage;

  constructor(readonly gpu: Surfaces, readonly canvas: HTMLCanvasElement, readonly library: Library,
              private shaders: Map<number, Asset>, private k: Bindings) {}
  private shader(id: number) {
    const asset = this.shaders.get(id);
    if (asset?.kind !== "shader") throw Error("missing shader " + id);
    return asset.source;
  }
  private program(name: string) {
    const p = this.programs.get(name);
    if (!p) throw Error("unknown shader pair " + name);
    return p;
  }
  private paint(base: number, name: string, flags: string) {
    const uniforms = Object.create(base ? this.paints.at(base).uniforms : null);
    const program = name ? this.program(name) : { vertex: "", fragment: "" };
    const defines = Object.fromEntries(flags.trim().split(/\s+/).filter(Boolean).map(f => [f, 1]));
    const paint = new Paint(flags ? { ...program, defines } : program, uniforms);
    const handle = this.paints.add(paint);
    this.materials.set(paint, handle);
    return handle;
  }
  private set(id: number, key: string, value: Uniform | Vec) {
    const target = this.paints.at(id).uniforms;
    if (Object.hasOwn(target, key)) target[key].value = value;
    else target[key] = { value };
  }
  private image(t: Texture) {
    if (!t) throw Error("target has no depth attachment");
    let id = this.output.get(t);
    if (!id) { id = this.library.images.add(t); this.output.set(t, id); }
    return id;
  }
  private filter(id: number, scale: number, program: string, sampler: string, dims: string) {
    if (this.filtered.has(id) || scale === 1) return;
    const original = this.library.images.at(id);
    const { width, height, x, y, filter, anisotropy } = original;
    const target = new Target(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)),
      { x, y, filter, anisotropy }, false);
    // Keep the original CPU image and reuse the exact same target object
    // when rebuilding, so materials can keep their texture references.
    const apply = () => {
      this.gpu.begin(target);
      try { this.gpu.draw(quad, this.program(program), { [sampler]: original, [dims]: [width, height] }); }
      finally { this.gpu.end(); this.gpu.release(original); }
    };
    apply();
    this.filtered.set(id, apply);
    this.library.images.set(id, target.color);
  }
  restore() {
    this.gpu.restore();
    for (const apply of this.filtered.values()) apply();
  }
  private node(parent: number, shape: number, paint: number) {
    const geometry = shape ? this.library.shapes.at(shape) : undefined;
    const n = new Node(geometry, paint ? this.paints.at(paint) : undefined);
    if (geometry) this.shapes.set(geometry, shape);
    if (parent) this.nodes.at(parent).add(n);
    const id = this.nodes.add(n);
    this.ids.set(n, id);
    return id;
  }
  private mesh(id: number) { return this.library.shapes.at(id); }
  private stream(id: number, spec: string, slot: number, start: number, n: number, mode: string) {
    const source = slice(this.k.buffers.floats(slot), start, n);
    const attrs = stream(mode === "freezeData" ? source.slice() : source, layout(spec), mode === "instanceData");
    if (mode === "dynamicData") Object.values(attrs)[0].stream.version = 0;
    Object.assign(this.mesh(id).attributes, attrs);
  }
  readonly ports: Ports = {
    "Programs.pair": (name, vertex, fragment, faces, blend, depth) => {
      this.programs.set(name, {
        vertex: this.shader(vertex), fragment: this.shader(fragment),
        cull: faces === "frontFaces" ? "back" : faces === "backFaces" ? "front" : "none",
        blend: blend === "solid" ? undefined : blend === "addLight" ? "add" : "alpha",
        alpha: blend === "glass" ? "add" : "preserve",
        depthTest: depth !== "skipDepth", depthWrite: depth === "readWrite",
      });
    },
    "Mesh.fullscreen": () => this.library.shapes.add(quad),
    "Mesh.create": base => this.library.shapes.add(base
      ? { ...this.mesh(base), attributes: { ...this.mesh(base).attributes } } : { attributes: {} }),
    "Mesh.stream": (id, spec, slot, first, n, mode) => this.stream(id, spec, slot, first, n, mode),
    "Mesh.strip": (id, pairs) => { this.mesh(id).indices = strip(pairs); },
    "Mesh.indices": (id, slot) => { this.mesh(id).indices = new Uint16Array(this.k.buffers.ints(slot)); },
    "Mesh.points": id => { this.mesh(id).points = true; },
    "Mesh.instances": (id, n) => { this.mesh(id).instanceCount = n; },
    "Mesh.change": (id, key, n) => {
      const s = this.mesh(id).attributes[key].stream;
      s.live = n < 0 ? s.data.length : n * s.stride;
      s.version = (s.version ?? 0) + 1;
    },
    "Paint.create": (parent, name, flags) => this.paint(parent, name, flags),
    "Paint.scalar": (id, key, v) => this.set(id, key, v),
    "Paint.image": (id, key, v) => this.set(id, key, v ? this.library.images.at(v) : null),
    "Paint.pair": (id, key, v) => this.set(id, key, [v.x, v.y]),
    "Paint.vector": (id, key, v) => {
      const uniforms = this.paints.at(id).uniforms;
      const current = Object.hasOwn(uniforms, key) && uniforms[key].value;
      if (current instanceof Vec) current.copy(v);
      else this.set(id, key, new Vec().copy(v));
    },
    "Paint.matrix": (id, key, camera) => this.set(id, key, this.cameras.at(camera).clip),
    "Paint.buffer": (id, key, slot, start, n) => this.set(id, key, slice(this.k.buffers.floats(slot), start, n)),
    "Graph.node": (parent, mesh, paint) => this.node(parent, mesh, paint),
    "Graph.child": (n, i) => this.ids.get(this.nodes.at(n).children[i]) ?? 0,
    "Graph.shape": n => this.shapes.get(this.nodes.at(n).geometry!) ?? 0,
    "Graph.paint": n => this.materials.get(this.nodes.at(n).material!) ?? 0,
    "Graph.replace": (n, paint) => { this.nodes.at(n).material = this.paints.at(paint); },
    "Graph.name": (n, name) => { this.nodes.at(n).name = name; },
    "Graph.casts": (n, on) => { this.nodes.at(n).casts = on; },
    "Graph.show": (n, on) => { this.nodes.at(n).visible = on; },
    "Graph.visible": n => this.nodes.at(n).visible,
    "Graph.mask": (n, slot) => {
      const children = this.nodes.at(n).children, flags = this.k.buffers.bytes(slot);
      if (children.length > flags.length) throw Error("not enough visibility flags");
      for (let i = 0; i < children.length; i++) children[i].visible = !!flags[i];
    },
    "Graph.order": (n, order) => { this.nodes.at(n).order = order; },
    "Graph.cull": (n, on) => { this.nodes.at(n).cull = on; },
    "Graph.bound": (n, center, radius) => { this.nodes.at(n).bounds = { center, radius }; },
    "Graph.range": (n, start, count) => { this.nodes.at(n).range = { start, count }; },
    "Graph.move": (n, p) => this.nodes.at(n).position.copy(p),
    "Graph.scale": (n, p) => this.nodes.at(n).scale.copy(p),
    "Graph.turn": (n, p) => this.nodes.at(n).rotation.copy(p),
    "Graph.yxz": n => { this.nodes.at(n).yxz = true; },
    "Graph.affine": (n, slot, offset) => { this.nodes.at(n).local = slice(this.k.buffers.floats(slot), offset, 16); },
    "Graph.position": n => this.nodes.at(n).position,
    "Graph.angles": n => this.nodes.at(n).rotation,
    "Surface.start": (slot, n) => { this.stage = new Stage(this.gpu, this.k, slot, n); },
    "Surface.size": (w, h) => {
      if (this.canvas.width !== w) this.canvas.width = w;
      if (this.canvas.height !== h) this.canvas.height = h;
    },
    "Surface.pixels": (slot, width, height, layers, channels, repeat) => {
      const pixels = this.k.buffers.bytes(slot);
      if (pixels.length !== width * height * layers * channels) throw Error("invalid texture size for slot " + slot);
      return this.library.images.add({ pixels, width, height, channels, ...(layers > 1 && { layers }),
        ...(repeat && { x: "repeat", y: "repeat", z: "repeat" }) });
    },
    "Surface.filter": (id, scale, program, sampler, dims) => this.filter(id, scale, program, sampler, dims),
    "Surface.target": (w, h, nearest) => this.targets.add(new Target(w, h, { filter: nearest ? "nearest" : "linear" })),
    "Surface.resize": (id, w, h) => this.targets.at(id).resize(w, h),
    "Surface.color": id => this.image(this.targets.at(id).color),
    "Surface.depth": id => this.image(this.targets.at(id).depth!),
    "Surface.camera": () => this.cameras.add(new View(0, 0.1, 1000)),
    "Surface.focus": (id, shot: Lens, aspect) => {
      const c = this.cameras.at(id);
      c.position.copy(shot.eye); c.target.copy(shot.aim);
      c.fovy = shot.fovy; c.near = shot.near; c.far = shot.far; c.halfHeight = shot.half;
      c.offsetX = shot.shift; c.offsetY = 0; c.aspect = aspect; c.update();
    },
    "Surface.shift": (id, x, y) => {
      const c = this.cameras.at(id);
      c.offsetX += x; c.offsetY += y; c.update();
    },
    "Surface.clip": (id, slot) => this.k.buffers.floats(slot).set(this.cameras.at(id).clip),
    "Surface.prepare": root => this.stage.prepare(this.nodes.at(root)),
    "Surface.draw": (root, id, target, shadow) =>
      this.stage.render(this.nodes.at(root), this.cameras.at(id), target ? this.targets.at(target) : null, shadow),
  };
}
