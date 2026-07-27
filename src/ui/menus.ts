// OpenSkies menus — spawn menu (attitude-horizon signature per DESIGN.md),
// pause menu, settings panel, crash overlay. Fully keyboard navigable.
// Emits 'spawn' (+ 'challengeStart' for challenges); listens 'pause'/'crash'.
import './ui.css';
import type { SimState } from '../state';
import type { Airport, ChallengeId, SpawnOptions } from '../types';
import { emit, on } from '../events';
import { el, svg } from './dom';
import { getBest } from './scores';
import { createSettingsPanel, loadSettings } from './settings';

// ---------------------------------------------------------------- glyphs ---

/** Pilot-wings glyph, phosphor green. Static markup, no external input. */
function wingsGlyph(): SVGElement {
  return svg(
    `<svg class="wings-glyph" viewBox="0 0 48 16" width="42" height="14" aria-hidden="true">
      <g fill="var(--hud)">
        <circle cx="24" cy="8" r="3.4"/>
        <path d="M19.5 6.6 L1 2.4 L3.4 8 L1 13.6 L19.5 9.6 Z"/>
        <path d="M28.5 6.6 L47 2.4 L44.6 8 L47 13.6 L28.5 9.6 Z"/>
      </g>
    </svg>`,
  );
}

/** Cog icon for the settings button. */
function gearIcon(): SVGElement {
  const n = 8;
  const r1 = 6.4;
  const r2 = 9;
  const pts: string[] = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    const w = (Math.PI * 2) / n;
    const angles: [number, number][] = [
      [a - 0.3 * w, r1],
      [a - 0.18 * w, r2],
      [a + 0.18 * w, r2],
      [a + 0.3 * w, r1],
    ];
    for (const [ang, r] of angles) {
      pts.push(`${(Math.sin(ang) * r).toFixed(2)} ${(-Math.cos(ang) * r).toFixed(2)}`);
    }
  }
  const d = `M ${pts.join(' L ')} Z M 0 -3.1 A 3.1 3.1 0 1 0 0 3.1 A 3.1 3.1 0 1 0 0 -3.1 Z`;
  return svg(
    `<svg viewBox="-11 -11 22 22" width="20" height="20" aria-hidden="true">
      <path d="${d}" fill="currentColor" fill-rule="evenodd"/>
    </svg>`,
  );
}

/** Attitude-indicator bezel: wings-level bank marks arcing above the horizon. */
function bezelSvg(): SVGElement {
  const r = 78;
  const parts: string[] = [];
  // Arc from -60° to +60° (angles measured from screen-up).
  const px = (deg: number, rad: number): string => {
    const a = (deg * Math.PI) / 180;
    return `${(Math.sin(a) * rad).toFixed(2)} ${(-Math.cos(a) * rad).toFixed(2)}`;
  };
  parts.push(`<path d="M ${px(-60, r)} A ${r} ${r} 0 0 1 ${px(60, r)}" fill="none"/>`);
  for (const deg of [-60, -45, -30, -20, -10, 10, 20, 30, 45, 60]) {
    const len = Math.abs(deg) === 60 ? 8 : Math.abs(deg) === 45 ? 6 : Math.abs(deg) === 30 ? 8 : 4;
    parts.push(`<path d="M ${px(deg, r)} L ${px(deg, r + len)}" fill="none"/>`);
  }
  // Fixed wings-level pointer at the top of the arc.
  parts.push(
    `<path d="M ${px(0, r)} L ${px(-2.6, r + 7)} L ${px(2.6, r + 7)} Z" fill="rgb(230 235 240 / 0.5)" stroke="none"/>`,
  );
  return svg(
    `<svg class="spawn-bezel" viewBox="-100 -100 200 200" aria-hidden="true">
      <g stroke="rgb(230 235 240 / 0.45)" stroke-width="1.1">${parts.join('')}</g>
    </svg>`,
  );
}

// -------------------------------------------------------- controls listing ---

const CONTROLS: [string, string][] = [
  ['↑ ↓', 'Pitch'],
  ['← →', 'Roll'],
  ['A D', 'Rudder'],
  ['W S', 'Throttle'],
  ['G', 'Gear'],
  ['F', 'Flaps'],
  ['B', 'Brakes'],
  ['C', 'Camera'],
  ['P', 'Pause'],
  ['R', 'Reset'],
  ['`', 'Debug overlay'],
  ['Drag', 'Cockpit look'],
];

function controlsGrid(): HTMLElement {
  return el(
    'div',
    { className: 'controls-grid' },
    CONTROLS.map(([keys, action]) =>
      el('div', { className: 'control-row' }, [
        el('span', { text: action }),
        el(
          'span',
          { className: 'keys' },
          keys.split(' ').flatMap((k, i) => {
            const chip = el('kbd', { text: k });
            return i === 0 ? [chip] : [' ', chip];
          }),
        ),
      ]),
    ),
  );
}

// ------------------------------------------------------------- start types ---

type StartChoice = 'runway' | 'airborne' | 'final' | 'challenge-landing' | 'challenge-rings';

interface StartDef {
  value: StartChoice;
  label: string;
  detail?: string;
  challenge?: ChallengeId;
}

const START_DEFS: StartDef[] = [
  { value: 'runway', label: 'Runway start' },
  { value: 'airborne', label: 'Airborne', detail: '3,000 ft, 100 kts, trimmed' },
  { value: 'final', label: '3-mile final' },
  {
    value: 'challenge-landing',
    label: 'Landing challenge',
    detail: 'Scored final approach',
    challenge: 'landing',
  },
  { value: 'challenge-rings', label: 'Ring race', detail: '10 rings, timed', challenge: 'rings' },
];

function bestLabel(id: ChallengeId): string {
  const best = getBest(id);
  if (!best) return '';
  return id === 'rings' ? `best ${best.score.toFixed(1)} s` : `best ${Math.round(best.score)}`;
}

// ------------------------------------------------------------- createMenus ---

export function createMenus(
  sim: SimState,
  airports: Airport[],
): {
  showSpawnMenu(): void;
  showPause(v: boolean): void;
  showCrash(reason: string): void;
  hideAll(): void;
} {
  const uiRoot = document.getElementById('ui-root');
  if (!uiRoot) throw new Error('OpenSkies: #ui-root container missing');

  loadSettings(sim);
  emit('settingsChanged');

  const settings = createSettingsPanel(sim);

  // ---------------------------------------------------------- spawn screen --

  const airportSelect = el(
    'select',
    { id: 'spawn-airport' },
    airports.map((a) => el('option', { value: a.id, text: `${a.name} (${a.id})` })),
  );

  const runwaySelect = el('select', { id: 'spawn-runway' });

  function currentAirport(): Airport {
    return airports.find((a) => a.id === airportSelect.value) ?? airports[0];
  }

  function refreshRunways(): void {
    const prev = runwaySelect.value;
    runwaySelect.textContent = '';
    const apt = currentAirport();
    if (!apt) return;
    apt.runwayNumbers.forEach((num, i) => {
      runwaySelect.append(el('option', { value: String(i), text: `Runway ${num}` }));
    });
    if (prev === '1') runwaySelect.value = '1';
  }
  airportSelect.addEventListener('change', refreshRunways);
  refreshRunways();

  const bestSpans = new Map<ChallengeId, HTMLElement>();

  const startFieldset = el('fieldset', { className: 'field' }, [
    el('legend', { className: 'label', text: 'Start' }),
    ...START_DEFS.map((def, i) => {
      const input = el('input', {
        type: 'radio',
        name: 'start-type',
        value: def.value,
        checked: i === 0 || undefined,
      });
      const text = el('span', { className: 'opt-text' }, [def.label]);
      if (def.detail) text.append(el('span', { className: 'opt-detail', text: def.detail }));
      const children: (Node | string)[] = [input, text];
      if (def.challenge) {
        const span = el('span', { className: 'opt-best' });
        bestSpans.set(def.challenge, span);
        children.push(span);
      }
      return el('label', { className: 'radio-opt' }, children);
    }),
  ]);

  function refreshBests(): void {
    for (const [id, span] of bestSpans) span.textContent = bestLabel(id);
  }

  const startBtn = el('button', { type: 'submit', className: 'btn btn-primary', text: 'Start flight' });

  const spawnForm = el('form', {}, [
    el('div', { className: 'field field-row' }, [
      el('div', {}, [
        el('label', { className: 'label', for: 'spawn-airport', text: 'Airport' }),
        airportSelect,
      ]),
      el('div', {}, [
        el('label', { className: 'label', for: 'spawn-runway', text: 'Runway end' }),
        runwaySelect,
      ]),
    ]),
    startFieldset,
    startBtn,
  ]);
  // give the selects their .field styling hooks
  spawnForm.querySelectorAll('.field-row > div').forEach((d) => d.classList.add('field'));

  const gearBtn = el('button', {
    type: 'button',
    className: 'card-gear-btn',
    'aria-label': 'Settings',
    title: 'Settings',
  });
  gearBtn.append(gearIcon());
  gearBtn.addEventListener('click', () => settings.open(gearBtn));

  const spawnControls = el('details', { className: 'controls-details' }, [
    el('summary', { text: 'Controls' }),
    controlsGrid(),
  ]);

  const spawnCard = el('div', { className: 'menu-card' }, [
    el('div', { className: 'menu-title-row' }, [
      wingsGlyph(),
      el('h1', { className: 'menu-title', text: 'OpenSkies' }),
      gearBtn,
    ]),
    el('p', { className: 'menu-subtitle label', text: 'Single-engine GA · procedural terrain' }),
    spawnForm,
    spawnControls,
  ]);

  const spawnRoot = el('div', { className: 'ui-screen spawn-screen', hidden: true }, [
    el('div', { className: 'spawn-sky' }),
    el('div', { className: 'spawn-earth' }),
    bezelSvg(),
    el('div', { className: 'spawn-horizon' }),
    spawnCard,
  ]);

  spawnForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const choice = String(new FormData(spawnForm).get('start-type') ?? 'runway') as StartChoice;
    const def = START_DEFS.find((d) => d.value === choice) ?? START_DEFS[0];
    const type: SpawnOptions['type'] =
      def.challenge === 'landing' ? 'final'
      : def.challenge === 'rings' ? 'airborne'
      : (def.value as SpawnOptions['type']);
    const opts: SpawnOptions = {
      type,
      airportId: currentAirport().id,
      runwayEnd: runwaySelect.value === '1' ? 1 : 0,
    };
    hideAll();
    emit('spawn', opts);
    if (def.challenge) emit('challengeStart', def.challenge);
  });

  // ---------------------------------------------------------- pause screen --

  const resumeBtn = el('button', { type: 'button', className: 'btn btn-primary', text: 'Resume' });
  const pauseRestartBtn = el('button', { type: 'button', className: 'btn', text: 'Restart at airport' });
  const pauseChangeBtn = el('button', { type: 'button', className: 'btn', text: 'Change airport' });
  const pauseSettingsBtn = el('button', { type: 'button', className: 'btn', text: 'Settings' });

  const pauseCard = el('div', { className: 'menu-card', role: 'dialog', 'aria-label': 'Paused' }, [
    el('h2', { className: 'menu-title', text: 'Paused', style: 'font-size: var(--fs-lg); margin: 0 0 14px;' }),
    resumeBtn,
    pauseRestartBtn,
    pauseChangeBtn,
    pauseSettingsBtn,
    el('div', { className: 'controls-details', style: 'margin-top: 18px;' }, [
      el('span', { className: 'label', text: 'Controls' }),
      controlsGrid(),
    ]),
  ]);

  const pauseRoot = el('div', { className: 'ui-screen scrim', hidden: true }, [pauseCard]);

  resumeBtn.addEventListener('click', () => {
    pauseRoot.hidden = true;
    emit('pause', false);
  });
  pauseRestartBtn.addEventListener('click', () => {
    hideAll();
    emit('reset');
  });
  pauseChangeBtn.addEventListener('click', () => showSpawnMenu());
  pauseSettingsBtn.addEventListener('click', () => settings.open(pauseSettingsBtn));

  // ---------------------------------------------------------- crash screen --

  let lastCrashVs: number | null = null;

  const crashReasonEl = el('p', { className: 'crash-reason' });
  const crashVsEl = el('span', { className: 'readout', text: '—' });
  const crashRestartBtn = el('button', { type: 'button', className: 'btn btn-primary', text: 'Restart at airport' });
  const crashChangeBtn = el('button', { type: 'button', className: 'btn', text: 'Change airport' });

  const crashCard = el('div', { className: 'menu-card', role: 'alertdialog', 'aria-label': 'Aircraft crashed' }, [
    el('h2', { className: 'crash-title', text: 'Aircraft crashed' }),
    crashReasonEl,
    el('div', { className: 'stat-row' }, [
      el('span', { className: 'label', text: 'Vertical speed at impact' }),
      crashVsEl,
    ]),
    crashRestartBtn,
    crashChangeBtn,
  ]);

  const crashRoot = el('div', { className: 'ui-screen crash-screen', hidden: true }, [crashCard]);

  crashRestartBtn.addEventListener('click', () => {
    hideAll();
    emit('reset');
  });
  crashChangeBtn.addEventListener('click', () => showSpawnMenu());

  on('crash', ({ verticalSpeedFpm }) => {
    lastCrashVs = verticalSpeedFpm;
  });

  // -------------------------------------------------------------- mounting --

  uiRoot.append(spawnRoot, pauseRoot, crashRoot, settings.root);

  // -------------------------------------------------------------- api -------

  function hideAll(): void {
    spawnRoot.hidden = true;
    pauseRoot.hidden = true;
    crashRoot.hidden = true;
    settings.close();
  }

  function showSpawnMenu(): void {
    pauseRoot.hidden = true;
    crashRoot.hidden = true;
    settings.close();
    refreshBests();
    spawnRoot.hidden = false;
    airportSelect.focus();
  }

  function showPause(v: boolean): void {
    if (v) {
      if (!spawnRoot.hidden || !crashRoot.hidden) return; // menus take precedence
      pauseRoot.hidden = false;
      resumeBtn.focus();
    } else {
      pauseRoot.hidden = true;
      settings.close();
    }
  }

  function showCrash(reason: string): void {
    pauseRoot.hidden = true;
    settings.close();
    crashReasonEl.textContent = reason;
    const vs = lastCrashVs ?? sim.aircraft.verticalSpeedFpm;
    crashVsEl.textContent = `${Math.round(vs).toLocaleString('en-US')} fpm`;
    crashRoot.hidden = false;
    crashRestartBtn.focus();
  }

  on('pause', (v) => showPause(v));

  // Escape: close sub-panels first; from pause, Escape resumes.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (settings.isOpen()) {
      settings.close();
      return;
    }
    if (!spawnRoot.hidden) {
      if (spawnControls.open) spawnControls.open = false;
      return;
    }
    if (!pauseRoot.hidden) {
      pauseRoot.hidden = true;
      emit('pause', false);
    }
  });

  return { showSpawnMenu, showPause, showCrash, hideAll };
}
