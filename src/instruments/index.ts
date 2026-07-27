// OpenSkies — instrument panel (Agent C).
// One DPR-aware 2D canvas mounted as a bottom-center strip. Classic six-pack
// (two rows of three) plus a right cluster: tachometer, flap position, gear
// lights, stall warning light. All gauges are driven only from the
// AircraftState passed to update(); needles slew first-order toward targets.
//
// Render strategy: static layers (faces, arcs, ticks, bezels, cards) are
// pre-rendered once per resize to offscreen canvases; the per-frame pass is
// static blits + dynamic needles/cards, throttled to <= 30 Hz, skipped
// entirely while hidden. No per-frame object allocations (cached strings).

import type { AircraftState } from '../types';

// ---------------------------------------------------------------------------
// Constants & palette
// ---------------------------------------------------------------------------

const REDRAW_DT = 1 / 30; // max redraw rate, seconds
const TWO_PI = Math.PI * 2;
const DEG = Math.PI / 180;

const FACE = '#0C0F12';
const MARK = '#E6EBF0'; // white markings
const MARK_DIM = '#8A95A1';
const ARC_GREEN = '#38B75B';

function cssVar(name: string, fallback: string): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

// Needle slew time constants (s) — instrument-plausible, never snapping.
const TAU = {
  asi: 0.25,
  alt: 0.35,
  vsi: 0.6,
  hdg: 0.25,
  pitch: 0.12,
  roll: 0.12,
  turn: 0.45,
  ball: 0.3,
  rpm: 0.3,
  flaps: 0.35,
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function get2d(c: HTMLCanvasElement): CanvasRenderingContext2D {
  const g = c.getContext('2d');
  if (!g) throw new Error('2d context unavailable');
  return g;
}

function makeLayer(w: number, h: number, dpr: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * dpr));
  c.height = Math.max(1, Math.round(h * dpr));
  const g = get2d(c);
  g.scale(dpr, dpr);
  return [c, g];
}

/** Cached numeric -> string formatting so the redraw loop allocates nothing
 *  unless the displayed value actually changed. */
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

/** First-order slew toward target. k must be 1 - exp(-dt/tau). */
function slew(cur: number, target: number, k: number): number {
  return cur + (target - cur) * k;
}

/** Frame-rate-independent smoothing gain for time constant tau. */
function kOf(dt: number, tau: number): number {
  return 1 - Math.exp(-dt / tau);
}

/** Slew an angle in degrees along the shortest arc (for the heading card). */
function slewAngleDeg(cur: number, target: number, k: number): number {
  let d = (target - cur) % 360;
  if (d > 180) d -= 360;
  else if (d < -180) d += 360;
  let n = cur + d * k;
  n %= 360;
  if (n < 0) n += 360;
  return n;
}

/** Draw a tapered needle pointing along angle `a` (canvas radians). */
function drawNeedle(
  g: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  a: number,
  len: number,
  tail: number,
  halfW: number,
  color: string,
): void {
  g.save();
  g.translate(cx, cy);
  g.rotate(a);
  g.fillStyle = color;
  g.beginPath();
  g.moveTo(-tail, -halfW);
  g.lineTo(len * 0.72, -halfW);
  g.lineTo(len, 0);
  g.lineTo(len * 0.72, halfW);
  g.lineTo(-tail, halfW);
  g.closePath();
  g.fill();
  g.restore();
}

function drawHubCap(g: CanvasRenderingContext2D, cx: number, cy: number, r: number): void {
  g.fillStyle = '#1B2129';
  g.beginPath();
  g.arc(cx, cy, r, 0, TWO_PI);
  g.fill();
  g.strokeStyle = '#313A44';
  g.lineWidth = 1;
  g.stroke();
}

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

interface Layout {
  w: number; // canvas CSS width
  h: number; // canvas CSS height (panel strip height)
  pad: number;
  s: number; // six-pack gauge cell size (square)
  cells: Array<{ x: number; y: number }>; // 6 cells, row-major
  cluster: { x: number; y: number; w: number; h: number }; // right cluster column
}

function computeLayout(): Layout {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  // Bottom strip: ~24% of viewport height (spec 22–26%), with a sane floor.
  let h = Math.round(Math.min(Math.max(vh * 0.24, 140), vh * 0.26));
  const build = (hh: number): Layout => {
    const pad = Math.max(4, Math.round(hh * 0.045));
    const s = Math.floor((hh - 3 * pad) / 2);
    const clusterW = s;
    const w = 5 * pad + 3 * s + clusterW;
    const cells: Array<{ x: number; y: number }> = [];
    for (let i = 0; i < 6; i++) {
      const col = i % 3;
      const row = (i / 3) | 0;
      cells.push({ x: pad + col * (s + pad), y: pad + row * (s + pad) });
    }
    return {
      w,
      h: hh,
      pad,
      s,
      cells,
      cluster: { x: 4 * pad + 3 * s, y: pad, w: clusterW, h: 2 * s + pad },
    };
  };
  let layout = build(h);
  const maxW = Math.floor(vw * 0.94);
  if (layout.w > maxW) {
    h = Math.max(90, Math.floor(h * (maxW / layout.w)));
    layout = build(h);
  }
  return layout;
}

// ---------------------------------------------------------------------------
// Static layer builders (run only on resize)
// ---------------------------------------------------------------------------

/** Bezel + dark face shared by all round gauges. Returns face radius. */
function paintBezel(g: CanvasRenderingContext2D, s: number): number {
  const c = s / 2;
  const rOuter = s * 0.485;
  const rFace = s * 0.43;
  g.fillStyle = '#1B2129'; // --panel-raised bezel
  g.beginPath();
  g.arc(c, c, rOuter, 0, TWO_PI);
  g.fill();
  g.strokeStyle = '#313A44'; // --line rim
  g.lineWidth = 1;
  g.stroke();
  g.fillStyle = FACE;
  g.beginPath();
  g.arc(c, c, rFace, 0, TWO_PI);
  g.fill();
  g.strokeStyle = '#232B34';
  g.stroke();
  return rFace;
}

function gaugeLabel(g: CanvasRenderingContext2D, s: number, top: string, bottom: string): void {
  const c = s / 2;
  g.fillStyle = MARK_DIM;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.font = `${Math.max(7, Math.round(s * 0.062))}px B612, system-ui, sans-serif`;
  if (top) g.fillText(top, c, c - s * 0.15);
  if (bottom) g.fillText(bottom, c, c + s * 0.17);
}

function tickAt(
  g: CanvasRenderingContext2D,
  c: number,
  aDeg: number,
  rOuter: number,
  len: number,
  w: number,
  color: string,
): void {
  const a = aDeg * DEG;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  g.strokeStyle = color;
  g.lineWidth = w;
  g.beginPath();
  g.moveTo(c + cos * (rOuter - len), c + sin * (rOuter - len));
  g.lineTo(c + cos * rOuter, c + sin * rOuter);
  g.stroke();
}

function numeralAt(
  g: CanvasRenderingContext2D,
  c: number,
  aDeg: number,
  r: number,
  text: string,
  px: number,
): void {
  const a = aDeg * DEG;
  g.fillStyle = MARK;
  g.font = `${px}px 'B612 Mono', Consolas, monospace`;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(text, c + Math.cos(a) * r, c + Math.sin(a) * r);
}

// --- Airspeed: 0..200 kts over 340°, 0 at 12 o'clock ---
const ASI_MIN = 0;
const ASI_MAX = 200;
const asiAngle = (v: number): number => -90 + ((v - ASI_MIN) / (ASI_MAX - ASI_MIN)) * 340;

function buildASI(s: number, dpr: number, caution: string, warning: string): HTMLCanvasElement {
  const [cnv, g] = makeLayer(s, s, dpr);
  const r = paintBezel(g, s);
  const c = s / 2;
  const arc = (from: number, to: number, radius: number, w: number, color: string): void => {
    g.strokeStyle = color;
    g.lineWidth = w;
    g.beginPath();
    g.arc(c, c, radius, asiAngle(from) * DEG, asiAngle(to) * DEG);
    g.stroke();
  };
  // Arcs (C172-class): white 40–85 flap range (inner), green 48–129,
  // yellow 129–163, red line at Vne 163.
  arc(48, 129, r * 0.9, r * 0.075, ARC_GREEN);
  arc(129, 163, r * 0.9, r * 0.075, caution);
  arc(40, 85, r * 0.8, r * 0.075, MARK);
  tickAt(g, c, asiAngle(163), r * 0.98, r * 0.24, Math.max(2, r * 0.05), warning);
  // Ticks + numerals
  for (let v = 0; v <= ASI_MAX; v += 10) {
    const major = v % 20 === 0;
    tickAt(g, c, asiAngle(v), r * 0.98, major ? r * 0.14 : r * 0.09, major ? 1.5 : 1, MARK);
  }
  for (let v = 0; v <= ASI_MAX; v += 20) {
    numeralAt(g, c, asiAngle(v), r * 0.62, String(v), Math.max(7, r * 0.16));
  }
  gaugeLabel(g, s, 'AIRSPEED', 'KNOTS');
  return cnv;
}

// --- Attitude: rotating/translating horizon card + fixed overlay ---

function buildAICard(s: number, dpr: number, pxPerDeg: number, sky: string, earth: string): HTMLCanvasElement {
  const size = Math.ceil(s * 2.6); // covers rotation + pitch translation
  const [cnv, g] = makeLayer(size, size, dpr);
  const c = size / 2;
  g.fillStyle = sky;
  g.fillRect(0, 0, size, c);
  g.fillStyle = earth;
  g.fillRect(0, c, size, size - c);
  g.strokeStyle = MARK;
  g.lineWidth = 1.5;
  g.beginPath();
  g.moveTo(0, c);
  g.lineTo(size, c);
  g.stroke();
  // Pitch ladder every 5°, numerals every 10°.
  g.textAlign = 'left';
  g.textBaseline = 'middle';
  g.font = `${Math.max(6, Math.round(s * 0.07))}px 'B612 Mono', Consolas, monospace`;
  for (let p = -40; p <= 40; p += 5) {
    if (p === 0) continue;
    const y = c - p * pxPerDeg;
    const half = p % 10 === 0 ? s * 0.14 : s * 0.075;
    g.strokeStyle = MARK;
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(c - half, y);
    g.lineTo(c + half, y);
    g.stroke();
    if (p % 10 === 0) {
      g.fillStyle = MARK;
      g.fillText(String(Math.abs(p)), c + half + s * 0.03, y);
      g.textAlign = 'right';
      g.fillText(String(Math.abs(p)), c - half - s * 0.03, y);
      g.textAlign = 'left';
    }
  }
  return cnv;
}

function buildAIOverlay(s: number, dpr: number): HTMLCanvasElement {
  const [cnv, g] = makeLayer(s, s, dpr);
  const c = s / 2;
  const r = s * 0.43;
  // Ring that masks the square card edges back to the bezel.
  g.strokeStyle = '#1B2129';
  g.lineWidth = s * 0.12;
  g.beginPath();
  g.arc(c, c, r + s * 0.055, 0, TWO_PI);
  g.stroke();
  g.strokeStyle = '#313A44';
  g.lineWidth = 1;
  g.beginPath();
  g.arc(c, c, s * 0.485, 0, TWO_PI);
  g.stroke();
  g.beginPath();
  g.arc(c, c, r, 0, TWO_PI);
  g.stroke();
  // Bank marks at 0, ±10, ±20, ±30, ±60 (from straight up).
  for (const b of [0, 10, -10, 20, -20, 30, -30, 60, -60]) {
    const long = b === 0 || Math.abs(b) === 30 || Math.abs(b) === 60;
    tickAt(g, c, -90 + b, r, long ? r * 0.14 : r * 0.08, long ? 2 : 1.2, MARK);
  }
  // Fixed reference triangle at top (points down at the bank pointer).
  g.fillStyle = MARK;
  g.beginPath();
  g.moveTo(c, c - r * 0.78);
  g.lineTo(c - r * 0.07, c - r * 0.92);
  g.lineTo(c + r * 0.07, c - r * 0.92);
  g.closePath();
  g.fill();
  // Fixed miniature aircraft symbol.
  g.strokeStyle = '#FFB547';
  g.lineWidth = Math.max(2, s * 0.02);
  g.lineCap = 'round';
  g.beginPath();
  g.moveTo(c - r * 0.52, c);
  g.lineTo(c - r * 0.18, c);
  g.lineTo(c - r * 0.1, c + r * 0.08);
  g.moveTo(c + r * 0.52, c);
  g.lineTo(c + r * 0.18, c);
  g.lineTo(c + r * 0.1, c + r * 0.08);
  g.stroke();
  g.fillStyle = '#FFB547';
  g.beginPath();
  g.arc(c, c, Math.max(1.6, s * 0.014), 0, TWO_PI);
  g.fill();
  return cnv;
}

// --- Altimeter ---
const altAngle = (frac: number): number => (-90 + frac * 360) * DEG;

function buildALT(s: number, dpr: number): HTMLCanvasElement {
  const [cnv, g] = makeLayer(s, s, dpr);
  const r = paintBezel(g, s);
  const c = s / 2;
  for (let i = 0; i < 50; i++) {
    const major = i % 5 === 0;
    tickAt(g, c, -90 + i * 7.2, r * 0.98, major ? r * 0.14 : r * 0.08, major ? 1.5 : 1, MARK);
  }
  for (let d = 0; d < 10; d++) {
    numeralAt(g, c, -90 + d * 36, r * 0.66, String(d), Math.max(7, r * 0.17));
  }
  gaugeLabel(g, s, 'ALTITUDE', '');
  g.fillStyle = MARK_DIM;
  g.font = `${Math.max(6, Math.round(s * 0.052))}px B612, system-ui, sans-serif`;
  g.fillText('100 FEET', c, c - s * 0.1);
  // Digital readout box (value painted dynamically).
  const bw = s * 0.34;
  const bh = s * 0.11;
  g.fillStyle = '#06080A';
  g.fillRect(c - bw / 2, c + s * 0.12, bw, bh);
  g.strokeStyle = '#313A44';
  g.lineWidth = 1;
  g.strokeRect(c - bw / 2, c + s * 0.12, bw, bh);
  return cnv;
}

// --- Turn coordinator ---

function buildTC(s: number, dpr: number): HTMLCanvasElement {
  const [cnv, g] = makeLayer(s, s, dpr);
  const r = paintBezel(g, s);
  const c = s / 2;
  // Standard-rate marks: level hashes plus L/R hashes at ±20° bank of the
  // miniature aircraft (needle tip radius).
  for (const b of [0, 180, 20, 160]) {
    // 0/180 = level reference, 20/160 = standard-rate (3°/s) indices
    tickAt(g, c, b, r * 0.9, r * 0.14, 2, MARK);
  }
  g.fillStyle = MARK;
  g.font = `${Math.max(6, Math.round(s * 0.06))}px B612, system-ui, sans-serif`;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText('L', c - r * 0.68, c + r * 0.42);
  g.fillText('R', c + r * 0.68, c + r * 0.42);
  gaugeLabel(g, s, 'TURN COORD', '');
  g.fillStyle = MARK_DIM;
  g.font = `${Math.max(6, Math.round(s * 0.05))}px B612, system-ui, sans-serif`;
  g.fillText('2 MIN', c, c + r * 0.86);
  // Inclinometer tube (curved), ball drawn dynamically.
  const R = r * 1.7;
  const ccy = c + r * 0.62 - R; // center of curvature (above), tube sags down
  g.strokeStyle = '#232B34';
  g.lineWidth = r * 0.17;
  g.lineCap = 'round';
  g.beginPath();
  g.arc(c, ccy, R, (90 - 16) * DEG, (90 + 16) * DEG);
  g.stroke();
  g.strokeStyle = MARK;
  g.lineWidth = 1.2;
  for (const t of [-3.2, 3.2]) {
    const a = (90 + t) * DEG;
    const x = c + Math.cos(a) * R;
    const y = ccy + Math.sin(a) * R;
    const nx = Math.cos(a);
    const ny = Math.sin(a);
    g.beginPath();
    g.moveTo(x - nx * r * 0.09, y - ny * r * 0.09);
    g.lineTo(x + nx * r * 0.09, y + ny * r * 0.09);
    g.stroke();
  }
  return cnv;
}

// --- Heading indicator: static bezel + rotating card + overlay ---

const HDG_LABELS = ['N', '3', '6', 'E', '12', '15', 'S', '21', '24', 'W', '30', '33'];

function buildHDGFace(s: number, dpr: number): HTMLCanvasElement {
  const [cnv, g] = makeLayer(s, s, dpr);
  paintBezel(g, s);
  return cnv;
}

function buildHDGCard(s: number, dpr: number): HTMLCanvasElement {
  const [cnv, g] = makeLayer(s, s, dpr);
  const c = s / 2;
  const r = s * 0.43;
  g.fillStyle = FACE;
  g.beginPath();
  g.arc(c, c, r, 0, TWO_PI);
  g.fill();
  for (let d = 0; d < 360; d += 5) {
    const major = d % 10 === 0;
    tickAt(g, c, d - 90, r * 0.98, major ? r * 0.12 : r * 0.07, major ? 1.3 : 1, MARK);
  }
  const px = Math.max(7, r * 0.16);
  for (let i = 0; i < 12; i++) {
    const a = i * 30; // heading value
    g.save();
    g.translate(c, c);
    g.rotate(a * DEG);
    g.fillStyle = i % 3 === 0 ? MARK : MARK_DIM;
    g.font = `${i % 3 === 0 ? Math.round(px * 1.15) : Math.round(px)}px 'B612 Mono', Consolas, monospace`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(HDG_LABELS[i], 0, -r * 0.72);
    g.restore();
  }
  return cnv;
}

function buildHDGOverlay(s: number, dpr: number): HTMLCanvasElement {
  const [cnv, g] = makeLayer(s, s, dpr);
  const c = s / 2;
  const r = s * 0.43;
  // Lubber line at top.
  g.fillStyle = '#FFB547';
  g.beginPath();
  g.moveTo(c, c - r * 0.82);
  g.lineTo(c - r * 0.06, c - r * 1.0);
  g.lineTo(c + r * 0.06, c - r * 1.0);
  g.closePath();
  g.fill();
  // Fixed miniature airplane, nose up.
  g.strokeStyle = MARK;
  g.lineWidth = Math.max(1.5, s * 0.014);
  g.lineCap = 'round';
  g.beginPath();
  g.moveTo(c, c - r * 0.32);
  g.lineTo(c, c + r * 0.28);
  g.moveTo(c - r * 0.26, c);
  g.lineTo(c + r * 0.26, c);
  g.moveTo(c - r * 0.12, c + r * 0.24);
  g.lineTo(c + r * 0.12, c + r * 0.24);
  g.stroke();
  return cnv;
}

// --- Vertical speed: -2000..+2000 fpm, 0 at 9 o'clock ---
const vsiAngle = (v: number): number => {
  const c = Math.max(-2000, Math.min(2000, v));
  return 180 + (c / 2000) * 160;
};

function buildVSI(s: number, dpr: number): HTMLCanvasElement {
  const [cnv, g] = makeLayer(s, s, dpr);
  const r = paintBezel(g, s);
  const c = s / 2;
  for (let v = -2000; v <= 2000; v += 100) {
    const major = v % 500 === 0;
    tickAt(g, c, vsiAngle(v), r * 0.98, major ? r * 0.14 : r * 0.08, major ? 1.5 : 1, MARK);
  }
  for (let v = -2000; v <= 2000; v += 500) {
    numeralAt(g, c, vsiAngle(v), r * 0.68, String(Math.abs(v) / 100), Math.max(7, r * 0.15));
  }
  gaugeLabel(g, s, 'VERT SPEED', 'FPM ×100');
  g.fillStyle = MARK_DIM;
  g.font = `${Math.max(6, Math.round(s * 0.055))}px B612, system-ui, sans-serif`;
  g.textAlign = 'center';
  g.fillText('UP', c - s * 0.24, c - s * 0.13);
  g.fillText('DN', c - s * 0.24, c + s * 0.13);
  return cnv;
}

// --- Tachometer: 0..3000 RPM over 300°, gap at bottom ---
const tachAngle = (v: number): number => 120 + (Math.max(0, Math.min(3000, v)) / 3000) * 300;

function buildTach(s: number, dpr: number, warning: string): HTMLCanvasElement {
  const [cnv, g] = makeLayer(s, s, dpr);
  const r = paintBezel(g, s);
  const c = s / 2;
  g.strokeStyle = ARC_GREEN;
  g.lineWidth = r * 0.075;
  g.beginPath();
  g.arc(c, c, r * 0.9, tachAngle(2100) * DEG, tachAngle(2700) * DEG);
  g.stroke();
  tickAt(g, c, tachAngle(2700), r * 0.98, r * 0.24, Math.max(2, r * 0.05), warning);
  for (let v = 0; v <= 3000; v += 100) {
    const major = v % 500 === 0;
    tickAt(g, c, tachAngle(v), r * 0.98, major ? r * 0.13 : r * 0.07, major ? 1.4 : 1, MARK);
  }
  for (let v = 0; v <= 3000; v += 500) {
    numeralAt(g, c, tachAngle(v), r * 0.64, String(v / 100), Math.max(7, r * 0.15));
  }
  gaugeLabel(g, s, 'RPM', '×100');
  return cnv;
}

// --- Right-cluster bottom cell: flap scale + gear/stall labels ---

function buildCluster(w: number, h: number, dpr: number): HTMLCanvasElement {
  const [cnv, g] = makeLayer(w, h, dpr);
  const labelPx = Math.max(7, Math.round(h * 0.09));
  g.fillStyle = MARK_DIM;
  g.font = `${labelPx}px B612, system-ui, sans-serif`;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  // Flap scale (left 45%): vertical track with 0/10/20/30 marks.
  const fx = w * 0.24;
  g.fillText('FLAP', fx, h * 0.09);
  const top = h * 0.2;
  const bot = h * 0.92;
  g.strokeStyle = MARK;
  g.lineWidth = 1.2;
  g.beginPath();
  g.moveTo(fx, top);
  g.lineTo(fx, bot);
  g.stroke();
  g.font = `${Math.max(7, Math.round(h * 0.085))}px 'B612 Mono', Consolas, monospace`;
  g.textAlign = 'left';
  for (let d = 0; d <= 3; d++) {
    const y = top + ((bot - top) * d) / 3;
    g.strokeStyle = MARK;
    g.beginPath();
    g.moveTo(fx, y);
    g.lineTo(fx + w * 0.06, y);
    g.stroke();
    g.fillStyle = MARK;
    g.fillText(String(d * 10), fx + w * 0.09, y);
  }
  // Gear label (right side); lights + stall light are dynamic.
  g.fillStyle = MARK_DIM;
  g.font = `${labelPx}px B612, system-ui, sans-serif`;
  g.textAlign = 'center';
  g.fillText('GEAR', w * 0.72, h * 0.09);
  return cnv;
}

// ---------------------------------------------------------------------------
// Panel factory
// ---------------------------------------------------------------------------

export function createInstrumentPanel(container: HTMLElement): {
  update(state: AircraftState, dt: number): void;
  setVisible(v: boolean): void;
} {
  const skyColor = cssVar('--sky', '#3E7CC2');
  const earthColor = cssVar('--earth', '#7A5230');
  const caution = cssVar('--caution', '#FFB547');
  const warning = cssVar('--warning', '#FF4D4D');
  const panelBg = cssVar('--panel', '#101418');

  // Bottom-center strip wrapper. The container is a full-screen overlay with
  // pointer-events: none; the panel is purely visual, so it stays that way.
  const wrap = document.createElement('div');
  wrap.style.cssText =
    'position:absolute;left:50%;bottom:0;transform:translateX(-50%);' +
    `background:${panelBg};border:1px solid #313A44;border-bottom:none;` +
    'border-radius:6px 6px 0 0;box-shadow:inset 0 1px 0 rgb(255 255 255 / 0.07);' +
    'line-height:0;';
  const canvas = document.createElement('canvas');
  canvas.style.display = 'block';
  wrap.appendChild(canvas);
  container.appendChild(wrap);
  const ctx = get2d(canvas);

  // --- static layers (rebuilt on resize) ---
  let L = computeLayout();
  let dpr = Math.max(1, window.devicePixelRatio || 1);
  let pxPerDeg = 1;
  let stASI: HTMLCanvasElement;
  let stAICard: HTMLCanvasElement;
  let stAIOverlay: HTMLCanvasElement;
  let stALT: HTMLCanvasElement;
  let stTC: HTMLCanvasElement;
  let stHDGFace: HTMLCanvasElement;
  let stHDGCard: HTMLCanvasElement;
  let stHDGOverlay: HTMLCanvasElement;
  let stVSI: HTMLCanvasElement;
  let stTach: HTMLCanvasElement;
  let stCluster: HTMLCanvasElement;
  let clusterCellH = 0;

  function rebuild(): void {
    L = computeLayout();
    dpr = Math.max(1, window.devicePixelRatio || 1);
    canvas.style.width = `${L.w}px`;
    canvas.style.height = `${L.h}px`;
    canvas.width = Math.round(L.w * dpr);
    canvas.height = Math.round(L.h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const s = L.s;
    pxPerDeg = (s * 0.43) / 28; // ~28° of pitch spans the face radius
    stASI = buildASI(s, dpr, caution, warning);
    stAICard = buildAICard(s, dpr, pxPerDeg, skyColor, earthColor);
    stAIOverlay = buildAIOverlay(s, dpr);
    stALT = buildALT(s, dpr);
    stTC = buildTC(s, dpr);
    stHDGFace = buildHDGFace(s, dpr);
    stHDGCard = buildHDGCard(s, dpr);
    stHDGOverlay = buildHDGOverlay(s, dpr);
    stVSI = buildVSI(s, dpr);
    stTach = buildTach(s, dpr, warning);
    clusterCellH = L.cluster.h - s - L.pad; // area below the tach
    stCluster = buildCluster(L.cluster.w, clusterCellH, dpr);
    needsRedraw = true;
  }

  // --- smoothed (displayed) values; targets come from AircraftState ---
  const disp = {
    asi: 0,
    alt: 0,
    vsi: 0,
    hdg: 0,
    pitch: 0,
    roll: 0,
    turn: 0,
    ball: 0,
    rpm: 0,
    flaps: 0,
  };

  const altText = new CachedText((v) => String(Math.round(v / 10) * 10).padStart(5, '0'));

  let visible = !container.hidden;
  let redrawAcc = REDRAW_DT; // draw immediately on first visible update
  let blinkT = 0;
  let needsRedraw = true;

  window.addEventListener('resize', () => {
    rebuild();
  });
  rebuild();

  function draw(state: AircraftState): void {
    const s = L.s;
    const half = s / 2;
    ctx.clearRect(0, 0, L.w, L.h);
    ctx.fillStyle = FACE;
    ctx.fillRect(0, 0, L.w, L.h);

    // ---- 1. Airspeed ----
    {
      const { x, y } = L.cells[0];
      ctx.drawImage(stASI, x, y, s, s);
      const r = s * 0.43;
      drawNeedle(ctx, x + half, y + half, asiAngle(disp.asi) * DEG, r * 0.9, r * 0.18, Math.max(1.4, r * 0.045), MARK);
      drawHubCap(ctx, x + half, y + half, r * 0.09);
    }

    // ---- 2. Attitude ----
    {
      const { x, y } = L.cells[1];
      const cx = x + half;
      const cy = y + half;
      const r = s * 0.43;
      const cardS = Math.ceil(s * 2.6);
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, TWO_PI);
      ctx.clip();
      ctx.translate(cx, cy);
      ctx.rotate(-disp.roll * DEG);
      // Bank pointer (rotates with the card, aligns with fixed triangle).
      ctx.fillStyle = MARK;
      ctx.beginPath();
      ctx.moveTo(0, -r * 0.78);
      ctx.lineTo(-r * 0.06, -r * 0.64);
      ctx.lineTo(r * 0.06, -r * 0.64);
      ctx.closePath();
      const pitchClamped = Math.max(-40, Math.min(40, disp.pitch));
      ctx.translate(0, pitchClamped * pxPerDeg);
      ctx.drawImage(stAICard, -cardS / 2, -cardS / 2, cardS, cardS);
      ctx.translate(0, -pitchClamped * pxPerDeg);
      ctx.fill(); // bank pointer above the card
      ctx.restore();
      ctx.drawImage(stAIOverlay, x, y, s, s);
    }

    // ---- 3. Altimeter ----
    {
      const { x, y } = L.cells[2];
      const cx = x + half;
      const cy = y + half;
      const r = s * 0.43;
      const alt = Math.max(0, disp.alt);
      ctx.fillStyle = MARK;
      ctx.font = `${Math.max(7, Math.round(s * 0.085))}px 'B612 Mono', Consolas, monospace`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(altText.get(Math.round(alt / 10) * 10), cx, cy + s * 0.12 + s * 0.055);
      // 10 000 ft needle (thin, outer triangle tip)
      drawNeedle(ctx, cx, cy, altAngle((alt % 100000) / 100000), r * 0.95, r * 0.1, 1, MARK_DIM);
      // 1 000 ft needle (short, fat)
      drawNeedle(ctx, cx, cy, altAngle((alt % 10000) / 10000), r * 0.55, r * 0.14, Math.max(2, r * 0.07), MARK);
      // 100 ft needle (long)
      drawNeedle(ctx, cx, cy, altAngle((alt % 1000) / 1000), r * 0.88, r * 0.16, Math.max(1.4, r * 0.04), MARK);
      drawHubCap(ctx, cx, cy, r * 0.08);
    }

    // ---- 4. Turn coordinator ----
    {
      const { x, y } = L.cells[3];
      const cx = x + half;
      const cy = y + half;
      const r = s * 0.43;
      ctx.drawImage(stTC, x, y, s, s);
      // Miniature aircraft banks toward the standard-rate marks (±20° at 3°/s).
      const bank = Math.max(-40, Math.min(40, (disp.turn / 3) * 20));
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(bank * DEG);
      ctx.strokeStyle = MARK;
      ctx.lineWidth = Math.max(2, s * 0.022);
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(-r * 0.72, 0);
      ctx.lineTo(r * 0.72, 0);
      ctx.moveTo(0, -r * 0.06);
      ctx.lineTo(0, r * 0.1);
      ctx.stroke();
      ctx.fillStyle = MARK;
      ctx.beginPath();
      ctx.arc(0, 0, Math.max(2, s * 0.03), 0, TWO_PI);
      ctx.fill();
      ctx.restore();
      // Inclinometer ball.
      const R = r * 1.7;
      const ccy = cy + r * 0.62 - R;
      const a = (90 + Math.max(-1, Math.min(1, disp.ball)) * 12) * DEG;
      ctx.fillStyle = MARK;
      ctx.beginPath();
      ctx.arc(cx + Math.cos(a) * R, ccy + Math.sin(a) * R, r * 0.065, 0, TWO_PI);
      ctx.fill();
    }

    // ---- 5. Heading indicator ----
    {
      const { x, y } = L.cells[4];
      const cx = x + half;
      const cy = y + half;
      ctx.drawImage(stHDGFace, x, y, s, s);
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(-disp.hdg * DEG);
      ctx.drawImage(stHDGCard, -half, -half, s, s);
      ctx.restore();
      ctx.drawImage(stHDGOverlay, x, y, s, s);
    }

    // ---- 6. Vertical speed ----
    {
      const { x, y } = L.cells[5];
      ctx.drawImage(stVSI, x, y, s, s);
      const r = s * 0.43;
      drawNeedle(ctx, x + half, y + half, vsiAngle(disp.vsi) * DEG, r * 0.9, r * 0.18, Math.max(1.4, r * 0.045), MARK);
      drawHubCap(ctx, x + half, y + half, r * 0.09);
    }

    // ---- Right cluster: tachometer ----
    {
      const tx = L.cluster.x;
      const ty = L.cluster.y;
      ctx.drawImage(stTach, tx, ty, s, s);
      const r = s * 0.43;
      drawNeedle(ctx, tx + half, ty + half, tachAngle(disp.rpm) * DEG, r * 0.9, r * 0.18, Math.max(1.4, r * 0.045), MARK);
      drawHubCap(ctx, tx + half, ty + half, r * 0.09);
    }

    // ---- Right cluster: flaps, gear lights, stall light ----
    {
      const bx = L.cluster.x;
      const by = L.cluster.y + s + L.pad;
      const bw = L.cluster.w;
      const bh = clusterCellH;
      ctx.drawImage(stCluster, bx, by, bw, bh);
      // Flap pointer along the left track.
      const fx = bx + bw * 0.24;
      const top = by + bh * 0.2;
      const bot = by + bh * 0.92;
      const fy = top + ((bot - top) * Math.max(0, Math.min(3, disp.flaps))) / 3;
      ctx.fillStyle = MARK;
      ctx.beginPath();
      ctx.moveTo(fx - bw * 0.03, fy);
      ctx.lineTo(fx - bw * 0.14, fy - bh * 0.045);
      ctx.lineTo(fx - bw * 0.14, fy + bh * 0.045);
      ctx.closePath();
      ctx.fill();
      // Gear lights: three green when down, unlit outlines when up.
      const lr = Math.min(bw, bh) * 0.07;
      const ly = by + bh * 0.28;
      for (let i = 0; i < 3; i++) {
        const lx = bx + bw * (0.58 + i * 0.14);
        ctx.beginPath();
        ctx.arc(lx, ly, lr, 0, TWO_PI);
        if (state.gearDown) {
          ctx.fillStyle = ARC_GREEN;
          ctx.fill();
        } else {
          ctx.fillStyle = '#151A20';
          ctx.fill();
          ctx.strokeStyle = '#313A44';
          ctx.lineWidth = 1;
          ctx.stroke();
        }
      }
      // Stall warning light: lit on stallWarning, blinking ~3 Hz when stalled.
      const lit = state.stalled ? blinkT % 0.34 < 0.17 : state.stallWarning;
      const sw = bw * 0.42;
      const sh = bh * 0.2;
      const sx = bx + bw * 0.51;
      const sy = by + bh * 0.5;
      ctx.fillStyle = lit ? warning : '#1A0F10';
      ctx.fillRect(sx, sy, sw, sh);
      ctx.strokeStyle = lit ? warning : '#313A44';
      ctx.lineWidth = 1;
      ctx.strokeRect(sx, sy, sw, sh);
      ctx.fillStyle = lit ? '#14060A' : '#5A3030';
      ctx.font = `${Math.max(7, Math.round(sh * 0.5))}px B612, system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('STALL', sx + sw / 2, sy + sh / 2 + 0.5);
    }
  }

  function update(state: AircraftState, dt: number): void {
    if (!visible) return;
    blinkT += dt;

    // First-order needle slew every frame (smoothness), redraw at <= 30 Hz.
    disp.asi = slew(disp.asi, state.airspeedKIAS, kOf(dt, TAU.asi));
    disp.alt = slew(disp.alt, state.altitudeMSLFt, kOf(dt, TAU.alt));
    disp.vsi = slew(disp.vsi, state.verticalSpeedFpm, kOf(dt, TAU.vsi));
    disp.hdg = slewAngleDeg(disp.hdg, state.headingDeg, kOf(dt, TAU.hdg));
    disp.pitch = slew(disp.pitch, state.pitchDeg, kOf(dt, TAU.pitch));
    disp.roll = slew(disp.roll, state.rollDeg, kOf(dt, TAU.roll));
    disp.turn = slew(disp.turn, state.turnRateDegSec, kOf(dt, TAU.turn));
    disp.ball = slew(disp.ball, state.slipBall, kOf(dt, TAU.ball));
    disp.rpm = slew(disp.rpm, state.rpm, kOf(dt, TAU.rpm));
    disp.flaps = slew(disp.flaps, state.flapsTransit, kOf(dt, TAU.flaps));

    redrawAcc += dt;
    if (redrawAcc < REDRAW_DT && !needsRedraw) return;
    redrawAcc %= REDRAW_DT;
    needsRedraw = false;
    if (document.hidden) return;
    draw(state);
  }

  function setVisible(v: boolean): void {
    if (v === visible) return;
    visible = v;
    container.hidden = !v;
    if (v) {
      rebuild(); // layout may have changed while hidden
      redrawAcc = REDRAW_DT;
    }
  }

  return { update, setVisible };
}
