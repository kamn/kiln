// Seeded cube spawn shared by the swarm worker and the MCP server (kiln/mcp/server.ts).
// Writes the first 12 columns (Pos Vel Spin Tint) for entities 0..n, as docs/kiln-cubes.html does.
export const MAX = 262144, B = 40;

export const rng = (seed: number) => { let s = seed >>> 0 || 1; return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; }; };

// ponytail: spawn duplicated from docs/kiln-cubes.html; move it into Kiln once Rng handlers land
export function spawn(f32: Float32Array, n: number, r: () => number) {
  for (let i = 0; i < n; i++) {
    f32[i] = (r() * 2 - 1) * B; f32[MAX + i] = r() * 40; f32[2 * MAX + i] = (r() * 2 - 1) * B;
    f32[3 * MAX + i] = (r() * 2 - 1) * 12; f32[4 * MAX + i] = r() * 25; f32[5 * MAX + i] = (r() * 2 - 1) * 12;
    f32[6 * MAX + i] = r() * 6.2831853; f32[7 * MAX + i] = (r() * 2 - 1) * 3;
    const ax = r() * 2 - 1, ay = r() * 2 - 1, az = r() * 2 - 1, l = Math.sqrt(ax * ax + ay * ay + az * az) || 1;
    f32[8 * MAX + i] = ax / l; f32[9 * MAX + i] = ay / l; f32[10 * MAX + i] = az / l; f32[11 * MAX + i] = r();
  }
}
