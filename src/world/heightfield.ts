// Procedural heightfield for OpenSkies. PURE + DETERMINISTIC: no three.js,
// no DOM, no allocation in the sampling hot path. Imported by physics (main
// thread) and by the terrain worker — results are identical on both because
// everything derives from WORLD_SEED.
//
// Layers: continent (very low frequency, ocean + landmass with a guaranteed
// landmass near the origin), ridged mountain chains masked to the interior,
// rolling hills, fine detail. Sea level is y = 0; raw terrain below 0 is
// water — heightAt() clamps to 0 so physics ditches at the water surface,
// while visualHeightAt() keeps the sea floor for shoreline rendering.
import type { Airport, HeightSampler, Vec3 } from '../types';
import { fbm2, ridged2, noise2, hash2, smoothstep, lerp, clamp } from './noise';

// --- Layer frequencies (1 / wavelength in meters) & offsets to decorrelate ---
const CONT_F = 1 / 42000;
const RIDGE_F = 1 / 9000;
const ROLL_F = 1 / 2200;
const DETAIL_F = 1 / 380;
const VEG_F = 1 / 900;

const OFF_RIDGE = 137.31;
const OFF_ROLL = 512.77;
const OFF_DETAIL = 941.13;
const OFF_VEG = 273.59;

/** Altitude (m) where snow begins on gentle slopes. Shared with the worker's palette. */
export const SNOW_LINE = 1280;

/** Continent field, roughly [-1.1, 1.4]. Positive = land. */
function continent(x: number, z: number): number {
  const c = fbm2(x * CONT_F, z * CONT_F, 3, 2.05, 0.5);
  // Guarantee a friendly landmass near the origin, fading to open ocean odds
  // further out.
  const r2 = (x * x + z * z) / (30000 * 30000);
  return c + 0.34 * Math.exp(-r2) - 0.06;
}

/** Raw terrain height, meters, before airport pad blending. ~[-300, 1800]. */
function rawHeightAt(x: number, z: number): number {
  const c = continent(x, z);
  const base = c * 260;
  const mMask = smoothstep(0.22, 0.72, c);
  let h = base;
  if (mMask > 0.001) {
    const m = ridged2(x * RIDGE_F + OFF_RIDGE, z * RIDGE_F - OFF_RIDGE, 3);
    h += 1750 * mMask * m;
  }
  const land = smoothstep(-0.05, 0.4, c);
  h += (25 + 95 * land) * fbm2(x * ROLL_F + OFF_ROLL, z * ROLL_F, 2, 2.1, 0.5);
  h += 6 * noise2(x * DETAIL_F, z * DETAIL_F + OFF_DETAIL);
  return h;
}

/** Vegetation density field, ~[-1.35, 1.35]. > 0.1 reads as forest. */
export function vegetationAt(x: number, z: number): number {
  return (
    noise2(x * VEG_F + OFF_VEG, z * VEG_F - OFF_VEG) +
    0.35 * noise2(x * VEG_F * 5, z * VEG_F * 5 + OFF_VEG)
  );
}

// ---------------------------------------------------------------------------
// Airport placement — coarse deterministic scan of the raw noise field.
// ---------------------------------------------------------------------------

interface Pad {
  x: number;
  z: number;
  elev: number;
  dirX: number; // runway direction (heading of lower-numbered end)
  dirZ: number;
  halfL: number;
  halfW: number;
  falloff: number;
  boundR2: number;
}

const AIRPORT_NAMES = ['Meridian Field', 'Larkspur Valley', 'Granite Bluff'];
const PAD_HALF_L = 620; // runway 500 + apron/taxiway margin
const PAD_HALF_W = 130;
const PAD_FALLOFF = 300;

interface Candidate {
  x: number;
  z: number;
  elev: number;
  rough: number;
  distO: number;
}

function scanCandidates(maxRough: number): Candidate[] {
  const out: Candidate[] = [];
  const STEP = 2000;
  const EXTENT = 40000;
  for (let gz = -EXTENT; gz <= EXTENT; gz += STEP) {
    for (let gx = -EXTENT; gx <= EXTENT; gx += STEP) {
      const e = rawHeightAt(gx, gz);
      if (e < 4 || e > 350) continue;
      let sum = e;
      let rough = 0;
      // 8 samples on a ~500 m ring (covers runway + falloff scale).
      for (let k = 0; k < 8; k++) {
        const a = (k * Math.PI) / 4;
        const hs = rawHeightAt(gx + 520 * Math.sin(a), gz - 520 * Math.cos(a));
        sum += hs;
        const d = Math.abs(hs - e);
        if (d > rough) rough = d;
        if (hs < 2) rough += 50; // shoreline in footprint — reject
      }
      if (rough > maxRough) continue;
      out.push({
        x: gx,
        z: gz,
        elev: Math.max(3, Math.round((sum / 9) * 10) / 10),
        rough,
        distO: Math.hypot(gx, gz),
      });
    }
  }
  return out;
}

function pickAirports(): { airports: Airport[]; pads: Pad[] } {
  let cands = scanCandidates(22);
  if (cands.length < 8) cands = scanCandidates(60);
  const chosen: Candidate[] = [];
  for (let n = 0; n < 3; n++) {
    let best: Candidate | null = null;
    let bestScore = Infinity;
    for (const c of cands) {
      let ok = true;
      for (const p of chosen) {
        if (Math.hypot(c.x - p.x, c.z - p.z) < 20000) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      // First airport: friendly lowland near the origin. Later airports:
      // flat, with mild preference for variety in distance/elevation.
      const score =
        n === 0
          ? c.rough * 2 + c.distO / 1500 + Math.max(0, c.elev - 120) * 0.4
          : c.rough * 1.5 + Math.abs(c.distO - 26000) / 4000 - c.elev * 0.02;
      if (score < bestScore) {
        bestScore = score;
        best = c;
      }
    }
    if (!best) break;
    chosen.push(best);
  }
  // Absolute fallback (degenerate seed): synthesize spread-out flat pads.
  while (chosen.length < 3) {
    const i = chosen.length;
    chosen.push({ x: i * 25000, z: -i * 8000, elev: 10, rough: 0, distO: i * 25000 });
  }

  const airports: Airport[] = [];
  const pads: Pad[] = [];
  for (let i = 0; i < 3; i++) {
    const c = chosen[i];
    // Runway heading from the seed, whole degrees, snapped away from 0.
    let hdg = Math.floor(hash2(i + 1, 17, 71) * 360);
    let num = Math.round(hdg / 10) % 36;
    if (num === 0) {
      num = 36;
      hdg = 360;
    }
    if (num > 18) {
      num -= 18;
      hdg -= 180;
    }
    const numbers: [string, string] = [
      String(num).padStart(2, '0'),
      String(num + 18).padStart(2, '0'),
    ];
    const rad = (hdg * Math.PI) / 180;
    const dirX = Math.sin(rad);
    const dirZ = -Math.cos(rad); // heading 0 = north = -Z
    const pos: Vec3 = { x: c.x, y: c.elev, z: c.z };
    airports.push({
      id: `OSK${i + 1}`,
      name: AIRPORT_NAMES[i],
      position: pos,
      runwayHeadingDeg: hdg,
      runwayLengthM: 1000,
      runwayWidthM: 30,
      elevationM: c.elev,
      runwayNumbers: numbers,
      thresholds: [
        { x: c.x - dirX * 500, y: c.elev, z: c.z - dirZ * 500 },
        { x: c.x + dirX * 500, y: c.elev, z: c.z + dirZ * 500 },
      ],
    });
    const boundR = Math.hypot(PAD_HALF_L, PAD_HALF_W) + PAD_FALLOFF + 10;
    pads.push({
      x: c.x,
      z: c.z,
      elev: c.elev,
      dirX,
      dirZ,
      halfL: PAD_HALF_L,
      halfW: PAD_HALF_W,
      falloff: PAD_FALLOFF,
      boundR2: boundR * boundR,
    });
  }
  return { airports, pads };
}

const picked = pickAirports();
const airports = picked.airports;
const pads = picked.pads;

/**
 * Airport flattening weight at (x, z): 1 inside a runway+apron footprint,
 * smoothstep falloff to 0 over PAD_FALLOFF meters outside it.
 */
export function padWeight(x: number, z: number): number {
  let w = 0;
  for (let i = 0; i < 3; i++) {
    const p = pads[i];
    const dx = x - p.x;
    const dz = z - p.z;
    if (dx * dx + dz * dz > p.boundR2) continue;
    const u = Math.abs(dx * p.dirX + dz * p.dirZ);
    const v = Math.abs(dx * -p.dirZ + dz * p.dirX);
    const du = Math.max(0, u - p.halfL);
    const dv = Math.max(0, v - p.halfW);
    const d = Math.sqrt(du * du + dv * dv);
    const wi = 1 - smoothstep(0, p.falloff, d);
    if (wi > w) w = wi;
  }
  return w;
}

/**
 * Visual terrain height: raw noise blended flat across airport footprints,
 * UNCLAMPED (negative = sea floor). Used by the terrain mesh so shorelines
 * shelve realistically under the water plane.
 */
export function visualHeightAt(x: number, z: number): number {
  let h = rawHeightAt(x, z);
  for (let i = 0; i < 3; i++) {
    const p = pads[i];
    const dx = x - p.x;
    const dz = z - p.z;
    if (dx * dx + dz * dz > p.boundR2) continue;
    const u = Math.abs(dx * p.dirX + dz * p.dirZ);
    const v = Math.abs(dx * -p.dirZ + dz * p.dirX);
    const du = Math.max(0, u - p.halfL);
    const dv = Math.max(0, v - p.halfW);
    const d = Math.sqrt(du * du + dv * dv);
    const w = 1 - smoothstep(0, p.falloff, d);
    if (w > 0) h = lerp(h, p.elev, w);
  }
  return h;
}

/** Physics ground height, meters, >= 0 (water surface clamps to 0). */
export function heightAt(x: number, z: number): number {
  const h = visualHeightAt(x, z);
  return h > 0 ? h : 0;
}

/** Surface classification at (x, z), matching the vertex-color palette. */
export function surfaceAt(
  x: number,
  z: number,
): 'water' | 'beach' | 'grass' | 'forest' | 'rock' | 'snow' {
  const h = visualHeightAt(x, z);
  if (h <= 0.05) return 'water';
  if (padWeight(x, z) > 0.6) return 'grass';
  const e = 6;
  const sx = (visualHeightAt(x + e, z) - h) / e;
  const sz = (visualHeightAt(x, z + e) - h) / e;
  const slope = Math.hypot(sx, sz);
  const snowLine = SNOW_LINE + slope * 250 + 60 * noise2(x * DETAIL_F, z * DETAIL_F);
  if (h > snowLine) return 'snow';
  if (slope > 0.55) return 'rock';
  if (h < 3 && slope < 0.3) return 'beach';
  if (h < 950 && slope < 0.5 && vegetationAt(x, z) > 0.1) return 'forest';
  return 'grass';
}

export function getAirports(): Airport[] {
  return airports;
}

export const sampler: HeightSampler = { heightAt };
