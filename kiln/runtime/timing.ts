// Non-blocking frame and GPU pass timings. Poll completed queries only.
// This sampler is independent of the stats UI, shader programs and camera.
type Frame = { ms: number; cpu: number; kiln: number; ticks: number; gpu?: number };
type Passes = { ms: number[]; sum: number };
type Timer = { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number };
function keep<T>(list: T[], item: T, n: number) {
  list.push(item);
  if (list.length > n) list.shift();
}

export class FrameTimes {
  enabled = false;
  frames: Frame[] = [];
  times: Passes[] = [];
  waiting: WebGLQuery[][] = [];
  current: WebGLQuery[] | null = null;
  ext: Timer | null = null;
  ticks = 0;
  stepTime = 0;
  logic = 0;
  invalid = 0;
  drawn = 0;
  total = 0;
  private start = 0;
  private last = 0;
  private painted = 0;
  private wasDrawing = false;
  constructor(readonly gl: WebGL2RenderingContext, readonly history = 120, readonly samples = 60) {
    gl.canvas.addEventListener("webglcontextlost", this.lost);
    gl.canvas.addEventListener("webglcontextrestored", this.restored);
  }
  private lost = () => {
    this.waiting = [];
    this.times = [];
    this.current = this.ext = null;
  };
  private restored = () => { if (this.enabled) this.connect(); };
  protected connect() { this.ext = this.gl.getExtension("EXT_disjoint_timer_query_webgl2"); }
  get rendererName() {
    const gl = this.gl, debug = gl.getExtension("WEBGL_debug_renderer_info");
    const vendor = gl.getParameter(debug?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER);
    return String(vendor ?? "").replace(/^ANGLE \([^,]+, /, "").replace(/^ANGLE Metal Renderer: /, "")
      .replace(/, Unspecified Version\)$/, "");
  }
  set(enabled: boolean) {
    if (enabled === this.enabled) return;
    this.enabled = enabled;
    this.frames = []; this.times = [];
    this.stepTime = this.logic = this.ticks = this.last = this.drawn = this.total = this.painted = 0;
    this.wasDrawing = false;
    if (enabled) { this.connect(); this.paint(); }
    else this.clear();
  }
  dispose() {
    this.clear();
    this.enabled = false;
    this.gl.canvas.removeEventListener("webglcontextlost", this.lost);
    this.gl.canvas.removeEventListener("webglcontextrestored", this.restored);
  }
  private discard(batch: WebGLQuery[]) {
    for (const query of batch) this.gl.deleteQuery(query);
  }
  private clear() {
    if (this.current) {
      if (!this.gl.isContextLost()) this.gl.endQuery(this.ext!.TIME_ELAPSED_EXT);
      this.discard(this.current);
      this.current = null;
    }
    for (const group of this.waiting) this.discard(group);
    this.waiting.length = 0;
  }
  private poll() {
    const gl = this.gl;
    if (!this.ext || gl.isContextLost()) return;
    if (gl.getParameter(this.ext.GPU_DISJOINT_EXT)) {
      this.clear();
      this.times.length = 0;
      this.invalid++;
      return;
    }
    while (this.waiting.length) {
      const group = this.waiting[0];
      if (!group.every(q => gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE))) break;
      const ms = group.map(q => gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6);
      this.discard(group);
      this.waiting.shift();
      if (ms.every(x => Number.isFinite(x) && x >= 0))
        keep(this.times, { ms, sum: ms.reduce((a, b) => a + b, 0) }, this.samples);
    }
  }
  private beginPass() {
    const q = this.gl.createQuery();
    if (!q) {
      this.discard(this.current!);
      this.current = null;
      return;
    }
    this.current!.push(q);
    this.gl.beginQuery(this.ext!.TIME_ELAPSED_EXT, q);
  }
  beginDraw() {
    this.drawn++;
    if (!this.ext || this.waiting.length >= 6 || this.gl.isContextLost()) return;
    if (this.gl.getQuery(this.ext.TIME_ELAPSED_EXT, this.gl.CURRENT_QUERY)) return;
    this.current = [];
    this.beginPass();
  }
  nextPass() {
    if (!this.current) return;
    this.gl.endQuery(this.ext!.TIME_ELAPSED_EXT);
    this.beginPass();
  }
  endDraw() {
    if (!this.current) return;
    this.gl.endQuery(this.ext!.TIME_ELAPSED_EXT);
    this.waiting.push(this.current);
    this.current = null;
  }
  begin() {
    this.drawn = 0;
    this.start = performance.now();
    this.poll();
  }
  end() {
    const now = performance.now();
    if (this.drawn) {
      const elapsed = this.last ? now - this.last : 0;
      if (elapsed > 250) this.frames.length = 0;
      if (elapsed > 0 && elapsed <= 250) keep(this.frames, {
        ms: elapsed, cpu: this.logic + now - this.start, kiln: this.stepTime,
        ticks: this.ticks, gpu: this.times.at(-1)?.sum,
      }, this.history);
      this.last = now;
      this.total++;
    }
    if (!this.painted || now - this.painted > 280) {
      if (this.drawn || this.wasDrawing || this.waiting.length) this.paint();
      this.painted = now;
      this.wasDrawing = !!this.drawn;
    }
    this.ticks = this.stepTime = this.logic = 0;
  }
  // Return current summary and write consecutive CPU/GPU pairs for a graph.
  // A negative GPU value denotes an unavailable or pending measurement.
  report(graph?: Float32Array) {
    const frames = this.frames.length, samples = this.times.length;
    const frameMs = this.frames.map(f => f.ms).sort((a, b) => a - b);
    const p95 = frameMs[Math.ceil(frames * .95) - 1] ?? 0;
    let elapsed = 0, cpu = 0, kiln = 0, gpu = 0;
    this.frames.forEach((v, i) => {
      elapsed += v.ms; cpu += v.cpu; kiln += v.kiln;
      if (graph) graph.set([v.cpu, v.gpu ?? -1], i * 2);
    });
    const passes: number[] = [];
    for (const v of this.times) {
      gpu += v.sum;
      for (let i = 0; i < v.ms.length; i++) passes[i] = (passes[i] ?? 0) + v.ms[i] / samples;
    }
    const n = Math.max(1, frames);
    return { frames, samples, p95, elapsed: elapsed / n, cpu: cpu / n, kiln: kiln / n,
      gpu: gpu / Math.max(1, samples), passes, active: !!this.drawn, timer: !!this.ext };
  }
  protected paint() {}
}
