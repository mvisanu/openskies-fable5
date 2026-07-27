// Billboarded sprite-cluster clouds at two altitude layers (~1200 m and
// ~2500 m). All puffs live in ONE merged geometry (a few hundred quads, one
// draw call) with a custom shader that billboards each quad, wraps the field
// around the viewer in a large tiling domain, and drifts it with the wind.
// The soft blob texture is canvas-generated — no asset files.
import * as THREE from 'three';
import { hash2 } from './noise';

const DOMAIN = 36000; // wrap tile size, meters

function blobTexture(): THREE.CanvasTexture {
  const S = 128;
  const c = document.createElement('canvas');
  c.width = c.height = S;
  const ctx = c.getContext('2d')!;
  const blob = (x: number, y: number, r: number, a: number): void => {
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, `rgba(255,255,255,${a})`);
    g.addColorStop(0.55, `rgba(255,255,255,${a * 0.45})`);
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, S, S);
  };
  blob(64, 66, 58, 0.85);
  blob(46, 58, 34, 0.5);
  blob(84, 56, 30, 0.5);
  blob(64, 78, 36, 0.4);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  // No mipmaps: canvas alpha is premultiplied, so mip averaging pulls dark
  // halo texels into small levels and distant puffs sparkle dark confetti as
  // per-pixel LOD flips with drift. The blob is a smooth low-frequency
  // gradient — plain linear minification is artifact-free.
  tex.generateMipmaps = false;
  tex.minFilter = THREE.LinearFilter;
  return tex;
}

const VERT = /* glsl */ `
  #include <common>
  #include <logdepthbuf_pars_vertex>
  attribute vec3 center;   // puff center, domain-local
  attribute vec2 corner;   // quad corner in [-0.5, 0.5]
  attribute float size;
  attribute float alpha;
  uniform vec2 uDrift;
  uniform vec2 uCenter;
  uniform vec2 uFade; // x: fade start, y: fade end (view distance, meters)
  varying vec2 vUv;
  varying float vAlpha;
  void main() {
    vec2 xz = mod(center.xz + uDrift - uCenter + vec2(${DOMAIN.toFixed(1)} * 0.5),
                  ${DOMAIN.toFixed(1)}) - vec2(${DOMAIN.toFixed(1)} * 0.5) + uCenter;
    vec4 mv = viewMatrix * vec4(xz.x, center.y, xz.y, 1.0);
    float dist = length(mv.xyz);
    // Distant puffs compress to a few flickery pixels at the horizon: fade
    // them out with distance while growing them, so they blur into soft haze
    // instead of twinkling as sub-pixel quads.
    float fade = 1.0 - smoothstep(uFade.x, uFade.y, dist);
    float grow = 1.0 + 1.6 * smoothstep(uFade.x * 0.5, uFade.y, dist);
    mv.xy += corner * size * grow;
    vUv = corner + 0.5;
    vAlpha = alpha * fade / grow;
    gl_Position = projectionMatrix * mv;
    #include <logdepthbuf_vertex>
  }
`;

const FRAG = /* glsl */ `
  #include <logdepthbuf_pars_fragment>
  uniform sampler2D uMap;
  uniform vec3 uColor;
  uniform float uOpacity;
  varying vec2 vUv;
  varying float vAlpha;
  void main() {
    #include <logdepthbuf_fragment>
    float a = texture2D(uMap, vUv).a * vAlpha * uOpacity;
    if (a < 0.01) discard;
    gl_FragColor = vec4(uColor, a);
  }
`;

export interface Clouds {
  update(dt: number, x: number, z: number): void;
  setWind(directionDeg: number, speedKts: number): void;
  /** Tint clouds with daylight (bright white by day, dark slate at night). */
  setLight(daylight: number, sunColor: THREE.Color): void;
  /** Scale the distance fade band to the configured draw distance. */
  setDrawDistance(m: number): void;
}

export function createClouds(scene: THREE.Scene): Clouds {
  // Cluster layout: deterministic from the world seed hash.
  const layers = [
    { alt: 1200, clusters: 34, puffs: 4, size: [340, 720], salt: 101 },
    { alt: 2500, clusters: 26, puffs: 4, size: [420, 900], salt: 202 },
  ];
  let total = 0;
  for (const L of layers) total += L.clusters * L.puffs;

  const centers = new Float32Array(total * 4 * 3);
  const corners = new Float32Array(total * 4 * 2);
  const sizes = new Float32Array(total * 4);
  const alphas = new Float32Array(total * 4);
  const index = new Uint16Array(total * 6);

  let q = 0;
  for (const L of layers) {
    for (let cIdx = 0; cIdx < L.clusters; cIdx++) {
      const cx = (hash2(cIdx, 1, L.salt) - 0.5) * DOMAIN;
      const cz = (hash2(cIdx, 2, L.salt) - 0.5) * DOMAIN;
      for (let p = 0; p < L.puffs; p++) {
        const px = cx + (hash2(cIdx, 10 + p, L.salt) - 0.5) * 1300;
        const pz = cz + (hash2(cIdx, 20 + p, L.salt) - 0.5) * 1300;
        const py = L.alt + (hash2(cIdx, 30 + p, L.salt) - 0.5) * 220;
        const s =
          L.size[0] + hash2(cIdx, 40 + p, L.salt) * (L.size[1] - L.size[0]);
        const a = 0.5 + 0.5 * hash2(cIdx, 50 + p, L.salt);
        for (let v = 0; v < 4; v++) {
          const vi = q * 4 + v;
          centers[vi * 3] = px;
          centers[vi * 3 + 1] = py;
          centers[vi * 3 + 2] = pz;
          corners[vi * 2] = v === 0 || v === 3 ? -0.5 : 0.5;
          corners[vi * 2 + 1] = v < 2 ? -0.5 : 0.5;
          sizes[vi] = s;
          alphas[vi] = a;
        }
        const b = q * 4;
        index.set([b, b + 1, b + 2, b, b + 2, b + 3], q * 6);
        q++;
      }
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('center', new THREE.BufferAttribute(centers, 3));
  geo.setAttribute('corner', new THREE.BufferAttribute(corners, 2));
  geo.setAttribute('size', new THREE.BufferAttribute(sizes, 1));
  geo.setAttribute('alpha', new THREE.BufferAttribute(alphas, 1));
  geo.setIndex(new THREE.BufferAttribute(index, 1));

  const uniforms = {
    uMap: { value: blobTexture() },
    uColor: { value: new THREE.Color(1, 1, 1) },
    uOpacity: { value: 0.85 },
    uDrift: { value: new THREE.Vector2() },
    uCenter: { value: new THREE.Vector2() },
    uFade: { value: new THREE.Vector2(8400, 15000) },
  };
  const mat = new THREE.ShaderMaterial({
    vertexShader: VERT,
    fragmentShader: FRAG,
    uniforms,
    transparent: true,
    depthWrite: false,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = 6;
  scene.add(mesh);

  let windVX = 0;
  let windVZ = 0;

  return {
    update(dt, x, z) {
      uniforms.uDrift.value.x += windVX * dt;
      uniforms.uDrift.value.y += windVZ * dt;
      uniforms.uCenter.value.set(x, z);
    },
    setWind(directionDeg, speedKts) {
      // Wind blows FROM directionDeg; clouds move downwind.
      const rad = (directionDeg * Math.PI) / 180;
      const ms = speedKts * 0.5144;
      windVX = -Math.sin(rad) * ms;
      windVZ = Math.cos(rad) * ms;
    },
    setLight(daylight, sunColor) {
      const c = uniforms.uColor.value;
      c.setRGB(0.06, 0.07, 0.1).lerp(sunColor, daylight * 0.35);
      c.lerp(new THREE.Color(1, 1, 1), daylight * 0.75);
    },
    setDrawDistance(m) {
      uniforms.uFade.value.set(m * 0.28, m * 0.5);
    },
  };
}
