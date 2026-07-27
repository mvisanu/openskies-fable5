// Input module — keyboard, gamepad, mouse free-look. [Agent A]
// Writes sim.inputs; toggle keys write sim.aircraft system fields (allowed
// exception) and emit events. See ARCHITECTURE.md for the contract.
import type { SimState } from '../state';
import type { CameraMode, FlapDetent } from '../types';
import { emit } from '../events';

const CAMERA_ORDER: CameraMode[] = ['chase', 'cockpit', 'orbit', 'tower'];

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

/** Gamepad deadzone, re-normalized. */
function dz(v: number): number {
  return Math.abs(v) < 0.15 ? 0 : (v - Math.sign(v) * 0.15) / 0.85;
}

function moveToward(cur: number, target: number, rate: number, dt: number): number {
  const d = target - cur;
  const step = rate * dt;
  if (Math.abs(d) <= step) return target;
  return cur + Math.sign(d) * step;
}

export function createInput(sim: SimState): {
  update(dt: number): void;
  look: { yaw: number; pitch: number; active: boolean };
} {
  const keys = new Set<string>();
  const look = { yaw: 0, pitch: 0, active: false };

  // smoothed axis state (keyboard)
  let elev = 0;
  let ail = 0;
  let rud = 0;

  const flightPhase = (): boolean => sim.phase === 'flying' || sim.phase === 'paused';

  const isUiTarget = (e: Event): boolean => {
    const t = e.target;
    return (
      t instanceof HTMLElement &&
      (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')
    );
  };

  window.addEventListener('keydown', (e) => {
    if (isUiTarget(e)) return;
    keys.add(e.code);
    if (e.repeat) return;

    // R: reset — also works when crashed
    if (e.code === 'KeyR') {
      if (flightPhase() || sim.phase === 'crashed') emit('reset');
      return;
    }
    // P: pause toggle — works when flying or paused
    if (e.code === 'KeyP') {
      if (sim.phase === 'flying') emit('pause', true);
      else if (sim.phase === 'paused') emit('pause', false);
      return;
    }
    if (!flightPhase()) return;

    switch (e.code) {
      case 'KeyG': {
        sim.aircraft.gearDown = !sim.aircraft.gearDown;
        emit('gearMoved', sim.aircraft.gearDown);
        break;
      }
      case 'KeyF': {
        const next = ((sim.aircraft.flaps + 1) % 4) as FlapDetent;
        sim.aircraft.flaps = next;
        emit('flapsMoved', next);
        break;
      }
      case 'KeyB': {
        sim.aircraft.brakes = !sim.aircraft.brakes;
        break;
      }
      case 'KeyC': {
        const i = CAMERA_ORDER.indexOf(sim.cameraMode);
        const next = CAMERA_ORDER[(i + 1) % CAMERA_ORDER.length];
        sim.cameraMode = next;
        emit('cameraChanged', next);
        break;
      }
    }
  });

  window.addEventListener('keyup', (e) => {
    keys.delete(e.code);
  });
  window.addEventListener('blur', () => {
    keys.clear();
  });

  // --- Mouse free-look (drag) ---
  let dragging = false;
  window.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    const t = e.target;
    if (t instanceof HTMLElement && t.tagName !== 'CANVAS' && t !== document.body) return;
    dragging = true;
    look.active = true;
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    look.yaw = clamp(look.yaw + e.movementX * 0.004, -2.6, 2.6);
    look.pitch = clamp(look.pitch - e.movementY * 0.004, -1.35, 1.35);
  });
  window.addEventListener('mouseup', () => {
    dragging = false;
    look.active = false;
  });

  function update(dt: number): void {
    const flying = sim.phase === 'flying';
    const sens = sim.settings.controlSensitivity;

    if (flying) {
      // keyboard axis targets
      let tElev = 0;
      let tAil = 0;
      let tRud = 0;
      if (keys.has('ArrowUp')) tElev -= 1; // push, nose down
      if (keys.has('ArrowDown')) tElev += 1; // pull, nose up
      if (keys.has('ArrowLeft')) tAil -= 1;
      if (keys.has('ArrowRight')) tAil += 1;
      if (keys.has('KeyA')) tRud -= 1;
      if (keys.has('KeyD')) tRud += 1;

      const attack = 2.5 * sens;
      const release = 6.0;
      elev = moveToward(elev, tElev, tElev !== 0 ? attack : release, dt);
      ail = moveToward(ail, tAil, tAil !== 0 ? attack : release, dt);
      rud = moveToward(rud, tRud, tRud !== 0 ? attack : release, dt);

      // throttle: W/S and +/- ramp
      let dThr = 0;
      if (keys.has('KeyW') || keys.has('Equal') || keys.has('NumpadAdd')) dThr += 1;
      if (keys.has('KeyS') || keys.has('Minus') || keys.has('NumpadSubtract')) dThr -= 1;
      if (dThr !== 0) sim.inputs.throttle = clamp(sim.inputs.throttle + dThr * 0.5 * dt, 0, 1);

      let outElev = elev;
      let outAil = ail;
      let outRud = rud;

      // --- Gamepad (overrides keyboard axes when displaced) ---
      const pads = typeof navigator.getGamepads === 'function' ? navigator.getGamepads() : null;
      if (pads) {
        for (let i = 0; i < pads.length; i++) {
          const gp = pads[i];
          if (!gp || !gp.connected) continue;
          const gAil = dz(gp.axes[0] ?? 0);
          const gElev = dz(gp.axes[1] ?? 0); // stick forward (negative) = nose down
          if (gAil !== 0) outAil = clamp(gAil * sens, -1, 1);
          if (gElev !== 0) outElev = clamp(gElev * sens, -1, 1);
          const lt = gp.buttons[6]?.value ?? 0;
          const rt = gp.buttons[7]?.value ?? 0;
          if (lt > 0.05 || rt > 0.05) outRud = clamp(rt - lt, -1, 1);
          // right stick writes look angles
          const lx = dz(gp.axes[2] ?? 0);
          const ly = dz(gp.axes[3] ?? 0);
          if (lx !== 0 || ly !== 0) {
            look.yaw = lx * 2.4;
            look.pitch = -ly * 1.2;
            look.active = true;
          } else if (look.active && !dragging) {
            look.active = false;
          }
          break;
        }
      }

      sim.inputs.elevator = clamp((sim.settings.invertPitch ? -1 : 1) * outElev, -1, 1);
      sim.inputs.aileron = outAil;
      sim.inputs.rudder = outRud;
    }

    // free-look ease-back when released (except cockpit, where it persists)
    if (!look.active && sim.cameraMode !== 'cockpit') {
      const k = 1 - Math.exp(-dt * 5);
      look.yaw += (0 - look.yaw) * k;
      look.pitch += (0 - look.pitch) * k;
      if (Math.abs(look.yaw) < 0.001) look.yaw = 0;
      if (Math.abs(look.pitch) < 0.001) look.pitch = 0;
    }
  }

  return { update, look };
}
