// Flat animated ocean plane at sea level (y = 0). One large quad that follows
// the viewer in 512 m steps; the shader works in world space so the surface
// pattern stays put while the mesh recenters. Shimmer is a cheap trig-based
// normal wobble + sun glint — no textures, no per-frame allocation.
import * as THREE from 'three';

const VERT = /* glsl */ `
  #include <common>
  #include <fog_pars_vertex>
  #include <logdepthbuf_pars_vertex>
  varying vec3 vWorld;
  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorld = wp.xyz;
    vec4 mvPosition = viewMatrix * wp;
    gl_Position = projectionMatrix * mvPosition;
    #include <logdepthbuf_vertex>
    #include <fog_vertex>
  }
`;

const FRAG = /* glsl */ `
  #include <fog_pars_fragment>
  #include <logdepthbuf_pars_fragment>
  varying vec3 vWorld;
  uniform float uTime;
  uniform vec3 uSunDir;
  uniform vec3 uSunColor;
  uniform vec3 uSkyColor;
  uniform vec3 uDeepColor;
  uniform float uDaylight;
  void main() {
    #include <logdepthbuf_fragment>
    // Cheap animated pseudo-normal from two crossed wave sets. The wobble
    // flattens with distance: beyond a few km the wave frequency drops below
    // pixel size and the animated normals alias into flickering confetti at
    // the horizon, so distant water reads as calm instead.
    float viewDist = length(cameraPosition - vWorld);
    float calm = 1.0 - smoothstep(5000.0, 14000.0, viewDist);
    float t = uTime;
    float nx = sin(vWorld.x * 0.11 + t * 0.9) * 0.5
             + sin(vWorld.x * 0.043 - vWorld.z * 0.031 + t * 0.55) * 0.5;
    float nz = sin(vWorld.z * 0.093 - t * 0.8) * 0.5
             + sin(vWorld.z * 0.037 + vWorld.x * 0.029 + t * 0.62) * 0.5;
    vec3 n = normalize(vec3(nx * 0.045 * calm, 1.0, nz * 0.045 * calm));

    vec3 viewDir = normalize(cameraPosition - vWorld);
    float fres = pow(1.0 - max(dot(viewDir, n), 0.0), 3.0);
    vec3 col = mix(uDeepColor, uSkyColor, 0.25 + 0.65 * fres);

    // Sun glint, faded with distance — at grazing range the sub-pixel wave
    // normals alias into a shimmering confetti band on the horizon.
    float glintFade = 1.0 - smoothstep(8000.0, 20000.0, viewDist);
    vec3 r = reflect(-uSunDir, n);
    float spec = pow(max(dot(r, viewDir), 0.0), 90.0);
    col += uSunColor * spec * 0.7 * uDaylight * glintFade;
    // Faint broad sparkle band.
    col += uSunColor * pow(max(dot(r, viewDir), 0.0), 8.0) * 0.06 * uDaylight * glintFade;

    gl_FragColor = vec4(col, 0.88);
    #include <fog_fragment>
  }
`;

export interface Water {
  mesh: THREE.Mesh;
  update(time: number, x: number, z: number): void;
  setDrawDistance(m: number): void;
  /** Match lighting to the sky (called on time-of-day changes). */
  setLight(sunDir: THREE.Vector3, sunColor: THREE.Color, skyColor: THREE.Color, daylight: number): void;
}

export function createWater(scene: THREE.Scene): Water {
  const uniforms = {
    ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog),
    uTime: { value: 0 },
    uSunDir: { value: new THREE.Vector3(0, 1, 0) },
    uSunColor: { value: new THREE.Color(1, 0.97, 0.9) },
    uSkyColor: { value: new THREE.Color(0.6, 0.71, 0.82) },
    uDeepColor: { value: new THREE.Color(0.016, 0.07, 0.1) },
    uDaylight: { value: 1 },
  };
  const mat = new THREE.ShaderMaterial({
    vertexShader: VERT,
    fragmentShader: FRAG,
    uniforms,
    transparent: true,
    fog: true,
    depthWrite: false,
  });
  const geo = new THREE.PlaneGeometry(1, 1);
  geo.rotateX(-Math.PI / 2);
  const mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = 2; // after opaque terrain so blending reads the sea floor
  mesh.position.y = 0;
  let size = 66000;
  mesh.scale.set(size, 1, size);
  scene.add(mesh);

  return {
    mesh,
    update(time, x, z) {
      uniforms.uTime.value = time;
      mesh.position.x = Math.round(x / 512) * 512;
      mesh.position.z = Math.round(z / 512) * 512;
    },
    setDrawDistance(m) {
      size = m * 2.2;
      mesh.scale.set(size, 1, size);
    },
    setLight(sunDir, sunColor, skyColor, daylight) {
      uniforms.uSunDir.value.copy(sunDir);
      uniforms.uSunColor.value.copy(sunColor);
      uniforms.uSkyColor.value.copy(skyColor);
      uniforms.uDaylight.value = daylight;
    },
  };
}
