// Settings panel — modal card over whatever is showing. Writes sim.settings
// live, emits 'settingsChanged' (sliders debounced ~150 ms), persists to
// localStorage (guarded, no-op when unavailable).
import type { SimState } from '../state';
import type { GraphicsQuality, Settings } from '../types';
import { emit } from '../events';
import { el, formatClock, debounce } from './dom';

const STORE_KEY = 'openskies.settings.v1';

const QUALITY_PRESETS: Record<GraphicsQuality, { drawDistanceKm: number; treeDensity: number; shadows: boolean }> = {
  low: { drawDistanceKm: 15, treeDensity: 0.3, shadows: false },
  medium: { drawDistanceKm: 30, treeDensity: 0.6, shadows: true },
  high: { drawDistanceKm: 45, treeDensity: 1, shadows: true },
};

const clamp = (v: number, lo: number, hi: number): number =>
  Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo;

/** Load persisted settings into sim.settings (merge + clamp). Guarded. */
export function loadSettings(sim: SimState): void {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(STORE_KEY);
  } catch {
    return;
  }
  if (!raw) return;
  try {
    const p = JSON.parse(raw) as Partial<Settings> & { wind?: Partial<Settings['wind']> };
    const s = sim.settings;
    if (p.quality === 'low' || p.quality === 'medium' || p.quality === 'high') s.quality = p.quality;
    if (typeof p.drawDistanceKm === 'number') s.drawDistanceKm = clamp(p.drawDistanceKm, 15, 45);
    if (typeof p.treeDensity === 'number') s.treeDensity = clamp(p.treeDensity, 0, 1);
    if (typeof p.shadows === 'boolean') s.shadows = p.shadows;
    if (typeof p.controlSensitivity === 'number') s.controlSensitivity = clamp(p.controlSensitivity, 0.5, 2);
    if (typeof p.invertPitch === 'boolean') s.invertPitch = p.invertPitch;
    if (typeof p.timeOfDayHours === 'number') s.timeOfDayHours = clamp(p.timeOfDayHours, 5, 21);
    if (typeof p.hudVisible === 'boolean') s.hudVisible = p.hudVisible;
    if (typeof p.volume === 'number') s.volume = clamp(p.volume, 0, 1);
    if (p.wind && typeof p.wind === 'object') {
      if (typeof p.wind.directionDeg === 'number') s.wind.directionDeg = clamp(p.wind.directionDeg, 0, 360);
      if (typeof p.wind.speedKts === 'number') s.wind.speedKts = clamp(p.wind.speedKts, 0, 30);
      if (typeof p.wind.turbulence === 'number') s.wind.turbulence = clamp(p.wind.turbulence, 0, 1);
    }
  } catch {
    /* corrupt store — keep defaults */
  }
}

function saveSettings(sim: SimState): void {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(sim.settings));
  } catch {
    /* storage unavailable — no-op */
  }
}

export interface SettingsPanel {
  root: HTMLElement;
  open(opener?: HTMLElement | null): void;
  close(): void;
  isOpen(): boolean;
}

export function createSettingsPanel(sim: SimState): SettingsPanel {
  const s = sim.settings;
  let opener: HTMLElement | null = null;

  const commitNow = (): void => {
    emit('settingsChanged');
    saveSettings(sim);
  };
  const commitDebounced = debounce(commitNow, 150);

  // --- control builders -----------------------------------------------------

  interface SliderSpec {
    label: string;
    min: number;
    max: number;
    step: number;
    get(): number;
    set(v: number): void;
    fmt(v: number): string;
  }

  const refreshers: (() => void)[] = [];

  function sliderRow(spec: SliderSpec): HTMLElement {
    const id = `set-${spec.label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
    const input = el('input', {
      type: 'range',
      id,
      min: spec.min,
      max: spec.max,
      step: spec.step,
    });
    const val = el('span', { className: 'val', 'aria-hidden': 'true' });
    const refresh = (): void => {
      input.value = String(spec.get());
      val.textContent = spec.fmt(spec.get());
    };
    refreshers.push(refresh);
    refresh();
    input.addEventListener('input', () => {
      spec.set(Number(input.value));
      val.textContent = spec.fmt(spec.get());
      commitDebounced();
    });
    return el('div', { className: 'set-row' }, [
      el('label', { for: id, text: spec.label }),
      input,
      val,
    ]);
  }

  function toggleRow(label: string, get: () => boolean, set: (v: boolean) => void): HTMLElement {
    const id = `set-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
    const input = el('input', { type: 'checkbox', id });
    const refresh = (): void => {
      input.checked = get();
    };
    refreshers.push(refresh);
    refresh();
    input.addEventListener('change', () => {
      set(input.checked);
      commitNow();
    });
    return el('div', { className: 'set-row' }, [el('label', { for: id, text: label }), input]);
  }

  // --- graphics -------------------------------------------------------------

  const qualitySelect = el('select', { id: 'set-quality' }, [
    el('option', { value: 'low', text: 'Low' }),
    el('option', { value: 'medium', text: 'Medium' }),
    el('option', { value: 'high', text: 'High' }),
  ]);
  refreshers.push(() => {
    qualitySelect.value = s.quality;
  });
  qualitySelect.value = s.quality;
  qualitySelect.addEventListener('change', () => {
    const q = qualitySelect.value as GraphicsQuality;
    s.quality = q;
    const preset = QUALITY_PRESETS[q];
    s.drawDistanceKm = preset.drawDistanceKm;
    s.treeDensity = preset.treeDensity;
    s.shadows = preset.shadows;
    for (const r of refreshers) r();
    commitNow();
  });

  const graphicsSection = el('div', { className: 'settings-section' }, [
    el('span', { className: 'label', text: 'Graphics' }),
    el('div', { className: 'set-row' }, [
      el('label', { for: 'set-quality', text: 'Quality' }),
      qualitySelect,
    ]),
    sliderRow({
      label: 'Draw distance',
      min: 15,
      max: 45,
      step: 1,
      get: () => s.drawDistanceKm,
      set: (v) => (s.drawDistanceKm = v),
      fmt: (v) => `${v} km`,
    }),
    sliderRow({
      label: 'Tree density',
      min: 0,
      max: 1,
      step: 0.05,
      get: () => s.treeDensity,
      set: (v) => (s.treeDensity = v),
      fmt: (v) => v.toFixed(2),
    }),
    toggleRow(
      'Shadows',
      () => s.shadows,
      (v) => (s.shadows = v),
    ),
  ]);

  // --- controls -------------------------------------------------------------

  const controlsSection = el('div', { className: 'settings-section' }, [
    el('span', { className: 'label', text: 'Controls' }),
    sliderRow({
      label: 'Sensitivity',
      min: 0.5,
      max: 2,
      step: 0.05,
      get: () => s.controlSensitivity,
      set: (v) => (s.controlSensitivity = v),
      fmt: (v) => `${v.toFixed(2)}×`,
    }),
    toggleRow(
      'Invert pitch',
      () => s.invertPitch,
      (v) => (s.invertPitch = v),
    ),
  ]);

  // --- wind -----------------------------------------------------------------

  const windSection = el('div', { className: 'settings-section' }, [
    el('span', { className: 'label', text: 'Wind' }),
    sliderRow({
      label: 'Direction',
      min: 0,
      max: 360,
      step: 5,
      get: () => s.wind.directionDeg,
      set: (v) => (s.wind.directionDeg = v),
      fmt: (v) => `${String(Math.round(v)).padStart(3, '0')}°`,
    }),
    sliderRow({
      label: 'Speed',
      min: 0,
      max: 30,
      step: 1,
      get: () => s.wind.speedKts,
      set: (v) => (s.wind.speedKts = v),
      fmt: (v) => `${v} kts`,
    }),
    sliderRow({
      label: 'Turbulence',
      min: 0,
      max: 1,
      step: 0.05,
      get: () => s.wind.turbulence,
      set: (v) => (s.wind.turbulence = v),
      fmt: (v) => v.toFixed(2),
    }),
  ]);

  // --- environment / display ------------------------------------------------

  const displaySection = el('div', { className: 'settings-section' }, [
    el('span', { className: 'label', text: 'Environment & display' }),
    sliderRow({
      label: 'Time of day',
      min: 5,
      max: 21,
      step: 0.25,
      get: () => s.timeOfDayHours,
      set: (v) => (s.timeOfDayHours = v),
      fmt: (v) => formatClock(v),
    }),
    toggleRow(
      'HUD',
      () => s.hudVisible,
      (v) => (s.hudVisible = v),
    ),
    sliderRow({
      label: 'Volume',
      min: 0,
      max: 1,
      step: 0.05,
      get: () => s.volume,
      set: (v) => (s.volume = v),
      fmt: (v) => `${Math.round(v * 100)}%`,
    }),
  ]);

  // --- assembly -------------------------------------------------------------

  const closeBtn = el('button', {
    type: 'button',
    className: 'btn',
    text: 'Close',
    style: 'width:auto;min-height:36px;padding:6px 16px;',
  });

  const card = el(
    'div',
    {
      className: 'menu-card settings-card',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-labelledby': 'settings-title',
    },
    [
      el('div', { className: 'settings-head' }, [
        el('h2', { id: 'settings-title', text: 'Settings' }),
        closeBtn,
      ]),
      graphicsSection,
      controlsSection,
      windSection,
      displaySection,
    ],
  );

  const root = el('div', { className: 'ui-screen settings-screen', hidden: true }, [card]);

  function open(from?: HTMLElement | null): void {
    opener = from ?? (document.activeElement as HTMLElement | null);
    for (const r of refreshers) r();
    root.hidden = false;
    qualitySelect.focus();
  }

  function close(): void {
    if (root.hidden) return;
    root.hidden = true;
    if (opener && opener.isConnected) opener.focus();
    opener = null;
  }

  closeBtn.addEventListener('click', close);
  root.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      close();
    }
  });
  // Click on the dimmed backdrop closes; clicks inside the card do not.
  root.addEventListener('pointerdown', (e) => {
    if (e.target === root) close();
  });

  return { root, open, close, isOpen: () => !root.hidden };
}
