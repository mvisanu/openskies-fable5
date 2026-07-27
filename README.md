# OpenSkies

A browser-based 3D flight simulator: a Cessna 172-class aircraft over procedurally
generated terrain, with honest simplified physics, a working six-pack instrument
panel, and zero backend. Built with Three.js + TypeScript + Vite.

## Run it

```bash
npm install
npm run dev     # open the printed localhost URL
npm run build   # typecheck + production build to dist/
```

## Controls

| Key | Action |
| --- | --- |
| Arrow keys | Pitch / roll |
| A / D | Rudder |
| W / S or + / − | Throttle |
| G | Landing gear |
| F | Flaps (3 detents, cycles) |
| B | Brakes |
| C | Camera: chase → cockpit → orbit → tower |
| P | Pause |
| R | Reset to last spawn |
| ` (backtick) | Debug overlay (FPS, physics ms) |
| Mouse drag | Free look |

Gamepad: left stick = pitch/roll, triggers = rudder, right stick = camera.

## What's inside

- **Physics**: rigid body at a fixed 120 Hz timestep (render interpolates).
  Lift/weight/thrust/drag with a stalling CL curve, ISA density, engine spool lag,
  control-surface moments, spring-damper gear, crash detection.
- **World**: layered simplex terrain streamed in chunks from a Web Worker,
  altitude/slope coloring, water, instanced trees, gradient sky with day/night,
  drifting cloud layers, and 3 procedural airports (marked runways, windsocks,
  PAPI lights) at least 20 km apart.
- **Instruments**: canvas six-pack (airspeed, attitude, altimeter, turn
  coordinator, heading, VSI) plus tach, flaps, gear lights, and stall warning —
  all driven from the single aircraft state.
- **HUD**: phosphor-green overlay with heading tape, speed/altitude boxes, AoA,
  wind arrow, and G-meter.
- **Gameplay**: free flight, a scored landing challenge, a 10-ring race, synthesized
  WebAudio sound, quality settings, and localStorage best scores.

## Architecture

See `ARCHITECTURE.md` for module contracts and `DESIGN.md` for the visual system.
`prompt.md` is the original build spec.
