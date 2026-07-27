// OpenSkies audio — everything synthesized with WebAudio, zero asset files.
// Continuous layers: engine (saw/triangle stack + lowpass, freq tracks RPM),
// wind rush (bandpassed noise, gain ~ KIAS² above 40), stall horn (square).
// One-shots on events: gear clunk, flap servo, touchdown screech, crash thud.
// Master gain follows sim.settings.volume; near-silent in menu/pause.
// AudioContext is created lazily and resume()d on the first user gesture.
import type { SimState } from '../state';
import { on } from '../events';

interface EngineNodes {
  oscs: OscillatorNode[];
  lowpass: BiquadFilterNode;
  gain: GainNode;
  wobbleDepth: GainNode;
}

interface Graph {
  ctx: AudioContext;
  master: GainNode;
  engine: EngineNodes;
  windGain: GainNode;
  hornOsc: OscillatorNode;
  hornGain: GainNode;
  noiseBuffer: AudioBuffer;
}

function makeNoiseBuffer(ctx: AudioContext, seconds = 2): AudioBuffer {
  const buf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * seconds), ctx.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
  return buf;
}

function buildGraph(): Graph {
  const ctx = new AudioContext();
  const master = ctx.createGain();
  master.gain.value = 0;
  master.connect(ctx.destination);

  const noiseBuffer = makeNoiseBuffer(ctx);

  // --- engine: triangle thrum + saw harmonics -> lowpass -> gain ------------
  const engineGain = ctx.createGain();
  engineGain.gain.value = 0;
  const lowpass = ctx.createBiquadFilter();
  lowpass.type = 'lowpass';
  lowpass.frequency.value = 400;
  lowpass.Q.value = 0.7;
  lowpass.connect(engineGain);
  engineGain.connect(master);

  const oscDefs: { type: OscillatorType; level: number }[] = [
    { type: 'triangle', level: 0.9 }, // fundamental thrum
    { type: 'sawtooth', level: 0.5 }, // 2x harmonic
    { type: 'sawtooth', level: 0.25 }, // 3x harmonic
  ];
  const oscs: OscillatorNode[] = [];
  for (const def of oscDefs) {
    const osc = ctx.createOscillator();
    osc.type = def.type;
    osc.frequency.value = 30;
    const g = ctx.createGain();
    g.gain.value = def.level;
    osc.connect(g);
    g.connect(lowpass);
    osc.start();
    oscs.push(osc);
  }

  // Slight detune wobble so the engine doesn't sound like a pure synth.
  const wobble = ctx.createOscillator();
  wobble.type = 'sine';
  wobble.frequency.value = 4.6;
  const wobbleDepth = ctx.createGain();
  wobbleDepth.gain.value = 6; // cents
  wobble.connect(wobbleDepth);
  for (const osc of oscs) wobbleDepth.connect(osc.detune);
  wobble.start();

  // --- wind rush: looped noise -> bandpass -> gain --------------------------
  const windSrc = ctx.createBufferSource();
  windSrc.buffer = noiseBuffer;
  windSrc.loop = true;
  const windBand = ctx.createBiquadFilter();
  windBand.type = 'bandpass';
  windBand.frequency.value = 500;
  windBand.Q.value = 0.4;
  const windGain = ctx.createGain();
  windGain.gain.value = 0;
  windSrc.connect(windBand);
  windBand.connect(windGain);
  windGain.connect(master);
  windSrc.start();

  // --- stall horn: piercing square ------------------------------------------
  const hornOsc = ctx.createOscillator();
  hornOsc.type = 'square';
  hornOsc.frequency.value = 800;
  const hornGain = ctx.createGain();
  hornGain.gain.value = 0;
  hornOsc.connect(hornGain);
  hornGain.connect(master);
  hornOsc.start();

  return {
    ctx,
    master,
    engine: { oscs, lowpass, gain: engineGain, wobbleDepth },
    windGain,
    hornOsc,
    hornGain,
    noiseBuffer,
  };
}

// ------------------------------------------------------------- one-shots ---

function playGearClunk(g: Graph): void {
  const t = g.ctx.currentTime;
  // filtered noise thump
  const src = g.ctx.createBufferSource();
  src.buffer = g.noiseBuffer;
  const lp = g.ctx.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.value = 260;
  const env = g.ctx.createGain();
  env.gain.setValueAtTime(0.7, t);
  env.gain.exponentialRampToValueAtTime(0.001, t + 0.18);
  src.connect(lp);
  lp.connect(env);
  env.connect(g.master);
  src.start(t, Math.random(), 0.2);
  // low sine body
  const sine = g.ctx.createOscillator();
  sine.type = 'sine';
  sine.frequency.setValueAtTime(90, t);
  sine.frequency.exponentialRampToValueAtTime(55, t + 0.2);
  const senv = g.ctx.createGain();
  senv.gain.setValueAtTime(0.3, t);
  senv.gain.exponentialRampToValueAtTime(0.001, t + 0.22);
  sine.connect(senv);
  senv.connect(g.master);
  sine.start(t);
  sine.stop(t + 0.25);
}

function playFlapServo(g: Graph): void {
  const t = g.ctx.currentTime;
  const dur = 1.0;
  const osc = g.ctx.createOscillator();
  osc.type = 'sawtooth';
  osc.frequency.setValueAtTime(96, t);
  osc.frequency.linearRampToValueAtTime(108, t + dur * 0.5);
  osc.frequency.linearRampToValueAtTime(94, t + dur);
  const band = g.ctx.createBiquadFilter();
  band.type = 'bandpass';
  band.frequency.value = 320;
  band.Q.value = 2;
  const env = g.ctx.createGain();
  env.gain.setValueAtTime(0.0001, t);
  env.gain.linearRampToValueAtTime(0.12, t + 0.06);
  env.gain.setValueAtTime(0.12, t + dur - 0.12);
  env.gain.linearRampToValueAtTime(0.0001, t + dur);
  osc.connect(band);
  band.connect(env);
  env.connect(g.master);
  osc.start(t);
  osc.stop(t + dur + 0.05);
}

function playTouchdown(g: Graph, verticalSpeedFpm: number): void {
  const t = g.ctx.currentTime;
  const severity = Math.min(1, Math.abs(verticalSpeedFpm) / 600);
  const src = g.ctx.createBufferSource();
  src.buffer = g.noiseBuffer;
  const band = g.ctx.createBiquadFilter();
  band.type = 'bandpass';
  band.frequency.setValueAtTime(2200, t);
  band.frequency.exponentialRampToValueAtTime(1200, t + 0.3);
  band.Q.value = 1.4;
  const env = g.ctx.createGain();
  env.gain.setValueAtTime(0.1 + 0.5 * severity, t);
  env.gain.exponentialRampToValueAtTime(0.001, t + 0.25 + 0.25 * severity);
  src.connect(band);
  band.connect(env);
  env.connect(g.master);
  src.start(t, Math.random(), 0.6);
}

function playCrash(g: Graph): void {
  const t = g.ctx.currentTime;
  // heavy noise thud
  const src = g.ctx.createBufferSource();
  src.buffer = g.noiseBuffer;
  const lp = g.ctx.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.setValueAtTime(400, t);
  lp.frequency.exponentialRampToValueAtTime(80, t + 0.7);
  const env = g.ctx.createGain();
  env.gain.setValueAtTime(0.9, t);
  env.gain.exponentialRampToValueAtTime(0.001, t + 0.9);
  src.connect(lp);
  lp.connect(env);
  env.connect(g.master);
  src.start(t, Math.random(), 1);
  // falling low sine
  const sine = g.ctx.createOscillator();
  sine.type = 'sine';
  sine.frequency.setValueAtTime(60, t);
  sine.frequency.exponentialRampToValueAtTime(28, t + 0.6);
  const senv = g.ctx.createGain();
  senv.gain.setValueAtTime(0.5, t);
  senv.gain.exponentialRampToValueAtTime(0.001, t + 0.8);
  sine.connect(senv);
  senv.connect(g.master);
  sine.start(t);
  sine.stop(t + 0.9);
  // engine cut is handled by the crashed flag gating engine gain in update()
}

// ------------------------------------------------------------ createAudio ---

export function createAudio(sim: SimState): { update(dt: number): void } {
  let graph: Graph | null = null;

  const ensureContext = (): void => {
    if (!graph) graph = buildGraph();
    if (graph.ctx.state === 'suspended') void graph.ctx.resume();
    window.removeEventListener('pointerdown', ensureContext);
    window.removeEventListener('keydown', ensureContext);
  };
  window.addEventListener('pointerdown', ensureContext);
  window.addEventListener('keydown', ensureContext);

  on('gearMoved', () => {
    if (graph) playGearClunk(graph);
  });
  on('flapsMoved', () => {
    if (graph) playFlapServo(graph);
  });
  on('touchdown', ({ verticalSpeedFpm }) => {
    if (graph) playTouchdown(graph, verticalSpeedFpm);
  });
  on('crash', () => {
    if (graph) playCrash(graph);
  });
  // Volume is also read live in update(); this just makes changes feel instant.
  on('settingsChanged', () => {
    /* update() reads sim.settings.volume every frame */
  });

  function update(dt: number): void {
    if (!graph) return;
    const g = graph;
    const a = sim.aircraft;

    // --- master: settings volume, ducked hard in menu/pause -----------------
    const flying = sim.phase === 'flying' || sim.phase === 'crashed';
    const duck = flying ? 1 : 0.02;
    const masterTarget = sim.settings.volume * duck;
    // quick duck (~60 ms), slightly slower ramp-up
    const mk = masterTarget < g.master.gain.value ? 16 : 8;
    g.master.gain.value += (masterTarget - g.master.gain.value) * Math.min(1, dt * mk);

    // --- engine -------------------------------------------------------------
    const rpm = a.rpm;
    const baseHz = Math.max(12, (rpm / 60) * 2); // 4-stroke firing thrum
    g.engine.oscs[0].frequency.value = baseHz;
    g.engine.oscs[1].frequency.value = baseHz * 2;
    g.engine.oscs[2].frequency.value = baseHz * 3.01; // hair off for beat
    g.engine.lowpass.frequency.value = 250 + rpm * 0.35;
    g.engine.wobbleDepth.gain.value = 4 + 10 * a.throttle;
    const engineTarget =
      a.crashed || rpm < 50 ? 0 : 0.07 + 0.2 * Math.pow(Math.min(1, rpm / 2700), 1.5);
    g.engine.gain.gain.value +=
      (engineTarget - g.engine.gain.gain.value) * Math.min(1, dt * 10);

    // --- wind rush: ~KIAS² above 40 kts -------------------------------------
    const over = Math.max(0, a.airspeedKIAS - 40);
    const windTarget = Math.min(0.4, (over * over) / 32000);
    g.windGain.gain.value += (windTarget - g.windGain.gain.value) * Math.min(1, dt * 4);

    // --- stall horn: steady while warning, continuous while stalled ---------
    const hornTarget = a.crashed ? 0 : a.stalled ? 0.16 : a.stallWarning ? 0.09 : 0;
    g.hornOsc.frequency.value = a.stalled ? 840 : 780;
    g.hornGain.gain.value += (hornTarget - g.hornGain.gain.value) * Math.min(1, dt * 30);
  }

  return { update };
}
