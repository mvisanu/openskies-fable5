// Terrain geometry + tree placement worker. All heavy math lives here so the
// main thread never hitches. Samples the same deterministic heightfield the
// physics uses, builds positions/normals/vertex-colors for a chunk (with a
// dropped skirt ring to hide LOD seams), and transfers the buffers back.
// No three.js in this file.
import {
  visualHeightAt,
  heightAt,
  vegetationAt,
  padWeight,
  SNOW_LINE,
} from './heightfield';
import { noise2, hash2, smoothstep, clamp, lerp } from './noise';
import type { WorkerRequest, ChunkResponse, TreesResponse } from './protocol';

// ---------------------------------------------------------------------------
// Vertex color palette (values are linear-space RGB for Lambert shading).
// ---------------------------------------------------------------------------
const C_DEEP = [0.012, 0.055, 0.085];
const C_SHALLOW = [0.23, 0.21, 0.11];
const C_SAND = [0.5, 0.42, 0.24];
const C_GRASS = [0.16, 0.31, 0.09];
const C_DRY = [0.28, 0.26, 0.12];
const C_FOREST = [0.05, 0.15, 0.05];
const C_ROCK = [0.3, 0.28, 0.26];
const C_SNOW = [0.82, 0.86, 0.92];
const C_PAD = [0.15, 0.28, 0.1];

const rgb = new Float64Array(3);

function mix3(a: number[] | Float64Array, b: number[], t: number): void {
  rgb[0] = lerp(a[0] as number, b[0], t);
  rgb[1] = lerp(a[1] as number, b[1], t);
  rgb[2] = lerp(a[2] as number, b[2], t);
}

/** Writes the terrain color for (x, z, h, slope) into `rgb`. */
function colorAt(x: number, z: number, h: number, slope: number): void {
  if (h <= 0) {
    // Sea floor: deep blue-green shelving up to wet sand at the shoreline.
    mix3(C_DEEP, C_SHALLOW, smoothstep(-35, -0.5, h));
  } else if (h < 2.5) {
    mix3(C_SAND, C_SAND, 0);
  } else {
    // Grass -> dry grass with altitude, forest patches by vegetation noise.
    mix3(C_GRASS, C_DRY, smoothstep(500, 1000, h));
    const veg = vegetationAt(x, z);
    const f = smoothstep(0.05, 0.45, veg) * (1 - smoothstep(850, 1000, h));
    mix3(rgb, C_FOREST as number[], f * 0.85);
    // Beach-to-grass transition band.
    const beach = 1 - smoothstep(2.5, 7, h);
    if (beach > 0) mix3(rgb, C_SAND as number[], beach);
  }
  // Rock on steep slopes (also under water cliffs).
  mix3(rgb, C_ROCK as number[], smoothstep(0.38, 0.62, slope));
  // Snow above the (slope-raised, noise-jittered) snow line.
  if (h > SNOW_LINE - 120) {
    const line = SNOW_LINE + slope * 250 + 60 * noise2(x * 0.0026, z * 0.0026);
    mix3(rgb, C_SNOW as number[], smoothstep(line - 60, line + 40, h));
  }
  // Mowed uniform grass across airport pads.
  const pw = padWeight(x, z);
  if (pw > 0) mix3(rgb, C_PAD as number[], pw * 0.9);
  // Per-vertex jitter breaks up banding.
  const j = 0.92 + 0.16 * hash2(Math.round(x * 2), Math.round(z * 2), 7);
  rgb[0] = clamp(rgb[0] * j, 0, 1);
  rgb[1] = clamp(rgb[1] * j, 0, 1);
  rgb[2] = clamp(rgb[2] * j, 0, 1);
}

// ---------------------------------------------------------------------------
// Chunk build: (res+1)^2 grid + 4 skirt strips. Vertex order matches the
// static index template generated on the main thread (grid rows, then skirt
// copies of north/south/west/east edges).
// ---------------------------------------------------------------------------
function buildChunk(req: Extract<WorkerRequest, { type: 'chunk' }>): void {
  const { x0, z0, size, res, skirt } = req;
  const step = size / res;
  const side = res + 1;
  const gridCount = side * side;
  const vertCount = gridCount + side * 4;

  const positions = new Float32Array(vertCount * 3);
  const normals = new Float32Array(vertCount * 3);
  const colors = new Float32Array(vertCount * 3);
  const heights = new Float64Array(gridCount);

  for (let j = 0; j < side; j++) {
    const z = z0 + j * step;
    for (let i = 0; i < side; i++) {
      const x = x0 + i * step;
      const h = visualHeightAt(x, z);
      const vi = j * side + i;
      heights[vi] = h;
      positions[vi * 3] = i * step;
      positions[vi * 3 + 1] = h;
      positions[vi * 3 + 2] = j * step;
    }
  }

  // Normals + colors from the sampled grid (one-sided differences at edges).
  for (let j = 0; j < side; j++) {
    for (let i = 0; i < side; i++) {
      const vi = j * side + i;
      const hl = heights[j * side + Math.max(0, i - 1)];
      const hr = heights[j * side + Math.min(res, i + 1)];
      const hd = heights[Math.max(0, j - 1) * side + i];
      const hu = heights[Math.min(res, j + 1) * side + i];
      const dx = (hr - hl) / (step * (i > 0 && i < res ? 2 : 1));
      const dz = (hu - hd) / (step * (j > 0 && j < res ? 2 : 1));
      const invLen = 1 / Math.sqrt(dx * dx + dz * dz + 1);
      normals[vi * 3] = -dx * invLen;
      normals[vi * 3 + 1] = invLen;
      normals[vi * 3 + 2] = -dz * invLen;
      colorAt(x0 + i * step, z0 + j * step, heights[vi], Math.hypot(dx, dz));
      colors[vi * 3] = rgb[0];
      colors[vi * 3 + 1] = rgb[1];
      colors[vi * 3 + 2] = rgb[2];
    }
  }

  // Skirt vertices: copies of the 4 edges dropped by `skirt` meters.
  // Order: north (j=0), south (j=res), west (i=0), east (i=res).
  const edgeIndex = (k: number, e: number): number =>
    e === 0 ? k : e === 1 ? res * side + k : e === 2 ? k * side : k * side + res;
  for (let e = 0; e < 4; e++) {
    for (let k = 0; k < side; k++) {
      const src = edgeIndex(k, e);
      const dst = gridCount + e * side + k;
      positions[dst * 3] = positions[src * 3];
      positions[dst * 3 + 1] = positions[src * 3 + 1] - skirt;
      positions[dst * 3 + 2] = positions[src * 3 + 2];
      normals[dst * 3] = normals[src * 3];
      normals[dst * 3 + 1] = normals[src * 3 + 1];
      normals[dst * 3 + 2] = normals[src * 3 + 2];
      colors[dst * 3] = colors[src * 3];
      colors[dst * 3 + 1] = colors[src * 3 + 1];
      colors[dst * 3 + 2] = colors[src * 3 + 2];
    }
  }

  const msg: ChunkResponse = {
    type: 'chunk',
    id: req.id,
    x0,
    z0,
    size,
    res,
    positions,
    normals,
    colors,
  };
  (self as unknown as Worker).postMessage(msg, [
    positions.buffer,
    normals.buffer,
    colors.buffer,
  ]);
}

// ---------------------------------------------------------------------------
// Tree placement: deterministic per-cell hashing over forest-classified cells.
// ---------------------------------------------------------------------------
const CELL = 96;

function buildTrees(req: Extract<WorkerRequest, { type: 'trees' }>): void {
  const { cx, cz, radius, density, max } = req;
  const data = new Float32Array(max * 5);
  let count = 0;
  const r2 = radius * radius;
  const i0 = Math.floor((cx - radius) / CELL);
  const i1 = Math.ceil((cx + radius) / CELL);
  const j0 = Math.floor((cz - radius) / CELL);
  const j1 = Math.ceil((cz + radius) / CELL);

  outer: for (let j = j0; j <= j1; j++) {
    for (let i = i0; i <= i1; i++) {
      const x = (i + 0.5) * CELL;
      const z = (j + 0.5) * CELL;
      const dx = x - cx;
      const dz = z - cz;
      if (dx * dx + dz * dz > r2) continue;
      const veg = vegetationAt(x, z);
      if (veg <= 0.1) continue;
      const h = heightAt(x, z);
      if (h < 3.5 || h > 950) continue;
      if (padWeight(x, z) > 0.02) continue;
      const e = 12;
      const slope =
        Math.hypot(heightAt(x + e, z) - h, heightAt(x, z + e) - h) / e;
      if (slope > 0.5) continue;
      // Expected trees this cell.
      const p = density * smoothstep(0.1, 0.7, veg) * 3.2;
      let n = Math.floor(p);
      if (hash2(i, j, 11) < p - n) n++;
      for (let t = 0; t < n; t++) {
        const tx = (i + hash2(i, j, 20 + t * 3)) * CELL;
        const tz = (j + hash2(i, j, 21 + t * 3)) * CELL;
        const ty = heightAt(tx, tz);
        if (ty < 3 || padWeight(tx, tz) > 0.02) continue;
        const o = count * 5;
        data[o] = tx;
        data[o + 1] = ty;
        data[o + 2] = tz;
        data[o + 3] = 0.7 + 0.7 * hash2(i, j, 22 + t * 3);
        data[o + 4] = hash2(i, j, 23 + t * 3);
        count++;
        if (count >= max) break outer;
      }
    }
  }

  const msg: TreesResponse = { type: 'trees', id: req.id, data, count };
  (self as unknown as Worker).postMessage(msg, [data.buffer]);
}

self.onmessage = (ev: MessageEvent<WorkerRequest>) => {
  const req = ev.data;
  if (req.type === 'chunk') buildChunk(req);
  else if (req.type === 'trees') buildTrees(req);
};
