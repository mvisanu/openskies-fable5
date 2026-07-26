// STUB heightfield for Phase 1 integration: flat grass plain at 2 m MSL with one
// airport at the origin. Agent B replaces this file with the real procedural
// version — the exported signatures must not change (see ARCHITECTURE.md).
import type { Airport, HeightSampler } from '../types';

export function heightAt(_x: number, _z: number): number {
  return 2;
}

export function surfaceAt(_x: number, _z: number): 'water' | 'beach' | 'grass' | 'forest' | 'rock' | 'snow' {
  return 'grass';
}

const stubAirport: Airport = {
  id: 'OSK1',
  name: 'Meridian Field',
  position: { x: 0, y: 2, z: 0 },
  runwayHeadingDeg: 90,
  runwayLengthM: 1000,
  runwayWidthM: 30,
  elevationM: 2,
  runwayNumbers: ['09', '27'],
  thresholds: [
    { x: -500, y: 2, z: 0 },
    { x: 500, y: 2, z: 0 },
  ],
};

export function getAirports(): Airport[] {
  return [stubAirport];
}

export const sampler: HeightSampler = { heightAt };
