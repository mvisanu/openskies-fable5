# OpenSkies — Architecture & Module Contracts

Read `prompt.md` (the spec) and `DESIGN.md` (visual system) first. This file defines
the module boundaries and the exact interfaces each module must export so that
`src/main.ts` can wire everything together.

## Ground rules (from the spec, non-negotiable)

- Fixed-timestep physics at 120 Hz with an accumulator; render interpolates.
  `main.ts` owns the loop — modules just expose `update()`/`step()` functions.
- `sim` (from `src/state.ts`) is the single source of truth. **Only physics mutates
  `sim.aircraft`.** Instruments/HUD/cameras/audio read, never write.
- Heavy generation (terrain chunks, tree placement) happens in Web Workers.
- No per-frame allocations in hot loops — preallocate scratch vectors, pool chunks.
- Units: SI internally (m, m/s, rad, world +Y up); display fields pre-converted in
  `AircraftState` (see `src/types.ts`).
- Heading convention: 0° = north = −Z world; 90° = east = +X world.
- Cross-module signals go through `src/events.ts` (never per-frame).

## Module map & ownership

```
src/
  types.ts, state.ts, events.ts, styles.css   — SHARED (do not modify)
  main.ts                                     — integrator-owned (do not modify)
  physics/    — flight model, integrator, ground handling, spawn   [Agent A]
  aircraft/   — C172 params + low-poly 3D model w/ animated parts  [Agent A]
  input/      — keyboard, gamepad, mouse free-look                 [Agent A]
  cameras/    — chase / cockpit / orbit / tower                    [Agent A]
  world/      — heightfield, terrain chunks (worker), sky, clouds,
                airports, trees, windsock                          [Agent B]
  instruments/— six-pack + engine gauges (2D canvas)               [Agent C]
  ui/hud.ts   — HUD overlay                                        [Agent C]
  ui/         — spawn menu, pause menu, settings, debug overlay    [Agent D]
  audio/      — WebAudio synthesized sound                         [Agent D]
  challenges/ — landing challenge, ring race                       [integrator, Phase 4]
```

## Required exports (exact signatures)

### physics/index.ts  [Agent A]

```ts
import type { SimState } from '../state';
import type { HeightSampler, SpawnOptions, Airport } from '../types';

/** Advance physics by one fixed step (dt = 1/120 s). Mutates sim.aircraft only.
 *  Reads sim.inputs and sim.settings.wind. Emits 'crash' and 'touchdown' events. */
export function stepPhysics(dt: number, sim: SimState, sampler: HeightSampler): void;

/** Position + trim the aircraft per spawn options. Resets crashed/stalled flags. */
export function applySpawn(opts: SpawnOptions, airports: Airport[], sim: SimState): void;
```

### aircraft/index.ts  [Agent A]

```ts
export const C172: {
  massKg: 1043; wingAreaM2: 16.2; /* + spans, inertia, CL curve, engine, gear geometry */
};
/** Low-poly GA aircraft. `update` animates prop, control surfaces, flaps, gear. */
export function createAircraftModel(): {
  group: THREE.Group;
  /** Eyepoint offset for cockpit cam, body space, meters. */
  eyepoint: THREE.Vector3;
  update(state: AircraftState, dt: number): void;
};
```

### input/index.ts  [Agent A]

```ts
/** Installs listeners. update() polls gamepad + applies smoothing each render frame.
 *  Writes sim.inputs; toggles (gear G, flaps F, brakes B) write sim.aircraft systems
 *  fields directly (allowed exception) and emit gearMoved/flapsMoved; C cycles
 *  sim.cameraMode + emits cameraChanged; P emits pause; R emits reset; ` toggles debug. */
export function createInput(sim: SimState): {
  update(dt: number): void;
  /** Mouse free-look angles for cockpit cam, radians. */
  look: { yaw: number; pitch: number; active: boolean };
};
```

### cameras/index.ts  [Agent A]

```ts
export function createCameras(
  dom: HTMLElement,
  aircraftGroup: THREE.Group,
  eyepoint: THREE.Vector3,
  look: { yaw: number; pitch: number },
): {
  camera: THREE.PerspectiveCamera;
  /** Reads sim.cameraMode; interpolated aircraft transform is already applied to group. */
  update(sim: SimState, dt: number): void;
};
```

Camera notes: chase = smoothed follow w/ lag; cockpit = eyepoint + mouse look (panel
visible at bottom via HUD/panel overlay, no 3D cockpit needed); orbit = free orbit;
tower = nearest airport tower position, tracks aircraft. Stall buffet camera shake
when `state.stalled` (respect prefers-reduced-motion by halving amplitude).

### world/heightfield.ts  [Agent B] — pure, deterministic, worker-safe

```ts
/** No three.js imports. Same results on any thread. */
export function heightAt(x: number, z: number): number; // meters, >= 0 (water clamped)
export function surfaceAt(x: number, z: number): 'water' | 'beach' | 'grass' | 'forest' | 'rock' | 'snow';
export function getAirports(): Airport[]; // 3 airports, deterministic, >= 20 km apart
export const sampler: HeightSampler;
```

Airport pads: `heightAt` must blend terrain flat across each airport footprint
(runway + apron) so physics and visuals agree exactly.

### world/index.ts  [Agent B]

```ts
export function createWorld(scene: THREE.Scene, renderer: THREE.WebGLRenderer): {
  airports: Airport[];
  sampler: HeightSampler;
  /** Stream chunks around pos, animate water/clouds/windsock, tick day/night. */
  update(aircraftPos: Vec3, dt: number): void;
  /** Re-read sim.settings (draw distance, tree density, shadows, time of day, wind). */
  applySettings(): void;
  /** World lighting/sun for materials elsewhere if needed. */
  sunLight: THREE.DirectionalLight;
};
```

Terrain chunk meshes are built in a Web Worker (`world/terrain.worker.ts`) from the
same `heightfield.ts` module; main thread only uploads geometry. Pool chunk meshes.

### instruments/index.ts  [Agent C]

```ts
/** Mounts a canvas into container (bottom strip). Six-pack + tach + flap/gear +
 *  stall light per spec. Draws only when visible. DPR-aware, pools no per-frame GC. */
export function createInstrumentPanel(container: HTMLElement): {
  update(state: AircraftState, dt: number): void;
  setVisible(v: boolean): void;
};
```

### ui/hud.ts  [Agent C]

```ts
/** Canvas HUD: airspeed, altitude, heading tape, AoA, throttle %, wind arrow,
 *  mini G-meter. Phosphor green per DESIGN.md. */
export function createHUD(container: HTMLElement): {
  update(state: AircraftState, wind: WindConfig, dt: number): void;
  setVisible(v: boolean): void;
};
```

### ui/menus.ts  [Agent D]

```ts
/** Spawn menu (attitude-horizon signature per DESIGN.md), pause menu w/ controls
 *  reference + restart/change airport, settings panel, crash overlay.
 *  Emits 'spawn'; listens 'pause'/'crash'. Fully keyboard navigable. */
export function createMenus(sim: SimState, airports: Airport[]): {
  showSpawnMenu(): void;
  showPause(v: boolean): void;
  showCrash(reason: string): void;
  hideAll(): void;
};
```

### ui/debug.ts  [Agent D]

```ts
/** FPS + physics ms + pos/alt/speed. Backtick toggles (input emits nothing; debug
 *  listens for its own key). Updates at 4 Hz max. */
export function createDebugOverlay(sim: SimState): { update(): void };
```

### audio/index.ts  [Agent D]

```ts
/** All synthesized via WebAudio (no assets): engine loop pitched to RPM, wind rush
 *  scaled to KIAS, stall horn (listens stallWarning state), gear clunk (gearMoved),
 *  flap servo (flapsMoved), touchdown screech (touchdown event). Master volume from
 *  sim.settings.volume. Must resume() AudioContext on first user gesture. */
export function createAudio(sim: SimState): { update(dt: number): void; };
```

## DOM containers (index.html, already in place)

`#app` (three canvas) · `#hud` · `#instrument-panel` · `#ui-root` (menus) ·
`#debug-overlay`. Overlays are `pointer-events: none`; interactive children set
`pointer-events: auto`.

## Integration order (spec phases)

Phase 1: physics + aircraft + input + cameras over stub flat world → flyable.
Phase 2: real world module. Phase 3: instruments + HUD. Phase 4: menus, audio,
challenges, settings, persistence. The integrator (main session) owns `main.ts`
and performs each phase integration + browser test + commit.
