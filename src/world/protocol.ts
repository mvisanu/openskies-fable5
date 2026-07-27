// Message contracts between the main thread and world/terrain.worker.ts.
// Types only — safe to import from either side.

export interface ChunkRequest {
  type: 'chunk';
  id: number;
  x0: number; // world-space min corner
  z0: number;
  size: number; // meters
  res: number; // quads per side
  skirt: number; // skirt drop depth, meters
}

export interface TreesRequest {
  type: 'trees';
  id: number;
  cx: number;
  cz: number;
  radius: number; // meters
  density: number; // 0..1 (settings.treeDensity)
  max: number; // instance cap
}

export type WorkerRequest = ChunkRequest | TreesRequest;

export interface ChunkResponse {
  type: 'chunk';
  id: number;
  x0: number;
  z0: number;
  size: number;
  res: number;
  /** Positions are chunk-local (relative to x0, 0, z0). */
  positions: Float32Array;
  normals: Float32Array;
  colors: Float32Array;
}

export interface TreesResponse {
  type: 'trees';
  id: number;
  /** Packed records: x, y, z, scale, tint — world space. */
  data: Float32Array;
  count: number;
}

export type WorkerResponse = ChunkResponse | TreesResponse;
