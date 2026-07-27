// Chunked terrain streaming: a quadtree of square tiles selected around the
// aircraft each time it crosses a 256 m cell. Near tiles are 1024 m at 16 m/vertex;
// tile size doubles with distance (2048/4096/8192/16384 m at 32 quads/side).
// All vertex data is built in the terrain worker and transferred here; this
// module only uploads BufferAttributes. Meshes/geometries are pooled per
// resolution, and retiring tiles stay visible until their replacements have
// arrived, so streaming never leaves holes or hitches.
import * as THREE from 'three';
import type { ChunkRequest, ChunkResponse } from './protocol';

const LEAF = 1024;
const MAX_TILE = 16384;
const SPLIT = 1.15;
const RESELECT_DIST = 256;

const resFor = (size: number): number => (size <= LEAF ? 64 : 32);
const skirtFor = (size: number): number => Math.min(250, Math.max(15, size * 0.03));

interface PooledTile {
  mesh: THREE.Mesh;
  geom: THREE.BufferGeometry;
  res: number;
  hasAttrs: boolean;
}

interface Tile {
  key: string;
  x0: number;
  z0: number;
  size: number;
  state: 'pending' | 'live' | 'zombie';
  pooled: PooledTile | null;
  reqId: number;
}

// Shared index template per resolution (grid + double-sided skirt quads).
const indexCache = new Map<number, THREE.BufferAttribute>();

function indexFor(res: number): THREE.BufferAttribute {
  let attr = indexCache.get(res);
  if (attr) return attr;
  const side = res + 1;
  const gridCount = side * side;
  const idx = new Uint16Array(res * res * 6 + res * 4 * 12);
  let o = 0;
  for (let j = 0; j < res; j++) {
    for (let i = 0; i < res; i++) {
      const a = j * side + i;
      const b = (j + 1) * side + i;
      const c = (j + 1) * side + i + 1;
      const d = j * side + i + 1;
      idx[o++] = a;
      idx[o++] = b;
      idx[o++] = d;
      idx[o++] = b;
      idx[o++] = c;
      idx[o++] = d;
    }
  }
  const edgeIndex = (k: number, e: number): number =>
    e === 0 ? k : e === 1 ? res * side + k : e === 2 ? k * side : k * side + res;
  for (let e = 0; e < 4; e++) {
    for (let k = 0; k < res; k++) {
      const g0 = edgeIndex(k, e);
      const g1 = edgeIndex(k + 1, e);
      const s0 = gridCount + e * side + k;
      const s1 = s0 + 1;
      // Both windings — orientation differs per edge, cheap to cover both.
      idx[o++] = g0;
      idx[o++] = g1;
      idx[o++] = s0;
      idx[o++] = g1;
      idx[o++] = s1;
      idx[o++] = s0;
      idx[o++] = g0;
      idx[o++] = s0;
      idx[o++] = g1;
      idx[o++] = g1;
      idx[o++] = s0;
      idx[o++] = s1;
    }
  }
  attr = new THREE.BufferAttribute(idx, 1);
  indexCache.set(res, attr);
  return attr;
}

function rectDist(px: number, pz: number, x0: number, z0: number, size: number): number {
  const dx = Math.max(x0 - px, 0, px - (x0 + size));
  const dz = Math.max(z0 - pz, 0, pz - (z0 + size));
  return Math.hypot(dx, dz);
}

export class ChunkManager {
  readonly group = new THREE.Group();
  private material: THREE.MeshLambertMaterial;
  private tiles = new Map<string, Tile>();
  private byReqId = new Map<number, Tile>();
  private pools = new Map<number, PooledTile[]>();
  private pending = 0;
  private nextId = 1;
  private lastX = Infinity;
  private lastZ = Infinity;
  private drawDist = 30000;
  private send: (req: ChunkRequest) => void;

  constructor(send: (req: ChunkRequest) => void) {
    this.send = send;
    this.group.name = 'terrain';
    this.material = new THREE.MeshLambertMaterial({ vertexColors: true });
  }

  setDrawDistance(m: number): void {
    if (m === this.drawDist) return;
    this.drawDist = m;
    this.lastX = Infinity; // force reselect on next update
  }

  setShadows(on: boolean): void {
    // Only receive: terrain self-shadowing at this scale shimmers badly.
    for (const t of this.tiles.values()) {
      if (t.pooled) t.pooled.mesh.receiveShadow = on;
    }
    this.receiveShadow = on;
  }
  private receiveShadow = true;

  update(px: number, pz: number): void {
    const dx = px - this.lastX;
    const dz = pz - this.lastZ;
    if (dx * dx + dz * dz < RESELECT_DIST * RESELECT_DIST) return;
    this.lastX = px;
    this.lastZ = pz;
    this.reselect(px, pz);
  }

  private reselect(px: number, pz: number): void {
    const desired = new Map<string, { x0: number; z0: number; size: number }>();
    const n0x = Math.floor((px - this.drawDist) / MAX_TILE);
    const n1x = Math.floor((px + this.drawDist) / MAX_TILE);
    const n0z = Math.floor((pz - this.drawDist) / MAX_TILE);
    const n1z = Math.floor((pz + this.drawDist) / MAX_TILE);
    const recurse = (x0: number, z0: number, size: number): void => {
      const d = rectDist(px, pz, x0, z0, size);
      if (d > this.drawDist) return;
      if (size > LEAF && d < size * SPLIT) {
        const h = size / 2;
        recurse(x0, z0, h);
        recurse(x0 + h, z0, h);
        recurse(x0, z0 + h, h);
        recurse(x0 + h, z0 + h, h);
      } else {
        desired.set(`${size}_${x0}_${z0}`, { x0, z0, size });
      }
    };
    for (let jz = n0z; jz <= n1z; jz++)
      for (let jx = n0x; jx <= n1x; jx++) recurse(jx * MAX_TILE, jz * MAX_TILE, MAX_TILE);

    // Request tiles we don't have.
    for (const [key, d] of desired) {
      const existing = this.tiles.get(key);
      if (existing) {
        if (existing.state === 'zombie') existing.state = 'live';
        continue;
      }
      const size = d.size;
      const tile: Tile = {
        key,
        x0: d.x0,
        z0: d.z0,
        size,
        state: 'pending',
        pooled: null,
        reqId: this.nextId++,
      };
      this.tiles.set(key, tile);
      this.byReqId.set(tile.reqId, tile);
      this.pending++;
      this.send({
        type: 'chunk',
        id: tile.reqId,
        x0: d.x0,
        z0: d.z0,
        size,
        res: resFor(size),
        skirt: skirtFor(size),
      });
    }

    // Retire tiles that fell out of the selection. Live ones become zombies
    // (still drawn) until every pending replacement has arrived.
    for (const tile of this.tiles.values()) {
      if (desired.has(tile.key)) continue;
      if (tile.state === 'pending') {
        this.byReqId.delete(tile.reqId);
        this.tiles.delete(tile.key);
        this.pending--;
      } else if (tile.state === 'live') {
        tile.state = 'zombie';
      }
    }
    if (this.pending === 0) this.flushZombies();
  }

  /** Handle a chunk geometry message from the worker. */
  receive(msg: ChunkResponse): void {
    const tile = this.byReqId.get(msg.id);
    if (!tile) return; // cancelled while in flight — drop the buffers
    this.byReqId.delete(msg.id);
    this.pending--;

    const res = msg.res;
    const pool = this.pools.get(res) ?? [];
    this.pools.set(res, pool);
    let pooled = pool.pop();
    if (!pooled) {
      const geom = new THREE.BufferGeometry();
      geom.setIndex(indexFor(res));
      const mesh = new THREE.Mesh(geom, this.material);
      mesh.matrixAutoUpdate = false;
      pooled = { mesh, geom, res, hasAttrs: false };
    }
    const g = pooled.geom;
    if (!pooled.hasAttrs) {
      g.setAttribute('position', new THREE.BufferAttribute(msg.positions, 3));
      g.setAttribute('normal', new THREE.BufferAttribute(msg.normals, 3));
      g.setAttribute('color', new THREE.BufferAttribute(msg.colors, 3));
      pooled.hasAttrs = true;
    } else {
      const pa = g.getAttribute('position') as THREE.BufferAttribute;
      const na = g.getAttribute('normal') as THREE.BufferAttribute;
      const ca = g.getAttribute('color') as THREE.BufferAttribute;
      pa.array = msg.positions;
      na.array = msg.normals;
      ca.array = msg.colors;
      pa.needsUpdate = true;
      na.needsUpdate = true;
      ca.needsUpdate = true;
    }
    g.computeBoundingSphere();
    pooled.mesh.position.set(msg.x0, 0, msg.z0);
    pooled.mesh.updateMatrix();
    pooled.mesh.receiveShadow = this.receiveShadow;
    tile.pooled = pooled;
    tile.state = 'live';
    this.group.add(pooled.mesh);
    if (this.pending === 0) this.flushZombies();
  }

  private flushZombies(): void {
    for (const tile of this.tiles.values()) {
      if (tile.state !== 'zombie') continue;
      this.tiles.delete(tile.key);
      if (tile.pooled) {
        this.group.remove(tile.pooled.mesh);
        const pool = this.pools.get(tile.pooled.res)!;
        pool.push(tile.pooled);
      }
    }
  }
}
