# OpenSkies — Design System

The UI chrome borrows from avionics and glass-cockpit displays, not from web design.
Every panel is an instrument bezel; every number is a readout. No glassmorphism, no
gradient-hero clichés, no decorative animation.

## Signature element

The **spawn menu** is composed as an attitude indicator: the screen splits at a
horizon line — sky gradient above (#3E7CC2 → #77A8D8), earth below (#7A5230 → #5C3D22)
— with the menu card riding the horizon line, wings-level bank marks flanking the title.
Everything else in the UI stays quiet and disciplined; this is the one bold moment.

## Tokens (defined in src/styles.css as CSS custom properties)

Color:
- `--panel: #101418` — avionics bezel black (app chrome, menu cards)
- `--panel-raised: #1B2129` — raised surfaces, input fields
- `--line: #313A44` — hairline borders, dividers
- `--text: #E6EBF0` — primary text
- `--text-dim: #8A95A1` — labels, captions
- `--hud: #74F09B` — phosphor green: HUD, active readouts, focus rings, primary buttons
- `--caution: #FFB547` — amber: caution states, yellow airspeed arc
- `--warning: #FF4D4D` — red: warnings, Vne, stall, crash
- `--sky: #3E7CC2`, `--earth: #7A5230` — attitude split (menu backdrop, AI gauge)

Type:
- Display + body: **B612** (Google Fonts; Airbus cockpit typeface). Fallback: system-ui.
- All numerics/readouts: **B612 Mono**, tabular. Fallback: Consolas, monospace.
- Scale: 12 / 14 / 16 / 20 / 28. Labels 12px uppercase letterspaced 0.08em, `--text-dim`.

Shape & depth:
- Radius 6px on cards, 4px on controls. Borders 1px `--line`. No drop shadows except
  a single `0 8px 32px rgb(0 0 0 / 0.5)` on modal cards over the 3D scene.
- Focus visible: 2px `--hud` outline, offset 2px. Keyboard-first is the primary input.

Motion:
- Micro-transitions 150–200ms ease-out. Menus fade+rise 8px. Respect
  `prefers-reduced-motion: reduce` (disable non-essential transitions).
- The only ambient motion is diegetic: windsock, camera shake on stall buffet.

## Writing

Cockpit register: terse, technical, sentence case. Buttons say what happens
("Start flight", "Resume", "Restart at airport"). Units always shown (kts, ft, fpm,
rpm). Errors state cause + fix. No exclamation marks, no filler.

## HUD & instruments

- HUD: `--hud` green only, 1px stroke weight feel, B612 Mono, readable over any
  terrain (add 1px black text-shadow halo). Toggleable, default on in chase cam.
- Six-pack gauges: dark faces (#0C0F12), white markings, bezels `--panel-raised`
  with `--line` rims. Airspeed arcs: white/green/`--caution`/`--warning` per POH.
  Realistic needle motion (no snapping; slew at instrument-plausible rates).

## Accessibility floor

Contrast ≥ 4.5:1 for text; gauge markings ≥ 3:1. All menus fully keyboard
navigable, visible focus, Escape closes/pauses. Stall warning is light + tone
(never color alone). Touch targets ≥ 44px in menus.
