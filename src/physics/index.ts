// Flight model, integrator, ground handling, spawn. [Agent A]
// Semi-implicit Euler at fixed dt = 1/120 s (main.ts owns the accumulator).
// Only this module mutates sim.aircraft. Zero allocations in stepPhysics.
//
// Frames: world is Three.js (+Y up, heading 0 = north = -Z, 90 = east = +X).
// Body frame: forward = -Z, up = +Y, right = +X.
// "Pilot" moment terms: pitch-up = +body X, yaw-right = -body Y, roll-right = -body Z.
import * as THREE from 'three';
import type { SimState } from '../state';
import type { HeightSampler, SpawnOptions, Airport } from '../types';
import { emit } from '../events';
import { C172 } from '../aircraft';
import { getAirports, heightAt, surfaceAt } from '../world/heightfield';

const G = 9.80665;
/** Dynamic pressure (Pa) above which elevator effectiveness tapers (~85 KIAS). */
const QBAR_ELEV_BLOWDOWN = 1200;
const RHO0 = 1.225;
const MS_PER_KT = 0.514444;
const FT_PER_M = 3.28084;
const FPM_PER_MS = 196.850394;
const RAD2DEG = 180 / Math.PI;
const DEG2RAD = Math.PI / 180;

// ---------------------------------------------------------------------------
// Module-level scratch (no per-step allocation)
// ---------------------------------------------------------------------------
const qA = new THREE.Quaternion();
const qInv = new THREE.Quaternion();
const qDot = new THREE.Quaternion();
const qW = new THREE.Quaternion();
const vFwd = new THREE.Vector3();
const vUp = new THREE.Vector3();
const vRight = new THREE.Vector3();
const vWind = new THREE.Vector3();
const vAir = new THREE.Vector3();
const vAirBody = new THREE.Vector3();
const vForce = new THREE.Vector3(); // total force, world (incl. gravity)
const vTorqueB = new THREE.Vector3(); // total torque, body
const vTorqueW = new THREE.Vector3(); // gear torque accumulator, world
const vOmegaW = new THREE.Vector3();
const vPoint = new THREE.Vector3(); // gear point offset, world
const vPointVel = new THREE.Vector3();
const vGearF = new THREE.Vector3();
const vTmp = new THREE.Vector3();

// Persistent physics-internal state (reset by applySpawn)
let effThrottle = 0; // engine spool state, 0..1
let wasContact = false; // any gear contact last step
// Pilot-model auto-trim: with the elevator released, trim slews toward zeroing
// the static pitch moment at the current condition (~a pilot working the trim
// wheel). Keeps stick-free flight holding its current path instead of diving
// for the fixed trim speed — the phugoid stays but starts from a small error.
let trimCm = 0;
let cachedAirports: Airport[] | null = null;

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

/** Low-frequency pseudo-random noise, -1..1, smooth in t. */
function noise1(t: number, seed: number): number {
  return (
    Math.sin(t * 1.31 + seed * 2.17) * 0.55 +
    Math.sin(t * 0.41 + seed * 4.71) * 0.33 +
    Math.sin(t * 2.17 + seed * 1.13) * 0.12
  );
}

function airports(): Airport[] {
  if (!cachedAirports) cachedAirports = getAirports();
  return cachedAirports;
}

/** Signed lateral offset from the nearest runway centerline, or 0 if far from any. */
function centerlineOffsetM(x: number, y: number, z: number): number {
  const list = airports();
  for (let i = 0; i < list.length; i++) {
    const ap = list[i];
    if (Math.abs(y - ap.elevationM) > 120) continue;
    const h = ap.runwayHeadingDeg * DEG2RAD;
    const dx = Math.sin(h);
    const dz = -Math.cos(h);
    const rx = x - ap.position.x;
    const rz = z - ap.position.z;
    const along = rx * dx + rz * dz;
    // perpendicular (right of runway direction)
    const lat = rx * -dz + rz * dx;
    if (Math.abs(along) < ap.runwayLengthM / 2 + 400 && Math.abs(lat) < 150) return lat;
  }
  return 0;
}

function doCrash(sim: SimState, reason: string, vsFpm: number): void {
  const a = sim.aircraft;
  if (a.crashed) return;
  a.crashed = true;
  a.velocity.x = 0;
  a.velocity.y = 0;
  a.velocity.z = 0;
  a.angularVelocity.x = 0;
  a.angularVelocity.y = 0;
  a.angularVelocity.z = 0;
  emit('crash', { reason, verticalSpeedFpm: Math.round(vsFpm) });
}

/** Effective CL-curve numbers for the current flap position (into scratch — the
 *  hot loop stays allocation-free). */
const liftScratch = { CL0e: 0, aStall: 0, CLmaxCapped: 0 };
function liftCurveInto(flapsTransit: number): void {
  const CL0e = C172.aero.CL0 + C172.aero.flapDCL0 * flapsTransit;
  const CLmaxE = C172.aero.CLmax + C172.aero.flapDCLmax * flapsTransit;
  const aStall = Math.min(
    (CLmaxE - CL0e) / C172.aero.CLalpha,
    C172.aero.stallAlphaCapRad - 0.008 * flapsTransit,
  );
  liftScratch.CL0e = CL0e;
  liftScratch.aStall = aStall;
  liftScratch.CLmaxCapped = CL0e + C172.aero.CLalpha * aStall;
}

// ---------------------------------------------------------------------------
// stepPhysics
// ---------------------------------------------------------------------------

export function stepPhysics(dt: number, sim: SimState, sampler: HeightSampler): void {
  const a = sim.aircraft;
  a.paused = sim.phase === 'paused';
  if (a.crashed) {
    // Frozen: keep engine winding down for audio, nothing else moves.
    a.rpm = Math.max(0, a.rpm - 600 * dt);
    a.stalled = false;
    a.stallWarning = false;
    return;
  }

  const inp = sim.inputs;
  const aero = C172.aero;
  const m = C172.massKg;

  // --- Systems ---
  a.throttle = clamp(inp.throttle, 0, 1);
  effThrottle += (a.throttle - effThrottle) * Math.min(1, dt / C172.engine.spoolTauS);
  if (a.flapsTransit < a.flaps) a.flapsTransit = Math.min(a.flaps, a.flapsTransit + 0.5 * dt);
  else if (a.flapsTransit > a.flaps) a.flapsTransit = Math.max(a.flaps, a.flapsTransit - 0.5 * dt);
  const ftr = a.flapsTransit;

  // --- Orientation basis ---
  qA.set(a.quaternion.x, a.quaternion.y, a.quaternion.z, a.quaternion.w);
  qInv.copy(qA).invert();
  vFwd.set(0, 0, -1).applyQuaternion(qA);
  vUp.set(0, 1, 0).applyQuaternion(qA);
  vRight.set(1, 0, 0).applyQuaternion(qA);

  // --- Atmosphere (ISA) ---
  const hM = clamp(a.position.y, 0, 15000);
  const sigma = Math.pow(1 - 2.2558e-5 * hM, 4.2559);
  const rho = RHO0 * sigma;

  // --- Wind + air-relative velocity ---
  const w = sim.settings.wind;
  const wSpd = w.speedKts * MS_PER_KT;
  const wTo = (w.directionDeg + 180) * DEG2RAD; // direction wind blows TOWARD
  vWind.set(Math.sin(wTo) * wSpd, 0, -Math.cos(wTo) * wSpd);
  vAir.set(a.velocity.x - vWind.x, a.velocity.y - vWind.y, a.velocity.z - vWind.z);
  vAirBody.copy(vAir).applyQuaternion(qInv);
  const V = vAir.length();
  const u = -vAirBody.z; // forward airspeed component
  let alpha = 0;
  let beta = 0;
  if (V > 1) {
    alpha = Math.atan2(-vAirBody.y, u);
    beta = Math.asin(clamp(vAirBody.x / V, -1, 1));
  }

  // --- Lift/drag coefficients ---
  liftCurveInto(ftr);
  const { CL0e, aStall } = liftScratch;
  const aStallNeg = (-1.1 - CL0e) / aero.CLalpha;
  let CL: number;
  let sep = 0; // post-stall separation measure, rad
  if (alpha > aStall) {
    sep = alpha - aStall;
    const peak = CL0e + aero.CLalpha * aStall;
    const f = 1 - 1.2 * Math.min(sep, 0.6);
    CL = Math.max(peak * f * f, 0.25 * peak);
  } else if (alpha < aStallNeg) {
    sep = aStallNeg - alpha;
    const peak = CL0e + aero.CLalpha * aStallNeg;
    const f = 1 - 1.2 * Math.min(sep, 0.6);
    CL = Math.min(peak * f * f, 0.25 * peak); // peak is negative
  } else {
    CL = CL0e + aero.CLalpha * alpha;
  }
  let CD =
    aero.CD0 +
    aero.flapCD * ftr +
    (a.gearDown ? aero.gearCD : 0) +
    (CL * CL) / (Math.PI * C172.oswaldE * C172.aspectRatio);
  if (sep > 0) CD += 0.12 * sep + 1.4 * sep * sep; // drag rises sharply past stall

  // --- Forces (start with gravity, world) ---
  vForce.set(0, -m * G, 0);
  vTorqueB.set(0, 0, 0);

  const qbar = 0.5 * rho * V * V;
  const qS = qbar * C172.wingAreaM2;

  // Aerodynamic forces in body frame -> world
  let fbx = 0;
  let fby = 0;
  let fbz = 0;
  if (V > 0.5) {
    const invV = 1 / V;
    const vhx = vAirBody.x * invV;
    const vhy = vAirBody.y * invV;
    const vhz = vAirBody.z * invV;
    // drag opposes motion through the air
    const D = qS * CD;
    fbx -= D * vhx;
    fby -= D * vhy;
    fbz -= D * vhz;
    // lift is perpendicular to the relative wind, in the symmetry plane:
    // liftDir = normalize(bodyX x vhat) = (0, -vhz, vhy)/|(...)|
    const lm = Math.hypot(vhz, vhy);
    if (lm > 1e-4) {
      const L = (qS * CL) / lm;
      fby += -vhz * L;
      fbz += vhy * L;
    }
    // sideforce from sideslip
    fbx += qS * aero.CyBeta * beta;
  }

  // --- Thrust (prop: power/V with static cap, spool lag already applied) ---
  const pf = Math.max(effThrottle, 0.03); // idle keeps a whisper of thrust
  const powerAvail = C172.engine.powerW * pf * sigma;
  const staticCap =
    C172.engine.staticThrustN *
    pf *
    (1 - C172.engine.thrustFalloff * Math.min(V / C172.engine.thrustFalloffV, 1));
  const thrust = Math.max(0, Math.min(staticCap, (C172.engine.propEff * powerAvail) / Math.max(V, 4)));
  fbz -= thrust; // forward = -Z body

  vTmp.set(fbx, fby, fbz).applyQuaternion(qA);
  vForce.add(vTmp);

  // --- Aerodynamic moments (pilot terms -> body axes) ---
  const pitchRate = a.angularVelocity.x; // + = nose up
  const yawRate = -a.angularVelocity.y; // + = nose right
  const rollRate = -a.angularVelocity.z; // + = roll right
  if (V > 2) {
    const c = C172.chordM;
    const b = C172.wingSpanM;
    const inv2V = 1 / (2 * V);
    // Elevator blowdown: control effectiveness saturates at high dynamic pressure
    // (full authority through the takeoff/approach regime, tapering toward Vne).
    const elevEff = inp.elevator * Math.min(1, QBAR_ELEV_BLOWDOWN / Math.max(qbar, 1));
    // On the ground the fuselage/tail sit in the wheels' footprint: sideslip-driven
    // aero moments are heavily masked, else a light crosswind ground-loops the roll.
    const betaMask = wasContact ? 0.1 : 1;
    if (!wasContact) {
      // Stick held: trim follows the commanded attitude (release ≈ hold what
      // you're doing). Stick free: bias the trim gently against vertical speed
      // so hands-off flight seeks level instead of memorizing a dive or zoom.
      let vsBias = Math.abs(inp.elevator) < 0.05 ? clamp(-a.velocity.y * 0.012, -0.2, 0.2) : 0;
      // Speed protection: the level-seeking bias must trade altitude, not mush
      // into the stall — its nose-up authority fades to zero near the break.
      if (vsBias > 0) vsBias *= clamp((aStall - 0.04 - alpha) / 0.05, 0, 1);
      const trimTarget = clamp(
        -(aero.Cm0 + aero.CmAlpha * alpha + aero.CmFlap * ftr) + vsBias,
        -0.45,
        0.45,
      );
      trimCm += (trimTarget - trimCm) * Math.min(1, dt / 2.5);
    }
    const Cm =
      aero.Cm0 +
      aero.CmAlpha * alpha +
      aero.CmDe * elevEff +
      aero.CmFlap * ftr +
      trimCm +
      aero.CmQ * pitchRate * c * inv2V;
    const Cl =
      aero.ClDa * inp.aileron + aero.ClP * rollRate * b * inv2V + aero.ClBeta * beta * betaMask;
    const Cn =
      aero.CnBeta * beta * betaMask +
      aero.CnDr * inp.rudder +
      aero.CnR * yawRate * b * inv2V +
      aero.CnDa * inp.aileron;
    vTorqueB.x += qS * c * Cm;
    vTorqueB.z -= qS * b * Cl; // roll-right positive -> -Z torque
    vTorqueB.y -= qS * b * Cn; // yaw-right positive -> -Y torque
  }
  // small raw damping so taxi/ground rates settle even when aero damping vanishes
  vTorqueB.x -= a.angularVelocity.x * 90;
  vTorqueB.y -= a.angularVelocity.y * 90;
  vTorqueB.z -= a.angularVelocity.z * 90;

  // --- Turbulence (low-frequency noise, scaled by settings) ---
  if (w.turbulence > 0.001 && V > 8) {
    const t = sim.simTime;
    const s = w.turbulence * Math.min(1, V / 25);
    const F = s * m * G * 0.06;
    vForce.x += F * noise1(t * 0.9, 1);
    vForce.y += F * 1.5 * noise1(t * 1.1, 7);
    vForce.z += F * noise1(t * 0.8, 13);
    vTorqueB.x += s * 900 * noise1(t * 1.7, 3);
    vTorqueB.z += s * 1300 * noise1(t * 1.9, 5);
  }

  // --- Ground contact (3 gear points) ---
  const vsImpactFpm = a.velocity.y * FPM_PER_MS; // vertical speed entering this step
  let anyContact = false;
  let mainContact = false;
  vTorqueW.set(0, 0, 0);
  vOmegaW.set(a.angularVelocity.x, a.angularVelocity.y, a.angularVelocity.z).applyQuaternion(qA);
  // flattened forward direction for wheel alignment
  let ffx = vFwd.x;
  let ffz = vFwd.z;
  {
    const fl = Math.hypot(ffx, ffz);
    if (fl > 1e-4) {
      ffx /= fl;
      ffz /= fl;
    } else {
      ffx = 0;
      ffz = -1;
    }
  }
  const gsKts = Math.hypot(a.velocity.x, a.velocity.z) / MS_PER_KT;
  const steerBlend = clamp((50 - gsKts) / 35, 0, 1);
  const steerAng = inp.rudder * C172.gear.steerMaxRad * steerBlend;

  let totalN = 0; // summed gear normal force, for load-scaled ground yaw damping
  if (a.gearDown) {
    for (let i = 0; i < 3; i++) {
      const p = C172.gear.points[i];
      vPoint.set(p.x, p.y, p.z).applyQuaternion(qA);
      const px = a.position.x + vPoint.x;
      const py = a.position.y + vPoint.y;
      const pz = a.position.z + vPoint.z;
      const groundY = sampler.heightAt(px, pz);
      const pen = groundY - py;
      if (pen <= 0) continue;
      anyContact = true;
      if (i > 0) mainContact = true;
      vPointVel.crossVectors(vOmegaW, vPoint);
      vPointVel.x += a.velocity.x;
      vPointVel.y += a.velocity.y;
      vPointVel.z += a.velocity.z;
      const isNose = i === 0;
      const k = isNose ? C172.gear.kNose : C172.gear.kMain;
      const cD = isNose ? C172.gear.cNose : C172.gear.cMain;
      let N = k * Math.min(pen, 0.45) - cD * vPointVel.y;
      N = clamp(N, 0, 4 * m * G);
      totalN += N;
      // wheel heading (nosewheel steers with rudder at low ground speed)
      let wx = ffx;
      let wz = ffz;
      if (isNose && steerAng !== 0) {
        const cs = Math.cos(steerAng);
        const sn = Math.sin(steerAng);
        wx = ffx * cs - ffz * sn;
        wz = ffz * cs + ffx * sn;
      }
      const vLong = vPointVel.x * wx + vPointVel.z * wz;
      const vLat = vPointVel.x * -wz + vPointVel.z * wx;
      let fLong = -N * C172.gear.rollMu * Math.tanh(vLong / 0.5);
      if (a.brakes && !isNose) fLong -= N * C172.gear.brakeMu * Math.tanh(vLong / 1.0);
      const fLat = -N * C172.gear.sideMu * Math.tanh(vLat / 0.5);
      vGearF.set(fLong * wx - fLat * wz, N, fLong * wz + fLat * wx);
      vForce.add(vGearF);
      vTmp.crossVectors(vPoint, vGearF);
      vTorqueW.add(vTmp);
    }
    vTmp.copy(vTorqueW).applyQuaternion(qInv);
    vTorqueB.add(vTmp);
    // Tire scrub resists yawing on the ground far more than the point-contact
    // model captures; scale by actual gear load so it fades as lift takes over.
    const loadFrac = Math.min(1, totalN / (m * G));
    vTorqueB.y -= a.angularVelocity.y * 10000 * loadFrac;
  }

  // --- Touchdown + crash detection ---
  if (anyContact && surfaceAt(a.position.x, a.position.z) === 'water') {
    doCrash(sim, 'Ditched in the water', vsImpactFpm);
    return;
  }
  if (anyContact && !wasContact) {
    emit('touchdown', {
      verticalSpeedFpm: Math.round(vsImpactFpm),
      centerlineOffsetM: centerlineOffsetM(a.position.x, a.position.y, a.position.z),
    });
    if (vsImpactFpm < -600) {
      doCrash(sim, 'Hard landing', vsImpactFpm);
      return;
    }
  }
  wasContact = anyContact;

  // structural probe points: belly, nose, tail, wingtips
  if (!a.crashed) {
    const rollDegNow = Math.atan2(-vRight.y, Math.max(vUp.y, -1)) * RAD2DEG;
    if (anyContact && Math.abs(rollDegNow) > 60) {
      doCrash(sim, 'Wing struck the ground', vsImpactFpm);
      return;
    }
    for (let i = 0; i < 5; i++) {
      // (x, y, z) probes in body space
      const bx = i === 3 ? -5.5 : i === 4 ? 5.5 : 0;
      const by = i === 0 ? -0.55 : i === 1 ? -0.45 : i === 2 ? -0.1 : 0.42;
      const bz = i === 0 ? 0 : i === 1 ? -3.4 : i === 2 ? 3.7 : -0.3;
      vPoint.set(bx, by, bz).applyQuaternion(qA);
      const px = a.position.x + vPoint.x;
      const py = a.position.y + vPoint.y;
      const pz = a.position.z + vPoint.z;
      if (sampler.heightAt(px, pz) > py) {
        if (i >= 3) doCrash(sim, 'Wing struck the ground', vsImpactFpm);
        else if (!a.gearDown && Math.abs(rollDegNow) < 30 && vsImpactFpm > -600)
          doCrash(sim, 'Gear-up landing', vsImpactFpm);
        else doCrash(sim, 'Flew into terrain', vsImpactFpm);
        return;
      }
    }
  }

  // --- Integrate (semi-implicit Euler) ---
  const invM = 1 / m;
  a.velocity.x += vForce.x * invM * dt;
  a.velocity.y += vForce.y * invM * dt;
  a.velocity.z += vForce.z * invM * dt;
  a.position.x += a.velocity.x * dt;
  a.position.y += a.velocity.y * dt;
  a.position.z += a.velocity.z * dt;

  const Ix = C172.inertia.pitch;
  const Iy = C172.inertia.yaw;
  const Iz = C172.inertia.roll;
  const wxB = a.angularVelocity.x;
  const wyB = a.angularVelocity.y;
  const wzB = a.angularVelocity.z;
  // Euler's equations: I w' = T - w x (I w)
  const hx = Ix * wxB;
  const hy = Iy * wyB;
  const hz = Iz * wzB;
  const gyX = wyB * hz - wzB * hy;
  const gyY = wzB * hx - wxB * hz;
  const gyZ = wxB * hy - wyB * hx;
  a.angularVelocity.x = clamp(wxB + ((vTorqueB.x - gyX) / Ix) * dt, -8, 8);
  a.angularVelocity.y = clamp(wyB + ((vTorqueB.y - gyY) / Iy) * dt, -8, 8);
  a.angularVelocity.z = clamp(wzB + ((vTorqueB.z - gyZ) / Iz) * dt, -8, 8);

  // quaternion integration: q' = q + 0.5 dt (q x omega_body)
  qW.set(a.angularVelocity.x, a.angularVelocity.y, a.angularVelocity.z, 0);
  qDot.copy(qA).multiply(qW);
  qA.set(
    a.quaternion.x + 0.5 * dt * qDot.x,
    a.quaternion.y + 0.5 * dt * qDot.y,
    a.quaternion.z + 0.5 * dt * qDot.z,
    a.quaternion.w + 0.5 * dt * qDot.w,
  );
  qA.normalize();
  a.quaternion.x = qA.x;
  a.quaternion.y = qA.y;
  a.quaternion.z = qA.z;
  a.quaternion.w = qA.w;

  // --- Display / derived fields (every step) ---
  vFwd.set(0, 0, -1).applyQuaternion(qA);
  vUp.set(0, 1, 0).applyQuaternion(qA);
  vRight.set(1, 0, 0).applyQuaternion(qA);

  let hdg = Math.atan2(vFwd.x, -vFwd.z) * RAD2DEG;
  if (hdg < 0) hdg += 360;
  a.headingDeg = hdg;
  a.pitchDeg = Math.asin(clamp(vFwd.y, -1, 1)) * RAD2DEG;
  a.rollDeg = Math.atan2(-vRight.y, vUp.y) * RAD2DEG;

  const ktas = V / MS_PER_KT;
  a.airspeedKTAS = ktas;
  a.airspeedKIAS = ktas * Math.sqrt(sigma);
  a.groundSpeedKts = gsKts;
  a.altitudeMSLFt = a.position.y * FT_PER_M;
  a.altitudeAGLFt = Math.max(
    0,
    (a.position.y - sampler.heightAt(a.position.x, a.position.z)) * FT_PER_M,
  );
  a.verticalSpeedFpm = a.velocity.y * FPM_PER_MS;
  a.aoaDeg = V > 3 ? alpha * RAD2DEG : 0;

  // load factor + slip ball from the non-gravity specific force
  const ngx = vForce.x;
  const ngy = vForce.y + m * G;
  const ngz = vForce.z;
  a.gForce = (ngx * vUp.x + ngy * vUp.y + ngz * vUp.z) / (m * G);
  const latG = (ngx * vRight.x + ngy * vRight.y + ngz * vRight.z) / (m * G);
  a.slipBall = clamp(-latG * 2.5, -1, 1);

  vOmegaW.set(a.angularVelocity.x, a.angularVelocity.y, a.angularVelocity.z).applyQuaternion(qA);
  a.turnRateDegSec = -vOmegaW.y * RAD2DEG;

  // engine RPM: spool-lagged throttle + a little airspeed (windmilling) effect
  const rpmTarget =
    C172.engine.idleRpm +
    (C172.engine.maxRpm - C172.engine.idleRpm - 100) * effThrottle +
    Math.min(140, V * 1.2);
  a.rpm = clamp(rpmTarget, 0, C172.engine.maxRpm);

  // stall flags
  a.onGround = anyContact;
  const airborne = !anyContact;
  a.stalled = airborne && V > 12 && (alpha > aStall + 0.005 || alpha < aStallNeg - 0.005);
  const vsIasKts =
    Math.sqrt((2 * m * G) / (RHO0 * C172.wingAreaM2 * liftScratch.CLmaxCapped)) / MS_PER_KT;
  a.stallWarning =
    a.stalled || (airborne && V > 8 && a.airspeedKIAS < vsIasKts + 5 && a.gForce > 0.2);
}

// ---------------------------------------------------------------------------
// applySpawn
// ---------------------------------------------------------------------------

const spawnQ = new THREE.Quaternion();
const spawnQTmp = new THREE.Quaternion();
const AXIS_X = new THREE.Vector3(1, 0, 0);
const AXIS_Y = new THREE.Vector3(0, 1, 0);

export function applySpawn(opts: SpawnOptions, airportList: Airport[], sim: SimState): void {
  cachedAirports = airportList.length > 0 ? airportList : cachedAirports;
  const a = sim.aircraft;
  const ap = airportList.find((x) => x.id === opts.airportId) ?? airportList[0];
  const thr = ap.thresholds[opts.runwayEnd];
  const other = ap.thresholds[1 - opts.runwayEnd];
  // direction of travel down the runway
  let dx = other.x - thr.x;
  let dz = other.z - thr.z;
  const dl = Math.hypot(dx, dz) || 1;
  dx /= dl;
  dz /= dl;
  const headingRad = Math.atan2(dx, -dz);

  // full state reset
  a.angularVelocity.x = 0;
  a.angularVelocity.y = 0;
  a.angularVelocity.z = 0;
  a.crashed = false;
  a.stalled = false;
  a.stallWarning = false;
  a.brakes = false;
  a.paused = false;
  a.slipBall = 0;
  a.turnRateDegSec = 0;
  a.gForce = 1;
  sim.inputs.elevator = 0;
  sim.inputs.aileron = 0;
  sim.inputs.rudder = 0;
  wasContact = false;
  trimCm = -C172.aero.Cm0; // re-trimmed below for airborne spawns

  let pitchRad = 0;

  if (opts.type === 'runway') {
    a.position.x = thr.x + dx * 40;
    a.position.z = thr.z + dz * 40;
    a.position.y = thr.y + C172.gear.restHeightM;
    a.velocity.x = 0;
    a.velocity.y = 0;
    a.velocity.z = 0;
    a.flaps = 0;
    a.flapsTransit = 0;
    a.gearDown = true;
    sim.inputs.throttle = 0;
    effThrottle = 0;
    a.rpm = C172.engine.idleRpm;
    a.onGround = true;
    wasContact = true;
  } else if (opts.type === 'airborne') {
    // 5 km out, aligned with the runway, pointing at the airport, 3000 ft AGL, 100 KIAS
    const px = ap.position.x - dx * 5000;
    const pz = ap.position.z - dz * 5000;
    const py = heightAt(px, pz) + 3000 / FT_PER_M;
    const sigma = Math.pow(1 - 2.2558e-5 * clamp(py, 0, 15000), 4.2559);
    const tas = (100 * MS_PER_KT) / Math.sqrt(sigma);
    a.position.x = px;
    a.position.y = py;
    a.position.z = pz;
    a.velocity.x = dx * tas;
    a.velocity.y = 0;
    a.velocity.z = dz * tas;
    a.flaps = 0;
    a.flapsTransit = 0;
    a.gearDown = false;
    sim.inputs.throttle = 0.65;
    effThrottle = 0.65;
    a.onGround = false;
    // trimmed level: pitch = trim alpha for level lift
    const qS = 0.5 * RHO0 * sigma * tas * tas * C172.wingAreaM2;
    const clNeed = (C172.massKg * G) / qS;
    pitchRad = clamp((clNeed - C172.aero.CL0) / C172.aero.CLalpha, -0.1, 0.2);
  } else {
    // 'final': 3 nm out on extended centerline, ~1000 ft AGL, 65 KIAS, full flaps, gear down
    const dist = 3 * 1852;
    const px = thr.x - dx * dist;
    const pz = thr.z - dz * dist;
    const py = heightAt(px, pz) + 1000 / FT_PER_M;
    const sigma = Math.pow(1 - 2.2558e-5 * clamp(py, 0, 15000), 4.2559);
    const tas = (65 * MS_PER_KT) / Math.sqrt(sigma);
    const glide = 3 * DEG2RAD;
    a.position.x = px;
    a.position.y = py;
    a.position.z = pz;
    a.velocity.x = dx * tas * Math.cos(glide);
    a.velocity.z = dz * tas * Math.cos(glide);
    a.velocity.y = -tas * Math.sin(glide);
    a.flaps = 3;
    a.flapsTransit = 3;
    a.gearDown = true;
    sim.inputs.throttle = 0.28;
    effThrottle = 0.28;
    a.onGround = false;
    const qS = 0.5 * RHO0 * sigma * tas * tas * C172.wingAreaM2;
    const clNeed = (C172.massKg * G) / qS;
    const cl0e = C172.aero.CL0 + C172.aero.flapDCL0 * 3;
    pitchRad = clamp((clNeed - cl0e) / C172.aero.CLalpha, -0.2, 0.2) - glide;
  }

  if (opts.type !== 'runway') {
    const spd = Math.hypot(a.velocity.x, a.velocity.y, a.velocity.z);
    const gamma = Math.asin(clamp(a.velocity.y / Math.max(spd, 1), -1, 1));
    const alphaSpawn = pitchRad - gamma;
    trimCm = clamp(
      -(C172.aero.Cm0 + C172.aero.CmAlpha * alphaSpawn + C172.aero.CmFlap * a.flapsTransit),
      -0.45,
      0.45,
    );
  }

  // orientation: yaw to runway heading, then pitch
  spawnQ.setFromAxisAngle(AXIS_Y, -headingRad);
  spawnQTmp.setFromAxisAngle(AXIS_X, pitchRad);
  spawnQ.multiply(spawnQTmp);
  a.quaternion.x = spawnQ.x;
  a.quaternion.y = spawnQ.y;
  a.quaternion.z = spawnQ.z;
  a.quaternion.w = spawnQ.w;

  a.throttle = sim.inputs.throttle;
  a.rpm =
    C172.engine.idleRpm + (C172.engine.maxRpm - C172.engine.idleRpm - 100) * effThrottle;

  // display fields so instruments read sane values before the first step
  const gs = Math.hypot(a.velocity.x, a.velocity.z);
  const sigmaNow = Math.pow(1 - 2.2558e-5 * clamp(a.position.y, 0, 15000), 4.2559);
  const tasNow = Math.hypot(gs, a.velocity.y);
  a.airspeedKTAS = tasNow / MS_PER_KT;
  a.airspeedKIAS = a.airspeedKTAS * Math.sqrt(sigmaNow);
  a.groundSpeedKts = gs / MS_PER_KT;
  a.altitudeMSLFt = a.position.y * FT_PER_M;
  a.altitudeAGLFt = Math.max(0, (a.position.y - heightAt(a.position.x, a.position.z)) * FT_PER_M);
  a.verticalSpeedFpm = a.velocity.y * FPM_PER_MS;
  let hdg = headingRad * RAD2DEG;
  if (hdg < 0) hdg += 360;
  a.headingDeg = hdg;
  a.pitchDeg = pitchRad * RAD2DEG;
  a.rollDeg = 0;
  a.aoaDeg = a.pitchDeg > 0 ? a.pitchDeg : 0;

  // render interpolation: snap prev = current
  sim.prevPosition.x = a.position.x;
  sim.prevPosition.y = a.position.y;
  sim.prevPosition.z = a.position.z;
  sim.prevQuaternion.x = a.quaternion.x;
  sim.prevQuaternion.y = a.quaternion.y;
  sim.prevQuaternion.z = a.quaternion.z;
  sim.prevQuaternion.w = a.quaternion.w;
}
