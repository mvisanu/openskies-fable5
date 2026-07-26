// Single source of truth for the whole sim. Physics mutates `aircraft`;
// every other module (instruments, HUD, cameras, audio, UI) reads only.
import type {
  AircraftState,
  ControlInputs,
  Settings,
  GamePhase,
  CameraMode,
} from './types';

export const defaultSettings = (): Settings => ({
  quality: 'medium',
  drawDistanceKm: 30,
  treeDensity: 0.6,
  shadows: true,
  controlSensitivity: 1,
  invertPitch: false,
  wind: { directionDeg: 270, speedKts: 6, turbulence: 0.15 },
  timeOfDayHours: 10,
  hudVisible: true,
  volume: 0.7,
});

export const makeAircraftState = (): AircraftState => ({
  position: { x: 0, y: 0, z: 0 },
  quaternion: { x: 0, y: 0, z: 0, w: 1 },
  velocity: { x: 0, y: 0, z: 0 },
  angularVelocity: { x: 0, y: 0, z: 0 },
  airspeedKIAS: 0,
  airspeedKTAS: 0,
  groundSpeedKts: 0,
  altitudeMSLFt: 0,
  altitudeAGLFt: 0,
  verticalSpeedFpm: 0,
  headingDeg: 0,
  pitchDeg: 0,
  rollDeg: 0,
  aoaDeg: 0,
  gForce: 1,
  turnRateDegSec: 0,
  slipBall: 0,
  rpm: 0,
  throttle: 0,
  flaps: 0,
  flapsTransit: 0,
  gearDown: true,
  brakes: false,
  onGround: true,
  stalled: false,
  stallWarning: false,
  crashed: false,
  paused: false,
});

export interface SimState {
  aircraft: AircraftState;
  /** Previous physics step snapshot (position/quaternion) for render interpolation. */
  prevPosition: { x: number; y: number; z: number };
  prevQuaternion: { x: number; y: number; z: number; w: number };
  /** 0..1 blend factor between prev and current physics states for this render frame. */
  renderAlpha: number;
  inputs: ControlInputs;
  settings: Settings;
  phase: GamePhase;
  cameraMode: CameraMode;
  /** Wall-clock-independent sim time, seconds. */
  simTime: number;
  /** Physics step duration of the last frame batch, ms (for debug overlay). */
  physicsMs: number;
  fps: number;
}

export const sim: SimState = {
  aircraft: makeAircraftState(),
  prevPosition: { x: 0, y: 0, z: 0 },
  prevQuaternion: { x: 0, y: 0, z: 0, w: 1 },
  renderAlpha: 1,
  inputs: { elevator: 0, aileron: 0, rudder: 0, throttle: 0 },
  settings: defaultSettings(),
  phase: 'menu',
  cameraMode: 'chase',
  simTime: 0,
  physicsMs: 0,
  fps: 0,
};
