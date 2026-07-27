// Phase 4 challenges: landing challenge (scored touchdown) and ring race.
// Self-contained: listens to challengeStart, renders its own result card and
// in-flight status chip into #ui-root, submits best scores via ui/scores.
import * as THREE from 'three';
import type { SimState } from '../state';
import type { Airport, ChallengeId } from '../types';
import { on, emit } from '../events';
import { getBest, submit } from '../ui/scores';

const RING_COUNT = 10;

export function createChallenges(
  sim: SimState,
  scene: THREE.Scene,
  airports: Airport[],
): { update(dt: number): void } {
  const root = document.getElementById('ui-root')!;

  // --- Status chip (top center) ---
  const chip = document.createElement('div');
  chip.className = 'challenge-chip readout';
  chip.hidden = true;
  chip.style.cssText =
    'position:absolute;top:12px;left:50%;transform:translateX(-50%);' +
    'background:var(--panel);border:1px solid var(--line);border-radius:6px;' +
    'padding:8px 14px;font-family:var(--font-mono);font-size:14px;color:var(--hud);' +
    'pointer-events:none;';
  root.appendChild(chip);

  // --- Result card ---
  const card = document.createElement('div');
  card.hidden = true;
  card.style.cssText =
    'position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);' +
    'background:var(--panel);border:1px solid var(--line);border-radius:6px;' +
    'box-shadow:var(--shadow-modal);padding:24px 28px;min-width:320px;' +
    'pointer-events:auto;text-align:center;';
  root.appendChild(card);

  function showResult(title: string, lines: string[], newBest: boolean): void {
    card.replaceChildren();
    const h = document.createElement('div');
    h.textContent = title;
    h.style.cssText = 'font-size:20px;font-weight:700;margin-bottom:10px;';
    card.appendChild(h);
    for (const line of lines) {
      const p = document.createElement('div');
      p.className = 'readout';
      p.textContent = line;
      p.style.cssText = 'font-size:14px;margin:4px 0;color:var(--text);';
      card.appendChild(p);
    }
    if (newBest) {
      const b = document.createElement('div');
      b.textContent = 'New best';
      b.style.cssText = 'color:var(--hud);font-size:12px;text-transform:uppercase;letter-spacing:0.08em;margin-top:8px;';
      card.appendChild(b);
    }
    const btn = document.createElement('button');
    btn.textContent = 'Continue flying';
    btn.style.cssText =
      'margin-top:16px;background:var(--hud);color:#0c0f12;border:0;border-radius:4px;' +
      'padding:10px 18px;font-weight:700;cursor:pointer;min-height:44px;';
    btn.addEventListener('click', () => {
      card.hidden = true;
    });
    card.appendChild(btn);
    card.hidden = false;
    btn.focus();
  }

  // ---------------- Landing challenge ----------------
  let landingActive = false;
  let landingAirport: Airport | null = null;
  let offTouchdown: (() => void) | null = null;

  function startLanding(): void {
    landingActive = true;
    landingAirport = nearestAirport();
    chip.textContent = 'Landing challenge — touch down gently, on centerline, near the threshold';
    chip.hidden = false;
    offTouchdown?.();
    offTouchdown = on('touchdown', ({ verticalSpeedFpm, centerlineOffsetM }) => {
      if (!landingActive || !landingAirport) return;
      landingActive = false;
      chip.hidden = true;

      const vs = Math.abs(verticalSpeedFpm);
      const off = Math.abs(centerlineOffsetM);
      const thr = landingAirport.thresholds[nearestThresholdIdx(landingAirport)];
      const dx = sim.aircraft.position.x - thr.x;
      const dz = sim.aircraft.position.z - thr.z;
      const distFromThreshold = Math.sqrt(dx * dx + dz * dz);

      // 1000 max: vertical speed up to 500 pts, centerline 250, threshold distance 250.
      const vsPts = Math.max(0, 500 - vs * (500 / 600));
      const clPts = Math.max(0, 250 - off * (250 / 15));
      const tdPts = Math.max(0, 250 - Math.max(0, distFromThreshold - 100) * (250 / 500));
      const score = Math.round(vsPts + clPts + tdPts);
      const detail = `${Math.round(vs)} fpm, ${off.toFixed(1)} m off centerline, ${Math.round(distFromThreshold)} m past threshold`;
      const isBest = submit('landing', {
        name: 'Landing challenge',
        score,
        detail,
        dateISO: new Date().toISOString(),
      });
      emit('challengeEnd', { id: 'landing', score, detail });
      showResult(`Landing score: ${score} / 1000`, [detail, bestLine('landing')], isBest);
    });
  }

  // ---------------- Ring race ----------------
  const ringGroup = new THREE.Group();
  ringGroup.visible = false;
  scene.add(ringGroup);
  const ringGeo = new THREE.TorusGeometry(40, 3, 8, 24);
  const ringMatNext = new THREE.MeshBasicMaterial({ color: 0x74f09b, transparent: true, opacity: 0.9 });
  const ringMatFar = new THREE.MeshBasicMaterial({ color: 0x3e7cc2, transparent: true, opacity: 0.45 });
  const ringMatDone = new THREE.MeshBasicMaterial({ color: 0x8a95a1, transparent: true, opacity: 0.15 });
  const rings: THREE.Mesh[] = [];
  for (let i = 0; i < RING_COUNT; i++) {
    const m = new THREE.Mesh(ringGeo, ringMatFar);
    ringGroup.add(m);
    rings.push(m);
  }

  let ringsActive = false;
  let ringIndex = 0;
  let ringTime = 0;
  const ringNormals: THREE.Vector3[] = rings.map(() => new THREE.Vector3());
  const prevRel = new THREE.Vector3();
  const currRel = new THREE.Vector3();

  function startRings(): void {
    ringsActive = true;
    ringIndex = 0;
    ringTime = 0;
    // Course: gentle serpentine ahead of the aircraft's spawn heading.
    const st = sim.aircraft;
    const hdg = (st.headingDeg * Math.PI) / 180;
    const fwd = new THREE.Vector3(Math.sin(hdg), 0, -Math.cos(hdg));
    const right = new THREE.Vector3(-fwd.z, 0, fwd.x);
    const pos = new THREE.Vector3(st.position.x, st.position.y, st.position.z);
    let alt = st.position.y;
    for (let i = 0; i < RING_COUNT; i++) {
      pos.addScaledVector(fwd, 700);
      pos.addScaledVector(right, Math.sin(i * 1.1) * 350);
      alt += Math.sin(i * 0.9) * 60;
      const m = rings[i];
      m.position.set(pos.x, Math.max(alt, 120), pos.z);
      m.lookAt(m.position.clone().add(fwd));
      ringNormals[i].copy(fwd);
      m.material = i === 0 ? ringMatNext : ringMatFar;
      prevRelValid = false;
    }
    ringGroup.visible = true;
    chip.hidden = false;
  }

  let prevRelValid = false;

  function updateRings(dt: number): void {
    if (!ringsActive) return;
    ringTime += dt;
    chip.textContent = `Ring ${ringIndex + 1} / ${RING_COUNT} — ${ringTime.toFixed(1)} s`;

    const ring = rings[ringIndex];
    const st = sim.aircraft;
    currRel.set(
      st.position.x - ring.position.x,
      st.position.y - ring.position.y,
      st.position.z - ring.position.z,
    );
    const n = ringNormals[ringIndex];
    if (prevRelValid) {
      const dPrev = prevRel.dot(n);
      const dCurr = currRel.dot(n);
      if (dPrev < 0 && dCurr >= 0) {
        // Crossed the ring plane this frame; check lateral distance at crossing.
        const t = dPrev / (dPrev - dCurr);
        const cx = prevRel.x + (currRel.x - prevRel.x) * t;
        const cy = prevRel.y + (currRel.y - prevRel.y) * t;
        const cz = prevRel.z + (currRel.z - prevRel.z) * t;
        const radial = Math.sqrt(cx * cx + cy * cy + cz * cz - Math.pow(cx * n.x + cy * n.y + cz * n.z, 2));
        if (radial <= 40) {
          ring.material = ringMatDone;
          ringIndex++;
          if (ringIndex >= RING_COUNT) {
            finishRings();
          } else {
            rings[ringIndex].material = ringMatNext;
            prevRelValid = false;
          }
        }
      }
    }
    prevRel.copy(currRel);
    prevRelValid = true;
  }

  function finishRings(): void {
    ringsActive = false;
    ringGroup.visible = false;
    chip.hidden = true;
    const score = Math.round(ringTime * 10) / 10;
    const detail = `${RING_COUNT} rings in ${score.toFixed(1)} s`;
    const isBest = submit('rings', {
      name: 'Ring race',
      score,
      detail,
      dateISO: new Date().toISOString(),
    });
    emit('challengeEnd', { id: 'rings', score, detail });
    showResult(`Ring race: ${score.toFixed(1)} s`, [detail, bestLine('rings')], isBest);
  }

  // ---------------- Shared ----------------
  function nearestAirport(): Airport {
    const st = sim.aircraft;
    let best = airports[0];
    let bestD = Infinity;
    for (const ap of airports) {
      const dx = st.position.x - ap.position.x;
      const dz = st.position.z - ap.position.z;
      const d = dx * dx + dz * dz;
      if (d < bestD) {
        bestD = d;
        best = ap;
      }
    }
    return best;
  }

  function nearestThresholdIdx(ap: Airport): 0 | 1 {
    const st = sim.aircraft;
    const d0 =
      (st.position.x - ap.thresholds[0].x) ** 2 + (st.position.z - ap.thresholds[0].z) ** 2;
    const d1 =
      (st.position.x - ap.thresholds[1].x) ** 2 + (st.position.z - ap.thresholds[1].z) ** 2;
    return d0 <= d1 ? 0 : 1;
  }

  function bestLine(id: ChallengeId): string {
    const b = getBest(id);
    return b ? `Best: ${id === 'rings' ? b.score.toFixed(1) + ' s' : b.score}` : 'First attempt recorded';
  }

  function cancelAll(): void {
    landingActive = false;
    ringsActive = false;
    ringGroup.visible = false;
    chip.hidden = true;
    card.hidden = true;
  }

  on('challengeStart', (id) => {
    cancelAll();
    if (id === 'landing') startLanding();
    else startRings();
  });
  on('spawn', () => cancelAll());
  on('crash', () => {
    landingActive = false;
    ringsActive = false;
    ringGroup.visible = false;
    chip.hidden = true;
  });

  return {
    update(dt: number): void {
      if (sim.phase === 'flying') updateRings(dt);
    },
  };
}
