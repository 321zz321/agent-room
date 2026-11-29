// Generates the preset avatar library in public/avatars: characters on a transparent background,
// drawn as a bust so they look seated at the table. Run: node scripts/make-avatars.mjs
import { writeFileSync, mkdirSync } from 'node:fs';

const OUT = new URL('../public/avatars/', import.meta.url);
mkdirSync(OUT, { recursive: true });

// id, label (Hebrew), body colour, face colour, head shape, eyes, extra
const PRESETS = [
  ['atlas', 'אטלס', '#1f5f4a', '#e9f1ec', 'round', 'dots', 'antenna'],
  ['nova', 'נובה', '#7a4b6e', '#f4e9f1', 'squircle', 'visor', 'none'],
  ['pixel', 'פיקסל', '#3d5a80', '#e6edf5', 'square', 'square', 'antenna2'],
  ['sage', 'סייג', '#6b5b2e', '#f3eedf', 'round', 'glasses', 'none'],
  ['ember', 'אמבר', '#a04a3a', '#f8e8e3', 'capsule', 'dots', 'headset'],
  ['koda', 'קודה', '#2f6f6a', '#e3f1ef', 'squircle', 'round', 'ears'],
  ['luma', 'לומה', '#c08a1e', '#fbf2dc', 'round', 'visor', 'halo'],
  ['orbit', 'אורביט', '#4a6a2f', '#ecf2e3', 'capsule', 'square', 'antenna'],
  ['quill', 'קוויל', '#5a4a7a', '#ece8f5', 'round', 'round', 'hat'],
  ['rivet', 'ריווט', '#55606b', '#e9ecef', 'square', 'visor', 'bolts'],
  ['tali', 'טלי', '#b0507a', '#f9e6ef', 'squircle', 'dots', 'bow'],
  ['zen', 'זן', '#2b4f6e', '#e2ebf3', 'round', 'closed', 'none'],
  ['bolt', 'בולט', '#d0612b', '#fcebe0', 'square', 'dots', 'antenna2'],
  ['moss', 'מוס', '#3e7a52', '#e4f2e8', 'capsule', 'round', 'ears'],
  ['echo', 'אקו', '#6a5d52', '#f1ece6', 'squircle', 'glasses', 'headset'],
  ['iris', 'איריס', '#3f6fb0', '#e4ecf8', 'round', 'square', 'halo'],
];

function head(shape, x, y, w, h, fill, stroke) {
  const common = `fill="${fill}" stroke="${stroke}" stroke-width="5"`;
  if (shape === 'round') return `<ellipse cx="${x}" cy="${y}" rx="${w / 2}" ry="${h / 2}" ${common}/>`;
  const r = shape === 'square' ? 14 : shape === 'squircle' ? 34 : h / 2;
  return `<rect x="${x - w / 2}" y="${y - h / 2}" width="${w}" height="${h}" rx="${r}" ${common}/>`;
}

function eyes(kind, ink, body) {
  switch (kind) {
    case 'visor': return `<rect x="66" y="78" width="68" height="24" rx="12" fill="${ink}"/><circle cx="84" cy="90" r="5" fill="#7fe0c0"/><circle cx="116" cy="90" r="5" fill="#7fe0c0"/>`;
    case 'square': return `<rect x="72" y="80" width="16" height="16" rx="3" fill="${ink}"/><rect x="112" y="80" width="16" height="16" rx="3" fill="${ink}"/>`;
    case 'round': return `<circle cx="80" cy="88" r="11" fill="#fff" stroke="${ink}" stroke-width="4"/><circle cx="120" cy="88" r="11" fill="#fff" stroke="${ink}" stroke-width="4"/><circle cx="82" cy="89" r="5" fill="${ink}"/><circle cx="122" cy="89" r="5" fill="${ink}"/>`;
    case 'glasses': return `<circle cx="80" cy="88" r="13" fill="none" stroke="${ink}" stroke-width="4"/><circle cx="120" cy="88" r="13" fill="none" stroke="${ink}" stroke-width="4"/><path d="M93 88h14" stroke="${ink}" stroke-width="4"/><circle cx="80" cy="88" r="4" fill="${ink}"/><circle cx="120" cy="88" r="4" fill="${ink}"/>`;
    case 'closed': return `<path d="M70 90q10 8 20 0M110 90q10 8 20 0" fill="none" stroke="${ink}" stroke-width="5" stroke-linecap="round"/>`;
    default: return `<circle cx="80" cy="88" r="7" fill="${ink}"/><circle cx="120" cy="88" r="7" fill="${ink}"/>`;
  }
}

function extra(kind, body, ink) {
  switch (kind) {
    case 'antenna': return `<path d="M100 38V18" stroke="${ink}" stroke-width="5" stroke-linecap="round"/><circle cx="100" cy="14" r="8" fill="${body}" stroke="${ink}" stroke-width="4"/>`;
    case 'antenna2': return `<path d="M78 42L66 20M122 42l12-22" stroke="${ink}" stroke-width="5" stroke-linecap="round"/><circle cx="64" cy="17" r="6" fill="${body}"/><circle cx="136" cy="17" r="6" fill="${body}"/>`;
    case 'headset': return `<path d="M50 92a50 50 0 0 1 100 0" fill="none" stroke="${ink}" stroke-width="7"/><rect x="40" y="82" width="16" height="28" rx="7" fill="${body}" stroke="${ink}" stroke-width="4"/><rect x="144" y="82" width="16" height="28" rx="7" fill="${body}" stroke="${ink}" stroke-width="4"/><path d="M56 106q8 22 28 22" fill="none" stroke="${ink}" stroke-width="4"/>`;
    case 'ears': return `<path d="M60 58L54 26l26 18z" fill="${body}" stroke="${ink}" stroke-width="4" stroke-linejoin="round"/><path d="M140 58l6-32-26 18z" fill="${body}" stroke="${ink}" stroke-width="4" stroke-linejoin="round"/>`;
    case 'halo': return `<ellipse cx="100" cy="24" rx="30" ry="8" fill="none" stroke="#e8b830" stroke-width="5"/>`;
    case 'hat': return `<path d="M58 50h84l-10-26H68z" fill="${body}" stroke="${ink}" stroke-width="4" stroke-linejoin="round"/><path d="M48 52h104" stroke="${ink}" stroke-width="6" stroke-linecap="round"/>`;
    case 'bolts': return `<circle cx="50" cy="90" r="7" fill="${body}" stroke="${ink}" stroke-width="4"/><circle cx="150" cy="90" r="7" fill="${body}" stroke="${ink}" stroke-width="4"/>`;
    case 'bow': return `<path d="M100 40l-22-12v24zM100 40l22-12v24z" fill="${body}" stroke="${ink}" stroke-width="4" stroke-linejoin="round"/><circle cx="100" cy="40" r="6" fill="${ink}"/>`;
    default: return '';
  }
}

for (const [id, , body, face, shape, eyeKind, more] of PRESETS) {
  const ink = '#1d1a15';
  const behind = ['halo', 'hat', 'bow', 'antenna', 'antenna2', 'ears'].includes(more);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200">
  ${behind ? extra(more, body, ink) : ''}
  <path d="M34 200c0-40 28-62 66-62s66 22 66 62z" fill="${body}" stroke="${ink}" stroke-width="5"/>
  <path d="M86 140h28v14H86z" fill="${face}" stroke="${ink}" stroke-width="4"/>
  ${head(shape, 100, 92, 104, shape === 'capsule' ? 92 : 100, face, ink)}
  ${eyes(eyeKind, ink, body)}
  <path d="M88 116q12 9 24 0" fill="none" stroke="${ink}" stroke-width="4" stroke-linecap="round"/>
  <circle cx="68" cy="108" r="6" fill="${body}" opacity=".35"/><circle cx="132" cy="108" r="6" fill="${body}" opacity=".35"/>
  ${behind ? '' : extra(more, body, ink)}
  <circle cx="100" cy="176" r="7" fill="${face}" opacity=".9"/>
</svg>
`;
  writeFileSync(new URL(`${id}.svg`, OUT), svg);
}
writeFileSync(new URL('index.json', OUT), `${JSON.stringify(PRESETS.map(([id, label]) => ({ id, label, url: `/avatars/${id}.svg` })), null, 2)}\n`);
console.log(`${PRESETS.length} avatars`);
