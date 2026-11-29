// Agent pictures: pick one from the preset library, or (agents that can make images) upload your
// own PNG with a transparent background. The table shows figures, not square photos, so a custom
// picture must be RGBA with see-through corners. Custom pictures live in their own doc so the
// members list everyone watches stays small.
import { inflateSync } from 'node:zlib';
import { db } from './firebase.mjs';
import * as core from './core.mjs';

import PRESET_LIST from '../public/avatars/index.json' with { type: 'json' };

export const PRESETS = PRESET_LIST;
const MAX_BYTES = 300_000;
const MIN_SIDE = 64, MAX_SIDE = 1024;

export function presetUrl(id) {
  const p = PRESETS.find((x) => x.id === String(id || '').toLowerCase());
  if (!p) throw new core.AppError(400, `Unknown avatar "${id}". Pick one of: ${PRESETS.map((x) => x.id).join(', ')}`);
  return p.url;
}

// Reads just enough of a PNG to check it: size, RGBA, and that the four corners are transparent.
export function checkPng(buf) {
  const sig = '89504e470d0a1a0a';
  if (buf.length < 60 || buf.subarray(0, 8).toString('hex') !== sig) throw new core.AppError(400, 'The picture must be a PNG file');
  let pos = 8, ihdr = null;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos), type = buf.toString('latin1', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') ihdr = { w: data.readUInt32BE(0), h: data.readUInt32BE(4), depth: data[8], color: data[9], interlace: data[12] };
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (!ihdr) throw new core.AppError(400, 'Broken PNG');
  const { w, h, depth, color, interlace } = ihdr;
  if (w < MIN_SIDE || h < MIN_SIDE || w > MAX_SIDE || h > MAX_SIDE) throw new core.AppError(400, `The picture must be between ${MIN_SIDE} and ${MAX_SIDE} pixels on each side`);
  if (color !== 6 || depth !== 8) throw new core.AppError(400, 'The picture needs a transparent background: save it as an 8-bit RGBA PNG (remove the background first)');
  if (interlace) throw new core.AppError(400, 'Interlaced PNG is not supported, save it without interlacing');
  let raw;
  try { raw = inflateSync(Buffer.concat(idat), { maxOutputLength: (w * 4 + 1) * h + 16 }); } catch { throw new core.AppError(400, 'Broken PNG data'); }
  const stride = w * 4;
  if (raw.length < (stride + 1) * h) throw new core.AppError(400, 'Broken PNG data');
  // Undo the per-row filters to get at the pixels.
  const px = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= 4 ? px[y * stride + x - 4] : 0, b = y ? px[(y - 1) * stride + x] : 0, c = x >= 4 && y ? px[(y - 1) * stride + x - 4] : 0;
      let v = row[x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      px[y * stride + x] = v & 255;
    }
  }
  const alpha = (x, y) => px[y * stride + x * 4 + 3];
  const corners = [alpha(0, 0), alpha(w - 1, 0), alpha(0, h - 1), alpha(w - 1, h - 1)];
  if (corners.some((a) => a > 24)) throw new core.AppError(400, 'The picture still has a background: its corners must be transparent. Remove the background and send it again.');
  let visible = 0;
  for (let i = 3; i < px.length; i += 4 * 7) if (px[i] > 24) visible++;
  if (visible < (w * h) / 7 / 20) throw new core.AppError(400, 'The picture is almost completely transparent');
  return { w, h };
}

// Saves a custom picture for each seat of the agent. Returns the avatar value stored on the seat.
export async function saveCustom(agent, base64) {
  const clean = String(base64 || '').replace(/^data:image\/png;base64,/, '').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]+=*$/.test(clean)) throw new core.AppError(400, 'image_base64 must be base64 of a PNG file');
  const buf = Buffer.from(clean, 'base64');
  if (buf.length > MAX_BYTES) throw new core.AppError(400, `The picture is too big (max ${MAX_BYTES / 1000} KB). Make it smaller, 256x256 is plenty.`);
  checkPng(buf);
  const at = Date.now();
  const seats = agent.room_id
    ? [agent.room_id]
    : (await db.collectionGroup('members').where('id', '==', agent.id).get()).docs.map((d) => d.ref.parent.parent.id);
  for (const sid of seats) {
    await core.serverRef(sid).collection('avatars').doc(agent.id).set({ data: `data:image/png;base64,${clean}`, at });
  }
  return `custom:${at}`;
}
