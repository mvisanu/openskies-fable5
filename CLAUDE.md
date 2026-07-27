# CLAUDE.md — OpenSkies (fable5 build)

Browser flight simulator: one Cessna 172-class trainer, three procedurally sited
airports, procedural terrain to a 30 km draw distance. Three.js 0.185 + TypeScript +
Vite, no framework, no backend, no external assets. `prompt.md` is the original spec,
`ARCHITECTURE.md` holds the module contracts, `DESIGN.md` the visual system
(avionics chrome, B612 fonts, phosphor-green HUD).

## Commands

```powershell
npm run dev          # vite dev server (5173, or next free port — check the output)
npx tsc --noEmit     # typecheck — must be clean before any commit
npm run build        # tsc --noEmit && vite build
```

No test framework, no linter. **Verification is flying the sim in a real browser**
(agent-browser CLI) — every real defect here was found by driving it, not reading it.

## Layout

- `src/state.ts` — `sim` is the single source of truth. **Only physics mutates
  `sim.aircraft`**; instruments/HUD/cameras/audio read, never write. Toggle keys
  (gear/flaps/brakes/camera) are the one allowed exception, in `input/`.
- `src/physics/` — 6-DOF rigid body at a **fixed 120 Hz on an accumulator**; render
  interpolates between the last two states. Never tie simulation to frame delta.
- `src/aircraft/` — C172 numbers + tuned stability derivatives (see gotchas), and the
  procedural aircraft mesh.
- `src/world/` — `heightfield.ts` is the authoritative terrain, imported **unchanged by
  both the main thread and `terrain.worker.ts`**; physics and visuals must agree.
  `chunks.ts` streams a quadtree of pooled tiles (zombies stay visible until
  replacements arrive). `sky/water/clouds/trees/airports` assembled in `index.ts`.
- `src/instruments/` — canvas six-pack; `src/ui/` — HUD, menus, settings, debug
  overlay (backtick); `src/audio/` — WebAudio synthesis, no samples.
- Airports (seed 1123581321): OSK1 Meridian (−4000, 8000) rwy 03/21, OSK2 Larkspur
  (2000, −20000) rwy 02/20, OSK3 Granite Bluff (−28000, −22000) rwy 09/27.

## Rendering rules (hard-won)

- The renderer uses **`logarithmicDepthBuffer: true`**. The 0.1..80000 m frustum
  otherwise cannot separate the y=0 water plane from shelving terrain beyond ~2 km —
  whole regions flicker between water and beach. Any new custom `ShaderMaterial` that
  depth-tests **must include `<common>` plus the `logdepthbuf` chunks** in both
  shaders, or it silently fails to compile (check `agent-browser console`).
- Far-field smoothness guards: water wave normals flatten and sun-glint fades with
  view distance (`water.ts`); cloud puffs fade+grow into haze with distance
  (`clouds.ts` `uFade`, wired to draw distance); cloud blob texture has **no mipmaps**
  (premultiplied-alpha halos sparkle); fog saturates at 0.85 × draw distance, before
  the farthest terrain ring. Don't "clean up" these — each kills a shimmer artifact.
- Shadow map type is `PCFShadowMap` (r185 removed `PCFSoftShadowMap`) — set in BOTH
  `main.ts` and `world/index.ts`.

## Flight-model tuning (do not remove when refactoring)

Reached through live browser flight testing; each guards a crash mode:
- `CmDe 0.75` + `CmQ −90` cap full-elevator pitch at ~20°/s; `ClDa 0.045` +
  `ClP −1.1` cap roll at ~22°/s; elevator blowdown above qbar 1200 Pa.
- Ground sideslip aero moments are masked ×0.1 + load-scaled yaw damping, else a
  6 kt crosswind ground-loops the takeoff roll.
- A pilot-model auto-trim (`trimCm`, tau 2.5 s) chases the current condition and,
  stick-free, seeks level flight with stall-protected nose-up bias.
- Water contact = crash ("Ditched in the water") via `surfaceAt`.

## Verifying with agent-browser

`window.__sim` (full sim state) and `window.__scene` (three.js scene) are exposed.
Input listens on `window` keydown/keyup by `e.code` — drive it with
`document.dispatchEvent(new KeyboardEvent('keydown', {code: 'KeyW', bubbles: true}))`.

- Menu → snapshot refs → click airborne/runway spawn → `Start flight`.
- Flicker/artifact triage: pause (`KeyP`), take two screenshots ~1 s apart,
  pixel-diff; bisect by hiding `__scene.children[i]` or `geometry.setDrawRange`.
- `agent-browser errors` can show stale entries from prior sessions on the same
  port — check stack-trace file names before believing them.
- If the whole browser renders at exactly 10 FPS (100 ms rAF gaps): the Windows
  display is asleep (DWM vsync fallback), **not an app regression**. For headless
  runs: `agent-browser --args "--disable-gpu-vsync,--disable-frame-rate-limit"`
  (unlimited mode can make `screenshot` time out; plain launch is fine when the
  display is awake).
- Vite HMR reloads the page mid-flight — finish edits, then fly.

## Verified numbers (2026-07-27, headless Chromium)

| | |
| --- | --- |
| Acceptance flight | OSK1 rwy 03 → 3,000 ft cruise → teardrop pattern → landed OSK2 rwy 20, 16 min |
| Touchdown | −118 fpm, 403 m past threshold (crash limit 600 fpm) |
| Frame rate in flight | min 58 FPS, typical 150–240+ |
| Console errors | 0 |
| Paused-scene flicker (pixel diff) | 0 changed pixels (terrain/water static) |

## Known open items

- The scripted acceptance autopilot lands ~19 m right of centerline in the default
  6 kt crosswind (its integrator, not the sim). Runway half-width is 15 m.
- Gamepad path written and typechecked but unexercised — no controller attached.
- `dist/` is gitignored; there is no deploy step.
