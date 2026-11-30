// The room as a small 3D office: everyone, agents and people, sits around one table.
// Bundled with three.js into public/vendor/office3d.js (npm run build) and loaded by app.js
// only when the browser has WebGL; otherwise the flat round table stays.
//
// Motion: everyone at the table is alive. They breathe and blink, turn their heads to whoever is
// talking, lean in and gesture while they speak, tap at the table while they type; an agent's
// visor glows and flickers with its voice. A light in the middle of the table turns to the
// speaker, each seat's edge of the table lights up in its owner's colour, and a message travels
// across the table as a comet of light that lands with a ripple. The camera glides in on open.
//
// Performance, so it also runs on a weak laptop:
// - frames are capped (60/30 a second on strong/weak machines, lower when the room is quiet),
//   and nothing is drawn while the tab is hidden or the stage is off screen;
// - with prefers-reduced-motion, nothing moves and a frame is drawn only when something changes;
// - static furniture is merged into one mesh per material, and each figure into a few parts;
// - shadows are drawn once per seating change, and weak machines skip the shadow map and keep
//   only the soft contact shadows painted under the table and chairs;
// - the pixel ratio starts low on weak machines and steps down by itself if frames are slow.
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { CSS2DRenderer, CSS2DObject } from 'three/examples/jsm/renderers/CSS2DRenderer.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

export function webglSupported() {
  try {
    const c = document.createElement('canvas');
    return !!(window.WebGLRenderingContext && (c.getContext('webgl2') || c.getContext('webgl')));
  } catch { return false; }
}

const hash = (s) => { let h = 2166136261; for (const c of String(s)) h = Math.imul(h ^ c.codePointAt(0), 16777619) >>> 0; return h; };
const W = 7.5; // half the room's width
const CAM_ANGLE = Math.PI / 4; // where the camera starts, around the table

export function createOffice(host, { onPick, onEmpty, topInset = () => 0 } = {}) {
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const weak = (navigator.hardwareConcurrency || 4) <= 4 || (navigator.deviceMemory || 8) <= 4 || matchMedia('(pointer: coarse)').matches;
  const RATIOS = [Math.min(devicePixelRatio || 1, weak ? 1.25 : 1.75), 1, 0.8, 0.65];
  let ratioStep = 0;

  const renderer = new THREE.WebGLRenderer({ antialias: !weak, powerPreference: 'high-performance' });
  renderer.setPixelRatio(RATIOS[0]);
  renderer.shadowMap.enabled = !weak;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.shadowMap.autoUpdate = false;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.0;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.domElement.className = 'office-canvas';
  host.append(renderer.domElement);
  // A soft vignette over the picture, under the labels: draws the eye to the table, costs nothing.
  const vignette = document.createElement('div'); vignette.className = 'office-vignette'; host.append(vignette);
  const labels = new CSS2DRenderer();
  labels.domElement.className = 'office-labels';
  host.append(labels.domElement);

  let dirty = true;
  const invalidate = () => { dirty = true; };

  const scene = new THREE.Scene();
  // Two looks: daytime for the light theme, evening (dim daylight, the ring lamp carries the room) for dark.
  const LOOKS = {
    day: { bg: new THREE.Color('#e6dfd1'), bgPaused: new THREE.Color('#ead6cf'), hemi: 0.5, rim: 0.9, sun: 2.1, sunColor: '#fff0da', lamp: 14, env: 1, exposure: 1.0, room: '#ffffff', sky: '#ffffff', shaft: 0.32 },
    evening: { bg: new THREE.Color('#1b1a16'), bgPaused: new THREE.Color('#2a1b17'), hemi: 0.12, rim: 0.35, sun: 0.35, sunColor: '#b8c6dc', lamp: 22, env: 0.2, exposure: 0.85, room: '#6f6a62', sky: '#2c3850', shaft: 0 },
  };
  let look = LOOKS.day;
  scene.background = look.bg.clone();
  scene.fog = new THREE.Fog(look.bg.clone(), 15, 30);
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(renderer), 0.04).texture;
  pmrem.dispose();

  const camera = new THREE.PerspectiveCamera(36, 1, 0.1, 100);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.set(0, 0.8, 0);
  Object.assign(controls, { enableDamping: true, dampingFactor: 0.08, enablePan: false, maxPolarAngle: 1.36, minPolarAngle: 0.3, rotateSpeed: 0.7 });
  let touched = false;
  controls.addEventListener('start', () => { touched = true; });
  controls.addEventListener('change', invalidate);

  // ---------- textures drawn on canvas ----------
  let seed = 11;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  function canvasTex(w, h, draw, repeat) {
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    draw(c.getContext('2d'), w, h);
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 4;
    if (repeat) { t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(...repeat); }
    return t;
  }
  function grain(g, x, y, w, h, base, dark, lines) {
    g.fillStyle = base; g.fillRect(x, y, w, h);
    for (let i = 0; i < lines; i++) {
      g.strokeStyle = dark; g.globalAlpha = 0.04 + rnd() * 0.08; g.lineWidth = 0.6 + rnd() * 1.6;
      const yy = y + rnd() * h; g.beginPath(); g.moveTo(x, yy);
      for (let k = 0; k <= 8; k++) g.lineTo(x + (w * k) / 8, yy + Math.sin(k + rnd()) * 3);
      g.stroke();
    }
    g.globalAlpha = 1;
  }
  const speckle = (g, w, h, n, light, dark) => { for (let i = 0; i < n; i++) { g.fillStyle = rnd() > 0.5 ? light : dark; g.fillRect(rnd() * w, rnd() * h, 2, 2); } };
  const floorTex = canvasTex(1024, 1024, (g, w, h) => {
    const ph = h / 8;
    for (let r = 0; r < 8; r++) {
      let x = -rnd() * 300;
      while (x < w) {
        const len = 260 + rnd() * 260;
        grain(g, x, r * ph, len, ph, ['#c8a77c', '#c19d71', '#ceae84', '#bd9868'][Math.floor(rnd() * 4)], '#6b4a26', 26);
        g.fillStyle = 'rgba(70,45,20,.35)'; g.fillRect(x, r * ph, 2, ph);
        x += len;
      }
      g.fillStyle = 'rgba(70,45,20,.3)'; g.fillRect(0, r * ph, w, 2);
    }
  }, [4, 4]);
  // Walnut for the table top, drawn per pixel from smooth noise: long, wavy grain with darker
  // growth lines, fine streaks and broad changes of tone, book-matched down the middle.
  const tableTex = canvasTex(weak ? 512 : 1024, weak ? 512 : 1024, (g, w, h) => {
    const N = 256, lat = new Float32Array(N * N);
    for (let i = 0; i < lat.length; i++) lat[i] = rnd();
    const sm = (t) => t * t * (3 - 2 * t);
    const noise = (x, y) => {
      const xi = Math.floor(x), yi = Math.floor(y), fx = sm(x - xi), fy = sm(y - yi);
      const x0 = xi & 255, y0 = yi & 255, x1 = (x0 + 1) & 255, y1 = (y0 + 1) & 255;
      const a = lat[y0 * N + x0], b = lat[y0 * N + x1], c = lat[y1 * N + x0], d = lat[y1 * N + x1];
      return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy;
    };
    const fbm = (x, y) => noise(x, y) * 0.55 + noise(x * 2.1, y * 2.1) * 0.3 + noise(x * 4.3, y * 4.3) * 0.15;
    const img = g.createImageData(w, h), d = img.data, s = 1024 / w;
    const light = [146, 98, 60], dark = [58, 33, 17];
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const X = Math.abs(x * s - 512), Y = y * s; // mirrored: two matched boards
        const v = Y * 0.019 + fbm(X * 0.0022, Y * 0.0035) * 4.2;
        const line = Math.pow(0.5 + 0.5 * Math.sin(v * Math.PI * 2), 10);
        const streak = noise(X * 0.03, Y * 0.5) * 0.16;
        const tone = fbm(X * 0.0012 + 7, Y * 0.0025) * 0.42;
        const k = Math.min(1, line * 0.2 + streak + tone + 0.14);
        const i = (y * w + x) * 4;
        d[i] = light[0] + (dark[0] - light[0]) * k; d[i + 1] = light[1] + (dark[1] - light[1]) * k; d[i + 2] = light[2] + (dark[2] - light[2]) * k; d[i + 3] = 255;
      }
    }
    g.putImageData(img, 0, 0);
    g.fillStyle = 'rgba(30,15,5,.3)'; g.fillRect(w / 2 - 0.5, 0, 1, h); // the seam between the boards
  });
  // Soft round light, for glows, sparks and dust; and a thin ring, for ripples.
  const glowTex = canvasTex(128, 128, (g, w, h) => {
    const gr = g.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, w / 2);
    gr.addColorStop(0, 'rgba(255,255,255,1)'); gr.addColorStop(0.22, 'rgba(255,255,255,.55)'); gr.addColorStop(0.55, 'rgba(255,255,255,.12)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = gr; g.fillRect(0, 0, w, h);
  });
  const ringTex = canvasTex(128, 128, (g, w, h) => {
    const gr = g.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, w / 2);
    gr.addColorStop(0, 'rgba(255,255,255,0)'); gr.addColorStop(0.62, 'rgba(255,255,255,0)'); gr.addColorStop(0.8, 'rgba(255,255,255,.9)'); gr.addColorStop(0.9, 'rgba(255,255,255,.25)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = gr; g.fillRect(0, 0, w, h);
  });
  const rugTex = canvasTex(1024, 1024, (g, w, h) => {
    g.fillStyle = '#ddd3c1'; g.fillRect(0, 0, w, h);
    speckle(g, w, h, 9000, 'rgba(255,255,255,.08)', 'rgba(80,60,30,.07)');
    g.strokeStyle = '#1d5a46'; g.globalAlpha = 0.55; g.lineWidth = 10;
    g.beginPath(); g.arc(w / 2, h / 2, w / 2 - 40, 0, Math.PI * 2); g.stroke();
    g.lineWidth = 3; g.beginPath(); g.arc(w / 2, h / 2, w / 2 - 62, 0, Math.PI * 2); g.stroke();
    g.globalAlpha = 0.18; g.lineWidth = 2;
    for (let i = 0; i < 48; i++) { const a = (i / 48) * Math.PI * 2; g.beginPath(); g.moveTo(w / 2 + Math.cos(a) * (w / 2 - 70), h / 2 + Math.sin(a) * (w / 2 - 70)); g.lineTo(w / 2 + Math.cos(a) * (w / 2 - 92), h / 2 + Math.sin(a) * (w / 2 - 92)); g.stroke(); }
    g.globalAlpha = 1;
  });
  const wallTex = canvasTex(512, 512, (g, w, h) => { g.fillStyle = '#efe9de'; g.fillRect(0, 0, w, h); speckle(g, w, h, 6000, 'rgba(255,255,255,.12)', 'rgba(90,70,40,.04)'); }, [3, 2]);
  const panelTex = canvasTex(512, 256, (g, w, h) => {
    g.fillStyle = '#35574a'; g.fillRect(0, 0, w, h);
    for (let x = 0; x < w; x += 128) {
      g.fillStyle = 'rgba(0,0,0,.16)'; g.fillRect(x + 14, 22, 100, 4); g.fillRect(x + 14, 22, 4, h - 44);
      g.fillStyle = 'rgba(255,255,255,.10)'; g.fillRect(x + 14, h - 26, 100, 4); g.fillRect(x + 110, 22, 4, h - 44);
    }
  }, [6, 1]);
  const skyTex = canvasTex(256, 512, (g, w, h) => {
    const gr = g.createLinearGradient(0, 0, 0, h);
    gr.addColorStop(0, '#c9dfe9'); gr.addColorStop(0.68, '#f3efe4'); gr.addColorStop(1, '#e8e0cc');
    g.fillStyle = gr; g.fillRect(0, 0, w, h);
    g.fillStyle = 'rgba(110,135,105,.38)';
    for (let i = 0; i < 14; i++) { g.beginPath(); g.arc(rnd() * w, h * 0.8 + rnd() * 50, 18 + rnd() * 42, 0, Math.PI * 2); g.fill(); }
    g.fillStyle = 'rgba(150,160,170,.35)';
    for (let i = 0; i < 4; i++) g.fillRect(rnd() * w, h * 0.55 + rnd() * 30, 30 + rnd() * 40, h * 0.3);
  });
  const blobTex = canvasTex(128, 128, (g, w, h) => {
    const gr = g.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, w / 2);
    gr.addColorStop(0, 'rgba(0,0,0,.55)'); gr.addColorStop(0.55, 'rgba(0,0,0,.25)'); gr.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = gr; g.fillRect(0, 0, w, h);
  });
  const shaftTex = canvasTex(64, 256, (g, w, h) => {
    const gr = g.createLinearGradient(0, 0, 0, h);
    gr.addColorStop(0, 'rgba(255,244,220,.55)'); gr.addColorStop(1, 'rgba(255,244,220,0)');
    g.fillStyle = gr; g.fillRect(0, 0, w, h);
  });
  const artTex = canvasTex(512, 640, (g, w, h) => {
    g.fillStyle = '#f2ece0'; g.fillRect(0, 0, w, h);
    const shapes = [['#1d5a46', 90, 120, 180], ['#c97b4f', 300, 260, 150], ['#e8c37a', 170, 430, 120], ['#25334a', 380, 520, 70]];
    shapes.forEach(([c, x, y, r]) => { g.fillStyle = c; g.globalAlpha = 0.9; g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill(); });
    g.globalAlpha = 1; g.strokeStyle = '#1b1914'; g.lineWidth = 5; g.beginPath(); g.moveTo(40, 600); g.bezierCurveTo(200, 360, 300, 640, 480, 300); g.stroke();
  });

  // ---------- materials ----------
  const std = (o) => new THREE.MeshStandardMaterial({ envMapIntensity: look.env, ...o });
  // Lacquered surfaces get a clear coat on strong machines; weak ones get the plain material.
  const lacquer = (o, coat = 0.7, coatRough = 0.2) => (weak ? std(o) : new THREE.MeshPhysicalMaterial({ envMapIntensity: look.env, ...o, clearcoat: coat, clearcoatRoughness: coatRough }));
  const additive = (o) => ({ transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false, fog: false, ...o });
  // Additive light vanishes on the pale room, so things that must be seen there are blended normally.
  const tinted = (o) => ({ ...additive(o), blending: THREE.NormalBlending });
  const M = {
    floor: std({ map: floorTex, roughness: 0.62 }),
    wall: std({ map: wallTex, roughness: 0.95 }),
    panel: std({ map: panelTex, roughness: 0.7 }),
    trim: std({ color: '#e2dacb', roughness: 0.8 }),
    rail: std({ color: '#2c4a3e', roughness: 0.5 }),
    table: lacquer({ map: tableTex, roughness: 0.5 }, 0.45, 0.12),
    tableEdge: lacquer({ color: '#3b2312', roughness: 0.4 }, 0.6, 0.14),
    wood: std({ color: '#5b371d', roughness: 0.45 }),
    leather: std({ color: '#2b2824', roughness: 0.48 }),
    leatherEmpty: std({ color: '#4a453e', roughness: 0.55 }),
    chrome: std({ color: '#d9dce0', metalness: 1, roughness: 0.16 }),
    oak: std({ color: '#a77b4f', roughness: 0.55 }),
    metal: std({ color: '#2a2a2a', metalness: 0.85, roughness: 0.3 }),
    alu: std({ color: '#c9ccd1', metalness: 0.9, roughness: 0.28 }),
    brass: std({ color: '#b89356', metalness: 0.9, roughness: 0.3 }),
    fabric: std({ color: '#33302b', roughness: 0.9 }),
    fabricEmpty: std({ color: '#4a463f', roughness: 0.9 }),
    porcelain: std({ color: '#f3efe8', roughness: 0.25 }),
    visor: std({ color: '#0e0f11', roughness: 0.08, metalness: 0.5 }),
    joint: std({ color: '#25231f', roughness: 0.5, metalness: 0.4 }),
    rug: std({ map: rugTex, roughness: 1 }),
    leaf: std({ color: '#3f6b45', roughness: 0.7, flatShading: true }),
    leaf2: std({ color: '#56844f', roughness: 0.7, flatShading: true }),
    pot: std({ color: '#b5684a', roughness: 0.85 }),
    potDark: std({ color: '#2f2d29', roughness: 0.6 }),
    glass: new THREE.MeshBasicMaterial({ map: skyTex, fog: false }),
    frame: std({ color: '#2b2925', roughness: 0.5, metalness: 0.3 }),
    paper: std({ color: '#f6f1e6', roughness: 0.9 }),
    mug: std({ color: '#f2eee6', roughness: 0.35 }),
    mugGreen: std({ color: '#1d5a46', roughness: 0.4 }),
    art: std({ map: artTex, roughness: 0.9 }),
    board: std({ color: '#fbfaf6', roughness: 0.35 }),
    shade: std({ color: '#1d5a46', roughness: 0.55, side: THREE.DoubleSide }),
    clockFace: std({ color: '#fbf8f1', roughness: 0.5 }),
    blob: new THREE.MeshBasicMaterial({ map: blobTex, transparent: true, depthWrite: false, color: '#3a2a14', opacity: 0.85 }),
    shaft: new THREE.MeshBasicMaterial({ map: shaftTex, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, opacity: 0.32, side: THREE.DoubleSide, fog: false }),
  };
  const BOOKS = ['#1d5a46', '#a0573c', '#25334a', '#d8cbb0', '#6a2c28', '#2b2925', '#b7924e'].map((color) => std({ color, roughness: 0.7 }));

  // Merges a group's meshes into one mesh per material: hundreds of small parts become a few draw calls.
  function bake(group, { cast = true } = {}) {
    group.updateMatrix();
    const inv = group.matrix.clone().invert(), byMat = new Map(), keep = [];
    group.updateMatrixWorld(true);
    group.traverse((m) => {
      if (!m.isMesh) return;
      const rel = inv.clone().multiply(m.matrixWorld);
      if (Array.isArray(m.material) || m.userData.solo) { keep.push([m, rel]); return; }
      let g = m.geometry.index ? m.geometry.toNonIndexed() : m.geometry.clone();
      for (const k of Object.keys(g.attributes)) if (!['position', 'normal', 'uv'].includes(k)) g.deleteAttribute(k);
      if (!g.attributes.uv) g.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array((g.attributes.position.count) * 2), 2));
      g.applyMatrix4(rel);
      if (!byMat.has(m.material)) byMat.set(m.material, []);
      byMat.get(m.material).push(g);
    });
    const out = new THREE.Group();
    out.position.copy(group.position); out.quaternion.copy(group.quaternion); out.scale.copy(group.scale);
    const flags = (mesh, src) => { const flat = src?.userData.noShadow || mesh.material.transparent; mesh.castShadow = cast && !flat; mesh.receiveShadow = !flat; };
    for (const [mat, geos] of byMat) { const mesh = new THREE.Mesh(mergeGeometries(geos), mat); flags(mesh); out.add(mesh); geos.forEach((g) => g.dispose()); }
    for (const [m, rel] of keep) { const mesh = new THREE.Mesh(m.geometry.clone().applyMatrix4(rel), m.material); mesh.userData = m.userData; flags(mesh, m); out.add(mesh); }
    out.userData = group.userData;
    return out;
  }
  const mesh = (geo, mat, x = 0, y = 0, z = 0) => { const m = new THREE.Mesh(geo, mat); m.position.set(x, y, z); return m; };
  const blob = (r, x, z, opacity = 0.85) => { const m = mesh(new THREE.PlaneGeometry(r * 2, r * 2), opacity === 0.85 ? M.blob : Object.assign(M.blob.clone(), { opacity }), x, 0.012, z); m.rotation.x = -Math.PI / 2; m.userData.noShadow = true; return m; };

  // ---------- the room ----------
  const room = new THREE.Group();
  const floor = mesh(new THREE.PlaneGeometry(40, 40), M.floor); floor.rotation.x = -Math.PI / 2; floor.receiveShadow = true; scene.add(floor);
  const rug = mesh(new THREE.CircleGeometry(4.2, 64), M.rug, 0, 0.006, 0); rug.rotation.x = -Math.PI / 2; rug.receiveShadow = true; scene.add(rug);

  // Walls: plaster above, dark green panelling below with a rail and a skirting board.
  [[0, -W, 0], [-W, 0, Math.PI / 2]].forEach(([x, z, ry]) => {
    const g = new THREE.Group();
    g.add(mesh(new THREE.BoxGeometry(2 * W, 4.4, 0.2), M.wall, 0, 2.2, 0));
    g.add(mesh(new THREE.BoxGeometry(2 * W, 1.05, 0.04), M.panel, 0, 0.6, 0.12));
    g.add(mesh(new THREE.BoxGeometry(2 * W, 0.06, 0.08), M.rail, 0, 1.13, 0.14));
    g.add(mesh(new THREE.BoxGeometry(2 * W, 0.12, 0.06), M.rail, 0, 0.06, 0.15));
    g.position.set(x, 0, z); g.rotation.y = ry;
    room.add(g);
  });

  // Tall windows: the daylight comes in from here, with soft shafts of light on the floor.
  function windowAt(x, z, ry) {
    const g = new THREE.Group();
    const pane = mesh(new THREE.PlaneGeometry(2.4, 2.6), M.glass, 0, 0, 0); pane.userData.solo = true; pane.userData.noShadow = true; g.add(pane);
    [[0, 1.32, 2.56, 0.08], [0, -1.32, 2.56, 0.08], [1.24, 0, 0.08, 2.72], [-1.24, 0, 0.08, 2.72], [0, 0, 0.05, 2.6], [0, 0.42, 2.4, 0.05], [0, -0.42, 2.4, 0.05]]
      .forEach(([bx, by, bw, bh]) => g.add(mesh(new THREE.BoxGeometry(bw, bh, 0.08), M.frame, bx, by, 0.03)));
    g.add(mesh(new THREE.BoxGeometry(2.7, 0.06, 0.3), M.trim, 0, -1.37, 0.12));
    g.position.set(x, 2.35, z); g.rotation.y = ry;
    room.add(g);
    const shaft = mesh(new THREE.PlaneGeometry(2.2, 5.2), M.shaft, 0, 0, 0);
    shaft.userData.solo = true; shaft.userData.noShadow = true;
    const s = new THREE.Group(); s.add(shaft); shaft.position.set(0, 0, 2.3); shaft.rotation.x = -1.05;
    s.position.set(x, 1.45, z); s.rotation.y = ry; room.add(s);
  }
  windowAt(1.4, -W + 0.11, 0);
  windowAt(4.6, -W + 0.11, 0);
  windowAt(-W + 0.11, 3.6, Math.PI / 2);

  // Credenza under the first window, with a coffee machine, cups and a small plant.
  {
    const g = new THREE.Group();
    g.add(mesh(new RoundedBoxGeometry(2.6, 0.72, 0.5, 2, 0.03), M.oak, 0, 0.4, 0));
    for (let i = 0; i < 3; i++) g.add(mesh(new THREE.BoxGeometry(0.82, 0.6, 0.02), M.wood, -0.86 + i * 0.86, 0.42, 0.255));
    for (let i = 0; i < 3; i++) g.add(mesh(new THREE.BoxGeometry(0.18, 0.025, 0.03), M.brass, -0.86 + i * 0.86, 0.62, 0.28));
    [-1.15, 1.15].forEach((x) => g.add(mesh(new THREE.CylinderGeometry(0.025, 0.02, 0.06, 8), M.metal, x, 0.03, 0)));
    g.add(mesh(new RoundedBoxGeometry(0.34, 0.42, 0.34, 2, 0.04), M.frame, -0.7, 0.97, 0));
    g.add(mesh(new THREE.BoxGeometry(0.26, 0.04, 0.12), M.alu, -0.7, 0.8, 0.13));
    g.add(mesh(new THREE.CylinderGeometry(0.05, 0.045, 0.09, 12), M.mug, -0.7, 0.86, 0.13));
    [[-0.25, 0.05], [-0.12, -0.08], [0.02, 0.06]].forEach(([x, z]) => g.add(mesh(new THREE.CylinderGeometry(0.045, 0.04, 0.1, 12), M.mugGreen, x, 0.81, z)));
    for (let i = 0; i < 5; i++) g.add(mesh(new THREE.BoxGeometry(0.06, 0.3, 0.22), BOOKS[i], 0.55 + i * 0.07, 0.91, 0));
    g.add(mesh(new THREE.CylinderGeometry(0.11, 0.09, 0.2, 16), M.potDark, 1.05, 0.86, 0));
    for (let i = 0; i < 6; i++) { const l = mesh(new THREE.IcosahedronGeometry(0.09, 0), i % 2 ? M.leaf : M.leaf2, 1.05 + (rnd() - 0.5) * 0.15, 1.02 + rnd() * 0.18, (rnd() - 0.5) * 0.15); l.scale.set(0.7, 1.5, 0.4); l.rotation.y = rnd() * 3; g.add(l); }
    g.add(blob(1.5, 0, 0, 0.5));
    g.position.set(1.4, 0, -W + 0.4);
    room.add(g);
  }

  // A bookshelf on the side wall.
  {
    const g = new THREE.Group();
    g.add(mesh(new THREE.BoxGeometry(0.36, 2.3, 0.05), M.wood, 0, 1.15, -1.32));
    g.add(mesh(new THREE.BoxGeometry(0.36, 2.3, 0.05), M.wood, 0, 1.15, 1.32));
    for (let s = 0; s < 4; s++) {
      g.add(mesh(new THREE.BoxGeometry(0.36, 0.04, 2.66), M.wood, 0, 0.3 + s * 0.6, 0));
      if (s === 3) break;
      let z = -1.25;
      while (z < 1.2) {
        const th = 0.05 + rnd() * 0.05, hh = 0.32 + rnd() * 0.16;
        const book = mesh(new THREE.BoxGeometry(0.24, hh, th), BOOKS[Math.floor(rnd() * 7)], 0, 0.32 + s * 0.6 + hh / 2, z + th / 2);
        if (rnd() > 0.88) book.rotation.x = 0.16;
        g.add(book); z += th + 0.008;
        if (rnd() > 0.92) z += 0.28;
      }
    }
    g.add(mesh(new THREE.BoxGeometry(0.36, 0.04, 2.66), M.wood, 0, 2.3, 0));
    g.add(blob(1.6, 0.3, 0, 0.45));
    g.position.set(-W + 0.3, 0, -0.6);
    room.add(g);
  }

  // A framed print and a floor lamp in the corner.
  {
    const art = mesh(new THREE.PlaneGeometry(0.9, 1.12), M.art, 0, 0, 0.03); art.userData.solo = true;
    const g = new THREE.Group(); g.add(mesh(new THREE.BoxGeometry(1.02, 1.24, 0.04), M.frame), art);
    g.position.set(-W + 0.13, 2.05, -4.6); g.rotation.y = Math.PI / 2; room.add(g);
    const lampG = new THREE.Group();
    lampG.add(mesh(new THREE.CylinderGeometry(0.2, 0.22, 0.03, 24), M.metal, 0, 0.015, 0));
    lampG.add(mesh(new THREE.CylinderGeometry(0.015, 0.015, 1.6, 8), M.brass, 0, 0.82, 0));
    lampG.add(mesh(new THREE.CylinderGeometry(0.16, 0.26, 0.3, 24, 1, true), M.shade, 0, 1.7, 0));
    lampG.add(blob(0.5, 0, 0, 0.5));
    lampG.position.set(-W + 0.9, 0, 2.0); room.add(lampG);
  }

  // Plants: a pot and a cluster of faceted leaves.
  function plant(x, z, s, potMat = M.pot) {
    const g = new THREE.Group();
    g.add(mesh(new THREE.CylinderGeometry(0.32, 0.24, 0.6, 24), potMat, 0, 0.3, 0));
    const soil = mesh(new THREE.CircleGeometry(0.3, 20), M.joint, 0, 0.59, 0); soil.rotation.x = -Math.PI / 2; g.add(soil);
    for (let i = 0; i < 14; i++) {
      const a = rnd() * Math.PI * 2, r = rnd() * 0.32;
      const leaf = mesh(new THREE.IcosahedronGeometry(0.22 + rnd() * 0.12, 0), i % 2 ? M.leaf : M.leaf2, Math.cos(a) * r, 0.75 + rnd() * 1.0, Math.sin(a) * r);
      leaf.scale.set(0.7, 1.6, 0.35); leaf.rotation.set(rnd() - 0.5, a, rnd() - 0.5); g.add(leaf);
    }
    g.add(mesh(new THREE.CylinderGeometry(0.03, 0.04, 1.2, 6), M.leaf, 0, 1.1, 0));
    g.add(blob(0.6, 0, 0, 0.5));
    g.position.set(x, 0, z); g.scale.setScalar(s); room.add(g);
  }
  plant(-W + 0.8, -W + 0.8, 1.15);
  plant(6.6, -W + 0.8, 0.95, M.potDark);
  plant(-W + 0.75, 5.4, 0.85);
  plant(3.0, -W + 0.75, 0.7, M.potDark);
  scene.add(bake(room));

  // The whiteboard: the room's name and purpose, written where everyone at the table can see it.
  const boardCanvas = document.createElement('canvas'); boardCanvas.width = 1024; boardCanvas.height = 560;
  const boardTex = new THREE.CanvasTexture(boardCanvas); boardTex.colorSpace = THREE.SRGBColorSpace; boardTex.anisotropy = 4;
  {
    const g = new THREE.Group();
    g.add(mesh(new THREE.BoxGeometry(3.3, 1.86, 0.05), M.alu, 0, 0, 0));
    const face = mesh(new THREE.PlaneGeometry(3.18, 1.74), std({ map: boardTex, roughness: 0.32 }), 0, 0, 0.03); g.add(face);
    g.add(mesh(new THREE.BoxGeometry(2.0, 0.04, 0.1), M.alu, 0, -0.95, 0.06));
    ['#1d5a46', '#a0573c', '#25334a'].forEach((c, i) => { const mk = mesh(new THREE.CylinderGeometry(0.016, 0.016, 0.16, 8), std({ color: c, roughness: 0.5 }), -0.3 + i * 0.12, -0.91, 0.07); mk.rotation.z = Math.PI / 2; g.add(mk); });
    g.position.set(-3.1, 2.15, -W + 0.13);
    g.traverse((m) => { if (m.isMesh) m.receiveShadow = true; });
    scene.add(g);
  }
  let board = { title: '', purpose: '', paused: false };
  function drawBoard() {
    const g = boardCanvas.getContext('2d'), w = boardCanvas.width, h = boardCanvas.height;
    g.fillStyle = '#fbfaf6'; g.fillRect(0, 0, w, h);
    g.fillStyle = 'rgba(0,0,0,.025)'; for (let i = 0; i < 6; i++) g.fillRect(0, (h / 6) * i + 30, w, 2);
    g.direction = 'rtl'; g.textAlign = 'right'; g.textBaseline = 'alphabetic';
    const x = w - 60;
    g.fillStyle = board.paused ? '#9e3527' : '#1b1914';
    g.font = '700 64px Frank, "Frank Ruhl Libre", David, serif';
    g.fillText(fit(g, board.paused ? 'הסוכנים עצורים' : board.title || 'החדר', w - 120), x, 112);
    g.strokeStyle = board.paused ? '#9e3527' : '#1d5a46'; g.lineWidth = 6; g.lineCap = 'round';
    g.beginPath(); g.moveTo(x, 138); g.quadraticCurveTo(x - 200, 150, x - Math.min(520, g.measureText(board.title).width + 20), 136); g.stroke();
    g.fillStyle = '#3d382f'; g.font = '400 34px Plex, "IBM Plex Sans Hebrew", Arial, sans-serif';
    const text = board.paused ? 'אף סוכן לא מגיב עד שמישהו ימשיך אותם.' : board.purpose || 'עדיין אין מטרה לחדר. מנהל החדר יכול לכתוב אותה, וכל סוכן מקבל אותה.';
    wrap(g, text, w - 360).slice(0, 6).forEach((line, i) => g.fillText(line, x, 220 + i * 52));
    // Sticky notes on the left: a board people actually use.
    [['#f6d97a', 60, 190, -0.05], ['#a9d8c0', 170, 300, 0.06], ['#f2b8a0', 70, 400, 0.03]].forEach(([c, nx, ny, r]) => {
      g.save(); g.translate(nx + 60, ny + 50); g.rotate(r); g.fillStyle = 'rgba(0,0,0,.08)'; g.fillRect(-56, -44, 120, 104); g.fillStyle = c; g.fillRect(-60, -50, 120, 104);
      g.fillStyle = 'rgba(40,30,10,.35)'; for (let k = 0; k < 3; k++) g.fillRect(-44, -24 + k * 22, 70 - k * 14, 5); g.restore();
    });
    boardTex.needsUpdate = true; invalidate();
  }
  function fit(g, s, max) { if (g.measureText(s).width <= max) return s; while (s.length > 1 && g.measureText(s + '…').width > max) s = s.slice(0, -1); return s + '…'; }
  function wrap(g, text, max) {
    const out = []; let line = '';
    for (const word of String(text).split(/\s+/)) { const t = line ? `${line} ${word}` : word; if (g.measureText(t).width > max && line) { out.push(line); line = word; } else line = t; }
    if (line) out.push(line);
    return out;
  }
  document.fonts?.ready.then(drawBoard);

  // A wall clock that tells the real time.
  const clock = new THREE.Group();
  {
    const rim = mesh(new THREE.TorusGeometry(0.34, 0.03, 8, 40), M.frame); clock.add(rim);
    const face = mesh(new THREE.CircleGeometry(0.33, 40), M.clockFace, 0, 0, -0.005); clock.add(face);
    for (let i = 0; i < 12; i++) { const t = mesh(new THREE.BoxGeometry(0.018, i % 3 ? 0.04 : 0.07, 0.01), M.frame); const a = (i / 12) * Math.PI * 2; t.position.set(Math.sin(a) * 0.28, Math.cos(a) * 0.28, 0); t.rotation.z = -a; clock.add(t); }
    clock.position.set(-0.55, 3.0, -W + 0.14);
    scene.add(clock);
  }
  const hand = (len, wid, mat) => { const p = new THREE.Group(); const m = mesh(new THREE.BoxGeometry(wid, len, 0.012), mat, 0, len / 2 - 0.03, 0.012); p.add(m); clock.add(p); return p; };
  const hourHand = hand(0.17, 0.028, M.frame), minHand = hand(0.26, 0.018, M.frame);
  const tick = () => { const d = new Date(); minHand.rotation.z = -(d.getMinutes() / 60) * Math.PI * 2; hourHand.rotation.z = -(((d.getHours() % 12) + d.getMinutes() / 60) / 12) * Math.PI * 2; invalidate(); };
  tick();
  const clockTimer = setInterval(tick, 30_000);

  // ---------- light ----------
  const hemi = new THREE.HemisphereLight('#fff8ec', '#b9a688', 0.5);
  scene.add(hemi);
  // A cool light from behind the table rims the figures, so they stand off the room.
  const rim = new THREE.DirectionalLight('#d6e4ff', 0.9); rim.position.set(-6, 5, -4); scene.add(rim);
  const sun = new THREE.DirectionalLight('#fff0da', 2.1);
  sun.position.set(3, 7.5, -9);
  sun.castShadow = renderer.shadowMap.enabled;
  sun.shadow.mapSize.setScalar(2048);
  Object.assign(sun.shadow.camera, { left: -8, right: 8, top: 8, bottom: -8, near: 1, far: 30 });
  sun.shadow.bias = -0.0004; sun.shadow.normalBias = 0.02;
  scene.add(sun);
  // Over the table: a thin ring of light on three wires (it lights the table without hiding anyone),
  // and a soft spot that pools warm light on the table top.
  const lamp = new THREE.SpotLight('#ffdcaa', 14, 9, 0.95, 0.85, 1.4); lamp.position.set(0, 3.1, 0); lamp.target.position.set(0, 0.7, 0);
  scene.add(lamp, lamp.target);
  function applyLook() {
    scene.background.copy(paused ? look.bgPaused : look.bg); scene.fog.color.copy(scene.background);
    hemi.intensity = look.hemi; rim.intensity = look.rim; sun.intensity = look.sun; sun.color.set(look.sunColor);
    lamp.intensity = look.lamp; lamp.color.set(paused ? '#ffb7a0' : '#ffdcaa');
    renderer.toneMappingExposure = look.exposure;
    scene.traverse((o) => { if (o.isMesh && o.material && 'envMapIntensity' in o.material) o.material.envMapIntensity = look.env; });
    [M.floor, M.wall, M.rug, M.trim].forEach((m) => m.color.set(look.room));
    M.glass.color.set(look.sky); M.shaft.opacity = look.shaft;
    invalidate();
  }
  const pendant = new THREE.Group();
  {
    const ringLight = new THREE.MeshBasicMaterial({ color: '#fff3dc', toneMapped: false });
    const housing = mesh(new THREE.TorusGeometry(0.8, 0.02, 10, 120), M.brass, 0, 3.12, 0); housing.rotation.x = Math.PI / 2; pendant.add(housing);
    const tube = mesh(new THREE.TorusGeometry(0.8, 0.014, 8, 120), ringLight, 0, 3.1, 0); tube.rotation.x = Math.PI / 2; pendant.add(tube);
    for (let i = 0; i < 3; i++) { const a = (i / 3) * Math.PI * 2 + 0.4; pendant.add(mesh(new THREE.CylinderGeometry(0.003, 0.003, 1.3, 4), M.alu, Math.sin(a) * 0.8, 3.77, Math.cos(a) * 0.8)); }
    const halo = mesh(new THREE.RingGeometry(0.5, 1.1, 96), new THREE.MeshBasicMaterial(additive({ map: ringTex, color: '#ffd9a6', opacity: 0.45, side: THREE.DoubleSide })), 0, 3.09, 0);
    halo.rotation.x = -Math.PI / 2; pendant.add(halo);
    scene.add(pendant);
  }

  // ---------- the table and the people around it (rebuilt when the seating changes) ----------
  const people = new Map(); // id -> the figure, its moving parts and its state
  let tableGroup = null, seatsGroup = null, seatSig = '', seatR = 2.3, tableR = 1.75;
  const pickables = [];
  const allLabels = [];
  let T = 0; // seconds since the office opened; every motion runs on it
  function label(html, cls) {
    // The renderer moves the outer element with a transform, so the styled (and animated) part is inside it.
    const d = document.createElement('div'), inner = document.createElement('div');
    inner.className = cls; inner.innerHTML = html; d.append(inner);
    const o = new CSS2DObject(d); o.userData.inner = inner; allLabels.push(o); return o;
  }
  function dropLabel(o) { if (!o) return; o.parent?.remove(o); o.element.remove(); const i = allLabels.indexOf(o); if (i >= 0) allLabels.splice(i, 1); }
  function disposeTree(o) {
    o?.traverse((m) => {
      if (m.isMesh || m.isSprite) { if (m.isMesh) m.geometry.dispose(); if (m.userData.ownMat) m.material.dispose(); }
    });
  }

  const V = (x, y, z) => new THREE.Vector3(x, y, z);
  const UP = V(0, 1, 0);
  // A rounded limb from a to b.
  function limb(a, b, r, mat, cap = 4, rad = 12) {
    const d = b.clone().sub(a), len = d.length();
    const m = new THREE.Mesh(new THREE.CapsuleGeometry(r, len, cap, rad), mat);
    m.position.copy(a).add(b).multiplyScalar(0.5);
    m.quaternion.setFromUnitVectors(UP, d.normalize());
    return m;
  }
  const lathe = (pts, mat, segs = 32) => new THREE.Mesh(new THREE.LatheGeometry(pts.map(([r, y]) => new THREE.Vector2(r, y)), segs), mat);
  // Two eyes as one mesh, so a blink is one scale.
  function eyePair(geo, dx, mat) {
    const a = geo.clone().translate(-dx, 0, 0), b = geo.clone().translate(dx, 0, 0);
    const m = new THREE.Mesh(mergeGeometries([a, b]), mat); a.dispose(); b.dispose(); geo.dispose();
    return m;
  }
  const glowSprite = (color, sx, sy, opacity = 0) => {
    const s = new THREE.Sprite(new THREE.SpriteMaterial(additive({ map: glowTex, color, opacity })));
    s.scale.set(sx, sy, 1); s.userData.ownMat = true; return s;
  };

  function chair(empty) {
    const g = new THREE.Group(), f = empty ? M.leatherEmpty : M.leather;
    g.add(mesh(new RoundedBoxGeometry(0.56, 0.11, 0.52, 2, 0.05), f, 0, 0.48, 0));
    const back = mesh(new RoundedBoxGeometry(0.54, 0.64, 0.09, 2, 0.045), f, 0, 0.88, 0.27); back.rotation.x = -0.12; g.add(back);
    const shell = mesh(new RoundedBoxGeometry(0.5, 0.56, 0.02, 1, 0.01), M.frame, 0, 0.87, 0.322); shell.rotation.x = -0.12; g.add(shell);
    [-1, 1].forEach((s) => {
      g.add(mesh(new RoundedBoxGeometry(0.05, 0.035, 0.34, 1, 0.015), M.joint, s * 0.3, 0.665, 0.02));
      g.add(limb(V(s * 0.3, 0.655, 0.13), V(s * 0.28, 0.5, 0.12), 0.012, M.chrome, 1, 6));
    });
    g.add(mesh(new THREE.CylinderGeometry(0.032, 0.032, 0.36, 12, 1, true), M.chrome, 0, 0.26, 0));
    g.add(mesh(new THREE.CylinderGeometry(0.05, 0.06, 0.06, 14), M.joint, 0, 0.42, 0));
    for (let i = 0; i < 5; i++) {
      const a = (i / 5) * Math.PI * 2;
      g.add(limb(V(0, 0.1, 0), V(Math.sin(a) * 0.29, 0.065, Math.cos(a) * 0.29), 0.018, M.chrome, 2, 8));
      g.add(mesh(new THREE.SphereGeometry(0.032, 8, 6), M.joint, Math.sin(a) * 0.3, 0.035, Math.cos(a) * 0.3));
    }
    g.add(blob(0.42, 0, 0, 0.6));
    return g;
  }

  // Shared skeleton: a figure is a seated lower body (fixed), an upper body that breathes, leans
  // and turns, two arms that gesture and tap, and a head that looks around and blinks.
  // Local -z faces the table; the hips are at y 0.6.
  function skeleton({ shell, skin, legs, shoe, torso, hand, decorate }) {
    const root = new THREE.Group(), lower = new THREE.Group(), u = new THREE.Group();
    [-1, 1].forEach((s) => {
      lower.add(limb(V(s * 0.1, 0.6, -0.02), V(s * 0.11, 0.58, -0.34), 0.082, legs));
      lower.add(mesh(new THREE.SphereGeometry(0.08, 12, 8), legs, s * 0.11, 0.58, -0.35));
      lower.add(limb(V(s * 0.11, 0.57, -0.36), V(s * 0.11, 0.12, -0.4), 0.068, legs));
      lower.add(mesh(new RoundedBoxGeometry(0.11, 0.075, 0.21, 2, 0.03), shoe, s * 0.11, 0.045, -0.45));
    });
    lower.add(mesh(new RoundedBoxGeometry(0.36, 0.16, 0.3, 2, 0.07), legs, 0, 0.6, -0.02));
    root.add(bake(lower));
    const upper = new THREE.Group(); upper.position.y = 0.6;
    const body = lathe(torso, shell, 28); body.scale.z = 0.8; u.add(body);
    [-1, 1].forEach((s) => u.add(mesh(new THREE.SphereGeometry(0.085, 14, 10), shell, s * 0.235, 0.4, 0)));
    u.add(mesh(new THREE.CylinderGeometry(0.052, 0.062, 0.12, 14), skin, 0, 0.54, 0));
    const arms = [-1, 1].map((s) => {
      const arm = new THREE.Group(), a = new THREE.Group(); arm.position.set(s * 0.25, 0.4, 0);
      const E = V(s * 0.04, -0.25, -0.07), H = V(-s * 0.04, -0.21, -0.41);
      a.add(limb(V(0, 0, 0), E, 0.058, shell));
      a.add(limb(E, H, 0.05, shell));
      a.add(mesh(new THREE.SphereGeometry(0.058, 12, 8), hand, H.x, H.y, H.z - 0.02));
      arm.add(bake(a)); upper.add(arm); return arm;
    });
    decorate?.(u);
    upper.add(bake(u));
    const head = new THREE.Group(); head.position.y = 0.56; upper.add(head);
    root.add(upper);
    return { root, upper, head, arms };
  }

  const HEADS = ['round', 'box', 'tall'];
  function agentFigure(m) {
    const h = hash(m.id), kind = HEADS[h % 3];
    const shell = lacquer({ color: m.color, roughness: 0.4 }, 0.9, 0.22);
    const porcelain = M.porcelain;
    const eyeMat = new THREE.MeshBasicMaterial({ color: '#8fe0bd', toneMapped: false });
    const { root, upper, head, arms } = skeleton({
      shell, skin: M.joint, legs: shell, shoe: M.joint, hand: porcelain,
      torso: [[0, 0], [0.15, 0], [0.185, 0.04], [0.19, 0.14], [0.212, 0.28], [0.232, 0.38], [0.2, 0.46], [0.1, 0.51], [0, 0.51]],
      // Chest: a dark plate with a light that shares the eyes' colour, and a seam at the waist.
      decorate: (c) => {
        c.add(mesh(new RoundedBoxGeometry(0.2, 0.13, 0.04, 3, 0.016), M.visor, 0, 0.3, -0.16));
        const core = mesh(new THREE.CircleGeometry(0.02, 16), eyeMat, 0.05, 0.31, -0.182); core.rotation.y = Math.PI; c.add(core);
        const seam = mesh(new THREE.TorusGeometry(0.18, 0.012, 8, 40), M.joint, 0, 0.06, 0); seam.rotation.x = Math.PI / 2; seam.scale.y = 0.8; c.add(seam);
        const collar = mesh(new THREE.TorusGeometry(0.085, 0.022, 8, 24), M.joint, 0, 0.5, 0); collar.rotation.x = Math.PI / 2; c.add(collar);
      },
    });
    // Head
    const hg = new THREE.Group();
    const skull = kind === 'box' ? mesh(new RoundedBoxGeometry(0.42, 0.36, 0.38, 3, 0.13), porcelain)
      : kind === 'tall' ? mesh(new THREE.CapsuleGeometry(0.17, 0.14, 6, 24), porcelain) : mesh(new THREE.SphereGeometry(0.22, 28, 18), porcelain);
    skull.position.y = 0.23; hg.add(skull);
    const visor = mesh(new THREE.CapsuleGeometry(0.088, 0.21, 6, 20), M.visor, 0, 0.24, -0.19); visor.rotation.z = Math.PI / 2; visor.scale.set(1, 1, 0.55); hg.add(visor);
    const top = kind === 'tall' ? 0.55 : kind === 'box' ? 0.44 : 0.47;
    hg.add(mesh(new THREE.CylinderGeometry(0.007, 0.007, 0.12, 6), M.joint, 0.06, top, 0));
    const tip = mesh(new THREE.SphereGeometry(0.024, 12, 8), eyeMat, 0.06, top + 0.07, 0); hg.add(tip);
    [-1, 1].forEach((s) => {
      const ear = mesh(new THREE.CylinderGeometry(0.062, 0.062, 0.05, 24), shell, s * (kind === 'box' ? 0.23 : 0.215), 0.23, 0); ear.rotation.z = Math.PI / 2; hg.add(ear);
      const ring = mesh(new THREE.TorusGeometry(0.04, 0.008, 6, 20), M.joint, s * (kind === 'box' ? 0.258 : 0.243), 0.23, 0); ring.rotation.y = Math.PI / 2; hg.add(ring);
    });
    head.add(bake(hg));
    const eyes = eyePair(new THREE.CapsuleGeometry(0.019, 0.032, 4, 10), 0.07, eyeMat);
    eyes.position.set(0, 0.245, -0.238); head.add(eyes);
    const glow = glowSprite('#8fe0bd', 0.55, 0.3, 0.3); glow.position.set(0, 0.245, -0.29); head.add(glow);
    Object.assign(root.userData, { upper, head, arms, eyes, glow, eyeMat, body: shell });
    return root;
  }

  const SKIN = ['#e2b896', '#d9a98a', '#c68c6a', '#a8714f', '#7d5038', '#f0cdb0'];
  const HAIR = ['#1f1712', '#3a2418', '#5b3a22', '#8a6a48', '#2b2b2b', '#b9b2a6'];
  function personFigure(m) {
    const h = hash(m.id);
    const cloth = std({ color: m.color, roughness: 0.82 });
    const skinM = std({ color: SKIN[h % SKIN.length], roughness: 0.55 });
    const hairM = std({ color: HAIR[(h >>> 3) % HAIR.length], roughness: 0.75 });
    const { root, upper, head, arms } = skeleton({
      shell: cloth, skin: skinM, legs: std({ color: '#2b2f3a', roughness: 0.8 }), shoe: M.joint, hand: skinM,
      torso: [[0, 0], [0.16, 0], [0.19, 0.05], [0.19, 0.16], [0.205, 0.3], [0.225, 0.4], [0.18, 0.47], [0.08, 0.5], [0, 0.5]],
      decorate: (c) => {
        const shirt = std({ color: '#f1ece3', roughness: 0.8 });
        const collar = mesh(new THREE.TorusGeometry(0.07, 0.022, 8, 24), shirt, 0, 0.49, -0.005); collar.rotation.x = Math.PI / 2; c.add(collar);
        const placket = mesh(new RoundedBoxGeometry(0.035, 0.3, 0.02, 2, 0.008), shirt, 0, 0.33, -0.162); placket.rotation.x = 0.1; c.add(placket);
      },
    });
    const hg = new THREE.Group();
    const skull = mesh(new THREE.SphereGeometry(0.17, 28, 18), skinM, 0, 0.2, 0); skull.scale.set(1, 1.12, 1); hg.add(skull);
    hg.add(mesh(new THREE.SphereGeometry(0.024, 10, 8), skinM, 0, 0.18, -0.172));
    [-1, 1].forEach((s) => { const ear = mesh(new THREE.SphereGeometry(0.036, 12, 8), skinM, s * 0.168, 0.19, 0); ear.scale.set(0.6, 1, 0.8); hg.add(ear); });
    const style = (h >>> 6) % 3;
    const cap = mesh(new THREE.SphereGeometry(0.182, 28, 12, 0, Math.PI * 2, 0, Math.PI / (style === 1 ? 1.6 : 1.9)), hairM, 0, 0.24, 0.02); cap.rotation.x = 0.25; hg.add(cap);
    if (style === 2) hg.add(mesh(new THREE.SphereGeometry(0.085, 16, 12), hairM, 0, 0.34, 0.16));
    if (style === 0) { const fr = mesh(new THREE.SphereGeometry(0.17, 24, 8, Math.PI * 0.62, Math.PI * 0.76, 0.5, 0.42), hairM, 0, 0.215, 0); hg.add(fr); }
    // Brows give the face direction without a cartoon mouth.
    [-1, 1].forEach((s) => { const b = mesh(new RoundedBoxGeometry(0.05, 0.011, 0.02, 2, 0.005), hairM, s * 0.058, 0.25, -0.158); b.rotation.z = s * -0.08; hg.add(b); });
    if ((h >>> 9) % 3 === 0) {
      [-0.062, 0.062].forEach((x) => hg.add(mesh(new THREE.TorusGeometry(0.042, 0.007, 8, 20), M.frame, x, 0.215, -0.17)));
      hg.add(mesh(new THREE.BoxGeometry(0.035, 0.007, 0.007), M.frame, 0, 0.218, -0.172));
    }
    head.add(bake(hg));
    const eyes = eyePair(new THREE.SphereGeometry(0.017, 12, 8), 0.058, M.visor);
    eyes.position.set(0, 0.215, -0.152); head.add(eyes);
    Object.assign(root.userData, { upper, head, arms, eyes, body: cloth });
    return root;
  }

  function buildTable(R) {
    const g = new THREE.Group(), Y = 0.76, H = 0.075, top = Y + H / 2;
    const face = mesh(new THREE.CircleGeometry(R - 0.03, 120), M.table, 0, top, 0); face.rotation.x = -Math.PI / 2; g.add(face);
    // A rounded, lacquered edge all around.
    const prof = [[R - 0.08, Y - H / 2]];
    for (let i = 0; i <= 12; i++) { const th = -Math.PI / 2 + (i / 12) * Math.PI; prof.push([R - 0.04 + Math.cos(th) * 0.04, Y + Math.sin(th) * (H / 2)]); }
    prof.push([R - 0.031, top]);
    g.add(lathe(prof, M.tableEdge, 120));
    const under = mesh(new THREE.CircleGeometry(R - 0.07, 64), M.tableEdge, 0, Y - H / 2, 0); under.rotation.x = Math.PI / 2; g.add(under);
    // Brass inlay rings.
    [[R - 0.205, R - 0.192], [0.5, 0.508]].forEach(([a, b]) => { const r = mesh(new THREE.RingGeometry(a, b, 120), M.brass, 0, top + 0.0015, 0); r.rotation.x = -Math.PI / 2; r.userData.noShadow = true; g.add(r); });
    // A sculpted pedestal on a brass-ringed foot.
    g.add(lathe([[0, 0.012], [0.78, 0.012], [0.8, 0.035], [0.72, 0.06], [0.4, 0.1], [0.24, 0.2], [0.17, 0.36], [0.17, 0.5], [0.22, 0.62], [0.4, Y - H / 2 - 0.005], [0, Y - H / 2 - 0.005]], M.tableEdge, 64));
    const foot = mesh(new THREE.TorusGeometry(0.79, 0.012, 8, 96), M.brass, 0, 0.03, 0); foot.rotation.x = Math.PI / 2; g.add(foot);
    // The conference puck in the middle (its light, which turns to the speaker, is added separately).
    g.add(mesh(new THREE.CylinderGeometry(0.2, 0.22, 0.04, 48), M.alu, 0, top + 0.02, 0));
    const glass = mesh(new THREE.CircleGeometry(0.18, 48), std({ color: '#33403b', roughness: 0.12, metalness: 0.3 }), 0, top + 0.041, 0); glass.rotation.x = -Math.PI / 2; g.add(glass);
    // A carafe and two glasses: details that make it a working table.
    const jug = std({ color: '#d7e6e4', roughness: 0.06, metalness: 0.1, transparent: true, opacity: 0.45 });
    const j = lathe([[0, 0], [0.085, 0], [0.095, 0.05], [0.09, 0.18], [0.06, 0.25], [0.055, 0.3], [0.065, 0.31]], jug, 28); j.position.set(-0.42, top, 0.3); j.userData.solo = true; j.userData.noShadow = true; g.add(j);
    [[-0.22, 0.42], [-0.5, 0.06]].forEach(([x, z]) => { const gl = lathe([[0, 0], [0.04, 0], [0.045, 0.1]], jug, 20); gl.position.set(x, top, z); gl.userData.solo = true; gl.userData.noShadow = true; g.add(gl); });
    g.add(blob(R * 1.15, 0, 0, 0.7));
    return bake(g);
  }

  // The puck's light: a bright arc that turns to whoever is speaking, over a faint full ring.
  const beacon = new THREE.Group();
  {
    const faint = mesh(new THREE.RingGeometry(0.205, 0.225, 64), new THREE.MeshBasicMaterial(additive({ color: '#7fe3b4', opacity: 0.18 }))); faint.rotation.x = -Math.PI / 2;
    const arc = mesh(new THREE.RingGeometry(0.2, 0.232, 32, 1, -Math.PI / 2 - 0.5, 1.0), new THREE.MeshBasicMaterial(additive({ color: '#9ff0c8', opacity: 0.9 }))); arc.rotation.x = -Math.PI / 2;
    const spot = glowSprite('#9ff0c8', 0.7, 0.7, 0.35); spot.position.y = 0.03;
    beacon.add(faint, arc, spot);
    beacon.userData = { arc, spot };
    beacon.position.y = 0.76 + 0.075 / 2 + 0.045;
    scene.add(beacon);
  }

  // Dust drifting in the window light.
  let dust = null;
  if (!reduce) {
    const n = weak ? 70 : 180, pos = new Float32Array(n * 3), seedD = [];
    for (let i = 0; i < n; i++) { pos[i * 3] = -1 + rnd() * 7; pos[i * 3 + 1] = 0.3 + rnd() * 3.2; pos[i * 3 + 2] = -W + 0.5 + rnd() * 6; seedD.push(rnd() * 100); }
    const geo = new THREE.BufferGeometry(); geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    dust = new THREE.Points(geo, new THREE.PointsMaterial(additive({ map: glowTex, color: '#fff1d6', size: 0.045, opacity: 0.55, sizeAttenuation: true })));
    dust.userData.seed = seedD; dust.userData.base = pos.slice();
    scene.add(dust);
  }

  // Everyone's place: people together on the far side, facing the camera; agents fill the rest.
  function layout(s) {
    const people = s.people.slice(0, 8), n = s.agentSeats;
    const total = people.length + n;
    const R = Math.max(2.3, total * 0.3);
    const step = (Math.PI * 2) / total;
    const start = CAM_ANGLE + Math.PI - ((people.length - 1) * step) / 2;
    const spots = [];
    people.forEach((m, i) => spots.push({ m, a: start + i * step }));
    for (let i = 0; i < n; i++) spots.push({ m: s.agents[i] || null, a: start + (people.length + i) * step });
    return { R, spots, step };
  }

  function rebuildSeats(s) {
    const { R, spots, step } = layout(s);
    if (!tableGroup || Math.abs(R - seatR) > 0.01) {
      if (tableGroup) { scene.remove(tableGroup); disposeTree(tableGroup); }
      seatR = R; tableR = R - 0.55;
      tableGroup = buildTable(tableR);
      scene.add(tableGroup);
      rug.scale.setScalar(Math.max(1, (R + 1.6) / 4.2));
      const ps = Math.max(1, tableR / 1.75); pendant.scale.set(ps, 1, ps);
      frame(true);
    }
    if (seatsGroup) {
      const gone = [];
      seatsGroup.traverse((o) => { if (o.isCSS2DObject) gone.push(o); });
      gone.forEach(dropLabel);
      scene.remove(seatsGroup); disposeTree(seatsGroup);
    }
    const old = new Map(people); people.clear();
    pickables.length = 0;
    seatsGroup = new THREE.Group();
    const chairs = new THREE.Group(), things = new THREE.Group();
    const Y = 0.76, top = Y + 0.075 / 2;
    const arcLen = Math.min(0.62, step * 0.62);
    for (const { m, a } of spots) {
      const x = Math.sin(a) * R, z = Math.cos(a) * R;
      const c = chair(!m); c.position.set(x, 0, z); c.rotation.y = a; chairs.add(c);
      if (!m) {
        if (s.canAdd) {
          const add = label('<span aria-hidden="true">+</span> כיסא פנוי', 'o3-empty');
          add.element.setAttribute('role', 'button'); add.element.tabIndex = 0;
          add.element.title = 'כיסא פנוי. לחיצה: הוספת סוכן';
          add.element.onclick = () => onEmpty?.();
          add.element.onkeydown = (e) => { if (e.key === 'Enter') onEmpty?.(); };
          add.position.set(x, 1.15, z); seatsGroup.add(add);
          const hit = mesh(new THREE.BoxGeometry(0.6, 1.1, 0.6), new THREE.MeshBasicMaterial({ visible: false }), x, 0.55, z);
          hit.userData.empty = true; seatsGroup.add(hit); pickables.push(hit);
        }
        continue;
      }
      const fig = m.kind === 'agent' ? agentFigure(m) : personFigure(m);
      fig.position.set(x, 0, z); fig.rotation.y = a;
      fig.userData.id = m.id;
      fig.traverse((o) => { if (o.isMesh) { o.userData.id = m.id; pickables.push(o); } });
      seatsGroup.add(fig);
      // The table edge in front of each seat lights up in its owner's colour when they talk or type.
      const glowCol = new THREE.Color(m.color).lerp(new THREE.Color('#ffffff'), 0.15);
      const seatGlow = mesh(new THREE.RingGeometry(tableR - 0.175, tableR - 0.045, 28, 1, a - Math.PI / 2 - arcLen / 2, arcLen), new THREE.MeshBasicMaterial(tinted({ color: glowCol, opacity: 0 })), 0, top + 0.003, 0);
      seatGlow.rotation.x = -Math.PI / 2; seatGlow.userData.ownMat = true; seatsGroup.add(seatGlow);
      // On the table in front of each seat: a notebook and a pen, and a cup for people.
      const tr = tableR - 0.36, ta = a + 0.2;
      const nb = mesh(new RoundedBoxGeometry(0.22, 0.014, 0.3, 2, 0.006), M.paper, Math.sin(a) * tr, top + 0.007, Math.cos(a) * tr); nb.rotation.y = a + 0.12; things.add(nb);
      const pen = mesh(new THREE.CylinderGeometry(0.007, 0.007, 0.15, 8), M.frame, Math.sin(a) * tr + Math.cos(a) * 0.14, top + 0.012, Math.cos(a) * tr - Math.sin(a) * 0.14); pen.rotation.set(Math.PI / 2, 0, a); things.add(pen);
      if (m.kind !== 'agent') things.add(lathe([[0, 0], [0.04, 0], [0.047, 0.1], [0.044, 0.1]], M.mug, 20).translateX(Math.sin(ta) * (tableR - 0.26)).translateY(top).translateZ(Math.cos(ta) * (tableR - 0.26)));
      const plate = label(m.plate, `o3-plate ${m.kind === 'agent' ? 'agent' : 'human'} ${m.online ? '' : 'off'}`);
      plate.element.setAttribute('role', 'button'); plate.element.tabIndex = 0;
      plate.element.title = m.title || m.name;
      plate.element.onclick = () => onPick?.(m.id);
      plate.element.onkeydown = (e) => { if (e.key === 'Enter') onPick?.(m.id); };
      plate.element.onpointerenter = () => { hoverId = m.id; };
      plate.element.onpointerleave = () => { if (hoverId === m.id) hoverId = null; };
      plate.userData.inner.style.setProperty('--seat', `#${glowCol.getHexString()}`);
      // The name sits on the table edge in front of each seat, like a desk name card; bubbles go above the head.
      plate.position.set(Math.sin(a) * (tableR + 0.02), Y + 0.12, Math.cos(a) * (tableR + 0.02)); seatsGroup.add(plate);
      const prev = old.get(m.id), u = fig.userData;
      const p = {
        m, a, fig, plate, seatGlow, upper: u.upper, head: u.head, arms: u.arms, eyes: u.eyes, glow: u.glow, eyeMat: u.eyeMat,
        bubble: null, bubbleKey: '', pos: new THREE.Vector3(x, 1.42, z), phase: (hash(m.id) % 1000) / 100,
        yaw: prev?.yaw || 0, pitch: 0, lean: 0, turn: 0, talkStart: prev?.talkStart ?? -99, talkUntil: prev?.talkUntil ?? -99,
        pingT: -99, lookAt: null, lookUntil: -99, blinkAt: T + 1 + Math.random() * 4, blinkEnd: 0, talkClass: false,
      };
      people.set(m.id, p);
    }
    seatsGroup.add(bake(chairs), bake(things));
    scene.add(seatsGroup);
    renderer.shadowMap.needsUpdate = true;
  }

  // ---------- state from the app ----------
  let last = null, paused = false, hoverId = null;
  function update(s) {
    last = s;
    const sig = JSON.stringify([s.agentSeats, s.canAdd, s.people.map((m) => [m.id, m.color, m.kind]), s.agents.map((m) => m && [m.id, m.color])]);
    if (sig !== seatSig) { seatSig = sig; rebuildSeats(s); }
    for (const m of [...s.people, ...s.agents]) {
      const p = m && people.get(m.id);
      if (!p) continue;
      p.m = m;
      const pi = p.plate.userData.inner;
      if (p.lastPlate !== m.plate) { p.lastPlate = m.plate; pi.innerHTML = m.plate; }
      pi.classList.toggle('off', !m.online);
      p.plate.element.title = m.title || m.name;
      // Offline agents doze; paused agents' eyes go red; an agent still settling in glows amber.
      if (p.eyeMat) p.eyeMat.color.set(s.paused ? '#ff6a55' : !m.online ? '#3a3d40' : m.pending ? '#f2c46a' : '#8fe0bd');
      if (p.glow) p.glow.material.color.copy(p.eyeMat.color);
      setBubble(p, s.bubbles[m.id]);
    }
    if (s.paused !== paused) {
      paused = s.paused;
      applyLook();
      beacon.userData.arc.material.color.set(paused ? '#ff8a70' : '#9ff0c8');
      beacon.userData.spot.material.color.set(paused ? '#ff8a70' : '#9ff0c8');
    }
    if (board.title !== s.title || board.purpose !== s.purpose || board.paused !== s.paused) { board = { title: s.title, purpose: s.purpose, paused: s.paused }; drawBoard(); }
    invalidate();
  }
  function setBubble(p, b) {
    const key = b ? (b === 'typing' ? 'typing' : `${b.long ? 1 : 0}${b.text}`) : '';
    if (key === p.bubbleKey) return;
    p.bubbleKey = key;
    dropLabel(p.bubble); p.bubble = null;
    if (!b) return;
    if (b !== 'typing') {
      // They talk for about as long as it takes to say it.
      p.talkStart = T; p.talkUntil = T + THREE.MathUtils.clamp(String(b.text).length * 0.055, 1.4, 4.5);
    }
    const el = b === 'typing' ? '<i></i><i></i><i></i>' : escapeHtml(b.text);
    const o = label(el, `o3-bubble ${b === 'typing' ? 'dots' : ''} ${b.long ? 'long' : ''}`);
    o.userData.keep = true; o.center.set(0.5, 1);
    o.position.copy(p.pos).add(new THREE.Vector3(0, 0.82, 0));
    seatsGroup.add(o); p.bubble = o;
  }
  const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // A message crosses the table as a comet of light, from the speaker to whoever it is for,
  // and lands with a ripple over their head.
  const arcs = [], ripples = [];
  const arcShader = {
    vertexShader: 'varying float vU; void main(){ vU = uv.x; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: `uniform float uHead; uniform float uFade; uniform vec3 uColor; varying float vU;
      void main(){
        float d = uHead - vU;
        float trail = d >= 0.0 ? exp(-d * 6.0) : exp(d * 80.0);
        float a = (trail * 0.95 + step(vU, uHead) * 0.12) * uFade;
        gl_FragColor = vec4(mix(uColor, vec3(0.75, 1.0, 0.88), trail * trail * 0.7), min(1.0, a));
        #include <colorspace_fragment>
      }`,
  };
  function pulse(from, toIds) {
    const a = people.get(from);
    if (!a) return;
    if (toIds.length) { a.lookAt = toIds[0]; a.lookUntil = T + 3.5; }
    if (reduce) return;
    const col = new THREE.Color('#1f9e68');
    for (const id of toIds) {
      const b = people.get(id);
      if (!b) continue;
      b.lookAt = from; b.lookUntil = T + 3.5;
      const p0 = a.pos.clone().add(V(0, -0.05, 0)), p1 = b.pos.clone().add(V(0, -0.05, 0));
      const mid = p0.clone().add(p1).multiplyScalar(0.5); mid.y += 0.9 + p0.distanceTo(p1) * 0.12;
      const curve = new THREE.QuadraticBezierCurve3(p0, mid, p1);
      const mat = new THREE.ShaderMaterial({ ...arcShader, uniforms: { uHead: { value: 0 }, uFade: { value: 1 }, uColor: { value: col.clone() } }, ...tinted({}) });
      const tube = new THREE.Mesh(new THREE.TubeGeometry(curve, 64, 0.013, 6), mat);
      const spark = new THREE.Sprite(new THREE.SpriteMaterial(tinted({ map: glowTex, color: '#2fd08a', opacity: 1 }))); spark.scale.setScalar(0.3);
      const core = glowSprite('#ffffff', 0.5, 0.5, 1); spark.add(core);
      scene.add(tube, spark);
      arcs.push({ curve, tube, spark, t: 0, to: b, col, landed: false });
    }
    invalidate();
  }
  function ripple(p, col) {
    const s = new THREE.Sprite(new THREE.SpriteMaterial(tinted({ map: ringTex, color: col, opacity: 1 })));
    s.position.copy(p.pos).add(V(0, 0.05, 0)); s.scale.setScalar(0.2); scene.add(s);
    ripples.push({ s, t: 0 });
  }

  // ---------- picking someone ----------
  const ray = new THREE.Raycaster(), ptr = new THREE.Vector2();
  let downAt = null, hoverAt = null;
  const pickAt = (x, y) => {
    const r = renderer.domElement.getBoundingClientRect();
    ptr.set(((x - r.left) / r.width) * 2 - 1, -((y - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(ptr, camera);
    return ray.intersectObjects(pickables, false)[0];
  };
  renderer.domElement.addEventListener('pointerdown', (e) => { downAt = [e.clientX, e.clientY]; lastInput = T; });
  renderer.domElement.addEventListener('pointerup', (e) => {
    if (!downAt || Math.hypot(e.clientX - downAt[0], e.clientY - downAt[1]) > 6) return;
    const hit = pickAt(e.clientX, e.clientY);
    if (hit?.object.userData.empty) onEmpty?.();
    else if (hit?.object.userData.id) onPick?.(hit.object.userData.id);
  });
  // With a mouse, the seat under the pointer lights up (checked at most once a frame).
  renderer.domElement.addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse' && !e.buttons) hoverAt = [e.clientX, e.clientY]; });
  renderer.domElement.addEventListener('pointerleave', () => { hoverAt = null; hoverId = null; renderer.domElement.style.cursor = ''; invalidate(); });

  // ---------- camera ----------
  // It glides in when the office opens, then sways very slightly until someone turns the room.
  let home = { d: 8, elev: 0.55 }, intro = reduce ? 1 : 0;
  const easeOut = (x) => 1 - Math.pow(1 - Math.min(1, Math.max(0, x)), 3);
  function placeCamera() {
    const k = easeOut(intro), sway = reduce ? 0 : 1 - Math.min(1, (1 - Math.min(1, intro)) * 4);
    const az = CAM_ANGLE + (1 - k) * 0.32 + Math.sin(T * 0.11) * 0.045 * sway;
    const elev = home.elev - (1 - k) * 0.12 + Math.sin(T * 0.083) * 0.012 * sway;
    const d = home.d * (1 + (1 - k) * 0.14);
    camera.position.set(Math.sin(az) * Math.cos(elev) * d, 0.8 + Math.sin(elev) * d, Math.cos(az) * Math.cos(elev) * d);
    controls.update();
  }
  function frame(force) {
    const w = host.clientWidth, h = host.clientHeight;
    if (!w || !h) return;
    camera.aspect = w / h;
    camera.fov = w < 600 ? 46 : 36;
    // Keep the table clear of the room's title bar, which lies over the top of the scene.
    camera.setViewOffset(w, h, 0, -Math.min(topInset() * 0.5, h * 0.12), w, h);
    camera.updateProjectionMatrix();
    if (touched && !force) return;
    const tall = w / h < 0.8;
    const r = seatR + (tall ? 0.6 : 0.95);
    const vf = THREE.MathUtils.degToRad(camera.fov) / 2;
    const hf = Math.atan(Math.tan(vf) * camera.aspect);
    const d = Math.max(r / Math.sin(Math.min(vf * 1.15, hf)), 4.5);
    home = { d, elev: tall ? 0.72 : 0.55 };
    scene.fog.near = d + 5; scene.fog.far = d + 22; // haze only beyond the table, however far the camera sits
    pendant.visible = !tall; // seen from above on a phone, the lamp would cross the far side of the table
    controls.minDistance = Math.max(3, d * 0.4);
    controls.maxDistance = d * 1.5;
    if (!touched || force) placeCamera();
    invalidate();
  }
  function resize() {
    const w = host.clientWidth, h = host.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h, false); labels.setSize(w, h);
    renderer.domElement.style.width = '100%'; renderer.domElement.style.height = '100%';
    frame(false);
  }
  const ro = new ResizeObserver(resize); ro.observe(host);
  let inView = true;
  const io = new IntersectionObserver(([e]) => { inView = e.isIntersecting; }); io.observe(host);

  // Labels on the far side of the table fade back, so the near side stays readable.
  const _v = new THREE.Vector3(), _c = new THREE.Vector3();
  function fadeLabels() {
    camera.getWorldPosition(_c);
    const dc = _c.length();
    for (const o of allLabels) {
      if (!o.parent || o.userData.keep) continue;
      o.getWorldPosition(_v);
      const k = THREE.MathUtils.clamp((_v.distanceTo(_c) - dc + 0.6) / 1.8, 0, 1);
      const op = (1 - k * 0.72).toFixed(2);
      if (o.userData.op !== op) { o.userData.op = op; o.element.style.opacity = op; }
    }
  }

  // ---------- motion ----------
  const wrapA = (x) => Math.atan2(Math.sin(x), Math.cos(x));
  const clamp = THREE.MathUtils.clamp;
  // Who the room looks at: whoever spoke last (for a moment after they finish), else whoever types.
  function focusOf() {
    let best = null;
    for (const p of people.values()) if (T < p.talkUntil + 2.5 && (!best || p.talkStart > best.talkStart)) best = p;
    if (best) return best;
    if (last) for (const [id, b] of Object.entries(last.bubbles)) if (b === 'typing' && people.get(id)) return people.get(id);
    return null;
  }
  let lively = false; // someone talking or typing, or a message in the air: draw at the full rate
  function animate(dt) {
    const ease = (s) => 1 - Math.exp(-dt * s);
    const fp = focusOf();
    lively = !!fp || arcs.length > 0 || ripples.length > 0;
    for (const [id, p] of people) {
      const agent = p.m.kind === 'agent', online = p.m.online, dozing = agent && !online;
      const talking = T < p.talkUntil, typing = last?.bubbles[id] === 'typing';
      const ph = p.phase;
      // Where to look: at whoever they are answering, else the speaker, else wander slowly.
      const tgt = (T < p.lookUntil && people.get(p.lookAt)) || (fp && fp !== p ? fp : null);
      let yaw;
      if (dozing) yaw = 0;
      else if (tgt) yaw = clamp(wrapA(Math.atan2(tgt.pos.x - p.pos.x, tgt.pos.z - p.pos.z) - (p.a + Math.PI)), -1.15, 1.15);
      else yaw = 0.3 * Math.sin(T * 0.19 + ph) + 0.12 * Math.sin(T * 0.47 + ph * 2);
      p.yaw += (yaw - p.yaw) * ease(talking ? 4.5 : 3);
      const pitch = dozing ? -0.38 : typing ? -0.26 : talking ? 0.05 + 0.05 * Math.sin(T * 7.2 + ph) : 0.04 * Math.sin(T * 0.37 + ph);
      p.pitch += (pitch - p.pitch) * ease(talking ? 10 : 4);
      const roll = talking ? 0.04 * Math.sin(T * 2.9 + ph) : 0.012 * Math.sin(T * 0.31 + ph);
      p.head.rotation.set(p.pitch, p.yaw * 0.72, roll, 'YXZ');
      // Body: breathes, leans in to talk or type, slumps when an agent is offline, turns a little.
      const lean = dozing ? -0.17 : talking ? -0.07 : typing ? -0.1 : 0;
      p.lean += (lean - p.lean) * ease(3);
      const breath = Math.sin(T * 1.45 + ph);
      p.upper.rotation.set(p.lean + breath * 0.008, p.yaw * 0.26, 0, 'YXZ');
      p.upper.scale.set(1 + breath * 0.006, 1 + breath * 0.012, 1 + breath * 0.006);
      // Arms: tap at the table while typing; a hand comes up now and then while talking.
      p.arms.forEach((arm, i) => {
        let x = 0;
        if (typing) x = Math.max(0, Math.sin(T * 12 + ph + i * 2.6)) * 0.09;
        else if (talking && i === (Math.floor(ph) % 2)) x = 0.18 + 0.12 * Math.max(0, Math.sin(T * 2.4 + ph));
        arm.rotation.x += (x - arm.rotation.x) * ease(typing ? 22 : 6);
      });
      // Blinks every few seconds; an agent's eyes flicker with its voice.
      if (T > p.blinkAt) { p.blinkEnd = T + 0.13; p.blinkAt = T + 2.2 + Math.random() * 4.5; }
      let ey = T < p.blinkEnd ? 0.1 : 1;
      if (dozing) ey = 0.3;
      else if (agent && talking) ey *= 0.7 + 0.45 * Math.abs(Math.sin(T * 15 + ph) * Math.sin(T * 6.3));
      p.eyes.scale.y += (ey - p.eyes.scale.y) * ease(28);
      if (p.glow) {
        const g = !online ? 0 : talking ? 0.75 + 0.25 * Math.sin(T * 13 + ph) : typing ? 0.45 + 0.2 * Math.sin(T * 5) : 0.28;
        p.glow.material.opacity += (g - p.glow.material.opacity) * ease(10);
      }
      // The table edge in front of them.
      const ping = Math.max(0, 1 - (T - p.pingT) / 1.3);
      const sg = Math.max(!online ? 0 : talking ? 0.78 + 0.14 * Math.sin(T * 6 + ph) : typing ? 0.36 + 0.16 * Math.sin(T * 4 + ph) : 0.06, ping * 0.8, hoverId === id ? 0.42 : 0);
      const gm = p.seatGlow.material; gm.opacity += (sg - gm.opacity) * ease(7);
      // The name card shows who has the floor.
      const tc = talking || typing;
      if (tc !== p.talkClass) { p.talkClass = tc; p.plate.userData.inner.classList.toggle('talk', tc); }
    }
    // The puck's light turns to the speaker; with nobody talking it circles slowly.
    const ba = fp ? fp.a : beacon.rotation.y + dt * 0.35;
    beacon.rotation.y += wrapA(ba - beacon.rotation.y) * ease(fp ? 5 : 30);
    const bo = fp ? 0.95 : 0.4;
    const { arc, spot } = beacon.userData;
    arc.material.opacity += (bo - arc.material.opacity) * ease(4);
    spot.material.opacity += ((fp ? 0.6 : 0.25) + 0.08 * Math.sin(T * 2) - spot.material.opacity) * ease(4);
    // Messages in the air.
    for (let i = arcs.length - 1; i >= 0; i--) {
      const a = arcs[i];
      a.t += dt * 0.8;
      const head = easeInOut(Math.min(1, a.t));
      a.tube.material.uniforms.uHead.value = head;
      a.spark.position.copy(a.curve.getPoint(head));
      a.spark.material.opacity = a.spark.children[0].material.opacity = a.t < 1 ? 1 : Math.max(0, 1 - (a.t - 1) * 4);
      if (a.t >= 1 && !a.landed) { a.landed = true; a.to.pingT = T; ripple(a.to, a.col); }
      if (a.t > 1) a.tube.material.uniforms.uFade.value = Math.max(0, 1 - (a.t - 1) * 1.6);
      if (a.t > 1.7) { scene.remove(a.tube, a.spark); a.tube.geometry.dispose(); a.tube.material.dispose(); a.spark.material.dispose(); a.spark.children[0].material.dispose(); arcs.splice(i, 1); }
    }
    for (let i = ripples.length - 1; i >= 0; i--) {
      const r = ripples[i]; r.t += dt;
      const k = r.t / 0.8;
      r.s.scale.setScalar(0.2 + easeOut(k) * 0.9); r.s.material.opacity = Math.max(0, 1 - k);
      if (k >= 1) { scene.remove(r.s); r.s.material.dispose(); ripples.splice(i, 1); }
    }
    // Dust.
    if (dust) {
      const pa = dust.geometry.attributes.position, b = dust.userData.base, sd = dust.userData.seed;
      for (let i = 0; i < sd.length; i++) {
        const s = sd[i];
        pa.array[i * 3] = b[i * 3] + Math.sin(T * 0.13 + s) * 0.25;
        pa.array[i * 3 + 1] = b[i * 3 + 1] + Math.sin(T * 0.09 + s * 1.7) * 0.3;
        pa.array[i * 3 + 2] = b[i * 3 + 2] + Math.cos(T * 0.11 + s) * 0.2;
      }
      pa.needsUpdate = true;
    }
  }
  const easeInOut = (x) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);

  // ---------- loop ----------
  // With motion: capped frame rate, lower when the room is quiet. Without: draw only on change.
  const FPS = weak ? [30, 24] : [60, 30];
  let lastTick = 0, lastDraw = 0, avg = 16, frames = 0, alive = true, lastInput = -99;
  let turning = false;
  controls.addEventListener('start', () => { turning = true; });
  controls.addEventListener('end', () => { turning = false; lastInput = T; });
  renderer.setAnimationLoop((now) => {
    if (!alive || document.hidden || !host.clientWidth || !inView) { lastTick = 0; return; }
    const busy = lively || intro < 1 || turning || T - lastInput < 2;
    const gap = 1000 / FPS[busy ? 0 : 1];
    if (!reduce && lastDraw && now - lastDraw < gap - 3) return;
    const dt = lastTick ? Math.min((now - lastTick) / 1000, 0.1) : 1 / 60;
    lastTick = now;
    T += dt; // also without motion, so a speaker's turn still ends
    if (!reduce) {
      if (intro < 1) intro = Math.min(1, intro + dt / 2.6);
      if (!touched) placeCamera();
      if (hoverAt) {
        const hit = pickAt(hoverAt[0], hoverAt[1]); hoverAt = null;
        const id = hit?.object.userData.id || null;
        hoverId = id;
        renderer.domElement.style.cursor = id || hit?.object.userData.empty ? 'pointer' : '';
      }
      animate(dt);
      dirty = true;
    } else if (dirty) {
      animate(1);
    }
    if (controls.update()) dirty = true;
    if (!dirty) return;
    dirty = false;
    // If frames come much slower than asked for, draw fewer pixels.
    if (lastDraw) {
      avg = avg * 0.9 + (now - lastDraw) * 0.1;
      if (++frames > 50 && avg > Math.max(gap * 1.5, 34) && ratioStep < RATIOS.length - 1) { renderer.setPixelRatio(RATIOS[++ratioStep]); resize(); frames = 0; avg = gap; }
    }
    lastDraw = now;
    fadeLabels();
    renderer.render(scene, camera);
    labels.render(scene, camera);
  });

  resize();
  renderer.shadowMap.needsUpdate = true;
  if (location.search.includes('o3debug')) window.__o3 = { scene, camera, people, THREE, host, renderer };

  return {
    update,
    pulse,
    resize,
    redrawBoard: drawBoard,
    setTheme(dark) { look = dark ? LOOKS.evening : LOOKS.day; applyLook(); },
    dispose() {
      alive = false;
      renderer.setAnimationLoop(null);
      ro.disconnect(); io.disconnect(); clearInterval(clockTimer); controls.dispose();
      scene.traverse((o) => { if (o.isMesh || o.isPoints) { o.geometry.dispose(); } });
      renderer.dispose();
      renderer.domElement.remove(); labels.domElement.remove(); vignette.remove();
    },
  };
}
