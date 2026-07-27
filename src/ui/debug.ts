// Debug overlay — tiny mono readout in #debug-overlay, top-left.
// Backtick toggles visibility (this module owns that key listener).
// update() is called every render frame; DOM writes are throttled to 4 Hz.
import './ui.css';
import type { SimState } from '../state';

const WRITE_INTERVAL_MS = 250; // 4 Hz

export function createDebugOverlay(sim: SimState): { update(): void } {
  const found = document.getElementById('debug-overlay');
  if (!found) throw new Error('OpenSkies: #debug-overlay container missing');
  const container: HTMLElement = found;

  const readout = document.createElement('div');
  readout.className = 'debug-readout';
  readout.textContent = 'openskies debug';
  container.append(readout);

  window.addEventListener('keydown', (e) => {
    if (e.key !== '`' || e.repeat) return;
    const target = e.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'SELECT' || target.tagName === 'TEXTAREA')) {
      return; // don't toggle while typing in menu fields
    }
    container.hidden = !container.hidden;
  });

  let lastWrite = 0;

  function update(): void {
    if (container.hidden) return;
    const now = performance.now();
    if (now - lastWrite < WRITE_INTERVAL_MS) return;
    lastWrite = now;
    const a = sim.aircraft;
    readout.textContent =
      `FPS ${sim.fps.toFixed(0).padStart(3)}  phys ${sim.physicsMs.toFixed(2)} ms\n` +
      `pos x ${a.position.x.toFixed(0)}  z ${a.position.z.toFixed(0)}\n` +
      `alt ${a.altitudeMSLFt.toFixed(0)} ft MSL  ${a.altitudeAGLFt.toFixed(0)} ft AGL\n` +
      `ias ${a.airspeedKIAS.toFixed(0)} kts  aoa ${a.aoaDeg.toFixed(1)}°`;
  }

  return { update };
}
