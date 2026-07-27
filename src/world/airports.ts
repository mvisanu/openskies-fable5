// Airport visuals: asphalt runway with canvas-painted markings (numbers,
// centerline dashes, threshold stripes), taxiway stub + apron, hangar boxes,
// an animated windsock, and PAPI lights beside the primary threshold whose
// red/white ratio tracks the aircraft's glidepath.
import * as THREE from 'three';
import type { Airport, Vec3 } from '../types';

const PAPI_ANGLES = [2.5, 2.83, 3.17, 3.5]; // degrees, unit i white when above

function runwayTexture(numbers: [string, string]): THREE.CanvasTexture {
  const W = 4096; // along runway (1000 m -> 4.1 px/m)
  const H = 128; // across (30 m -> 4.27 px/m)
  const pxU = W / 1000;
  const pxV = H / 30;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const ctx = c.getContext('2d')!;
  // Asphalt with subtle banding.
  ctx.fillStyle = '#2c2c2e';
  ctx.fillRect(0, 0, W, H);
  for (let i = 0; i < 220; i++) {
    const g = 40 + ((i * 37) % 14);
    ctx.fillStyle = `rgb(${g},${g},${g + 1})`;
    ctx.globalAlpha = 0.12;
    ctx.fillRect((i * 211) % W, (i * 97) % H, 60, 3);
  }
  ctx.globalAlpha = 1;
  ctx.fillStyle = '#e8e8e6';
  // Edge lines.
  ctx.fillRect(0, 2, W, 3);
  ctx.fillRect(0, H - 5, W, 3);
  // Threshold piano stripes: 8 stripes, 30 m long, starting 6 m from each end.
  const stripeL = 30 * pxU;
  const stripeW = 1.8 * pxV;
  for (const end of [0, 1]) {
    const u0 = end === 0 ? 6 * pxU : W - 6 * pxU - stripeL;
    for (let s = 0; s < 8; s++) {
      const off = 3 + s * 3.4 + (s >= 4 ? 3.6 : 0); // gap straddles centerline
      ctx.fillRect(u0, off * pxV, stripeL, stripeW);
    }
  }
  // Runway numbers: 60 m from each end, rotated to face the landing aircraft.
  ctx.fillStyle = '#e8e8e6';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `bold ${Math.round(11 * pxV)}px Arial, sans-serif`;
  ctx.save();
  ctx.translate(75 * pxU, H / 2);
  ctx.rotate(Math.PI / 2);
  ctx.scale(1, 2.4); // stretch along runway like real markings
  ctx.fillText(numbers[0], 0, 0);
  ctx.restore();
  ctx.save();
  ctx.translate(W - 75 * pxU, H / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.scale(1, 2.4);
  ctx.fillText(numbers[1], 0, 0);
  ctx.restore();
  // Centerline dashes: 30 m dash / 20 m gap between the number blocks.
  const dashW = 0.9 * pxV;
  for (let u = 130; u < 1000 - 130 - 30; u += 50) {
    ctx.fillRect(u * pxU, (H - dashW) / 2, 30 * pxU, dashW);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

interface Windsock {
  group: THREE.Group;
  sock: THREE.Group;
}

interface AirportViz {
  windsock: Windsock;
  papi: { units: THREE.Mesh[]; pos: THREE.Vector3; dirX: number; dirZ: number };
}

export interface AirportVisuals {
  update(time: number, aircraftPos: Vec3): void;
  setWind(directionDeg: number, speedKts: number, turbulence: number): void;
}

export function createAirportVisuals(scene: THREE.Scene, airports: Airport[]): AirportVisuals {
  const group = new THREE.Group();
  group.name = 'airports';
  scene.add(group);

  const asphalt = new THREE.MeshLambertMaterial({ color: 0x333336 });
  const concrete = new THREE.MeshLambertMaterial({ color: 0x55555a });
  const hangarMats = [
    new THREE.MeshLambertMaterial({ color: 0x6b7280 }),
    new THREE.MeshLambertMaterial({ color: 0x7a4a3a }),
    new THREE.MeshLambertMaterial({ color: 0x5a6b5d }),
  ];
  const matRed = new THREE.MeshBasicMaterial({ color: 0xff2020 });
  const matWhite = new THREE.MeshBasicMaterial({ color: 0xfff2d0 });
  const sockMat = new THREE.MeshLambertMaterial({ color: 0xff6a00 });
  const poleMat = new THREE.MeshLambertMaterial({ color: 0xcccccc });

  const vizs: AirportViz[] = [];

  for (const apt of airports) {
    const rad = (apt.runwayHeadingDeg * Math.PI) / 180;
    const dirX = Math.sin(rad);
    const dirZ = -Math.cos(rad);
    const leftX = dirZ; // left of landing direction
    const leftZ = -dirX;
    const e = apt.elevationM;
    const yaw = Math.PI / 2 - rad;

    // Runway with markings.
    const rwGeo = new THREE.PlaneGeometry(apt.runwayLengthM, apt.runwayWidthM);
    rwGeo.rotateX(-Math.PI / 2);
    const rwMat = new THREE.MeshLambertMaterial({
      map: runwayTexture(apt.runwayNumbers),
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    const runway = new THREE.Mesh(rwGeo, rwMat);
    runway.position.set(apt.position.x, e + 0.08, apt.position.z);
    runway.rotation.y = yaw;
    runway.receiveShadow = true;
    group.add(runway);

    // Apron + taxiway stub on the right side of the runway, near midfield.
    const mk = (w: number, d: number, mat: THREE.Material, ox: number, oz: number, y: number): THREE.Mesh => {
      const g = new THREE.PlaneGeometry(w, d);
      g.rotateX(-Math.PI / 2);
      const mesh = new THREE.Mesh(g, mat);
      mesh.position.set(apt.position.x + ox, y, apt.position.z + oz);
      mesh.rotation.y = yaw;
      mesh.receiveShadow = true;
      group.add(mesh);
      return mesh;
    };
    const rX = -leftX; // right side
    const rZ = -leftZ;
    const apronOff = 70;
    mk(100, 80, concrete, rX * apronOff - dirX * 100, rZ * apronOff - dirZ * 100, e + 0.06);
    mk(12, 44, asphalt, rX * 35 - dirX * 100, rZ * 35 - dirZ * 100, e + 0.05);

    // Hangars along the apron's far edge.
    for (let hIdx = 0; hIdx < 3; hIdx++) {
      const hg = new THREE.Mesh(new THREE.BoxGeometry(16, 6, 13), hangarMats[hIdx]);
      const along = -140 + hIdx * 26;
      hg.position.set(
        apt.position.x + rX * 102 + dirX * along,
        e + 3,
        apt.position.z + rZ * 102 + dirZ * along,
      );
      hg.rotation.y = yaw;
      hg.castShadow = true;
      hg.receiveShadow = true;
      group.add(hg);
    }

    // Windsock beside the apron.
    const wsGroup = new THREE.Group();
    wsGroup.position.set(
      apt.position.x + rX * 55 - dirX * 160,
      e,
      apt.position.z + rZ * 55 - dirZ * 160,
    );
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.1, 6, 6), poleMat);
    pole.position.y = 3;
    pole.castShadow = true;
    wsGroup.add(pole);
    const sock = new THREE.Group();
    sock.position.y = 5.8;
    const cone = new THREE.ConeGeometry(0.38, 2.4, 8, 1, true);
    cone.rotateZ(-Math.PI / 2); // apex now +X
    cone.translate(1.2, 0, 0); // mouth at pivot, tapering downwind
    const sockMesh = new THREE.Mesh(cone, sockMat);
    sockMesh.material.side = THREE.DoubleSide;
    sock.add(sockMesh);
    wsGroup.add(sock);
    group.add(wsGroup);

    // PAPI: 4 units left of the runway, 300 m upwind of the primary threshold.
    const th = apt.thresholds[0];
    const units: THREE.Mesh[] = [];
    const papiPos = new THREE.Vector3(
      th.x + dirX * 300 + leftX * 42,
      e + 0.4,
      th.z + dirZ * 300 + leftZ * 42,
    );
    for (let u = 0; u < 4; u++) {
      const box = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.6, 0.6), matWhite);
      box.position.set(
        papiPos.x + leftX * (u * 9),
        papiPos.y,
        papiPos.z + leftZ * (u * 9),
      );
      box.rotation.y = yaw;
      group.add(box);
      units.push(box);
    }

    vizs.push({
      windsock: { group: wsGroup, sock },
      papi: { units, pos: papiPos, dirX, dirZ },
    });
  }

  let windTo = Math.PI; // yaw of the direction the sock points
  let windSpd = 6;
  let turb = 0.15;

  return {
    setWind(directionDeg, speedKts, turbulence) {
      windTo = ((270 - directionDeg) * Math.PI) / 180; // sock's +X yaw, points downwind
      windSpd = speedKts;
      turb = turbulence;
    },
    update(time, aircraftPos) {
      // Windsock: droop by wind speed, flutter by time + turbulence.
      const fill = Math.min(1, windSpd / 14);
      const droop = (Math.PI / 180) * (80 - 75 * fill);
      const flutter =
        Math.sin(time * 9.2) * 0.05 * (0.3 + turb + fill * 0.3) +
        Math.sin(time * 23.7) * 0.02 * turb;
      for (const v of vizs) {
        v.windsock.sock.rotation.y = windTo + Math.sin(time * 6.1) * 0.04 * (0.2 + turb);
        v.windsock.sock.rotation.z = -(droop + flutter);
      }
      // PAPI: red/white per unit vs the 3° glidepath.
      for (const v of vizs) {
        const dx = aircraftPos.x - v.papi.pos.x;
        const dz = aircraftPos.z - v.papi.pos.z;
        // Only meaningful when approaching from the primary side; harmless otherwise.
        const horiz = Math.sqrt(dx * dx + dz * dz);
        const angle = (Math.atan2(aircraftPos.y - v.papi.pos.y, Math.max(horiz, 1)) * 180) / Math.PI;
        for (let u = 0; u < 4; u++) {
          const mat = angle > PAPI_ANGLES[u] ? matWhite : matRed;
          if (v.papi.units[u].material !== mat) v.papi.units[u].material = mat;
        }
      }
    },
  };
}
