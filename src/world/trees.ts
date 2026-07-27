// Low-poly instanced trees (cone foliage + cylinder trunk, 2 draw calls).
// Placement is computed in the terrain worker (deterministic per-cell hash on
// forest terrain within ~5 km of the aircraft); this module only fills the
// InstancedMesh buffers when a new placement arrives. Capped at 20k instances.
import * as THREE from 'three';
import type { TreesRequest, TreesResponse } from './protocol';

export const TREE_CAP = 20000;
const REGION_RADIUS = 5000;
const REBUILD_DIST = 512;

const UP = new THREE.Vector3(0, 1, 0);

export interface Trees {
  /** Returns a worker request when the region needs rebuilding, else null. */
  maybeRequest(x: number, z: number): TreesRequest | null;
  receive(msg: TreesResponse): void;
  setDensity(d: number): void;
}

export function createTrees(scene: THREE.Scene): Trees {
  const trunkGeo = new THREE.CylinderGeometry(0.22, 0.34, 2.4, 5);
  trunkGeo.translate(0, 1.2, 0);
  const foliageGeo = new THREE.ConeGeometry(1.9, 5.4, 6);
  foliageGeo.translate(0, 4.6, 0);

  const trunkMat = new THREE.MeshLambertMaterial({ color: new THREE.Color(0.16, 0.1, 0.05) });
  const foliageMat = new THREE.MeshLambertMaterial({ color: 0xffffff });

  const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, TREE_CAP);
  const foliage = new THREE.InstancedMesh(foliageGeo, foliageMat, TREE_CAP);
  trunks.frustumCulled = false;
  foliage.frustumCulled = false;
  trunks.count = 0;
  foliage.count = 0;
  trunks.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  foliage.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  scene.add(trunks);
  scene.add(foliage);

  // Scratch objects — reused, never allocated per placement.
  const m = new THREE.Matrix4();
  const p = new THREE.Vector3();
  const q = new THREE.Quaternion();
  const s = new THREE.Vector3();
  const color = new THREE.Color();
  const dark = new THREE.Color(0.045, 0.13, 0.04);
  const light = new THREE.Color(0.12, 0.24, 0.06);

  let density = 0.6;
  let lastX = Infinity;
  let lastZ = Infinity;
  let nextId = 1;
  let inFlight = 0;
  let dirty = false;

  return {
    maybeRequest(x, z) {
      const dx = x - lastX;
      const dz = z - lastZ;
      if (!dirty && dx * dx + dz * dz < REBUILD_DIST * REBUILD_DIST) return null;
      if (inFlight > 0) return null; // one placement job at a time
      lastX = x;
      lastZ = z;
      dirty = false;
      inFlight++;
      return {
        type: 'trees',
        id: nextId++,
        cx: x,
        cz: z,
        radius: REGION_RADIUS,
        density,
        max: TREE_CAP,
      };
    },
    receive(msg) {
      inFlight--;
      const n = msg.count;
      const d = msg.data;
      for (let i = 0; i < n; i++) {
        const o = i * 5;
        const tint = d[o + 4];
        p.set(d[o], d[o + 1], d[o + 2]);
        q.setFromAxisAngle(UP, tint * Math.PI * 2);
        const sc = d[o + 3];
        s.set(sc, sc * (0.85 + tint * 0.3), sc);
        m.compose(p, q, s);
        trunks.setMatrixAt(i, m);
        foliage.setMatrixAt(i, m);
        color.copy(dark).lerp(light, tint);
        foliage.setColorAt(i, color);
      }
      trunks.count = n;
      foliage.count = n;
      trunks.instanceMatrix.needsUpdate = true;
      foliage.instanceMatrix.needsUpdate = true;
      if (foliage.instanceColor) foliage.instanceColor.needsUpdate = true;
    },
    setDensity(dNew) {
      if (dNew !== density) {
        density = dNew;
        dirty = true; // force rebuild on next maybeRequest
      }
    },
  };
}
