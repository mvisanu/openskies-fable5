// OpenSkies entry point — owns the render/physics loop and wires all modules.
// Physics runs at a fixed 120 Hz with an accumulator; rendering interpolates
// between the last two physics states (never tied to rAF delta directly).
import './styles.css';
import * as THREE from 'three';
import { sim } from './state';
import { on, emit } from './events';
import type { SpawnOptions } from './types';
import { stepPhysics, applySpawn } from './physics';
import { createAircraftModel } from './aircraft';
import { createInput } from './input';
import { createCameras } from './cameras';
import { createWorld } from './world';
import { createInstrumentPanel } from './instruments';
import { createHUD } from './ui/hud';
import { createMenus } from './ui/menus';
import { createDebugOverlay } from './ui/debug';
import { createAudio } from './audio';
import { createChallenges } from './challenges';

const PHYSICS_DT = 1 / 120;
const MAX_FRAME = 0.25; // clamp long tab-away frames

// --- Renderer & scene ---
const appEl = document.getElementById('app')!;
// Logarithmic depth: the 0.1..80000 m frustum leaves conventional depth unable
// to separate the sea-level water plane from shelving terrain beyond ~2 km,
// which flickers whole regions between water and beach.
const renderer = new THREE.WebGLRenderer({
  antialias: true,
  powerPreference: 'high-performance',
  logarithmicDepthBuffer: true,
});
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.shadowMap.type = THREE.PCFShadowMap; // world module manages shadowMap.enabled
appEl.appendChild(renderer.domElement);

const scene = new THREE.Scene();

// --- Modules ---
const world = createWorld(scene, renderer);
const aircraft = createAircraftModel();
scene.add(aircraft.group);

const input = createInput(sim);
const cameras = createCameras(appEl, aircraft.group, aircraft.eyepoint, input.look);
const panel = createInstrumentPanel(document.getElementById('instrument-panel')!);
const hud = createHUD(document.getElementById('hud')!);
const menus = createMenus(sim, world.airports);
const debug = createDebugOverlay(sim);
const audio = createAudio(sim);
const challenges = createChallenges(sim, scene, world.airports);

// --- Spawn / phase wiring ---
let lastSpawn: SpawnOptions = { type: 'runway', airportId: world.airports[0].id, runwayEnd: 0 };

function doSpawn(opts: SpawnOptions): void {
  lastSpawn = opts;
  applySpawn(opts, world.airports, sim);
  sim.phase = 'flying';
  sim.aircraft.paused = false;
  menus.hideAll();
  updateOverlayVisibility();
  // Pre-stream terrain around the new position so we don't spawn into void.
  world.update(sim.aircraft.position, 0);
}

on('spawn', doSpawn);
on('reset', () => doSpawn(lastSpawn));

on('pause', (paused) => {
  if (sim.phase !== 'flying' && sim.phase !== 'paused') return;
  sim.phase = paused ? 'paused' : 'flying';
  sim.aircraft.paused = paused;
  menus.showPause(paused);
});

on('crash', ({ reason }) => {
  sim.phase = 'crashed';
  menus.showCrash(reason);
});

on('cameraChanged', updateOverlayVisibility);
on('settingsChanged', () => {
  world.applySettings();
  updateOverlayVisibility();
});

function updateOverlayVisibility(): void {
  const flying = sim.phase === 'flying' || sim.phase === 'paused';
  const mode = sim.cameraMode;
  hud.setVisible(flying && sim.settings.hudVisible && mode !== 'cockpit');
  panel.setVisible(flying && mode === 'cockpit');
}

// --- Resize ---
window.addEventListener('resize', () => {
  renderer.setSize(window.innerWidth, window.innerHeight);
  cameras.camera.aspect = window.innerWidth / window.innerHeight;
  cameras.camera.updateProjectionMatrix();
});

// --- Main loop ---
let accumulator = 0;
let lastTime = performance.now();
let fpsFrames = 0;
let fpsTime = 0;

const interpPos = new THREE.Vector3();
const prevQ = new THREE.Quaternion();
const currQ = new THREE.Quaternion();

function frame(now: number): void {
  requestAnimationFrame(frame);
  let dt = (now - lastTime) / 1000;
  lastTime = now;
  if (dt > MAX_FRAME) dt = MAX_FRAME;

  // FPS
  fpsFrames++;
  fpsTime += dt;
  if (fpsTime >= 0.5) {
    sim.fps = Math.round(fpsFrames / fpsTime);
    fpsFrames = 0;
    fpsTime = 0;
  }

  input.update(dt);

  const running = sim.phase === 'flying';
  if (running) {
    accumulator += dt;
    const t0 = performance.now();
    while (accumulator >= PHYSICS_DT) {
      // Snapshot for render interpolation before each step; after the loop,
      // prev* holds the state one step behind the current one.
      sim.prevPosition.x = sim.aircraft.position.x;
      sim.prevPosition.y = sim.aircraft.position.y;
      sim.prevPosition.z = sim.aircraft.position.z;
      sim.prevQuaternion.x = sim.aircraft.quaternion.x;
      sim.prevQuaternion.y = sim.aircraft.quaternion.y;
      sim.prevQuaternion.z = sim.aircraft.quaternion.z;
      sim.prevQuaternion.w = sim.aircraft.quaternion.w;
      stepPhysics(PHYSICS_DT, sim, world.sampler);
      sim.simTime += PHYSICS_DT;
      accumulator -= PHYSICS_DT;
    }
    sim.physicsMs = performance.now() - t0;
    sim.renderAlpha = accumulator / PHYSICS_DT;
  }

  // Apply interpolated transform to the model group.
  const a = sim.renderAlpha;
  const st = sim.aircraft;
  interpPos.set(
    sim.prevPosition.x + (st.position.x - sim.prevPosition.x) * a,
    sim.prevPosition.y + (st.position.y - sim.prevPosition.y) * a,
    sim.prevPosition.z + (st.position.z - sim.prevPosition.z) * a,
  );
  prevQ.set(sim.prevQuaternion.x, sim.prevQuaternion.y, sim.prevQuaternion.z, sim.prevQuaternion.w);
  currQ.set(st.quaternion.x, st.quaternion.y, st.quaternion.z, st.quaternion.w);
  prevQ.slerp(currQ, a);
  aircraft.group.position.copy(interpPos);
  aircraft.group.quaternion.copy(prevQ);

  aircraft.update(st, dt);
  world.update(st.position, sim.phase === 'menu' ? 0 : dt);
  cameras.update(sim, dt);
  if (sim.phase !== 'menu') {
    panel.update(st, dt);
    hud.update(st, sim.settings.wind, dt);
  }
  audio.update(dt);
  challenges.update(dt);
  debug.update();

  renderer.render(scene, cameras.camera);
}

// --- Boot ---
// Test/debug hook: read-only access to sim state from the console/automation.
(window as unknown as { __sim: typeof sim }).__sim = sim;
(window as unknown as { __scene: THREE.Scene }).__scene = scene;
updateOverlayVisibility();
menus.showSpawnMenu();
requestAnimationFrame(frame);
