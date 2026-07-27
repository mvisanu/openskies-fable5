// OpenSkies — HUD overlay (Agent C).
// Full-screen transparent canvas, phosphor green (--hud) with a black halo so
// symbology stays readable over any terrain. B612 Mono for all numerics.
// Elements: airspeed box (left), altitude box (right), heading tape (top),
// AoA readout, throttle % bar, wind arrow, mini G-meter.
// Redraws at <= 30 Hz, DPR-aware, skips all work while hidden.

import type { AircraftState, WindConfig } from '../types';

const REDRAW_DT = 1 / 30;
const TWO_PI = Math.PI * 2;
const DEG = Math.PI / 180;

function cssVar(name: string, fallback: string): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

/** Cached numeric -> string formatting: no string churn unless value changed. */
class CachedText {
  private last = Number.NaN;
  private text = '';
  constructor(private readonly fmt: (v: number) => string) {}
  get(v: number): string {
    if (v !== this.last) {
      this.last = v;
      this.text = this.fmt(v);
    }
    return this.text;
  }
}

// Heading tape labels, one per 10°: N/E/S/W at cardinals, two-digit tens else.
const TAPE_LABELS: string[] = [];
for (let i = 0; i < 36; i++) {
  TAPE_LABELS.push(
    i === 0 ? 'N' : i === 9 ? 'E' : i === 18 ? 'S' : i === 27 ? 'W' : String(i).padStart(2, '0'),
  );
}

export function createHUD(container: HTMLElement): {
  update(state: AircraftState, wind: WindConfig, dt: number): void;
  setVisible(v: boolean): void;
} {
  const GREEN = cssVar('--hud', '#74F09B');
  const AMBER = cssVar('--caution', '#FFB547');
  const RED = cssVar('--warning', '#FF4D4D');
  const HALO = 'rgba(0, 0, 0, 0.9)';

  const canvas = document.createElement('canvas');
  canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;';
  container.appendChild(canvas);
  const maybeCtx = canvas.getContext('2d');
  if (!maybeCtx) throw new Error('2d context unavailable');
  const ctx: CanvasRenderingContext2D = maybeCtx;

  let w = 0;
  let h = 0;
  let fs = 16; // base font size, scales mildly with viewport
  let visible = !container.hidden;
  let redrawAcc = REDRAW_DT;

  function resize(): void {
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    w = window.innerWidth;
    h = window.innerHeight;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    fs = Math.round(Math.min(22, Math.max(13, h * 0.022)));
  }
  window.addEventListener('resize', resize);
  resize();

  // --- cached strings (rounded keys keep churn near zero) ---
  const kiasText = new CachedText((v) => String(v));
  const altText = new CachedText((v) => String(v));
  const hdgText = new CachedText((v) => String(v).padStart(3, '0'));
  const aoaText = new CachedText((v) => `AOA ${(v / 10).toFixed(1)}°`);
  const thrText = new CachedText((v) => `THR ${v}%`);
  const windText = new CachedText((v) => `${v} KT`);
  const gText = new CachedText((v) => `${(v / 10).toFixed(1)} G`);

  // Recent G envelope: track min/max, relax slowly back toward current.
  let gMin = 1;
  let gMax = 1;

  // --- halo-first drawing helpers (2px black under 1.5px green) ---

  function haloText(text: string, x: number, y: number, color: string): void {
    ctx.lineWidth = 3;
    ctx.strokeStyle = HALO;
    ctx.lineJoin = 'round';
    ctx.strokeText(text, x, y);
    ctx.fillStyle = color;
    ctx.fillText(text, x, y);
  }

  /** Stroke the current path twice: black halo then green. */
  function haloStroke(width: number, color: string): void {
    ctx.lineWidth = width + 2;
    ctx.strokeStyle = HALO;
    ctx.stroke();
    ctx.lineWidth = width;
    ctx.strokeStyle = color;
    ctx.stroke();
  }

  function box(x: number, y: number, bw: number, bh: number): void {
    ctx.beginPath();
    ctx.rect(x, y, bw, bh);
    haloStroke(1.5, GREEN);
  }

  function mono(px: number, bold: boolean): void {
    ctx.font = `${bold ? '700 ' : ''}${px}px 'B612 Mono', Consolas, monospace`;
  }

  /** G-meter scale position for g in [-1, 4] mapped across [x, x+bw]. */
  function gPos(x: number, bw: number, g: number): number {
    return x + ((Math.max(-1, Math.min(4, g)) + 1) / 5) * bw;
  }

  function draw(state: AircraftState, wind: WindConfig): void {
    ctx.clearRect(0, 0, w, h);
    ctx.textBaseline = 'middle';

    const cx = w / 2;
    const midY = h * 0.42;

    // ---- Heading tape (top center, ±40° window) ----
    {
      const tapeW = Math.min(w * 0.44, 560);
      const tapeY = Math.max(34, h * 0.05);
      const pxPerDeg = tapeW / 80;
      const hdg = state.headingDeg;
      ctx.save();
      ctx.beginPath();
      ctx.rect(cx - tapeW / 2, tapeY - fs * 1.9, tapeW, fs * 3);
      ctx.clip();
      mono(fs * 0.85, false);
      ctx.textAlign = 'center';
      const first = Math.ceil((hdg - 40) / 5) * 5;
      for (let d = first; d <= hdg + 40; d += 5) {
        const x = cx + (d - hdg) * pxPerDeg;
        const norm = ((d % 360) + 360) % 360;
        const major = norm % 10 === 0;
        ctx.beginPath();
        ctx.moveTo(x, tapeY);
        ctx.lineTo(x, tapeY - (major ? fs * 0.55 : fs * 0.3));
        haloStroke(1.2, GREEN);
        if (major) haloText(TAPE_LABELS[norm / 10], x, tapeY - fs * 1.15, GREEN);
      }
      ctx.restore();
      // Baseline + center caret + numeric readout below the tape.
      ctx.beginPath();
      ctx.moveTo(cx - tapeW / 2, tapeY);
      ctx.lineTo(cx + tapeW / 2, tapeY);
      haloStroke(1.2, GREEN);
      ctx.beginPath();
      ctx.moveTo(cx, tapeY + 2);
      ctx.lineTo(cx - fs * 0.35, tapeY + fs * 0.65);
      ctx.lineTo(cx + fs * 0.35, tapeY + fs * 0.65);
      ctx.closePath();
      haloStroke(1.2, GREEN);
      const bw = fs * 3.2;
      const bh = fs * 1.5;
      box(cx - bw / 2, tapeY + fs * 0.85, bw, bh);
      mono(fs, true);
      ctx.textAlign = 'center';
      haloText(hdgText.get(Math.round(hdg) % 360), cx, tapeY + fs * 0.85 + bh / 2 + 1, GREEN);
    }

    // ---- Airspeed box (left) ----
    const asiX = Math.max(fs * 5.5, w * 0.14);
    {
      const bw = fs * 4.6;
      const bh = fs * 1.9;
      box(asiX - bw, midY - bh / 2, bw, bh);
      // pointer nub toward center
      ctx.beginPath();
      ctx.moveTo(asiX, midY - fs * 0.4);
      ctx.lineTo(asiX + fs * 0.5, midY);
      ctx.lineTo(asiX, midY + fs * 0.4);
      haloStroke(1.5, GREEN);
      mono(fs * 1.25, true);
      ctx.textAlign = 'right';
      haloText(kiasText.get(Math.round(state.airspeedKIAS)), asiX - fs * 0.5, midY + 1, GREEN);
      mono(fs * 0.7, false);
      ctx.textAlign = 'left';
      haloText('KIAS', asiX - bw, midY - bh / 2 - fs * 0.6, GREEN);
    }

    // ---- Altitude box (right) ----
    const altX = Math.min(w - fs * 5.5, w * 0.86);
    {
      const bw = fs * 5.2;
      const bh = fs * 1.9;
      box(altX, midY - bh / 2, bw, bh);
      ctx.beginPath();
      ctx.moveTo(altX, midY - fs * 0.4);
      ctx.lineTo(altX - fs * 0.5, midY);
      ctx.lineTo(altX, midY + fs * 0.4);
      haloStroke(1.5, GREEN);
      mono(fs * 1.25, true);
      ctx.textAlign = 'left';
      haloText(altText.get(Math.round(state.altitudeMSLFt / 10) * 10), altX + fs * 0.5, midY + 1, GREEN);
      mono(fs * 0.7, false);
      ctx.textAlign = 'right';
      haloText('FT MSL', altX + bw, midY - bh / 2 - fs * 0.6, GREEN);
    }

    // ---- AoA readout (under airspeed box): green / amber / red ----
    {
      const color = state.stalled ? RED : state.stallWarning ? AMBER : GREEN;
      mono(fs * 0.9, true);
      ctx.textAlign = 'right';
      haloText(aoaText.get(Math.round(state.aoaDeg * 10)), asiX - fs * 0.5, midY + fs * 2.2, color);
    }

    // ---- Throttle % bar (below AoA, left) ----
    {
      const bw = fs * 4.6;
      const bh = fs * 0.55;
      const x = asiX - bw;
      const y = midY + fs * 3.2;
      ctx.beginPath();
      ctx.rect(x, y, bw, bh);
      haloStroke(1.2, GREEN);
      const t = Math.max(0, Math.min(1, state.throttle));
      if (t > 0) {
        ctx.fillStyle = GREEN;
        ctx.fillRect(x + 1.5, y + 1.5, (bw - 3) * t, bh - 3);
      }
      mono(fs * 0.75, false);
      ctx.textAlign = 'left';
      haloText(thrText.get(Math.round(t * 100)), x, y + bh + fs * 0.65, GREEN);
    }

    // ---- Wind arrow (under altitude box, right) ----
    {
      const r = fs * 1.15;
      const wx = altX + fs * 2.4;
      const wy = midY + fs * 3.2;
      ctx.beginPath();
      ctx.arc(wx, wy, r, 0, TWO_PI);
      haloStroke(1.2, GREEN);
      // Arrow points where the wind is blowing TOWARD, relative to our nose.
      const rel = (wind.directionDeg + 180 - state.headingDeg) * DEG;
      ctx.save();
      ctx.translate(wx, wy);
      ctx.rotate(rel);
      ctx.beginPath();
      ctx.moveTo(0, r * 0.55);
      ctx.lineTo(0, -r * 0.55);
      ctx.moveTo(-r * 0.3, -r * 0.15);
      ctx.lineTo(0, -r * 0.55);
      ctx.lineTo(r * 0.3, -r * 0.15);
      haloStroke(1.5, GREEN);
      ctx.restore();
      mono(fs * 0.75, false);
      ctx.textAlign = 'center';
      haloText(windText.get(Math.round(wind.speedKts)), wx, wy + r + fs * 0.7, GREEN);
    }

    // ---- Mini G-meter (bottom right of the wind arrow) ----
    {
      const bw = fs * 5;
      const x = altX;
      const y = midY + fs * 6;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + bw, y);
      haloStroke(1.2, GREEN);
      // Scale ticks at -1..4 G.
      for (let g = -1; g <= 4; g++) {
        ctx.beginPath();
        ctx.moveTo(gPos(x, bw, g), y);
        ctx.lineTo(gPos(x, bw, g), y - fs * 0.3);
        haloStroke(1, GREEN);
      }
      // Recent min/max envelope ticks (amber), current G caret.
      ctx.beginPath();
      ctx.moveTo(gPos(x, bw, gMin), y);
      ctx.lineTo(gPos(x, bw, gMin), y + fs * 0.35);
      haloStroke(1.2, AMBER);
      ctx.beginPath();
      ctx.moveTo(gPos(x, bw, gMax), y);
      ctx.lineTo(gPos(x, bw, gMax), y + fs * 0.35);
      haloStroke(1.2, AMBER);
      const gx = gPos(x, bw, state.gForce);
      ctx.beginPath();
      ctx.moveTo(gx, y - fs * 0.15);
      ctx.lineTo(gx - fs * 0.25, y - fs * 0.6);
      ctx.lineTo(gx + fs * 0.25, y - fs * 0.6);
      ctx.closePath();
      haloStroke(1.2, GREEN);
      mono(fs * 0.75, false);
      ctx.textAlign = 'left';
      haloText(gText.get(Math.round(state.gForce * 10)), x, y + fs * 1.1, GREEN);
    }
  }

  function update(state: AircraftState, wind: WindConfig, dt: number): void {
    if (!visible) return;
    // Track the recent G envelope every frame; relax toward current slowly.
    const g = state.gForce;
    const relax = 1 - Math.exp(-dt / 6); // ~6 s memory
    if (g < gMin) gMin = g;
    else gMin += (g - gMin) * relax;
    if (g > gMax) gMax = g;
    else gMax += (g - gMax) * relax;

    redrawAcc += dt;
    if (redrawAcc < REDRAW_DT) return;
    redrawAcc %= REDRAW_DT;
    if (document.hidden) return;
    draw(state, wind);
  }

  function setVisible(v: boolean): void {
    if (v === visible) return;
    visible = v;
    container.hidden = !v;
    if (v) {
      resize(); // viewport may have changed while hidden
      redrawAcc = REDRAW_DT;
    }
  }

  return { update, setVisible };
}
