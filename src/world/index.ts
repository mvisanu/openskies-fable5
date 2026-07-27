// World assembly: terrain streaming (worker-built chunks), water, sky/sun,
// clouds, trees, and airport visuals. Owns the terrain Web Worker. Reads
// sim.settings; physics reads the same deterministic heightfield via
// `sampler`, so ground contact and visuals always agree.
import * as THREE from 'three';
import type { Vec3, Airport, HeightSampler } from '../types';
import { sim } from '../state';
import { on } from '../events';
import { getAirports, sampler } from './heightfield';
import type { WorkerResponse } from './protocol';
import { ChunkManager } from './chunks';
import { createSky } from './sky';
import { createWater } from './water';
import { createClouds } from './clouds';
import { createTrees } from './trees';
import { createAirportVisuals } from './airports';

export interface World {
  airports: Airport[];
  sampler: HeightSampler;
  update(aircraftPos: Vec3, dt: number): void;
  applySettings(): void;
  sunLight: THREE.DirectionalLight;
}

export function createWorld(scene: THREE.Scene, renderer: THREE.WebGLRenderer): World {
  const airports = getAirports();

  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;

  const worker = new Worker(new URL('./terrain.worker.ts', import.meta.url), {
    type: 'module',
  });

  const chunks = new ChunkManager((req) => worker.postMessage(req));
  scene.add(chunks.group);

  const sky = createSky(scene);
  const water = createWater(scene);
  const clouds = createClouds(scene);
  const trees = createTrees(scene);
  const airportVisuals = createAirportVisuals(scene, airports);

  worker.onmessage = (ev: MessageEvent<WorkerResponse>) => {
    const msg = ev.data;
    if (msg.type === 'chunk') chunks.receive(msg);
    else if (msg.type === 'trees') trees.receive(msg);
  };

  let time = 0;

  const applySettings = (): void => {
    const s = sim.settings;
    const drawM = s.drawDistanceKm * 1000;
    chunks.setDrawDistance(drawM);
    chunks.setShadows(s.shadows);
    sky.setDrawDistance(drawM);
    sky.setShadows(s.shadows);
    sky.setTime(s.timeOfDayHours);
    water.setDrawDistance(drawM);
    water.setLight(sky.sunDirection, sky.sunColor, sky.horizonColor, sky.getDaylight());
    clouds.setWind(s.wind.directionDeg, s.wind.speedKts);
    clouds.setLight(sky.getDaylight(), sky.sunColor);
    clouds.setDrawDistance(drawM);
    trees.setDensity(s.treeDensity);
    airportVisuals.setWind(s.wind.directionDeg, s.wind.speedKts, s.wind.turbulence);
  };

  const update = (aircraftPos: Vec3, dt: number): void => {
    time += dt;
    const x = aircraftPos.x;
    const y = aircraftPos.y;
    const z = aircraftPos.z;
    chunks.update(x, z);
    const treeReq = trees.maybeRequest(x, z);
    if (treeReq) worker.postMessage(treeReq);
    water.update(time, x, z);
    clouds.update(dt, x, z);
    sky.follow(x, y, z);
    airportVisuals.update(time, aircraftPos);
  };

  on('settingsChanged', applySettings);
  applySettings();

  // Prime streaming around the spawn airport so the world is visible from the
  // first frame (spawn menu backdrop) instead of popping in on flight start.
  update(airports[0].position, 0);

  return { airports, sampler, update, applySettings, sunLight: sky.sunLight };
}
