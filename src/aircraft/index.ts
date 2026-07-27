// Aircraft module — C172-class parameters + low-poly 3D model. [Agent A]
// Body frame convention (matches world): forward = -Z, up = +Y, right = +X.
// CG at group origin. Gear contact points are body-space offsets from CG.
import * as THREE from 'three';
import type { AircraftState } from '../types';
import { sim } from '../state';

/** All physical + aerodynamic parameters for the default aircraft.
 *  Aerodynamic coefficients are per-radian, standard nondimensional form. */
export const C172 = {
  massKg: 1043,
  wingAreaM2: 16.2,
  wingSpanM: 11,
  chordM: 1.47,
  aspectRatio: 7.47, // b^2 / S
  oswaldE: 0.75,
  /** Inertia about pilot axes (kg m^2): pitch (body +X), yaw (body Y), roll (body Z). */
  inertia: { pitch: 1825, yaw: 2667, roll: 1285 },
  aero: {
    CL0: 0.3,
    CLalpha: 5.0, // per rad, linear region
    CLmax: 1.65, // clean -> Vs ~48.6 KIAS at 1043 kg
    stallAlphaCapRad: 0.27, // ~15.5 deg clean; flaps pull it down slightly
    flapDCL0: 0.25, // per detent (flapsTransit unit)
    flapDCLmax: 0.265, // per detent -> Vs0 ~41 KIAS at full flap
    CD0: 0.028,
    gearCD: 0.012, // added when gear down
    flapCD: 0.008, // per detent
    CyBeta: -0.3,
    // Pitch: Cm0 slight nose-up trim bias so hands-off cruise exists (~108 KIAS)
    Cm0: 0.018,
    CmAlpha: -2.5, // static pitch stability
    CmQ: -90, // pitch damping; caps full-elevator pitch rate near 20 deg/s
    CmDe: 0.75, // elevator authority, +input (pull) = nose-up; full-aft trims just past stall
    CmFlap: -0.02, // per detent, mild nose-down with flap
    // Roll
    ClDa: 0.045, // aileron, +input = roll right
    ClP: -1.1, // roll damping; caps full-aileron roll rate near 22 deg/s
    ClBeta: -0.08, // dihedral effect
    // Yaw
    CnBeta: 0.09, // weathervane stiffness
    CnDr: 0.035, // rudder, +input = nose right
    CnR: -0.12, // yaw damping
    CnDa: -0.012, // adverse yaw
  },
  engine: {
    powerW: 134226, // ~180 HP
    propEff: 0.78,
    staticThrustN: 2250, // static thrust cap at full power
    thrustFalloff: 0.25, // static cap falls linearly to (1-falloff) by falloffV
    thrustFalloffV: 60, // m/s
    spoolTauS: 2.0,
    idleRpm: 600,
    maxRpm: 2700,
  },
  gear: {
    /** Contact points, body space (m). Nose first, then left/right mains. */
    points: [
      { x: 0, y: -1.15, z: -1.45 },
      { x: -1.15, y: -1.15, z: 0.35 },
      { x: 1.15, y: -1.15, z: 0.35 },
    ],
    kNose: 30000, // N/m
    cNose: 3500, // N s/m
    kMain: 42000,
    cMain: 5500,
    rollMu: 0.02,
    sideMu: 0.9,
    brakeMu: 0.5,
    steerMaxRad: 0.55, // nosewheel steering deflection at full rudder, low speed
    /** CG height above ground at rest (gear leg minus static compression). */
    restHeightM: 1.07,
  },
} as const;

// ---------------------------------------------------------------------------
// Low-poly 3D model
// ---------------------------------------------------------------------------

const WHITE = 0xf2f4f5;
const RED = 0xc4302b;
const DARK = 0x22262a;
const TIRE = 0x1a1c1e;

function box(
  w: number,
  h: number,
  d: number,
  mat: THREE.Material,
  x: number,
  y: number,
  z: number,
): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
  m.position.set(x, y, z);
  return m;
}

export function createAircraftModel(): {
  group: THREE.Group;
  eyepoint: THREE.Vector3;
  update(state: AircraftState, dt: number): void;
} {
  const group = new THREE.Group();
  group.name = 'aircraft';

  const white = new THREE.MeshStandardMaterial({ color: WHITE, flatShading: true, roughness: 0.6, metalness: 0.1 });
  const red = new THREE.MeshStandardMaterial({ color: RED, flatShading: true, roughness: 0.55, metalness: 0.1 });
  const dark = new THREE.MeshStandardMaterial({ color: DARK, flatShading: true, roughness: 0.8 });
  const glass = new THREE.MeshStandardMaterial({ color: 0x30414f, flatShading: true, roughness: 0.2, metalness: 0.4 });
  const tire = new THREE.MeshStandardMaterial({ color: TIRE, flatShading: true, roughness: 0.95 });

  // --- Fuselage ---
  group.add(box(1.1, 0.95, 1.35, white, 0, -0.35, -2.85)); // engine cowl
  group.add(box(1.06, 0.3, 1.36, red, 0, -0.85, -2.85)); // cowl lower accent
  group.add(box(1.15, 1.15, 2.2, white, 0, -0.15, -0.9)); // cabin
  // windshield (slanted)
  const shield = box(1.05, 0.85, 0.08, glass, 0, 0.05, -2.0);
  shield.rotation.x = -0.55;
  group.add(shield);
  // side windows
  group.add(box(1.17, 0.42, 1.3, glass, 0, 0.12, -0.75));
  // tail cone (tapered, 6-sided)
  const cone = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.52, 3.3, 6), white);
  cone.rotation.x = Math.PI / 2;
  cone.position.set(0, -0.22, 2.15);
  group.add(cone);
  // fuselage red stripe
  group.add(box(1.17, 0.16, 2.0, red, 0, -0.55, -0.9));

  // --- Wing (high) ---
  group.add(box(11, 0.13, 1.5, white, 0, 0.42, -0.3));
  group.add(box(0.75, 0.14, 1.5, red, -5.15, 0.42, -0.3)); // left tip accent
  group.add(box(0.75, 0.14, 1.5, red, 5.15, 0.42, -0.3)); // right tip accent

  // ailerons (pivot at leading edge of surface)
  const mkSurface = (
    w: number,
    d: number,
    mat: THREE.Material,
    px: number,
    py: number,
    pz: number,
  ): THREE.Group => {
    const pivot = new THREE.Group();
    pivot.position.set(px, py, pz);
    const mesh = box(w, 0.07, d, mat, 0, 0, d / 2);
    pivot.add(mesh);
    group.add(pivot);
    return pivot;
  };
  const ailL = mkSurface(2.2, 0.42, white, -3.9, 0.42, 0.45);
  const ailR = mkSurface(2.2, 0.42, white, 3.9, 0.42, 0.45);
  const flapL = mkSurface(2.5, 0.42, red, -1.55, 0.4, 0.45);
  const flapR = mkSurface(2.5, 0.42, red, 1.55, 0.4, 0.45);

  // wing struts
  for (const s of [-1, 1]) {
    const strut = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.035, 1.65, 5), white);
    strut.position.set(s * 1.35, -0.2, -0.5);
    strut.rotation.z = s * 0.9;
    group.add(strut);
  }

  // --- Empennage ---
  group.add(box(3.4, 0.09, 0.9, white, 0, 0.05, 3.25)); // horizontal stab
  const elevator = mkSurface(3.4, 0.34, white, 0, 0.05, 3.72);
  group.add(box(0.09, 1.35, 0.95, white, 0, 0.75, 3.3)); // vertical fin
  group.add(box(0.1, 0.5, 0.96, red, 0, 1.15, 3.3)); // fin tip accent
  const rudder = new THREE.Group();
  rudder.position.set(0, 0.75, 3.78);
  rudder.add(box(0.07, 1.25, 0.4, red, 0, 0, 0.2));
  group.add(rudder);

  // --- Propeller ---
  const propGroup = new THREE.Group();
  propGroup.position.set(0, -0.3, -3.6);
  const spinner = new THREE.Mesh(new THREE.ConeGeometry(0.16, 0.42, 8), dark);
  spinner.rotation.x = -Math.PI / 2;
  spinner.position.z = -0.15;
  propGroup.add(spinner);
  const blades = new THREE.Group();
  blades.add(box(0.15, 1.85, 0.05, dark, 0, 0, 0));
  propGroup.add(blades);
  const disc = new THREE.Mesh(
    new THREE.CircleGeometry(0.95, 20),
    new THREE.MeshBasicMaterial({
      color: 0x2a2d30,
      transparent: true,
      opacity: 0,
      side: THREE.DoubleSide,
      depthWrite: false,
    }),
  );
  propGroup.add(disc);
  group.add(propGroup);

  // --- Landing gear (retractable in-sim) ---
  const mkWheel = (r: number): THREE.Mesh => {
    const w = new THREE.Mesh(new THREE.CylinderGeometry(r, r, 0.14, 10), tire);
    w.rotation.z = Math.PI / 2;
    return w;
  };
  const noseGear = new THREE.Group();
  noseGear.position.set(0, -0.5, -1.45);
  const noseStrut = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.04, 0.55, 5), dark);
  noseStrut.position.y = -0.25;
  noseGear.add(noseStrut);
  const noseWheel = mkWheel(0.2);
  noseWheel.position.y = -0.48;
  noseGear.add(noseWheel);
  group.add(noseGear);

  const mainGears: THREE.Group[] = [];
  for (const s of [-1, 1]) {
    const g = new THREE.Group();
    g.position.set(s * 0.55, -0.6, 0.35);
    const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.04, 0.75, 5), white);
    leg.position.set(s * 0.3, -0.18, 0);
    leg.rotation.z = s * 1.05;
    g.add(leg);
    const wheel = mkWheel(0.24);
    wheel.position.set(s * 0.6, -0.36, 0);
    g.add(wheel);
    group.add(g);
    mainGears.push(g);
  }

  // --- Nav lights + beacon ---
  const navL = box(0.09, 0.09, 0.09, new THREE.MeshBasicMaterial({ color: 0xff2020 }), -5.52, 0.42, -0.3);
  const navR = box(0.09, 0.09, 0.09, new THREE.MeshBasicMaterial({ color: 0x20ff40 }), 5.52, 0.42, -0.3);
  const navT = box(0.08, 0.08, 0.08, new THREE.MeshBasicMaterial({ color: 0xffffff }), 0, 0.75, 3.98);
  const beacon = box(0.1, 0.1, 0.1, new THREE.MeshBasicMaterial({ color: 0xff3030 }), 0, 1.44, 3.3);
  group.add(navL, navR, navT, beacon);

  // --- Animation state (closure) ---
  let propSpin = 0;
  let gearAnim = 0; // 0 = down, 1 = retracted
  let beaconT = 0;
  const discMat = disc.material as THREE.MeshBasicMaterial;

  function update(state: AircraftState, dt: number): void {
    const inputs = sim.inputs;
    // control surfaces (visual deflection; +rot.x moves trailing edge down)
    elevator.rotation.x = -0.45 * inputs.elevator;
    ailR.rotation.x = -0.35 * inputs.aileron;
    ailL.rotation.x = 0.35 * inputs.aileron;
    rudder.rotation.y = 0.5 * inputs.rudder;
    const flapRot = 0.2 * state.flapsTransit; // up to ~35 deg at detent 3
    flapL.rotation.x = flapRot;
    flapR.rotation.x = flapRot;

    // propeller: spinning blades at low rpm, blur disc at speed
    propSpin += (state.rpm / 60) * Math.PI * 2 * dt;
    blades.rotation.z = propSpin;
    blades.visible = state.rpm < 1400;
    discMat.opacity = Math.min(0.35, Math.max(0, (state.rpm - 500) / 1800) * 0.45);

    // gear retract/extend animation
    const target = state.gearDown ? 0 : 1;
    if (gearAnim !== target) {
      gearAnim += Math.sign(target - gearAnim) * 0.7 * dt;
      gearAnim = Math.min(1, Math.max(0, gearAnim));
    }
    noseGear.rotation.x = gearAnim * 1.6; // folds aft
    mainGears[0].rotation.z = -gearAnim * 1.5; // fold inward
    mainGears[1].rotation.z = gearAnim * 1.5;
    noseGear.visible = gearAnim < 0.98;
    mainGears[0].visible = gearAnim < 0.98;
    mainGears[1].visible = gearAnim < 0.98;

    // beacon blink
    beaconT += dt;
    beacon.visible = beaconT % 1.2 < 0.12;
  }

  /** Pilot head, body space — just ahead of the windshield so the cockpit cam
   *  never sees the (nonexistent) interior. */
  const eyepoint = new THREE.Vector3(0, 0.55, -2.1);

  return { group, eyepoint, update };
}
