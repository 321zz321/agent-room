// The room as a small 3D office: everyone, agents and people, sits around one table.
// Bundled with three.js into public/vendor/office3d.js (npm run build) and loaded by app.js
// only when the browser has WebGL; otherwise the flat round table stays.
//
// Performance, so it also runs on a weak laptop:
// - a frame is drawn only when something changes (orbiting, a message line, someone typing);
// - static furniture is merged into one mesh per material (a few dozen draw calls);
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
  renderer.toneMappingExposure = 1.05;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.domElement.className = 'office-canvas';
  host.append(renderer.domElement);
  const labels = new CSS2DRenderer();
  labels.domElement.className = 'office-labels';
  host.append(labels.domElement);

  let dirty = true;
  const invalidate = () => { dirty = true; };

  const scene = new THREE.Scene();
  const BG = new THREE.Color('#e9e3d6'), BG_PAUSED = new THREE.Color('#ead6cf');
  scene.background = BG.clone();
  scene.fog = new THREE.Fog(BG.clone(), 17, 32);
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
  const tableTex = canvasTex(1024, 1024, (g, w, h) => {
    for (let i = 0; i < 7; i++) grain(g, 0, (h / 7) * i, w, h / 7 + 1, ['#7a4e2d', '#7f5331', '#764b2a'][i % 3], '#2e1a0b', 40);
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
  const std = (o) => new THREE.MeshStandardMaterial(o);
  const M = {
    floor: std({ map: floorTex, roughness: 0.62 }),
    wall: std({ map: wallTex, roughness: 0.95 }),
    panel: std({ map: panelTex, roughness: 0.7 }),
    trim: std({ color: '#e2dacb', roughness: 0.8 }),
    rail: std({ color: '#2c4a3e', roughness: 0.5 }),
    table: std({ map: tableTex, roughness: 0.32, metalness: 0.05 }),
    wood: std({ color: '#5b371d', roughness: 0.45 }),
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
  scene.add(new THREE.HemisphereLight('#fff8ec', '#b9a688', 0.6));
  const sun = new THREE.DirectionalLight('#fff0da', 2.1);
  sun.position.set(3, 7.5, -9);
  sun.castShadow = renderer.shadowMap.enabled;
  sun.shadow.mapSize.setScalar(2048);
  Object.assign(sun.shadow.camera, { left: -8, right: 8, top: 8, bottom: -8, near: 1, far: 30 });
  sun.shadow.bias = -0.0004; sun.shadow.normalBias = 0.02;
  scene.add(sun);
  const lamp = new THREE.PointLight('#ffd9a0', 6, 7, 1.6); lamp.position.set(0, 2.35, 0); scene.add(lamp);
  const pendant = new THREE.Group();
  {
    pendant.add(mesh(new THREE.CylinderGeometry(0.008, 0.008, 1.6, 6), M.joint, 0, 3.5, 0));
    pendant.add(mesh(new THREE.CylinderGeometry(0.16, 0.62, 0.42, 40, 1, true), M.shade, 0, 2.55, 0));
    pendant.add(mesh(new THREE.TorusGeometry(0.62, 0.012, 6, 40), M.brass, 0, 2.34, 0));
    pendant.children[2].rotation.x = Math.PI / 2;
    pendant.add(mesh(new THREE.SphereGeometry(0.1, 16, 12), new THREE.MeshBasicMaterial({ color: '#fff1d0' }), 0, 2.42, 0));
    scene.add(pendant);
  }

  // ---------- the table and the people around it (rebuilt when the seating changes) ----------
  const people = new Map(); // id -> { fig, plate, bubble, pos, eyes, kind }
  let tableGroup = null, seatsGroup = null, seatSig = '', seatR = 2.3;
  const pickables = [];
  const allLabels = [];
  function label(html, cls) {
    // The renderer moves the outer element with a transform, so the styled (and animated) part is inside it.
    const d = document.createElement('div'), inner = document.createElement('div');
    inner.className = cls; inner.innerHTML = html; d.append(inner);
    const o = new CSS2DObject(d); o.userData.inner = inner; allLabels.push(o); return o;
  }
  function dropLabel(o) { if (!o) return; o.parent?.remove(o); o.element.remove(); const i = allLabels.indexOf(o); if (i >= 0) allLabels.splice(i, 1); }
  function disposeTree(o) { o?.traverse((m) => { if (m.isMesh) m.geometry.dispose(); }); }

  function chair(empty) {
    const g = new THREE.Group(), f = empty ? M.fabricEmpty : M.fabric;
    g.add(mesh(new RoundedBoxGeometry(0.56, 0.1, 0.52, 2, 0.04), f, 0, 0.48, 0));
    const back = mesh(new RoundedBoxGeometry(0.54, 0.62, 0.08, 2, 0.04), f, 0, 0.86, 0.27); back.rotation.x = -0.12; g.add(back);
    [-1, 1].forEach((s) => g.add(mesh(new THREE.BoxGeometry(0.04, 0.03, 0.34), M.alu, s * 0.29, 0.66, 0.02)));
    [-1, 1].forEach((s) => g.add(mesh(new THREE.CylinderGeometry(0.012, 0.012, 0.16, 6), M.alu, s * 0.29, 0.58, 0.1)));
    g.add(mesh(new THREE.CylinderGeometry(0.03, 0.03, 0.36, 10), M.alu, 0, 0.26, 0));
    for (let i = 0; i < 5; i++) {
      const a = (i / 5) * Math.PI * 2;
      const leg = mesh(new THREE.BoxGeometry(0.05, 0.03, 0.3), M.alu, Math.sin(a) * 0.15, 0.07, Math.cos(a) * 0.15); leg.rotation.y = a; g.add(leg);
      g.add(mesh(new THREE.SphereGeometry(0.035, 10, 6), M.joint, Math.sin(a) * 0.3, 0.035, Math.cos(a) * 0.3));
    }
    g.add(blob(0.42, 0, 0, 0.6));
    return g;
  }

  const HEADS = ['round', 'box', 'tall'];
  function agentFigure(m) {
    const g = new THREE.Group(), h = hash(m.id);
    const head = HEADS[h % 3];
    const body = std({ color: m.color, roughness: 0.5, metalness: 0.05 });
    const eyeMat = new THREE.MeshBasicMaterial({ color: '#8fe0bd' });
    const torso = mesh(new THREE.CapsuleGeometry(0.21, 0.26, 4, 16), body, 0, 0.84, 0); torso.scale.set(1.18, 1, 0.82); g.add(torso);
    const chest = mesh(new RoundedBoxGeometry(0.2, 0.14, 0.04, 2, 0.015), M.visor, 0, 0.92, -0.17); g.add(chest);
    const led = mesh(new THREE.CircleGeometry(0.018, 10), eyeMat, 0.05, 0.93, -0.192); led.rotation.y = Math.PI; led.userData.solo = true; g.add(led);
    [-1, 1].forEach((s) => g.add(mesh(new THREE.SphereGeometry(0.075, 12, 8), M.joint, s * 0.25, 1.0, 0)));
    const collar = mesh(new THREE.TorusGeometry(0.09, 0.025, 8, 20), M.joint, 0, 1.11, 0); collar.rotation.x = Math.PI / 2; g.add(collar);
    g.add(mesh(new THREE.CylinderGeometry(0.05, 0.06, 0.12, 12), M.joint, 0, 1.15, 0));
    const skull = head === 'box' ? mesh(new RoundedBoxGeometry(0.42, 0.36, 0.38, 3, 0.12), M.porcelain)
      : head === 'tall' ? mesh(new THREE.CapsuleGeometry(0.17, 0.14, 4, 16), M.porcelain) : mesh(new THREE.SphereGeometry(0.22, 24, 16), M.porcelain);
    skull.position.y = 1.39; g.add(skull);
    const visor = mesh(new THREE.CapsuleGeometry(0.085, 0.2, 4, 16), M.visor, 0, 1.4, -0.19); visor.rotation.z = Math.PI / 2; visor.scale.set(1, 1, 0.55); g.add(visor);
    [-0.07, 0.07].forEach((x) => { const e = mesh(new THREE.CapsuleGeometry(0.018, 0.03, 2, 8), eyeMat, x, 1.405, -0.235); e.userData.solo = false; g.add(e); });
    const top = head === 'tall' ? 1.71 : head === 'box' ? 1.6 : 1.63;
    g.add(mesh(new THREE.CylinderGeometry(0.008, 0.008, 0.12, 6), M.joint, 0.06, top, 0));
    g.add(mesh(new THREE.SphereGeometry(0.025, 10, 8), eyeMat, 0.06, top + 0.07, 0));
    [-1, 1].forEach((s) => {
      const ear = mesh(new THREE.CylinderGeometry(0.06, 0.06, 0.05, 16), body, s * (head === 'box' ? 0.23 : 0.215), 1.39, 0); ear.rotation.z = Math.PI / 2; g.add(ear);
      const arm = mesh(new THREE.CapsuleGeometry(0.055, 0.3, 4, 10), body, s * 0.25, 0.86, -0.17); arm.rotation.x = -1.15; g.add(arm);
      g.add(mesh(new THREE.SphereGeometry(0.06, 12, 8), M.porcelain, s * 0.23, 0.79, -0.38));
    });
    [-0.11, 0.11].forEach((x) => {
      const t = mesh(new THREE.CapsuleGeometry(0.08, 0.28, 4, 10), body, x, 0.58, -0.12); t.rotation.x = Math.PI / 2; g.add(t);
      g.add(mesh(new THREE.CapsuleGeometry(0.08, 0.28, 4, 10), body, x, 0.3, -0.32));
    });
    const out = bake(g);
    out.userData.eyes = eyeMat; out.userData.body = body;
    return out;
  }
  const SKIN = ['#e2b896', '#d9a98a', '#c68c6a', '#a8714f', '#7d5038', '#f0cdb0'];
  const HAIR = ['#1f1712', '#3a2418', '#5b3a22', '#8a6a48', '#2b2b2b', '#b9b2a6'];
  function personFigure(m) {
    const g = new THREE.Group(), h = hash(m.id);
    const cloth = std({ color: m.color, roughness: 0.85 });
    const skinM = std({ color: SKIN[h % SKIN.length], roughness: 0.6 });
    const hairM = std({ color: HAIR[(h >>> 3) % HAIR.length], roughness: 0.8 });
    const torso = mesh(new THREE.CapsuleGeometry(0.2, 0.28, 4, 16), cloth, 0, 0.85, 0); torso.scale.set(1.15, 1, 0.78); g.add(torso);
    const collar = mesh(new THREE.TorusGeometry(0.075, 0.022, 6, 16), std({ color: '#f1ece3', roughness: 0.8 }), 0, 1.1, -0.01); collar.rotation.x = Math.PI / 2; g.add(collar);
    g.add(mesh(new THREE.CylinderGeometry(0.06, 0.065, 0.12, 12), skinM, 0, 1.15, 0));
    const headM = mesh(new THREE.SphereGeometry(0.17, 20, 14), skinM, 0, 1.36, 0); headM.scale.set(1, 1.12, 1); g.add(headM);
    g.add(mesh(new THREE.SphereGeometry(0.022, 8, 6), skinM, 0, 1.34, -0.17));
    [-1, 1].forEach((s) => g.add(mesh(new THREE.SphereGeometry(0.035, 8, 6), skinM, s * 0.168, 1.35, 0)));
    const style = (h >>> 6) % 3;
    const cap = mesh(new THREE.SphereGeometry(0.18, 20, 10, 0, Math.PI * 2, 0, Math.PI / (style === 1 ? 1.6 : 1.9)), hairM, 0, 1.4, 0.02); cap.rotation.x = 0.25; g.add(cap);
    if (style === 2) g.add(mesh(new THREE.SphereGeometry(0.08, 12, 8), hairM, 0, 1.5, 0.16));
    if ((h >>> 9) % 3 === 0) {
      [-0.065, 0.065].forEach((x) => g.add(mesh(new THREE.TorusGeometry(0.045, 0.008, 6, 16), M.frame, x, 1.38, -0.165)));
      g.add(mesh(new THREE.BoxGeometry(0.04, 0.008, 0.008), M.frame, 0, 1.38, -0.165));
    }
    [-1, 1].forEach((s) => {
      const arm = mesh(new THREE.CapsuleGeometry(0.055, 0.3, 4, 10), cloth, s * 0.24, 0.86, -0.17); arm.rotation.x = -1.15; g.add(arm);
      g.add(mesh(new THREE.SphereGeometry(0.05, 12, 8), skinM, s * 0.22, 0.79, -0.37));
    });
    const legs = std({ color: '#2b2f3a', roughness: 0.8 });
    [-0.11, 0.11].forEach((x) => {
      const t = mesh(new THREE.CapsuleGeometry(0.08, 0.28, 4, 10), legs, x, 0.58, -0.12); t.rotation.x = Math.PI / 2; g.add(t);
      g.add(mesh(new THREE.CapsuleGeometry(0.08, 0.28, 4, 10), legs, x, 0.3, -0.32));
      g.add(mesh(new RoundedBoxGeometry(0.1, 0.06, 0.18, 2, 0.02), M.joint, x, 0.05, -0.38));
    });
    return bake(g);
  }

  function buildTable(R) {
    const g = new THREE.Group(), Y = 0.76;
    g.add(mesh(new THREE.CylinderGeometry(R, R, 0.07, 72), [M.wood, M.table, M.wood], 0, Y, 0));
    const lip = mesh(new THREE.TorusGeometry(R, 0.035, 6, 72), M.wood, 0, Y - 0.005, 0); lip.rotation.x = Math.PI / 2; g.add(lip);
    g.add(mesh(new THREE.CylinderGeometry(0.22, 0.3, Y - 0.05, 20), M.wood, 0, (Y - 0.05) / 2, 0));
    g.add(mesh(new THREE.CylinderGeometry(0.85, 0.9, 0.05, 36), M.metal, 0, 0.025, 0));
    // A cable port and a water jug in the middle: details that make it a working table.
    g.add(mesh(new THREE.CylinderGeometry(0.09, 0.09, 0.012, 20), M.alu, 0.35, Y + 0.04, -0.2));
    const jug = std({ color: '#d7e6e4', roughness: 0.08, metalness: 0.1, transparent: true, opacity: 0.55 });
    const j = mesh(new THREE.CylinderGeometry(0.08, 0.1, 0.26, 20), jug, -0.25, Y + 0.17, 0.2); j.userData.solo = true; j.userData.noShadow = true; g.add(j);
    g.add(blob(R * 1.15, 0, 0, 0.7));
    return bake(g);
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
    return { R, spots };
  }

  function rebuildSeats(s) {
    const { R, spots } = layout(s);
    if (!tableGroup || Math.abs(R - seatR) > 0.01) {
      if (tableGroup) { scene.remove(tableGroup); disposeTree(tableGroup); }
      seatR = R;
      tableGroup = buildTable(R - 0.55);
      scene.add(tableGroup);
      rug.scale.setScalar(Math.max(1, (R + 1.6) / 4.2));
      pendant.scale.setScalar(Math.max(1, R / 2.6));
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
    const tableR = R - 0.55, Y = 0.76;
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
      fig.userData.id = m.id; fig.userData.phase = hash(m.id) % 100;
      fig.traverse((o) => { if (o.isMesh) { o.userData.id = m.id; pickables.push(o); } });
      seatsGroup.add(fig);
      // On the table in front of each seat: a notebook and a pen, and a cup for people.
      const tr = tableR - 0.32, ta = a + 0.18;
      const nb = mesh(new THREE.BoxGeometry(0.22, 0.014, 0.3), M.paper, Math.sin(a) * tr, Y + 0.042, Math.cos(a) * tr); nb.rotation.y = a + 0.12; things.add(nb);
      const pen = mesh(new THREE.CylinderGeometry(0.007, 0.007, 0.15, 6), M.frame, Math.sin(a) * tr + Math.cos(a) * 0.14, Y + 0.05, Math.cos(a) * tr - Math.sin(a) * 0.14); pen.rotation.set(Math.PI / 2, 0, a); things.add(pen);
      if (m.kind !== 'agent') things.add(mesh(new THREE.CylinderGeometry(0.045, 0.04, 0.1, 12), M.mug, Math.sin(ta) * (tableR - 0.22), Y + 0.085, Math.cos(ta) * (tableR - 0.22)));
      const plate = label(m.plate, `o3-plate ${m.kind === 'agent' ? 'agent' : 'human'} ${m.online ? '' : 'off'}`);
      plate.element.setAttribute('role', 'button'); plate.element.tabIndex = 0;
      plate.element.title = m.title || m.name;
      plate.element.onclick = () => onPick?.(m.id);
      plate.element.onkeydown = (e) => { if (e.key === 'Enter') onPick?.(m.id); };
      // The name sits on the table edge in front of each seat, like a desk name card; bubbles go above the head.
      plate.position.set(Math.sin(a) * (tableR + 0.02), Y + 0.12, Math.cos(a) * (tableR + 0.02)); seatsGroup.add(plate);
      const prev = old.get(m.id);
      people.set(m.id, { m, fig, plate, bubble: null, bubbleKey: '', pos: new THREE.Vector3(x, 1.42, z), eyes: fig.userData.eyes, body: fig.userData.body, lean: 0, prevBubble: prev?.bubbleKey });
    }
    seatsGroup.add(bake(chairs), bake(things));
    scene.add(seatsGroup);
    renderer.shadowMap.needsUpdate = true;
  }

  // ---------- state from the app ----------
  let last = null, paused = false;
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
      // Offline agents doze: eyes off, a little slumped. Paused agents' eyes go red.
      if (p.eyes) p.eyes.color.set(s.paused ? '#ff6a55' : !m.online ? '#3a3d40' : m.pending ? '#f2c46a' : '#8fe0bd');
      const lean = m.kind === 'agent' && !m.online ? 0.14 : 0;
      if (p.lean !== lean) { p.lean = lean; p.fig.rotation.x = 0; p.fig.rotateX(-lean); p.fig.position.y = -lean * 0.25; }
      setBubble(p, s.bubbles[m.id]);
    }
    if (s.paused !== paused) {
      paused = s.paused;
      scene.background.copy(paused ? BG_PAUSED : BG); scene.fog.color.copy(scene.background);
      lamp.color.set(paused ? '#ffb7a0' : '#ffd9a0');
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
    const el = b === 'typing' ? '<i></i><i></i><i></i>' : escapeHtml(b.text);
    const o = label(el, `o3-bubble ${b === 'typing' ? 'dots' : ''} ${b.long ? 'long' : ''}`);
    o.userData.keep = true; o.center.set(0.5, 1);
    o.position.copy(p.pos).add(new THREE.Vector3(0, 0.82, 0));
    seatsGroup.add(o); p.bubble = o;
  }
  const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // A line that carries a message across the table, from the speaker to whoever it is for.
  const arcs = [];
  const arcMat = new THREE.MeshBasicMaterial({ color: '#2f9a62', transparent: true, opacity: 0.5 });
  const sparkGeo = new THREE.SphereGeometry(0.045, 12, 8), sparkMat = new THREE.MeshBasicMaterial({ color: '#5fd39a' });
  function pulse(from, toIds) {
    const a = people.get(from);
    if (!a || reduce) return;
    for (const id of toIds) {
      const b = people.get(id);
      if (!b) continue;
      const mid = a.pos.clone().add(b.pos).multiplyScalar(0.5); mid.y += 1.0;
      const curve = new THREE.QuadraticBezierCurve3(a.pos.clone(), mid, b.pos.clone());
      const tube = new THREE.Mesh(new THREE.TubeGeometry(curve, 40, 0.009, 5), arcMat.clone());
      const spark = new THREE.Mesh(sparkGeo, sparkMat);
      scene.add(tube, spark);
      arcs.push({ curve, tube, spark, t: 0 });
    }
    invalidate();
  }

  // ---------- picking someone ----------
  const ray = new THREE.Raycaster(), ptr = new THREE.Vector2();
  let downAt = null;
  renderer.domElement.addEventListener('pointerdown', (e) => { downAt = [e.clientX, e.clientY]; });
  renderer.domElement.addEventListener('pointerup', (e) => {
    if (!downAt || Math.hypot(e.clientX - downAt[0], e.clientY - downAt[1]) > 6) return;
    const r = renderer.domElement.getBoundingClientRect();
    ptr.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(ptr, camera);
    const hit = ray.intersectObjects(pickables, false)[0];
    if (hit?.object.userData.empty) onEmpty?.();
    else if (hit?.object.userData.id) onPick?.(hit.object.userData.id);
  });

  // ---------- camera ----------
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
    const elev = tall ? 0.72 : 0.55;
    pendant.visible = !tall; // seen from above on a phone, the lamp would hide the far side of the table
    camera.position.set(Math.sin(CAM_ANGLE) * Math.cos(elev) * d, 0.8 + Math.sin(elev) * d, Math.cos(CAM_ANGLE) * Math.cos(elev) * d);
    controls.minDistance = Math.max(3, d * 0.4);
    controls.maxDistance = d * 1.5;
    controls.update();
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

  // Labels on the far side of the table fade back, so the near side stays readable.
  const _v = new THREE.Vector3(), _c = new THREE.Vector3();
  function fadeLabels() {
    camera.getWorldPosition(_c);
    const dc = _c.length();
    for (const o of allLabels) {
      if (!o.parent || o.userData.keep) continue;
      o.getWorldPosition(_v);
      const k = THREE.MathUtils.clamp((_v.distanceTo(_c) - dc + 0.6) / 1.8, 0, 1);
      o.element.style.opacity = (1 - k * 0.72).toFixed(2);
    }
  }

  // ---------- loop: draw only when something changed ----------
  const clockT = new THREE.Clock();
  let lastFrame = 0, avg = 16, frames = 0, alive = true;
  const typing = () => last && Object.values(last.bubbles).some((b) => b === 'typing');
  renderer.setAnimationLoop(() => {
    if (!alive || document.hidden || !host.clientWidth) return;
    const dt = Math.min(clockT.getDelta(), 0.1), t = clockT.elapsedTime;
    for (let i = arcs.length - 1; i >= 0; i--) {
      const a = arcs[i];
      a.t += dt * 0.6;
      a.spark.position.copy(a.curve.getPoint(Math.min(1, a.t)));
      if (a.t > 1) a.tube.material.opacity = Math.max(0, 0.5 - (a.t - 1) * 0.2);
      if (a.t > 3.5) { scene.remove(a.tube, a.spark); a.tube.geometry.dispose(); a.tube.material.dispose(); arcs.splice(i, 1); }
      dirty = true;
    }
    // Whoever is typing moves a little, so the room shows who is working.
    if (!reduce && typing()) {
      for (const [id, p] of people) {
        const on = last.bubbles[id] === 'typing';
        p.fig.position.y = -p.lean * 0.25 + (on ? Math.abs(Math.sin(t * 5 + p.fig.userData.phase)) * 0.018 : 0);
      }
      dirty = true;
    }
    if (controls.update()) dirty = true;
    if (!dirty) { lastFrame = 0; return; }
    dirty = false;
    const now = performance.now();
    if (lastFrame) {
      avg = avg * 0.9 + (now - lastFrame) * 0.1;
      if (++frames > 40 && avg > 30 && ratioStep < RATIOS.length - 1) { renderer.setPixelRatio(RATIOS[++ratioStep]); resize(); frames = 0; avg = 16; }
    }
    lastFrame = now;
    fadeLabels();
    renderer.render(scene, camera);
    labels.render(scene, camera);
  });

  resize();
  renderer.shadowMap.needsUpdate = true;
  if (location.search.includes('o3debug')) window.__o3 = { scene, camera, people, THREE, host };

  return {
    update,
    pulse,
    resize,
    redrawBoard: drawBoard,
    dispose() {
      alive = false;
      renderer.setAnimationLoop(null);
      ro.disconnect(); clearInterval(clockTimer); controls.dispose();
      scene.traverse((o) => { if (o.isMesh) { o.geometry.dispose(); } });
      renderer.dispose();
      renderer.domElement.remove(); labels.domElement.remove();
    },
  };
}
