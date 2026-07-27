// Cameras — chase / cockpit / orbit / tower. [Agent A]
// main.ts applies the interpolated aircraft transform to aircraftGroup before
// calling update(); we only read it. No per-frame allocations.
import * as THREE from 'three';
import type { SimState } from '../state';
import type { Airport, CameraMode } from '../types';
import { getAirports } from '../world/heightfield';

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

// scratch
const vDesired = new THREE.Vector3();
const vTarget = new THREE.Vector3();
const vFwdFlat = new THREE.Vector3();
const vEye = new THREE.Vector3();
const vTmp = new THREE.Vector3();
const qLook = new THREE.Quaternion();
const qTmp = new THREE.Quaternion();
const AXIS_X = new THREE.Vector3(1, 0, 0);
const AXIS_Y = new THREE.Vector3(0, 1, 0);

export function createCameras(
  dom: HTMLElement,
  aircraftGroup: THREE.Group,
  eyepoint: THREE.Vector3,
  look: { yaw: number; pitch: number },
): {
  camera: THREE.PerspectiveCamera;
  update(sim: SimState, dt: number): void;
} {
  const aspect =
    dom.clientWidth > 0 && dom.clientHeight > 0
      ? dom.clientWidth / dom.clientHeight
      : window.innerWidth / window.innerHeight;
  const camera = new THREE.PerspectiveCamera(70, aspect, 0.1, 80000);
  camera.position.set(0, 5, 15);

  window.addEventListener('resize', () => {
    const a =
      dom.clientWidth > 0 && dom.clientHeight > 0
        ? dom.clientWidth / dom.clientHeight
        : window.innerWidth / window.innerHeight;
    camera.aspect = a;
    camera.updateProjectionMatrix();
  });

  // reduced motion: halve buffet amplitude
  let reducedMotion = false;
  try {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    reducedMotion = mq.matches;
    mq.addEventListener?.('change', (e) => {
      reducedMotion = e.matches;
    });
  } catch {
    /* older browsers: full amplitude */
  }

  // --- chase state ---
  const chasePos = new THREE.Vector3(0, 6, 20);
  let lastMode: CameraMode | null = null;

  // --- orbit state (own drag + wheel; input.look is for free-look/cockpit) ---
  let orbYaw = 0.6;
  let orbPitch = 0.25;
  let orbDist = 18;
  let orbDragging = false;
  window.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || lastMode !== 'orbit') return;
    const t = e.target;
    if (t instanceof HTMLElement && t.tagName !== 'CANVAS' && t !== document.body) return;
    orbDragging = true;
  });
  window.addEventListener('mousemove', (e) => {
    if (!orbDragging) return;
    orbYaw -= e.movementX * 0.005;
    orbPitch = clamp(orbPitch + e.movementY * 0.005, -1.35, 1.45);
  });
  window.addEventListener('mouseup', () => {
    orbDragging = false;
  });
  window.addEventListener(
    'wheel',
    (e) => {
      if (lastMode !== 'orbit') return;
      orbDist = clamp(orbDist * Math.pow(1.0015, e.deltaY), 6, 150);
    },
    { passive: true },
  );

  // --- tower state ---
  let towerAirports: Airport[] | null = null;
  let towerFov = 55;

  function applyBuffet(sim: SimState, amp: number): void {
    if (!sim.aircraft.stalled) return;
    const s = amp * (reducedMotion ? 0.5 : 1);
    camera.position.x += (Math.random() - 0.5) * s;
    camera.position.y += (Math.random() - 0.5) * s;
    camera.position.z += (Math.random() - 0.5) * s;
  }

  function setFov(f: number): void {
    if (Math.abs(camera.fov - f) > 0.01) {
      camera.fov = f;
      camera.updateProjectionMatrix();
    }
  }

  function update(sim: SimState, dt: number): void {
    const mode = sim.cameraMode;
    const pos = aircraftGroup.position;
    const q = aircraftGroup.quaternion;
    const modeChanged = mode !== lastMode;
    lastMode = mode;

    // Hide the exterior model from the pilot's eyepoint — the cowling and prop
    // disc sit in front of it; the panel + HUD are the cockpit reference.
    aircraftGroup.visible = mode !== 'cockpit';

    switch (mode) {
      case 'chase': {
        setFov(70);
        vFwdFlat.set(0, 0, -1).applyQuaternion(q);
        vFwdFlat.y = 0;
        if (vFwdFlat.lengthSq() < 1e-6) vFwdFlat.set(0, 0, -1);
        vFwdFlat.normalize();
        vDesired.copy(pos).addScaledVector(vFwdFlat, -13);
        vDesired.y += 4.5;
        if (modeChanged) chasePos.copy(vDesired);
        else chasePos.lerp(vDesired, 1 - Math.exp(-dt * 3.5));
        camera.position.copy(chasePos);
        applyBuffet(sim, 0.14);
        // slight velocity lead on the look target
        const v = sim.aircraft.velocity;
        vTarget.copy(pos);
        vTarget.x += v.x * 0.22;
        vTarget.y += v.y * 0.22 + 1.2;
        vTarget.z += v.z * 0.22;
        camera.lookAt(vTarget);
        break;
      }
      case 'cockpit': {
        setFov(65);
        vEye.copy(eyepoint).applyQuaternion(q).add(pos);
        camera.position.copy(vEye);
        applyBuffet(sim, 0.035);
        // orientation: aircraft attitude + free-look (yaw right = -Y rotation)
        qLook.setFromAxisAngle(AXIS_Y, -look.yaw);
        qTmp.setFromAxisAngle(AXIS_X, look.pitch);
        qLook.multiply(qTmp);
        camera.quaternion.copy(q).multiply(qLook);
        break;
      }
      case 'orbit': {
        setFov(60);
        const cp = Math.cos(orbPitch);
        vTmp.set(
          Math.sin(orbYaw) * cp,
          Math.sin(orbPitch),
          Math.cos(orbYaw) * cp,
        );
        camera.position.copy(pos).addScaledVector(vTmp, orbDist);
        camera.lookAt(pos);
        break;
      }
      case 'tower': {
        if (!towerAirports) towerAirports = getAirports();
        // nearest airport
        let best: Airport = towerAirports[0];
        let bestD = Infinity;
        for (let i = 0; i < towerAirports.length; i++) {
          const ap = towerAirports[i];
          const dx = pos.x - ap.position.x;
          const dz = pos.z - ap.position.z;
          const d = dx * dx + dz * dz;
          if (d < bestD) {
            bestD = d;
            best = ap;
          }
        }
        const h = (best.runwayHeadingDeg * Math.PI) / 180;
        // 200 m to the right of the runway center, 30 m up
        camera.position.set(
          best.position.x + Math.cos(h) * 200,
          best.elevationM + 30,
          best.position.z + Math.sin(h) * 200,
        );
        camera.lookAt(pos);
        // zoom feel: FOV narrows with distance
        const dist = camera.position.distanceTo(pos);
        const wanted = clamp(2 * Math.atan(28 / Math.max(dist, 30)) * (180 / Math.PI), 4, 60);
        towerFov += (wanted - towerFov) * (modeChanged ? 1 : 1 - Math.exp(-dt * 4));
        setFov(towerFov);
        break;
      }
    }
  }

  return { camera, update };
}
