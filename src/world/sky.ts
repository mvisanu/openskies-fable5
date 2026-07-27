// Sky dome (custom gradient shader), sun disc + glow sprites (canvas
// textures, no asset files), directional sun light with optional shadows,
// hemisphere/ambient fill, and horizon-tinted distance fog. Time of day is
// driven by settings.timeOfDayHours: warm at low sun angles, dark at night.
import * as THREE from 'three';

const DAY_ZENITH = new THREE.Color(0.16, 0.32, 0.62);
const DAY_HORIZON = new THREE.Color(0.6, 0.71, 0.82);
const NIGHT_ZENITH = new THREE.Color(0.008, 0.014, 0.038);
const NIGHT_HORIZON = new THREE.Color(0.03, 0.045, 0.085);
const DUSK_HORIZON = new THREE.Color(0.85, 0.42, 0.16);
const SUN_WHITE = new THREE.Color(1.0, 0.97, 0.9);
const SUN_WARM = new THREE.Color(1.0, 0.5, 0.2);
const GROUND_TINT = new THREE.Color(0.16, 0.13, 0.09);

function smoothstep(a: number, b: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

function radialTexture(size: number, stops: [number, string][]): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const ctx = c.getContext('2d')!;
  const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  for (const [t, col] of stops) g.addColorStop(t, col);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

const SKY_VERT = /* glsl */ `
  varying vec3 vDir;
  void main() {
    vDir = position;
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mv;
  }
`;

const SKY_FRAG = /* glsl */ `
  varying vec3 vDir;
  uniform vec3 uZenith;
  uniform vec3 uHorizon;
  uniform vec3 uSunDir;
  uniform vec3 uSunColor;
  uniform float uGlow;
  void main() {
    vec3 d = normalize(vDir);
    float h = clamp(d.y, 0.0, 1.0);
    vec3 col = mix(uHorizon, uZenith, pow(h, 0.55));
    if (d.y < 0.0) col = uHorizon * (1.0 + d.y * 0.6);
    float s = max(dot(d, uSunDir), 0.0);
    col += uSunColor * (pow(s, 300.0) * 0.9 + pow(s, 16.0) * 0.14) * uGlow;
    gl_FragColor = vec4(col, 1.0);
  }
`;

export interface Sky {
  sunLight: THREE.DirectionalLight;
  /** Live unit vector toward the sun (updated by setTime). */
  sunDirection: THREE.Vector3;
  /** Live horizon/fog color (updated by setTime). */
  horizonColor: THREE.Color;
  /** Live sun tint (updated by setTime). */
  sunColor: THREE.Color;
  /** 0 (night) .. 1 (full day). */
  getDaylight(): number;
  /** Recompute sun position/colors for a time of day; returns fog color. */
  setTime(hours: number): void;
  /** Enable/disable shadow casting. */
  setShadows(on: boolean): void;
  /** Reconfigure fog distances for a new draw distance (meters). */
  setDrawDistance(m: number): void;
  /** Per-frame: recenter dome/sun on the viewer and track the shadow camera. */
  follow(x: number, y: number, z: number): void;
}

export function createSky(scene: THREE.Scene): Sky {
  const uniforms = {
    uZenith: { value: new THREE.Color() },
    uHorizon: { value: new THREE.Color() },
    uSunDir: { value: new THREE.Vector3(0, 1, 0) },
    uSunColor: { value: new THREE.Color() },
    uGlow: { value: 1 },
  };
  const dome = new THREE.Mesh(
    new THREE.SphereGeometry(1, 32, 16),
    new THREE.ShaderMaterial({
      vertexShader: SKY_VERT,
      fragmentShader: SKY_FRAG,
      uniforms,
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
    }),
  );
  dome.renderOrder = -100;
  dome.frustumCulled = false;
  scene.add(dome);

  // Sun sprites: bright disc + broad additive glow (cheap lens-flare look).
  const glowTex = radialTexture(256, [
    [0, 'rgba(255,240,210,0.85)'],
    [0.25, 'rgba(255,220,160,0.28)'],
    [0.6, 'rgba(255,190,120,0.07)'],
    [1, 'rgba(255,180,100,0)'],
  ]);
  const discTex = radialTexture(64, [
    [0, 'rgba(255,255,245,1)'],
    [0.5, 'rgba(255,250,225,1)'],
    [0.75, 'rgba(255,235,190,0.55)'],
    [1, 'rgba(255,230,180,0)'],
  ]);
  const mkSprite = (tex: THREE.Texture): THREE.Sprite => {
    const s = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: tex,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        fog: false,
        transparent: true,
      }),
    );
    s.frustumCulled = false;
    scene.add(s);
    return s;
  };
  const glow = mkSprite(glowTex);
  const disc = mkSprite(discTex);

  const sunLight = new THREE.DirectionalLight(0xffffff, 2.4);
  sunLight.shadow.mapSize.set(2048, 2048);
  const sc = sunLight.shadow.camera;
  sc.left = -180;
  sc.right = 180;
  sc.top = 180;
  sc.bottom = -180;
  sc.near = 1;
  sc.far = 4500;
  sunLight.shadow.bias = -0.0004;
  scene.add(sunLight);
  scene.add(sunLight.target);

  const hemi = new THREE.HemisphereLight(0xbcd4ee, 0x3a3226, 0.55);
  scene.add(hemi);
  const ambient = new THREE.AmbientLight(0xffffff, 0.12);
  scene.add(ambient);

  let drawDist = 30000;
  const fogColor = new THREE.Color();
  // Fog saturates before the farthest terrain ring (which extends to the full
  // draw distance) so sub-pixel geometry at the horizon dissolves into uniform
  // haze instead of speckling against the sky.
  scene.fog = new THREE.Fog(fogColor, drawDist * 0.35, drawDist * 0.85);

  const sunDir = new THREE.Vector3(0, 1, 0);
  let domeR = drawDist * 0.92;
  let daylight = 1;

  const setTime = (hours: number): void => {
    const altDeg = 76 * Math.sin((Math.PI * (hours - 6)) / 12);
    const azDeg = 90 + (hours - 6) * 15;
    const alt = (altDeg * Math.PI) / 180;
    const az = (azDeg * Math.PI) / 180;
    sunDir.set(
      Math.sin(az) * Math.cos(alt),
      Math.sin(alt),
      -Math.cos(az) * Math.cos(alt),
    );
    const dl = smoothstep(-6, 14, altDeg); // daylight factor
    daylight = dl;
    const duskW = Math.max(0, 1 - Math.abs(altDeg) / 15) * 0.85;
    const lowSun = 1 - smoothstep(6, 32, altDeg);

    uniforms.uZenith.value.copy(NIGHT_ZENITH).lerp(DAY_ZENITH, dl);
    uniforms.uHorizon.value.copy(NIGHT_HORIZON).lerp(DAY_HORIZON, dl);
    uniforms.uHorizon.value.lerp(DUSK_HORIZON, duskW);
    uniforms.uSunDir.value.copy(sunDir);
    uniforms.uSunColor.value.copy(SUN_WHITE).lerp(SUN_WARM, lowSun);
    uniforms.uGlow.value = altDeg > -8 ? 1 : 0;

    fogColor.copy(uniforms.uHorizon.value);
    (scene.fog as THREE.Fog).color.copy(fogColor);

    sunLight.color.copy(uniforms.uSunColor.value);
    sunLight.intensity = 0.04 + 2.5 * dl;
    hemi.intensity = 0.1 + 0.5 * dl;
    hemi.color.copy(uniforms.uZenith.value).lerp(new THREE.Color(1, 1, 1), 0.35);
    hemi.groundColor.copy(GROUND_TINT);
    ambient.intensity = 0.03 + 0.1 * dl;

    const visible = altDeg > -4;
    glow.visible = visible;
    disc.visible = visible;
    (glow.material as THREE.SpriteMaterial).color.copy(uniforms.uSunColor.value);
    (disc.material as THREE.SpriteMaterial).color.copy(uniforms.uSunColor.value);
  };

  const setDrawDistance = (m: number): void => {
    drawDist = m;
    domeR = m * 0.92;
    const fog = scene.fog as THREE.Fog;
    fog.near = m * 0.35;
    fog.far = m * 0.85;
  };

  const setShadows = (on: boolean): void => {
    sunLight.castShadow = on;
  };

  const follow = (x: number, y: number, z: number): void => {
    dome.position.set(x, y, z);
    dome.scale.setScalar(domeR);
    const sd = domeR * 0.96;
    glow.position.set(x + sunDir.x * sd, y + sunDir.y * sd, z + sunDir.z * sd);
    disc.position.copy(glow.position);
    glow.scale.setScalar(domeR * 0.34);
    disc.scale.setScalar(domeR * 0.055);
    // Tight shadow frustum tracking the aircraft.
    sunLight.position.set(x + sunDir.x * 1800, y + sunDir.y * 1800, z + sunDir.z * 1800);
    sunLight.target.position.set(x, y, z);
    sunLight.target.updateMatrixWorld();
  };

  setTime(10);
  setDrawDistance(drawDist);
  return {
    sunLight,
    sunDirection: sunDir,
    horizonColor: uniforms.uHorizon.value,
    sunColor: uniforms.uSunColor.value,
    getDaylight: () => daylight,
    setTime,
    setShadows,
    setDrawDistance,
    follow,
  };
}
