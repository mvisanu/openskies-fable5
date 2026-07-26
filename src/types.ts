// Shared contracts for OpenSkies. All modules read/write through these types.
// Units: physics internal state is SI (meters, m/s, kg, radians) in world space
// (Three.js convention, +Y up). Display-oriented fields are pre-converted
// (knots, feet, fpm, degrees) so instruments/HUD never do unit math.

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface Quat {
  x: number;
  y: number;
  z: number;
  w: number;
}

export type FlapDetent = 0 | 1 | 2 | 3;

export type CameraMode = 'chase' | 'cockpit' | 'orbit' | 'tower';

/** Single source of truth for the aircraft. Physics writes it; everything else reads. */
export interface AircraftState {
  // --- SI / world space (for rendering, cameras, physics) ---
  position: Vec3; // meters, y = 0 at sea level
  quaternion: Quat; // body -> world orientation
  velocity: Vec3; // m/s world space
  angularVelocity: Vec3; // rad/s body space

  // --- Derived, display units (physics keeps these in sync every step) ---
  airspeedKIAS: number; // knots indicated
  airspeedKTAS: number; // knots true
  groundSpeedKts: number;
  altitudeMSLFt: number;
  altitudeAGLFt: number;
  verticalSpeedFpm: number;
  headingDeg: number; // 0..360, 0 = north (-Z)
  pitchDeg: number; // +up
  rollDeg: number; // +right wing down
  aoaDeg: number; // angle of attack
  gForce: number; // load factor
  turnRateDegSec: number; // for turn coordinator (yaw rate)
  slipBall: number; // -1..1, lateral ball deflection

  // --- Systems ---
  rpm: number; // engine RPM (actual, after spool lag)
  throttle: number; // 0..1 commanded
  flaps: FlapDetent; // 0 = up, 3 = full
  flapsTransit: number; // 0..3 actual position (flaps move gradually)
  gearDown: boolean;
  brakes: boolean;

  // --- Status flags ---
  onGround: boolean;
  stalled: boolean;
  stallWarning: boolean; // fires ~5 kts above stall
  crashed: boolean;
  paused: boolean;
}

/** Pilot inputs, normalized. Input module writes; physics reads. */
export interface ControlInputs {
  elevator: number; // -1 (push/nose down) .. +1 (pull/nose up)
  aileron: number; // -1 (left) .. +1 (right)
  rudder: number; // -1 (left) .. +1 (right)
  throttle: number; // 0..1
}

export interface WindConfig {
  directionDeg: number; // direction wind blows FROM, 0 = north
  speedKts: number;
  turbulence: number; // 0..1 intensity
}

export interface Airport {
  id: string;
  name: string;
  /** Runway center, meters world space; y = field elevation. */
  position: Vec3;
  /** Heading of the lower-numbered runway end, degrees. */
  runwayHeadingDeg: number;
  runwayLengthM: number;
  runwayWidthM: number;
  elevationM: number;
  /** The two runway numbers, e.g. ["09", "27"]. */
  runwayNumbers: [string, string];
  /** Threshold positions for each end (world space, on centerline). */
  thresholds: [Vec3, Vec3];
}

export interface SpawnOptions {
  type: 'runway' | 'airborne' | 'final';
  airportId: string;
  /** 0 or 1: which runway end to use. */
  runwayEnd: 0 | 1;
}

export type GraphicsQuality = 'low' | 'medium' | 'high';

export interface Settings {
  quality: GraphicsQuality;
  drawDistanceKm: number; // 15..45
  treeDensity: number; // 0..1
  shadows: boolean;
  controlSensitivity: number; // 0.5..2
  invertPitch: boolean;
  wind: WindConfig;
  timeOfDayHours: number; // 0..24, default 10
  hudVisible: boolean;
  volume: number; // 0..1
}

/** Terrain sampling interface — pure & deterministic, safe to call from any thread. */
export interface HeightSampler {
  /** Terrain height in meters at world (x, z). Never returns < 0 over water (clamp to 0). */
  heightAt(x: number, z: number): number;
}

export interface ChallengeScore {
  name: string;
  score: number;
  detail: string;
  dateISO: string;
}

export type ChallengeId = 'landing' | 'rings';

export type GamePhase = 'menu' | 'flying' | 'paused' | 'crashed';
