// Static input for the surface ports. Split material ranges are preserved
// as parts and can share images. Loading never depends on a game format.
import { b64 } from "./load";
import { stream, type Geometry, type Texture, type Sampler } from "./surfaces";
import type { Ports } from "./client";
import type { Bindings } from "./bind";

type StoredImage = { uri: string; sampler?: Sampler };
type StoredPart = {
  layer: number; texture?: string; streams: { data: string; fields: Record<string, number> }[];
  indices?: string; wide?: boolean;
};
export type Model = {
  name: string; parts: StoredPart[]; skeleton?: { start: number; joints: number };
  clips?: Record<string, { start: number; frames: number }>;
};
export type Archive = {
  images: Record<string, StoredImage>; models: Record<string, Model[]>;
  buffers: Record<string, { data: string; type: "u8" | "i8" | "i16" | "i32" | "f32" }>;
};

export class Handles<T> {
  private values: T[] = [];
  add(item: T) { return this.values.push(item); }
  at(id: number): T {
    const v = this.values[id - 1];
    if (v === undefined) throw new Error("Unknown Kiln handle " + id);
    return v;
  }
  set(id: number, item: T) { this.at(id); this.values[id - 1] = item; }
  get count() { return this.values.length; }
}

const binary = (s: string) => {
  const b = b64(s);
  return b.buffer instanceof ArrayBuffer && b.length === b.buffer.byteLength ? b.buffer : b.slice().buffer;
};

export class Library {
  readonly images = new Handles<Texture>();
  readonly shapes = new Handles<Geometry>();
  readonly models = new Handles<Model>();
  private keys = new Map<string, number>();
  private sets = new Map<string, number[]>();
  private parts = new Map<StoredPart, number>();

  private data: Pick<Archive, "images" | "buffers">;
  constructor(data: Archive, private memory: Bindings["buffers"]) {
    // Drop encoded streams as they are decoded without mutating the package.
    // Two views can mount the same archive and get independent GPU handles.
    this.data = { images: data.images, buffers: data.buffers };
    for (const [group, models] of Object.entries(data.models))
      this.sets.set(group, models.map(m => this.models.add({ ...m, parts: m.parts.map(p => ({ ...p })) })));
  }
  async load(maxAnisotropy: number) {
    const images = await Promise.all(Object.entries(this.data.images).map(async ([key, source]) => {
      const pixels = new Image();
      pixels.src = source.uri;
      await pixels.decode();
      const { width, height } = pixels, sampler = source.sampler ?? {};
      const anisotropy = Math.min(maxAnisotropy, sampler.anisotropy ?? 1);
      return [key, { ...sampler, width, height, pixels, anisotropy }] as const;
    }));
    // Completion order depends on the browser, handle order on the archive.
    for (const [key, image] of images) this.keys.set(key, this.images.add(image));
    this.data.images = {};
  }
  private shape(p: StoredPart) {
    let id = this.parts.get(p);
    if (!id) {
      const g: Geometry = { attributes: {} };
      for (const s of p.streams)
        Object.assign(g.attributes, stream(new Float32Array(binary(s.data)), s.fields));
      if (p.indices) g.indices = new (p.wide ? Uint32Array : Uint16Array)(binary(p.indices));
      id = this.shapes.add(g);
      this.parts.set(p, id);
      p.streams = [];
      delete p.indices;
    }
    return id;
  }
  image(name: string) { return this.keys.get(name) ?? 0; }
  private set(group: string) {
    const ids = this.sets.get(group);
    if (!ids) throw Error("Unknown model group " + group);
    return ids;
  }
  readonly ports: Ports = {
    "Library.image": name => this.image(name),
    "Library.dimensions": id => { const t = this.images.at(id); return { x: t.width, y: t.height }; },
    "Library.count": group => this.set(group).length,
    "Library.model": (group, index) => this.set(group)[index],
    "Library.named": (group, name) => this.set(group).find(i => this.models.at(i).name === name) ?? 0,
    "Library.parts": id => this.models.at(id).parts.length,
    "Library.part": (id, index) => {
      const part = this.models.at(id).parts[index], shape = this.shape(part);
      const a = this.shapes.at(shape).attributes;
      return { shape, texture: part.texture ? this.image(part.texture) : 0, layer: part.layer,
        normals: !!a.normal, floats: a.position?.stream.data.length ?? 0 };
    },
    "Library.skeleton": id => { const sk = this.models.at(id).skeleton; return [sk?.start ?? 0, sk?.joints ?? 0]; },
    "Library.clip": (id, key) => this.models.at(id).clips?.[key] ?? { start: 0, frames: 1 },
    "Library.copy": (name, slot) => {
      const { data, type } = this.data.buffers[name];
      const bytes = binary(data);
      const source = new ({ u8: Uint8Array, i8: Int8Array, i16: Int16Array, i32: Int32Array, f32: Float32Array }[type])(bytes);
      const view = type === "u8" ? this.memory.bytes : type === "f32" ? this.memory.floats : this.memory.ints;
      view(slot, source.length).set(source);
    },
    "Library.read": (id, name, slot) => {
      const src = this.shapes.at(id).attributes[name].stream.data;
      this.memory.floats(slot).set(src);
    },
  };
}
