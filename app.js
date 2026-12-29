import * as THREE from './three.module.min.js';
import { CATEGORIES, MARKERS } from './data.js';
import { LAYER_DEFS, buildLayerCanvas, loadRings } from './layers.js';

const DEG = Math.PI / 180;
const CAT = Object.fromEntries(CATEGORIES.map(c => [c.id, c]));
const isCoarse = matchMedia('(pointer: coarse)').matches;

/* ------------------------------------------------------------------ */
/*  quality tiers                                                      */
/*  كل حاجة هنا متظبطة على موبايل متوسط: عدد البكسلات، عدد الـfetches   */
/*  لكل بكسل، وعدد مرات تحديث الأسماء كل فريم                          */
/* ------------------------------------------------------------------ */
const Q = {
  mobile: isCoarse,
  dprMax: isCoarse ? 1.35 : 2,
  aa: !isCoarse,                 // MSAA على DPR 1.35 فلوس ضايعة
  stars: isCoarse ? 1200 : 3000,
  bump: !isCoarse,               // bump = fetch زيادة + derivatives لكل بكسل
  normal: true,
  water: !isCoarse,              // الماء المتحرك = 3 fetches زيادة لكل بكسل
  segW: isCoarse ? 192 : 512,    // دقة شبكة التضاريس
  segH: isCoarse ? 96 : 256,
  demW: isCoarse ? 512 : 1024,
  demH: isCoarse ? 256 : 512,
  hd: !isCoarse && !((navigator.deviceMemory || 8) <= 4),
  labelEvery: 2
};

/* ------------------------------------------------------------------ */
/*  renderer / scene                                                   */
/* ------------------------------------------------------------------ */
const canvas = document.getElementById('scene');
const renderer = new THREE.WebGLRenderer({
  canvas, antialias: Q.aa, powerPreference: 'high-performance',
  alpha: false, stencil: false, depth: true
});
/* ميزانية بكسلات: كانفاس 2x DPR على موبايل = 4 أضعاف الشغل على الـGPU */
function pickPixelRatio() {
  const dpr = Math.min(window.devicePixelRatio || 1, Q.dprMax);
  const px = window.innerWidth * window.innerHeight * dpr * dpr;
  const cap = Q.mobile ? 1000000 : 4000000;
  return px > cap ? dpr * Math.sqrt(cap / px) : dpr;
}
renderer.setPixelRatio(pickPixelRatio());
renderer.outputColorSpace = THREE.SRGBColorSpace;

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(36, 1, 0.01, 400);

function latLonToVec3(lat, lon, r = 1) {
  const phi = (90 - lat) * DEG, theta = (lon + 180) * DEG;
  return new THREE.Vector3(
    -r * Math.sin(phi) * Math.cos(theta),
     r * Math.cos(phi),
     r * Math.sin(phi) * Math.sin(theta)
  );
}

/* sun: fixed in space, so day/night and the terminator stay physical */
const sunDir = latLonToVec3(32, 48, 1).normalize();
const sun = new THREE.DirectionalLight(0xfff4e2, 3.1);
sun.position.copy(sunDir).multiplyScalar(12);
scene.add(sun);
scene.add(new THREE.AmbientLight(0x8fb0e6, 0.42));
const rim = new THREE.DirectionalLight(0x2d5cff, 0.35);
rim.position.copy(sunDir).multiplyScalar(-8);
scene.add(rim);

/* ------------------------------------------------------------------ */
/*  textures                                                           */
/* ------------------------------------------------------------------ */
const manager = new THREE.LoadingManager();
const barFill = document.getElementById('bar-fill');
manager.onProgress = (_u, loaded, total) => { barFill.style.width = Math.round((loaded / total) * 100) + '%'; };

const maxTex = renderer.capabilities.maxTextureSize;
const maxAniso = Math.min(renderer.capabilities.getMaxAnisotropy(), Q.mobile ? 4 : 8);
const tex = new THREE.TextureLoader(manager);

const dayTex = tex.load('earth_day_2k.jpg');
dayTex.colorSpace = THREE.SRGBColorSpace;
dayTex.anisotropy = maxAniso;

const bumpTex = Q.bump ? tex.load('earth_bump_2k.jpg') : null;
if (bumpTex) bumpTex.anisotropy = maxAniso;

const specTex = tex.load('earth_spec_2k.jpg');

const nightTex = tex.load('earth_night_2k.jpg');
nightTex.colorSpace = THREE.SRGBColorSpace;

const normalTex = tex.load('earth_normal_2k.jpg');
normalTex.anisotropy = maxAniso;

const waterNTex = Q.water ? tex.load('water_normal.jpg') : null;
if (waterNTex) waterNTex.wrapS = waterNTex.wrapT = THREE.RepeatWrapping;

/* ------------------------------------------------------------------ */
/*  elevation model (DEM) — drives real 3D relief                      */
/* ------------------------------------------------------------------ */
const DEM = { w: 0, h: 0, data: null, ready: false };
const AMP = 0.042;                       // vertical exaggeration (~30x)
function loadDEM(url, w, h) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      const g = c.getContext('2d', { willReadFrequently: true });
      g.drawImage(img, 0, 0, w, h);
      DEM.data = g.getImageData(0, 0, w, h).data;
      DEM.w = w; DEM.h = h; DEM.ready = true;
      resolve(true);
    };
    img.onerror = () => resolve(false);
    img.src = url;
  });
}
function demAt(u, v) {
  if (!DEM.ready) return 0;
  const x = Math.min(DEM.w - 1, Math.max(0, Math.round(u * (DEM.w - 1))));
  const y = Math.min(DEM.h - 1, Math.max(0, Math.round((1 - v) * (DEM.h - 1))));
  return DEM.data[(y * DEM.w + x) * 4] / 255;
}
function radiusAt(lat, lon) {
  return 1 + demAt((lon + 180) / 360, (lat + 90) / 180) * AMP;
}

/* ------------------------------------------------------------------ */
/*  globe                                                              */
/* ------------------------------------------------------------------ */
const globe = new THREE.Group();
scene.add(globe);

const SEG = Q.mobile ? 64 : 128;

const earthMat = new THREE.MeshPhongMaterial({
  map: dayTex,
  specularMap: specTex,
  specular: new THREE.Color(0x6f93c0),
  shininess: 26
});
if (Q.normal) {
  earthMat.normalMap = normalTex;
  const ns = Q.mobile ? 0.9 : 1.15;
  earthMat.normalScale.set(ns, ns);
}
if (Q.bump) {
  earthMat.bumpMap = bumpTex;
  earthMat.bumpScale = 0.05;
}

/* live ocean: scrolling water normals + sun glint, water only */
if (Q.water) earthMat.onBeforeCompile = (shader) => {
  shader.uniforms.uWaterN = { value: waterNTex };
  shader.uniforms.uWaterMask = { value: specTex };
  shader.uniforms.uTime = { value: 0 };
  shader.fragmentShader = 'uniform sampler2D uWaterN;\nuniform sampler2D uWaterMask;\nuniform float uTime;\n' + shader.fragmentShader;
  shader.fragmentShader = shader.fragmentShader.replace('#include <normal_fragment_maps>', `
  #include <normal_fragment_maps>
  {
    vec2 wuv = vMapUv * vec2(26.0, 13.0);
    vec3 w1 = texture2D(uWaterN, wuv + vec2(uTime * 0.011, uTime * 0.0045)).xyz * 2.0 - 1.0;
    vec3 w2 = texture2D(uWaterN, wuv * 1.9 - vec2(uTime * 0.0065, uTime * 0.014)).xyz * 2.0 - 1.0;
    vec3 wv = normalize(w1 + w2);
    float wm = smoothstep(0.45, 0.85, texture2D(uWaterMask, vMapUv).r);
    normal = normalize(mix(normal, normalize(normal + vec3(wv.xy * 0.45, 0.0)), wm));
  }`);
  earthMat.userData.shader = shader;
};
const earth = new THREE.Mesh(new THREE.SphereGeometry(1, SEG, SEG), earthMat);
globe.add(earth);

function buildReliefGeometry(segW, segH) {
  const geo = new THREE.SphereGeometry(1, segW, segH);
  const pos = geo.attributes.position, uv = geo.attributes.uv;
  for (let i = 0; i < pos.count; i++) {
    const k = 1 + demAt(uv.getX(i), uv.getY(i)) * AMP;
    pos.setXYZ(i, pos.getX(i) * k, pos.getY(i) * k, pos.getZ(i) * k);
  }
  pos.needsUpdate = true;
  geo.computeVertexNormals();
  geo.computeBoundingSphere();
  return geo;
}

/* night city lights, faded in on the dark side */
const nightMat = new THREE.ShaderMaterial({
  uniforms: { uNight: { value: nightTex }, uSun: { value: sunDir } },
  vertexShader: `
    varying vec2 vUv; varying vec3 vN;
    void main(){
      vUv = uv;
      vN = normalize(mat3(modelMatrix) * normal);
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }`,
  fragmentShader: `
    uniform sampler2D uNight; uniform vec3 uSun;
    varying vec2 vUv; varying vec3 vN;
    void main(){
      float d = dot(normalize(vN), normalize(uSun));
      float night = smoothstep(0.18, -0.22, d);
      vec3 c = texture2D(uNight, vUv).rgb;
      float lum = max(max(c.r, c.g), c.b);
      vec3 col = c * vec3(1.0, 0.86, 0.62) * 1.55;
      gl_FragColor = vec4(col * night, lum * night);
    }`,
  transparent: true,
  blending: THREE.AdditiveBlending,
  depthWrite: false
});
const nightMesh = new THREE.Mesh(new THREE.SphereGeometry(1.0015, SEG, SEG), nightMat);
globe.add(nightMesh);

/* clouds */
/* no clouds by request */

/* atmosphere halo */
const atmoMat = new THREE.ShaderMaterial({
  uniforms: { uColor: { value: new THREE.Color(0x4d8dff) }, uSun: { value: sunDir } },
  vertexShader: `
    varying vec3 vN; varying vec3 vP;
    void main(){
      vN = normalize(mat3(modelMatrix) * normal);
      vec4 wp = modelMatrix * vec4(position, 1.0);
      vP = wp.xyz;
      gl_Position = projectionMatrix * viewMatrix * wp;
    }`,
  fragmentShader: `
    uniform vec3 uColor; uniform vec3 uSun;
    varying vec3 vN; varying vec3 vP;
    void main(){
      vec3 v = normalize(cameraPosition - vP);
      float fres = pow(clamp(1.0 - abs(dot(vN, v)), 0.0, 1.0), 3.0);
      float lit = clamp(dot(normalize(vN), normalize(uSun)) * 0.7 + 0.45, 0.0, 1.0);
      float a = fres * (0.16 + 0.95 * lit);
      gl_FragColor = vec4(uColor, 1.0) * a * 1.05;
    }`,
  transparent: true,
  blending: THREE.AdditiveBlending,
  side: THREE.BackSide,
  depthWrite: false
});
globe.add(new THREE.Mesh(new THREE.SphereGeometry(1.032, Q.mobile ? 40 : 64, Q.mobile ? 24 : 48), atmoMat));

/* ------------------------------------------------------------------ */
/*  stars                                                              */
/* ------------------------------------------------------------------ */
function starTexture() {
  const s = 64, c = document.createElement('canvas'); c.width = c.height = s;
  const g = c.getContext('2d');
  const grd = g.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
  grd.addColorStop(0, 'rgba(255,255,255,1)');
  grd.addColorStop(0.28, 'rgba(255,255,255,.85)');
  grd.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grd; g.fillRect(0, 0, s, s);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
}
const glowTex = starTexture();

function dotTexture() {
  const s = 64, c = document.createElement('canvas'); c.width = c.height = s;
  const g = c.getContext('2d');
  const grd = g.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
  grd.addColorStop(0, 'rgba(255,255,255,1)');
  grd.addColorStop(0.62, 'rgba(255,255,255,1)');
  grd.addColorStop(0.80, 'rgba(255,255,255,.55)');
  grd.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grd; g.beginPath(); g.arc(s / 2, s / 2, s / 2, 0, Math.PI * 2); g.fill();
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
}
function ringTexture() {
  const s = 128, c = document.createElement('canvas'); c.width = c.height = s;
  const g = c.getContext('2d');
  g.strokeStyle = 'rgba(255,255,255,.95)';
  g.lineWidth = 6;
  g.beginPath(); g.arc(s / 2, s / 2, s / 2 - 8, 0, Math.PI * 2); g.stroke();
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
}
const dotTex = dotTexture();
const ringTex = ringTexture();

function buildStars() {
  const N = Q.stars;
  const pos = new Float32Array(N * 3), col = new Float32Array(N * 3), size = new Float32Array(N);
  const c = new THREE.Color();
  for (let i = 0; i < N; i++) {
    const u = Math.random() * 2 - 1, th = Math.random() * Math.PI * 2, r = 60 + Math.random() * 90;
    const s = Math.sqrt(1 - u * u);
    pos[i * 3] = r * s * Math.cos(th);
    pos[i * 3 + 1] = r * u;
    pos[i * 3 + 2] = r * s * Math.sin(th);
    const t = Math.random();
    if (t > 0.94) c.setHSL(0.58, 0.35, 0.92);
    else if (t > 0.88) c.setHSL(0.09, 0.55, 0.86);
    else c.setHSL(0.6, 0.08, 0.72 + Math.random() * 0.28);
    col[i * 3] = c.r; col[i * 3 + 1] = c.g; col[i * 3 + 2] = c.b;
    size[i] = Math.random() > 0.985 ? 1.9 : 0.5 + Math.random() * 0.9;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.setAttribute('aSize', new THREE.BufferAttribute(size, 1));
  const m = new THREE.PointsMaterial({
    map: glowTex, vertexColors: true, transparent: true, depthWrite: false,
    size: 1.1, sizeAttenuation: true, opacity: 0.95, blending: THREE.AdditiveBlending
  });
  m.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader
      .replace('void main() {', 'attribute float aSize;\nvoid main() {')
      .replace('gl_PointSize = size;', 'gl_PointSize = size * aSize;');
  };
  const pts = new THREE.Points(g, m);
  pts.frustumCulled = false;
  return pts;
}
const stars = buildStars();
scene.add(stars);

/* ------------------------------------------------------------------ */
/*  country borders + graticule                                        */
/* ------------------------------------------------------------------ */
function ringToSegments(ring, _r, out) {
  for (let i = 0; i < ring.length - 4; i += 2) {
    const lat1 = ring[i + 1], lon1 = ring[i], lat2 = ring[i + 3], lon2 = ring[i + 2];
    const a = latLonToVec3(lat1, lon1, radiusAt(lat1, lon1) + 0.0018);
    const b = latLonToVec3(lat2, lon2, radiusAt(lat2, lon2) + 0.0018);
    out.push(a.x, a.y, a.z, b.x, b.y, b.z);
  }
}
const borderGroup = new THREE.Group();
globe.add(borderGroup);

let bordersBuilt = false;
function buildBorders() {
  if (bordersBuilt) return;
  bordersBuilt = true;
  fetch('borders.json').then(r => r.json()).then(rings => {
    const verts = [];
    for (const ring of rings) ringToSegments(ring, 0, verts);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
    const m = new THREE.LineBasicMaterial({ color: 0xbcdcff, transparent: true, opacity: 0.42, depthWrite: false });
    const lines = new THREE.LineSegments(g, m);
    lines.frustumCulled = false;
    borderGroup.add(lines);
  }).catch(() => {});
}

const gridGroup = new THREE.Group();
gridGroup.visible = false;
globe.add(gridGroup);
function buildGrid() {
  gridGroup.clear();
  const verts = [];
  const push = (lat1, lon1, lat2, lon2) => {
    const a = latLonToVec3(lat1, lon1, radiusAt(lat1, lon1) + 0.0022);
    const b = latLonToVec3(lat2, lon2, radiusAt(lat2, lon2) + 0.0022);
    verts.push(a.x, a.y, a.z, b.x, b.y, b.z);
  };
  for (let lat = -60; lat <= 60; lat += 30) {
    for (let lon = -180; lon < 180; lon += 3) push(lat, lon, lat, lon + 3);
  }
  for (let lon = -180; lon < 180; lon += 30) {
    for (let lat = -87; lat < 87; lat += 3) push(lat, lon, lat + 3, lon);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
  gridGroup.add(new THREE.LineSegments(g, new THREE.LineBasicMaterial({
    color: 0x9dc4ff, transparent: true, opacity: 0.24, depthWrite: false
  })));
}


/* ------------------------------------------------------------------ */
/*  طبقات المنهج (مناخ / نبات / سكان / موارد / توقيت)                  */
/* ------------------------------------------------------------------ */
const layerHolder = new THREE.Group();
globe.add(layerHolder);
let layerMesh = null, layerId = null, layerOpacity = 0.72;

const curPanel = document.getElementById('curriculum');
const curList = document.getElementById('cur-list');
const curLegend = document.getElementById('cur-legend');
const curNote = document.getElementById('cur-note');
const curAlpha = document.getElementById('cur-alpha');
const curAlphaWrap = document.getElementById('cur-alpha-wrap');
const btnCur = document.getElementById('btn-curriculum');

function makeChip(id, label) {
  const b = document.createElement('button');
  b.className = 'cur-btn'; b.dataset.id = id || 'none';
  b.textContent = label;
  b.addEventListener('click', () => setLayer(id));
  curList.appendChild(b);
  return b;
}
makeChip(null, 'بدون طبقة');
for (const d of LAYER_DEFS) makeChip(d.id, d.name);

function paintChips() {
  for (const b of curList.children) {
    b.classList.toggle('on', (b.dataset.id === 'none' && !layerId) || b.dataset.id === layerId);
  }
}

const texLoader = new THREE.TextureLoader();

function setLayer(id) {
  if (layerMesh) {
    layerHolder.remove(layerMesh);
    layerMesh.geometry.dispose();
    if (layerMesh.material.map) layerMesh.material.map.dispose();
    layerMesh.material.dispose();
    layerMesh = null;
  }
  layerId = id;
  st.idle = 0;
  paintChips();
  btnCur.classList.toggle('on', !!id);
  if (!id) {
    curLegend.hidden = true; curLegend.innerHTML = '';
    curNote.hidden = true; curAlphaWrap.hidden = true;
    return;
  }
  const def = LAYER_DEFS.find(d => d.id === id);
  const mat = new THREE.MeshBasicMaterial({ transparent: true, opacity: layerOpacity, depthWrite: false });
  layerMesh = new THREE.Mesh(new THREE.SphereGeometry(1.05, 96, 64), mat);
  layerMesh.renderOrder = 2;
  layerHolder.add(layerMesh);

  if (def.src) {
    texLoader.load(def.src, (t) => {
      t.colorSpace = THREE.SRGBColorSpace;
      t.anisotropy = maxAniso;
      if (layerId !== id || !layerMesh) return;
      mat.map = t; mat.needsUpdate = true;
    }, undefined, () => {});
  } else if (!window.__rings) {
    loadRings().then(() => { if (layerId === id) setLayer(id); }).catch(() => {});
  } else {
    const cv = buildLayerCanvas(id);
    const t = new THREE.CanvasTexture(cv);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = maxAniso;
    mat.map = t; mat.needsUpdate = true;
  }
  curLegend.innerHTML = def.legend.map(l => '<span class="leg"><i style="background:' + l.c + '"></i>' + l.t + '</span>').join('');
  curLegend.hidden = false;
  curNote.textContent = def.note || '';
  curNote.hidden = !def.note;
  curAlphaWrap.hidden = false;
}

curAlpha.addEventListener('input', () => {
  layerOpacity = +curAlpha.value / 100;
  if (layerMesh) layerMesh.material.opacity = layerOpacity;
});

btnCur.addEventListener('click', () => {
  const open = curPanel.hidden;
  curPanel.hidden = !open;
  btnCur.classList.toggle('on', open || !!layerId);
});
document.getElementById('cur-close').addEventListener('click', () => {
  curPanel.hidden = true;
  btnCur.classList.toggle('on', !!layerId);
});
loadRings().catch(() => {});

/* ------------------------------------------------------------------ */
/*  markers — نقطة واحدة لكل طبقة بدل 3 sprites لكل علامة              */
/*  38 علامة كانت 114 draw call، دلوقتي 3 مهما كان العدد               */
/* ------------------------------------------------------------------ */
const markerGroup = new THREE.Group();
globe.add(markerGroup);

const hitGeo = new THREE.SphereGeometry(0.033, 8, 8);
const hitMat = new THREE.MeshBasicMaterial({ visible: false });
const hitTargets = [];
const markers = [];
const labelLayer = document.getElementById('labels');
const N_MARK = MARKERS.length;

function markerPos(m) {
  return latLonToVec3(m.lat, m.lon, radiusAt(m.lat, m.lon) + 0.004);
}

const mPosArr = new Float32Array(N_MARK * 3);
const mColArr = new Float32Array(N_MARK * 3);
const mFadeArr = new Float32Array(N_MARK);
const mActArr = new Float32Array(N_MARK);
const mPhaseArr = new Float32Array(N_MARK);

const markerGeo = new THREE.BufferGeometry();
markerGeo.setAttribute('position', new THREE.BufferAttribute(mPosArr, 3));
markerGeo.setAttribute('aColor', new THREE.BufferAttribute(mColArr, 3));
markerGeo.setAttribute('aFade', new THREE.BufferAttribute(mFadeArr, 1));
markerGeo.setAttribute('aAct', new THREE.BufferAttribute(mActArr, 1));
markerGeo.setAttribute('aPhase', new THREE.BufferAttribute(mPhaseArr, 1));
markerGeo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1.2);

const MARKER_VS = `
  attribute vec3 aColor; attribute float aFade; attribute float aAct; attribute float aPhase;
  uniform float uTime; uniform float uScale; uniform float uSize;
  varying vec3 vC; varying float vA;
  void main(){
    vC = aColor;
    float ph = fract(uTime * 0.45 + aPhase);
    float sz = uSize;
    float al = aFade;
    #ifdef LAYER_RING
      sz *= (0.55 + ph * 1.15) * (1.0 + aAct * 0.35);
      al *= (1.0 - ph) * 0.5;
    #endif
    #ifdef LAYER_GLOW
      sz *= (1.0 + aAct * 0.35);
      al *= 0.16;
    #endif
    #ifdef LAYER_CORE
      sz *= (1.0 + aAct * 0.45);
    #endif
    vA = al;
    if (al <= 0.002) { gl_PointSize = 0.0; gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_PointSize = max(1.0, sz * uScale / max(0.05, -mv.z));
    gl_Position = projectionMatrix * mv;
  }`;
const MARKER_FS = `
  uniform sampler2D uMap;
  varying vec3 vC; varying float vA;
  void main(){
    vec4 t = texture2D(uMap, gl_PointCoord);
    gl_FragColor = vec4(vC * t.rgb, t.a * vA);
  }`;

function pointMaterial(define, map, sizePx) {
  return new THREE.ShaderMaterial({
    uniforms: {
      uMap: { value: map }, uTime: { value: 0 },
      uScale: { value: 1 }, uSize: { value: sizePx }
    },
    defines: define,
    vertexShader: MARKER_VS,
    fragmentShader: MARKER_FS,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending
  });
}

const markerLayers = [
  new THREE.Points(markerGeo, pointMaterial({ LAYER_CORE: 1 }, dotTex, 6)),
  new THREE.Points(markerGeo, pointMaterial({ LAYER_GLOW: 1 }, glowTex, 26)),
  new THREE.Points(markerGeo, pointMaterial({ LAYER_RING: 1 }, ringTex, 18))
];
for (const p of markerLayers) { p.frustumCulled = false; p.renderOrder = 3; markerGroup.add(p); }

function buildMarkers() {
  for (let i = 0; i < MARKERS.length; i++) {
    const m = MARKERS[i];
    const color = new THREE.Color(CAT[m.cat].color);
    const pos = markerPos(m);
    const n = pos.clone().normalize();
    mPosArr[i * 3] = pos.x; mPosArr[i * 3 + 1] = pos.y; mPosArr[i * 3 + 2] = pos.z;
    mColArr[i * 3] = color.r; mColArr[i * 3 + 1] = color.g; mColArr[i * 3 + 2] = color.b;
    mPhaseArr[i] = Math.random();

    const hit = new THREE.Mesh(hitGeo, hitMat);
    hit.position.copy(pos);
    hit.userData.marker = m;
    hitTargets.push(hit);
    markerGroup.add(hit);

    const el = document.createElement('div');
    el.className = 'mlabel';
    el.textContent = m.name;
    labelLayer.appendChild(el);

    markers.push({
      ...m, pos, nx: n.x, ny: n.y, nz: n.z, hit, el, color,
      visibleNow: true, lastF: -1, lastAct: -1, lastA: 0,
      lastX: -9999, lastY: -9999, lw: 70
    });
  }
  markerGeo.attributes.position.needsUpdate = true;
  markerGeo.attributes.aColor.needsUpdate = true;
  markerGeo.attributes.aPhase.needsUpdate = true;
  requestAnimationFrame(() => { for (const mk of markers) mk.lw = mk.el.offsetWidth || 70; });
}

function reprojectMarkers() {
  for (let i = 0; i < markers.length; i++) {
    const m = markers[i];
    const p = markerPos(m);
    m.pos.copy(p);
    m.hit.position.copy(p);
    mPosArr[i * 3] = p.x; mPosArr[i * 3 + 1] = p.y; mPosArr[i * 3 + 2] = p.z;
  }
  markerGeo.attributes.position.needsUpdate = true;
}

/* ------------------------------------------------------------------ */
/*  country names                                                      */
/* ------------------------------------------------------------------ */
const countryLayer = document.getElementById('labels');
const countryEls = [];
const SHORT = {
  'الجمهورية العربية السورية': 'سوريا',
  'جمهورية مصر العربية': 'مصر',
  'الجماهيرية العربية الليبية الشعبية الاشتراكية': 'ليبيا',
  'الجمهورية الجزائرية الديمقراطية الشعبية': 'الجزائر',
  'المملكة المغربية': 'المغرب',
  'الجمهورية التونسية': 'تونس',
  'المملكة العربية السعودية': 'السعودية',
  'الإمارات العربية المتحدة': 'الإمارات',
  'الولايات المتحدة الأمريكية': 'الولايات المتحدة',
  'المملكة المتحدة': 'بريطانيا',
  'الاتحاد الروسي': 'روسيا',
  'جمهورية الصين الشعبية': 'الصين',
  'جمهورية الهند': 'الهند',
  'جمهورية إيران الإسلامية': 'إيران',
  'جمهورية باكستان الإسلامية': 'باكستان',
  'جمهورية تركيا': 'تركيا',
  'جمهورية العراق': 'العراق',
  'جمهورية السودان': 'السودان',
  'جمهورية الكونغو الديمقراطية': 'الكونغو الديمقراطية',
  'جمهورية جنوب أفريقيا': 'جنوب أفريقيا',
  'جمهورية كوريا': 'كوريا الجنوبية',
  'جمهورية إندونيسيا': 'إندونيسيا',
  'المملكة الأردنية الهاشمية': 'الأردن',
  'جمهورية كولومبيا': 'كولومبيا',
  'الجمهورية الأرجنتينية': 'الأرجنتين',
  'الجمهورية المكسيكية المتحدة': 'المكسيك',
  'جمهورية كازاخستان': 'كازاخستان',
  'الجمهورية الفيدرالية الديمقراطية لإثيوبيا': 'إثيوبيا'
};
let countriesOn = true;

fetch('countries.json').then(r => r.json()).then(list => {
  for (const c of list) {
    const el = document.createElement('div');
    el.className = 'clabel';
    el.textContent = SHORT[c.n] || c.n;
    countryLayer.appendChild(el);
    const v = latLonToVec3(c.lat, c.lon, 1.02);
    const rec = {
      ...c, el, v, nx: v.x / 1.02, ny: v.y / 1.02, nz: v.z / 1.02,
      hw: 40, lastA: -1, lastX: -9999, lastY: -9999, dotOn: false
    };
    countryEls.push(rec);
    requestAnimationFrame(() => { rec.hw = el.offsetWidth || 40; });
  }
}).catch(() => {});

/* ------------------------------------------------------------------ */
/*  camera state & controls                                            */
/* ------------------------------------------------------------------ */
const HOME = { lat: 22, lon: 26, dist: 4.4 };
const st = {
  lat: HOME.lat, lon: HOME.lon, dist: HOME.dist,
  tLat: HOME.lat, tLon: HOME.lon, tDist: HOME.dist,
  idle: 0, userMoved: false, filter: 'all', active: null, autoRotate: true
};
const MIN_DIST = isCoarse ? 1.95 : 1.45;
const maxDist = () => HOME.dist * 1.9;
const zoomClamp = (v) => clamp(v, MIN_DIST, maxDist());
function fitDistance() {
  const halfH = Math.tan((camera.fov * DEG) / 2);
  const halfW = halfH * camera.aspect;
  const fill = 0.66;                    // globe radius as a share of the shortest half-side
  return Math.max(1 / (fill * halfH), 1 / (fill * halfW));
}

const q = new URLSearchParams(location.search);
let urlDist = false;
if (q.has('lat')) { st.lat = st.tLat = parseFloat(q.get('lat')); }
if (q.has('lon')) { st.lon = st.tLon = parseFloat(q.get('lon')); }
if (q.has('dist')) { st.dist = st.tDist = parseFloat(q.get('dist')); urlDist = true; }

function applyCamera() {
  const p = latLonToVec3(st.lat, st.lon, st.dist);
  camera.position.copy(p);
  camera.lookAt(0, 0, 0);
}

const pointers = new Map();
let dragging = false, moved = 0, pinchStart = 0, pinchDist = 0, lastTap = 0;

function distBetween() {
  const [a, b] = [...pointers.values()];
  return Math.hypot(a.x - b.x, a.y - b.y);
}

canvas.addEventListener('pointerdown', (e) => {
  canvas.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pointers.size === 1) { dragging = true; moved = 0; }
  if (pointers.size === 2) { pinchStart = distBetween(); pinchDist = st.tDist; dragging = false; }
  st.userMoved = true; st.idle = 0;
});

canvas.addEventListener('pointermove', (e) => {
  const prev = pointers.get(e.pointerId);
  if (!prev) return;
  const dx = e.clientX - prev.x, dy = e.clientY - prev.y;
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

  if (pointers.size === 2) {
    const d = distBetween();
    if (pinchStart > 0) {
      st.tDist = zoomClamp(pinchDist * (pinchStart / Math.max(d, 1)));
    }
    return;
  }
  if (!dragging) return;
  moved += Math.abs(dx) + Math.abs(dy);
  const k = 0.16 * Math.min(1.6, st.dist / 3.15);
  st.tLon -= dx * k;
  st.tLat = clamp(st.tLat + dy * k, -85, 85);
  st.idle = 0;
});

function endPointer(e) {
  const had = pointers.get(e.pointerId);
  pointers.delete(e.pointerId);
  if (pointers.size === 0) {
    if (had && moved < 9 && dragging) handleTap(e);
    dragging = false; pinchStart = 0;
  }
}
canvas.addEventListener('pointerup', endPointer);
canvas.addEventListener('pointercancel', endPointer);
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  st.tDist = zoomClamp(st.tDist * (1 + e.deltaY * 0.0012));
  st.idle = 0; st.userMoved = true;
}, { passive: false });

function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }

const raycaster = new THREE.Raycaster();
const ndc = new THREE.Vector2();
const camDir = new THREE.Vector3();

function handleTap(e) {
  const rect = canvas.getBoundingClientRect();
  ndc.set(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
  raycaster.setFromCamera(ndc, camera);
  camDir.copy(camera.position).normalize();
  const hits = raycaster.intersectObjects(hitTargets, false);
  for (const h of hits) {
    const m = h.object.userData.marker;
    if (!m) continue;
    if (!isVisible(m)) continue;
    openCard(m, true);
    return;
  }
  closeCard();
}

function isVisible(m) {
  const mk = markers.find(x => x.id === m.id);
  return mk ? mk.visibleNow : true;
}

/* ------------------------------------------------------------------ */
/*  card + chips                                                       */
/* ------------------------------------------------------------------ */
const card = document.getElementById('card');
const cardTitle = document.getElementById('card-title');
const cardInfo = document.getElementById('card-info');
const cardCatTxt = document.getElementById('card-cat-txt');
const cardDot = document.getElementById('card-dot');
const cardCoords = document.getElementById('card-coords');

const AR = new Intl.NumberFormat('ar-EG');

function coordText(lat, lon) {
  const ns = lat >= 0 ? 'شمالًا' : 'جنوبًا';
  const ew = lon >= 0 ? 'شرقًا' : 'غربًا';
  return `خط عرض ${AR.format(Math.abs(lat).toFixed(1))}° ${ns} · خط طول ${AR.format(Math.abs(lon).toFixed(1))}° ${ew}`;
}

function openCard(m, focus) {
  st.active = m.id;
  cardTitle.textContent = m.name;
  cardInfo.textContent = m.info;
  cardCatTxt.textContent = CAT[m.cat].label;
  cardDot.style.color = CAT[m.cat].color;
  cardCoords.textContent = coordText(m.lat, m.lon);
  card.hidden = false;
  document.body.classList.add('card-open');
  if (focus) {
    st.tLat = clamp(m.lat, -85, 85);
    st.tLon = m.lon;
    st.tDist = zoomClamp(Math.min(st.dist, 2.15));
  }
  markers.forEach(mk => mk.el.classList.toggle('hi', mk.id === m.id));
}

function closeCard() {
  card.hidden = true;
  document.body.classList.remove('card-open');
  st.active = null;
  markers.forEach(mk => mk.el.classList.remove('hi'));
}
document.getElementById('card-close').addEventListener('click', closeCard);

const ICONS = {
  all: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="7" cy="7" r="2.1"/><circle cx="17" cy="7" r="2.1"/><circle cx="7" cy="17" r="2.1"/><circle cx="17" cy="17" r="2.1"/></svg>',
  continents: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M4 9.5 9 5l6 1.5 5 4-2.5 5-4 4-5-1-4.5-4z"/><path d="M9 5v6l3 3"/></svg>',
  oceans: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M3 9c2 0 2.5-1.6 4.5-1.6S10 9 12 9s2.5-1.6 4.5-1.6S19 9 21 9"/><path d="M3 14c2 0 2.5-1.6 4.5-1.6S10 14 12 14s2.5-1.6 4.5-1.6S19 14 21 14"/><path d="M3 19c2 0 2.5-1.6 4.5-1.6S10 19 12 19s2.5-1.6 4.5-1.6S19 19 21 19"/></svg>',
  mountains: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M2 19 9 7l3.4 5.6L15 9l7 10z"/><path d="M7.4 10.4 9 7l1.6 3.4"/></svg>',
  deserts: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="12" cy="9" r="3.4"/><path d="M12 2v1.6M12 14.4V16M5 9H3.4M20.6 9H19M6.8 3.8 5.6 2.6M18.4 2.6l-1.2 1.2"/><path d="M2 20c3 0 3-2 6-2s3 2 6 2 3-2 6-2"/></svg>',
  rivers: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M5 3c0 4 6 4 6 8s-4 3-4 6 3 4 3 4"/><path d="M15 3c0 3 3 4 3 7"/></svg>',
  lines: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M3 8h18M3 12h18M3 16h18" stroke-dasharray="3 3"/></svg>'
};

const chipsEl = document.getElementById('chips');
for (const c of CATEGORIES) {
  const b = document.createElement('button');
  b.className = 'chip' + (c.id === 'all' ? ' on' : '');
  b.dataset.cat = c.id;
  b.style.setProperty('--c', c.id === 'all' ? '#c9b6ff' : c.color);
  b.innerHTML = `<span class="ic">${ICONS[c.id] || ''}</span><span>${c.label}</span>`;
  b.addEventListener('click', () => {
    st.filter = c.id;
    [...chipsEl.children].forEach(x => x.classList.toggle('on', x.dataset.cat === c.id));
    if (st.active) {
      const a = markers.find(x => x.id === st.active);
      if (a && c.id !== 'all' && a.cat !== c.id) closeCard();
    }
    st.idle = 0;
  });
  chipsEl.appendChild(b);
}

document.getElementById('btn-countries').addEventListener('click', (e) => {
  countriesOn = !countriesOn;
  st.idle = 0;
  e.currentTarget.classList.toggle('on', countriesOn);
});

document.getElementById('btn-grid').addEventListener('click', (e) => {
  gridGroup.visible = !gridGroup.visible;
  st.idle = 0;
  e.currentTarget.classList.toggle('on', gridGroup.visible);
});
document.getElementById('btn-reset').addEventListener('click', () => {
  st.tLat = HOME.lat; st.tLon = HOME.lon; st.tDist = HOME.dist;
  closeCard();
  st.idle = 0;
});

/* hint fade */
const hint = document.getElementById('hint');
setTimeout(() => hint.classList.add('off'), 5200);

/* ------------------------------------------------------------------ */
/*  resize                                                             */
/* ------------------------------------------------------------------ */
let fitted = false;
function resize() {
  const w = window.innerWidth, h = window.innerHeight;
  renderer.setPixelRatio(pickPixelRatio());
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  const d = fitDistance();
  HOME.dist = d;
  if (!fitted) {
    fitted = true;
    if (!urlDist) { st.dist = st.tDist = d; }
  }
  st.tDist = zoomClamp(st.tDist);
  st.dist = zoomClamp(st.dist);
  for (const mk of markers) { mk.lw = mk.el.offsetWidth || 70; mk.lastX = -9999; }
}
window.addEventListener('resize', resize);
resize();

/* ------------------------------------------------------------------ */
/*  loop                                                               */
/* ------------------------------------------------------------------ */
const clock = new THREE.Clock();
const tmp = new THREE.Vector3();
let frame = 0;
const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

function pxToWorld(px) {
  return px * (2 * Math.tan((camera.fov * DEG) / 2) * st.dist) / window.innerHeight;
}

function updateMarkers(dt, t) {
  camDir.copy(camera.position).normalize();
  const cdx = camDir.x, cdy = camDir.y, cdz = camDir.z;
  const hitWorld = pxToWorld(26) / 0.033;
  let dirty = false;

  for (let i = 0; i < markers.length; i++) {
    const m = markers[i];
    const facing = m.nx * cdx + m.ny * cdy + m.nz * cdz;
    const catOn = st.filter === 'all' || m.cat === st.filter;
    const vis = catOn && facing > 0.045;
    m.visibleNow = vis;
    const f = vis ? clamp((facing - 0.045) / 0.2, 0, 1) : 0;
    const act = (vis && st.active === m.id) ? 1 : 0;
    if (f !== m.lastF || act !== m.lastAct) {
      m.lastF = f; m.lastAct = act;
      mFadeArr[i] = f; mActArr[i] = act;
      dirty = true;
    }
    if (vis) m.hit.scale.setScalar(hitWorld);
  }

  if (dirty) {
    markerGeo.attributes.aFade.needsUpdate = true;
    markerGeo.attributes.aAct.needsUpdate = true;
  }
}

const placedLabels = [];
function updateCountryLabels() {
  const w = window.innerWidth, h = window.innerHeight;
  // حدّ الأفق: نقطة على سطح الكورة بتبان بس لو زاويتها عن اتجاه الكاميرا
  // أقل من acos(1/dist) — أي أسماء البلاد اللي ورا الكورة بتتشال.
  const horizon = Math.min(0.985, 1 / Math.max(1.001, st.dist)) * 1.02;
  const show = countriesOn;
  const maxRank = st.dist > 6 ? 3 : (st.dist > 4 ? 4 : (st.dist > 2.6 ? 5 : 6));
  const dotsOn = show && st.dist < 5.4;
  const padX = 20;
  const cdx = camDir.x, cdy = camDir.y, cdz = camDir.z;
  placedLabels.length = 0;
  let dots = 0;

  for (let i = 0; i < countryEls.length; i++) {
    const c = countryEls[i];
    const facing = c.nx * cdx + c.ny * cdy + c.nz * cdz;
    let x = 0, y = 0, inView = false;

    // البلاد اللي مش هتترسم أصلاً (رتبتها عالية وإحنا بعيد) مش بتتحسب
    if (show && (c.r <= maxRank || dotsOn) && facing > horizon) {
      tmp.copy(c.v).project(camera);
      if (tmp.z <= 1) {
        x = (tmp.x * 0.5 + 0.5) * w;
        y = (-tmp.y * 0.5 + 0.5) * h;
        inView = x >= padX && x <= w - padX && y >= 92 && y <= h - 112;
      }
    }

    let alpha = 0;
    if (inView && c.r <= maxRank) {
      const hw = (c.hw || 30) * 0.5 + 7, hh = 12;
      let clash = false;
      for (let k = 0; k < placedLabels.length; k++) {
        const q = placedLabels[k];
        if (Math.abs(q[0] - x) < q[2] + hw && Math.abs(q[1] - y) < hh * 2) { clash = true; break; }
      }
      if (!clash) {
        placedLabels.push([x, y, hw]);
        alpha = clamp((facing - horizon) / 0.18, 0, 1) * 0.95;
      }
    }

    // الشفافية بتتكتب بس لما تتغير فعلًا: الاسم اللي خرج من الشاشة أو لفّ
    // ورا الكورة لازم يختفي، بس مش محتاج نعيد كتابة نفس القيمة كل فريم.
    const a = alpha > 0.02 ? Math.round(alpha * 100) / 100 : 0;
    if (a !== c.lastA) {
      c.el.style.opacity = a ? String(a) : '0';
      if (!!a !== (c.lastA > 0)) c.el.classList.toggle('on', !!a);
      c.lastA = a;
    }
    if (a && (Math.abs(x - c.lastX) > 0.35 || Math.abs(y - c.lastY) > 0.35)) {
      c.el.style.transform = 'translate(-50%,-50%) translate(' + x.toFixed(1) + 'px,' + y.toFixed(1) + 'px)';
      c.lastX = x; c.lastY = y;
    }

    // نقطة صغيرة للبلاد اللي اسمها مش ظاهر
    const wantDot = dotsOn && !a && inView && dots < 48;
    if (wantDot) {
      if (!c.dot) { c.dot = document.createElement('div'); c.dot.className = 'cdot'; countryLayer.appendChild(c.dot); }
      if (!c.dotOn) { c.dot.classList.add('on'); c.dotOn = true; }
      if (Math.abs(x - c.dotX) > 0.35 || Math.abs(y - c.dotY) > 0.35) {
        c.dot.style.transform = 'translate(-50%,-50%) translate(' + x.toFixed(1) + 'px,' + y.toFixed(1) + 'px)';
        c.dotX = x; c.dotY = y;
      }
      dots++;
    } else if (c.dot && c.dotOn) {
      c.dot.classList.remove('on'); c.dotOn = false;
    }
  }
}

function updateLabels() {
  const w = window.innerWidth, h = window.innerHeight;
  const show = st.dist < 2.15;
  const placed = [];
  for (let i = 0; i < markers.length; i++) {
    const m = markers[i];
    const hide = () => {
      if (m.lastA) { m.el.classList.remove('on'); m.el.style.opacity = '0'; m.lastA = 0; }
    };
    if (!show || !m.visibleNow) { hide(); continue; }
    tmp.copy(m.pos).project(camera);
    if (tmp.z > 1) { hide(); continue; }
    const x = (tmp.x * 0.5 + 0.5) * w;
    const y = (-tmp.y * 0.5 + 0.5) * h - 16;
    let clash = false;
    const hw = (m.lw || 70) * 0.5 + 6;
    for (let k = 0; k < placed.length; k++) {
      const q = placed[k];
      if (Math.abs(q[0] - x) < q[2] + hw && Math.abs(q[1] - y) < 26) { clash = true; break; }
    }
    if (clash) { hide(); continue; }
    placed.push([x, y, hw]);
    if (!m.lastA) { m.el.classList.add('on'); m.el.style.opacity = '1'; m.lastA = 1; }
    if (Math.abs(x - m.lastX) > 0.35 || Math.abs(y - m.lastY) > 0.35) {
      m.el.style.transform = `translate(-50%,-50%) translate(${x.toFixed(1)}px,${y.toFixed(1)}px)`;
      m.lastX = x; m.lastY = y;
    }
  }
}

/* لو الجهاز مش ماسك الفريم: قلّل البكسلات، وبعدها وقّف الدوران التلقائي */
let tier = 0, accT = 0, accN = 0, fpsAvg = 60;
function watchPerf(dt) {
  fpsAvg = fpsAvg * 0.9 + (1 / Math.max(0.001, dt)) * 0.1;
  if (tier >= 2) return;
  accT += dt; accN++;
  if (accN < 45) return;
  const avg = accT / accN; accT = 0; accN = 0;
  if (avg <= 0.026) return;
  tier++;
  if (tier === 1) { Q.dprMax = Math.min(Q.dprMax, 1); resize(); }
  else { st.autoRotate = false; }
}

function tick() {
  requestAnimationFrame(tick);
  const dt = Math.min(clock.getDelta(), 0.05);
  const t = clock.elapsedTime;
  frame++;
  st.idle += dt;
  watchPerf(dt);

  const autoOn = st.autoRotate && !reduced && st.idle > 1.4 && !st.active && !dragging && pointers.size === 0;
  if (autoOn) st.tLon += 4.2 * dt;

  const camMoving = Math.abs(st.tLon - st.lon) + Math.abs(st.tLat - st.lat) + Math.abs(st.tDist - st.dist) > 0.0004;
  const busy = camMoving || autoOn || dragging || pointers.size > 0 || st.idle < 1.6;
  if (!busy) return;                    // ساكن = مفيش رسم، البطارية تهدى

  if (earthMat.userData.shader) earthMat.userData.shader.uniforms.uTime.value = t;

  st.lat += (st.tLat - st.lat) * Math.min(1, dt * 9);
  st.lon += (st.tLon - st.lon) * Math.min(1, dt * 9);
  st.dist += (st.tDist - st.dist) * Math.min(1, dt * 7);
  applyCamera();

  const pScale = renderer.getPixelRatio() * st.dist;
  for (let i = 0; i < markerLayers.length; i++) {
    const u = markerLayers[i].material.uniforms;
    u.uScale.value = pScale;
    u.uTime.value = t;
  }

  stars.rotation.y += dt * 0.0018;

  updateMarkers(dt, t);
  if (frame % Q.labelEvery === 0) { updateLabels(); updateCountryLabels(); }

  renderer.render(scene, camera);
}

/* small API used for demos and screenshots */
window.__earth = {
  layer: (id) => setLayer(id),
  focus(id, dist) {
    const m = markers.find(x => x.id === id);
    if (!m) return false;
    openCard(m, false);
    st.tLat = clamp(m.lat, -85, 85);
    st.tLon = m.lon;
    if (dist) st.tDist = zoomClamp(dist);
    st.idle = 0;
    return true;
  },
  view(lat, lon, dist) {
    st.tLat = clamp(lat, -85, 85); st.tLon = lon;
    if (dist) st.tDist = zoomClamp(dist);
    st.idle = 0;
  },
  filter(cat) {
    const b = [...chipsEl.children].find(x => x.dataset.cat === cat);
    if (b) b.click();
  },
  home() { st.tLat = HOME.lat; st.tLon = HOME.lon; st.tDist = HOME.dist; closeCard(); },
  screenPos(id) {
    const m = markers.find(x => x.id === id);
    if (!m) return null;
    const v = m.pos.clone().project(camera);
    return { x: (v.x * 0.5 + 0.5) * innerWidth, y: (-v.y * 0.5 + 0.5) * innerHeight, visible: !!m.visibleNow };
  },
  card() { return { open: !card.hidden, title: cardTitle.textContent }; },
  stats() {
    return {
      fps: +fpsAvg.toFixed(1),
      frameMs: +(1000 / Math.max(1, fpsAvg)).toFixed(1),
      calls: renderer.info.render.calls,
      triangles: renderer.info.render.triangles,
      dpr: +renderer.getPixelRatio().toFixed(2),
      canvas: [canvas.width, canvas.height],
      tier
    };
  },
  quality(level) {
    if (level === 'high') { tier = 2; Q.dprMax = isCoarse ? 1.35 : 2; st.autoRotate = true; }
    else if (level === 'low') { tier = 2; Q.dprMax = 1; st.autoRotate = false; }
    else { tier = 0; accT = 0; accN = 0; }
    resize();
    return tier;
  },
  spin(on) { st.autoRotate = !!on; st.idle = 0; return st.autoRotate; },
  ready: false
};

/* progressive high-resolution upgrade once the globe is already up */
function upgradeToHD() {
  const conn = navigator.connection || {};
  if (conn.saveData || /(^|-)2g/.test(conn.effectiveType || '')) return;
  const hd = new THREE.LoadingManager();
  const tl = new THREE.TextureLoader(hd);
  const big = (url, srgb, apply) => tl.load(url, (t) => {
    if (srgb) t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = maxAniso;
    apply(t);
  }, undefined, () => {});
  const dayHD = 'earth_day_4k.jpg';   // cloud-free Blue Marble
  big(dayHD, true, (t) => { earthMat.map = t; earthMat.needsUpdate = true; });
  big('earth_bump_4k.jpg', false, (t) => { earthMat.bumpMap = t; earthMat.needsUpdate = true; });
  big('earth_night_4k.jpg', true, (t) => { nightMat.uniforms.uNight.value = t; });
  big('water_normal.jpg', false, (t) => { t.wrapS = t.wrapT = THREE.RepeatWrapping; if (earthMat.userData.shader) earthMat.userData.shader.uniforms.uWaterN.value = t; });

}

/* kick off */
manager.onLoad = async () => {
  await loadDEM('earth_bump_2k.jpg', Q.demW, Q.demH);
  const relief = buildReliefGeometry(Q.segW, Q.segH);
  earth.geometry.dispose(); earth.geometry = relief;
  nightMesh.geometry = relief;
  buildBorders();
  buildGrid();
  buildMarkers();
  applyCamera();
  renderer.render(scene, camera);
  const loader = document.getElementById('loader');
  barFill.style.width = '100%';
  setTimeout(() => loader.classList.add('gone'), 220);
  window.__earth.ready = true;
  window.__earth.maxTex = maxTex;
  if (Q.hd) upgradeToHD();
  if (q.has('marker')) {
    const m = markers.find(x => x.id === q.get('marker'));
    if (m) openCard(m, false);
  }
  tick();
};
