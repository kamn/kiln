// Scene traversal for std.stage and the WebGL2 surface API. The Kiln module
// composes parent transforms, performs culling and returns the camera-space
// depth used to order blended surfaces. Geometry and texture data stay put.
import { mat, projection, type Camera } from "./render";
import { Surfaces, type Geometry, type Material, type Range, type Target, type Uniform, type Uniforms } from "./surfaces";
import type { Bindings } from "./bind";

export type Point = { x: number; y: number; z: number };
export class Vec {
  constructor(public x = 0, public y = 0, public z = 0) {}
  set(x: number, y: number, z: number) { this.x = x; this.y = y; this.z = z; return this; }
  copy(p: Point) { return this.set(p.x, p.y, p.z); }
  setScalar(x: number) { return this.set(x, x, x); }
  toArray() { return [this.x, this.y, this.z]; }
}
export class View {
  readonly position = new Vec();
  readonly target = new Vec();
  view!: number[];
  projection!: number[];
  clip!: number[];
  offsetX = 0;
  offsetY = 0;
  constructor(public fovy: number, public near: number, public far: number, public aspect = 1, public halfHeight?: number) {}
  update() {
    const c: Camera = { eye: this.position.toArray(), at: this.target.toArray(), fovy: this.fovy, near: this.near, far: this.far, halfHeight: this.halfHeight };
    this.view = mat.lookAt(c.eye, c.at, [0, 1, 0]);
    const p = this.projection = projection(c, this.aspect, false);
    // Offset in fractions of the output viewport. Positive Y points down.
    p[this.halfHeight ? 12 : 8] += this.offsetX * (this.halfHeight ? -2 : 2);
    p[this.halfHeight ? 13 : 9] += this.offsetY * (this.halfHeight ? 2 : -2);
    this.clip = mat.mul(p, this.view);
    return this;
  }
  project(x: number, y: number, z: number) {
    const m = this.clip;
    const at = (i: number) => x*m[i] + y*m[i+4] + z*m[i+8] + m[i+12];
    const w = at(3);
    return { x: at(0)/w, y: at(1)/w, z: at(2)/w };
  }
}

export type Cell = { value: Uniform | Vec };
export type Cells = Record<string, Cell>;
export type Sphere = { center: Point; radius: number };
let sequence = 0;
export class Paint {
  readonly id = sequence++;
  readonly params: Uniforms = Object.create(null);
  constructor(public program: Material, public uniforms: Cells = {}) {}
  get defines() { return this.program.defines; }
  get fragmentShader() { return this.program.fragment; }
  set fragmentShader(source: string) { this.program = { ...this.program, fragment: source }; }
}

export class Node {
  readonly id = sequence++;
  readonly children: Node[] = [];
  position = new Vec();
  rotation = new Vec();
  scale = new Vec(1, 1, 1);
  yxz = false;
  // A local affine from animation takes precedence over translation / rotation / scale.
  local?: Float32Array;
  visible = true;
  casts = false;
  cull = true;
  order = 0;
  name = "";
  range: Range = {};
  bounds?: Sphere;
  depth = 0;
  index = 0;
  constructor(public geometry?: Geometry, public material?: Paint) {}
  add(...nodes: Node[]) { this.children.push(...nodes); return this; }
  traverse(fn: (n: Node) => void) { fn(this); for (const child of this.children) child.traverse(fn); }
}

// Compute static local bounds once. Instanced and dynamic meshes can supply
// a conservative bound explicitly or disable culling on a node.
function sphere(geo: Geometry): Sphere {
  const a = geo.attributes.position;
  if (!a || a.size < 3 || !a.stream.data.length) return { center: new Vec(), radius: -1 };
  const { data, stride } = a.stream;
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (let i = a.offset; i < data.length; i += stride) {
    x0 = Math.min(x0, data[i]); y0 = Math.min(y0, data[i + 1]); z0 = Math.min(z0, data[i + 2]);
    x1 = Math.max(x1, data[i]); y1 = Math.max(y1, data[i + 1]); z1 = Math.max(z1, data[i + 2]);
  }
  const c = new Vec((x0+x1)/2, (y0+y1)/2, (z0+z1)/2);
  let r = 0;
  for (let i = a.offset; i < data.length; i += stride)
    r = Math.max(r, (data[i]-c.x)**2 + (data[i+1]-c.y)**2 + (data[i+2]-c.z)**2);
  return { center: c, radius: Math.sqrt(r) };
}

const opaqueOrder = (a: Node, b: Node) => a.order-b.order || a.material!.id-b.material!.id || a.depth-b.depth || a.id-b.id;
const blendOrder = (a: Node, b: Node) => a.order-b.order || b.depth-a.depth || a.id-b.id;

export class Stage {
  private header: number;
  private stride: number;
  private f: Float32Array;
  private i: Int32Array;
  private poses: { world: Float32Array; view: Float32Array }[] = [];
  private bounds = new WeakMap<Geometry, Sphere>();
  private drawables: Node[] = [];
  private opaque: Node[] = [];
  private blended: Node[] = [];
  private shared: Uniforms = Object.create(null);
  private count = 0;

  constructor(readonly gpu: Surfaces, private k: Bindings, private slot: number, private capacity: number) {
    [this.header, this.stride] = k.call.stageLayout();
    this.f = k.buffers.floats(slot, this.header + this.stride*capacity);
    this.i = k.buffers.ints(slot);
  }
  private collect(n: Node, parent: number, shadow: boolean) {
    if (!n.visible) return;
    const draw = n.geometry && n.material && (!shadow || n.casts);
    if (!draw && !n.children.length) return;
    if (this.count === this.capacity) throw Error("Kiln stage capacity exceeded (" + this.capacity + ")");
    const id = n.index = this.count++, start = this.header + this.stride*id;
    const f = this.f, i = this.i, p = n.position, a = n.rotation, s = n.scale;
    if (n.local) f.set(n.local, start+16);
    else {
      f[start] = p.x; f[start+1] = p.y; f[start+2] = p.z;
      f[start+3] = a.x; f[start+4] = a.y; f[start+5] = a.z;
      f[start+6] = s.x; f[start+7] = s.y; f[start+8] = s.z;
    }
    i[start+9] = n.local ? 2 : n.yxz ? 1 : 0;
    i[start+10] = parent;
    if (draw) {
      const g = n.geometry!;
      let b = n.bounds ?? this.bounds.get(g);
      if (!b) { b = sphere(g); this.bounds.set(g, b); }
      f[start+11] = n.cull ? b.radius : -1;
      f[start+12] = b.center.x; f[start+13] = b.center.y; f[start+14] = b.center.z;
      this.drawables.push(n);
      this.poses[id] ??= { world: f.subarray(start+32, start+48), view: f.subarray(start+48, start+64) };
    }
    for (const child of n.children) this.collect(child, start, shadow);
  }
  private submit(n: Node) {
    const paint = n.material!, pose = this.poses[n.index];
    this.shared.modelMatrix = pose.world;
    this.shared.modelViewMatrix = pose.view;
    for (const { name } of this.gpu.prepare(paint.program).bindings) {
      const cell = paint.uniforms[name];
      if (!cell) continue;
      const v = cell.value;
      if (v instanceof Vec) {
        const a = (paint.params[name] ??= new Float32Array(3)) as Float32Array;
        a[0] = v.x; a[1] = v.y; a[2] = v.z;
      } else paint.params[name] = v;
    }
    this.gpu.draw(n.geometry!, paint.program, paint.params, n.range, this.shared);
  }
  prepare(root: Node) {
    root.traverse(n => { if (n.material) this.gpu.prepare(n.material.program); });
  }
  render(root: Node, camera: View, target: Target | null, shadow = false) {
    const { f, opaque, blended, drawables, gpu } = this;
    this.count = drawables.length = opaque.length = blended.length = 0;
    f.set(camera.view); f.set(camera.projection, 16);
    this.shared.viewMatrix = camera.view;
    this.shared.projectionMatrix = camera.projection;
    this.shared.cameraPosition = camera.position.toArray();
    this.collect(root, -1, shadow);
    this.k.call.composeStage(this.slot, this.count);
    for (const n of drawables) {
      const at = this.header + n.index*this.stride;
      if (!this.i[at+65]) continue;
      n.depth = f[at+64];
      (n.material!.program.blend ? blended : opaque).push(n);
    }
    opaque.sort(opaqueOrder); blended.sort(blendOrder);
    gpu.begin(target);
    for (const n of opaque) this.submit(n);
    for (const n of blended) this.submit(n);
    gpu.end();
  }
}
