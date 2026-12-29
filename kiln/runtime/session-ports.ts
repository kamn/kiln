// Link a presentation client to a separate simulation by the public names
// of its resources, columns, draw records, events and exposed words. No
// game state is copied into the page's snapshots or writable by the view.
import type { Ports } from "./client";
import type { Meta } from "./meta";
import type { Bindings } from "./bind";
import type { Session } from "./session";
import type { FrameTimes } from "./timing";

type Field = { name: string; type: string };
function row<T>(list: T[] | undefined, index: number, key: string): T {
  if (!list || !Number.isInteger(index) || index < 0 || index >= list.length)
    throw new RangeError("Kiln: " + key + " row " + index + " is out of bounds");
  return list[index];
}

// A tick takes a record of named actions or a single boolean edge. Validate
// names and types once at link time. Point inputs use pairs in Session.
function inputWriter(s: Session, key: string, fields: Field[]) {
  const points: string[] = [];
  for (const f of fields) {
    const { kind } = s.action(f.name);
    const type = kind === "point" ? "v2" : kind === "axis" ? "f32" :
      ["pressed", "released", "held"].includes(kind) ? "bool" : kind;
    if (type !== f.type) throw Error("wrong input type for " + key + "." + f.name + ": expected " + type);
    if (kind === "point") points.push(f.name);
  }
  return (input: Record<string, any>) => {
    for (const p of points) input[p] = [input[p].x, input[p].y];
    return input;
  };
}

export class SessionPorts {
  readonly initial: Uint8Array;
  readonly ports: Ports = Object.create(null);
  readonly rows = new Map<string, unknown[][]>();
  private pending = new Map<string, unknown[]>();
  private collect: Ports = Object.create(null);
  late = 0;
  constructor(readonly session: Session, readonly k: Bindings, client: Meta, draw: Ports = {}, readonly times?: FrameTimes,
              preferences?: { flush(): void; start(): void }) {
    this.initial = session.snapshot();
    Object.assign(this.ports, {
      "Sim.size": () => session.n,
      "Sim.reset": () => {
        preferences?.flush(); // A client may have ticked the game earlier in this same action.
        session.restore(this.initial);
        preferences?.start();
        this.pending.clear();
        for (const list of this.rows.values()) list.length = 0;
      },
      "Sim.collect": (word: string) => {
        if (!Object.hasOwn(k.exports, word) || word === session.init || session.perTick.includes(word))
          throw Error("Sim.collect requires a separate draw export: " + word);
        for (const list of this.rows.values()) list.length = 0;
        k.exports[word]();
        k.draw.each(this.collect);
      },
      "Sim.count": (key: string) => this.rows.get(key)?.length ?? 0,
      "Sim.pending": (name: string) => {
        if (!Object.hasOwn(k.events, name)) throw Error("unknown event " + name);
        const records = k.events[name]();
        this.pending.set(name, records);
        return records.length;
      },
    });
    for (const key of k.draw.ports) {
      const list: unknown[][] = [];
      this.rows.set(key, list);
      this.collect[key] = (...args) => { list.push(args); };
    }
    for (const [key, spec] of Object.entries(client.extern?.ports ?? {})) {
      const dot = key.lastIndexOf("."), device = key.slice(0, dot), name = key.slice(dot + 1);
      if (Object.hasOwn(draw, key)) continue;
      const index = spec.inputs.length === 1 && spec.inputs[0] === "i32";
      if (this.rows.has(key)) {
        const list = this.rows.get(key)!;
        const fields = session.m.records!.find(r => r.device === device && r.port === name)!.fields;
        if ((spec.inputs.length && !index) || fields.map(f => f.type).join() !== spec.results.join())
          throw Error("client record does not match the simulation: " + key);
        this.ports[key] = (i = 0) => {
          const fields = row(list, i, key);
          return spec.results.length === 1 ? fields[0] : fields;
        };
      } else if (device === "State") {
        const fields = client.types?.[spec.results[0]]?.fields;
        if (spec.results.length !== 1 || !fields) throw Error("State ports return a record: " + key);
        if (spec.inputs.length && !index) throw Error("State requires an i32 index or no arguments: " + key);
        const column = index;
        const field = (prefix: string, type: string): ((i: number) => any) => {
          if (!column && Object.hasOwn(k.resources, prefix)) {
            if (session.m.resources![prefix].type !== type) throw Error("wrong resource type for " + prefix);
            return () => k.resources[prefix];
          }
          if (type === "v2" || type === "v3") {
            const x = field(prefix + ".x", "f32"), y = field(prefix + ".y", "f32");
            const z = type === "v3" ? field(prefix + ".z", "f32") : null;
            return i => z ? { x: x(i), y: y(i), z: z(i) } : { x: x(i), y: y(i) };
          }
          if (column && Object.hasOwn(k.columns, prefix)) {
            const values = k.columns[prefix];
            if ((type === "f32") !== (values instanceof Float32Array)) throw Error("wrong column type for " + prefix);
            return i => values[i];
          }
          throw Error("missing " + (column ? "column " : "resource ") + prefix);
        };
        const reads = fields.map(f => ({ name: f.name, get: field(name + "." + f.name, f.type) }));
        this.ports[key] = i => {
          if (column && (!Number.isInteger(i) || i < 0 || i >= session.n))
            throw new RangeError("Kiln: " + key + " entity " + i + " is out of bounds");
          const result: Record<string, unknown> = {};
          for (const f of reads) result[f.name] = f.get(i);
          return result;
        };
      } else if (device === "Query" || device === "Present") {
        const word = session.m.calls?.[name];
        if (!word || !k.call[name]) throw Error("unknown simulation word " + name);
        if (word.inputs.map(f => f.type).join() !== spec.inputs.join() || word.results.join() !== spec.results.join())
          throw Error("client signature does not match the simulation: " + key);
        this.ports[key] = device === "Query" ? k.call[name] : (...args) => {
          const result = k.call[name](...args);
          k.draw.each(draw);
          return result;
        };
      } else if (device === "Events") {
        const event = session.m.events?.queues.find(e => e.name === name);
        if (!event) throw Error("unknown event " + name);
        const fields = client.types?.[spec.results[0]]?.fields;
        if (!index || spec.results.length !== 1 || !fields ||
            fields.some(f => !event.fields.some(e => e.name === f.name && e.type === f.type)))
          throw Error("client event does not match the simulation: " + key);
        this.ports[key] = i => row(this.pending.get(name), i, key);
      } else if (device === "Tick") {
        const fields = spec.inputs.length ? client.types?.[spec.inputs[0]]?.fields : [{ name, type: "bool" }];
        if (spec.inputs.length > 1 || !fields || spec.results.length)
          throw Error("Tick takes a single input record or a button name: " + key);
        const write = inputWriter(session, key, fields);
        this.ports[key] = input => {
          const started = times?.enabled ? performance.now() : 0;
          session.step(write(input ?? { [name]: true }), true, this.late);
          if (times?.enabled) { times.stepTime += performance.now() - started; times.ticks++; }
        };
      }
    }
  }
}
