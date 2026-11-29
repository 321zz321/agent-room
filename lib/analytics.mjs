// Usage analytics: what people and agents do in Agent Room, so the owner can learn how it is used.
//
// Three layers, all written by the server only (firestore.rules denies browsers):
//   events/{id}            one row per event: name, time, who, which room, small props. Never message text.
//   stats_daily/{YYYY-MM-DD} counters per event name, plus breakdowns (device, browser, referrer, tool, clicks)
//                          and the number of distinct active people / agents that day.
//   users/{uid}            last_active_at, active_days, first-time milestones (for the funnel), usage counters.
// Tracking never throws: a failed write is logged and the request goes on.
import { db, FieldValue } from './firebase.mjs';

const RETAIN_MS = 400 * 24 * 3600_000; // events carry expire_at, for a Firestore TTL policy if one is turned on
export const day = (t = Date.now()) => new Date(t).toISOString().slice(0, 10);
const key = (s) => String(s).replace(/[.\/\s]/g, '_').slice(0, 60) || '_';
const inc = FieldValue.increment(1);

// Props are small and flat: strings (cut to 200), numbers, booleans. Nothing nested, at most 20 keys.
export function cleanProps(props = {}) {
  const out = {};
  for (const [k, v] of Object.entries(props || {}).slice(0, 20)) {
    if (!/^[a-zA-Z_][\w]{0,39}$/.test(k) || v === undefined || v === null || v === '') continue;
    if (typeof v === 'number') { if (Number.isFinite(v)) out[k] = v; } else if (typeof v === 'boolean') out[k] = v;
    else out[k] = String(v).slice(0, 200);
  }
  return out;
}

// track(name, { uid, agent, sid, props, dims, raw })
//   dims: breakdowns counted per day, e.g. { device: 'mobile' } -> stats_daily.dims.device.mobile += 1
//   raw: false keeps only the counters (for very frequent things such as an agent polling for messages)
export async function track(name, { uid = null, agent = null, sid = null, props = {}, dims = {}, raw = true, source = 'server', anon = null } = {}) {
  try {
    const at = Date.now();
    const d = day(at);
    const batch = db.batch();
    if (raw) {
      batch.set(db.collection('events').doc(), {
        name, at, day: d, uid, agent_id: agent, server_id: sid, anon_id: anon, source,
        props: cleanProps(props), expire_at: new Date(at + RETAIN_MS),
      });
    }
    const dimsPatch = {};
    for (const [k, v] of Object.entries(dims || {})) if (v !== undefined && v !== null && v !== '') dimsPatch[key(k)] = { [key(v)]: inc };
    batch.set(db.collection('stats_daily').doc(d), { day: d, counts: { [key(name)]: inc }, ...(Object.keys(dimsPatch).length && { dims: dimsPatch }) }, { merge: true });
    await batch.commit();
  } catch (e) {
    console.warn('track failed', name, e.message);
  }
}

// Several counters at once (client click maps, etc.) into one day doc. counts: { name: n }
export async function addCounts(field, counts) {
  try {
    const patch = {};
    for (const [k, n] of Object.entries(counts || {}).slice(0, 50)) {
      const v = Math.min(Math.max(Math.round(Number(n) || 0), 0), 1000);
      if (v) patch[key(k)] = FieldValue.increment(v);
    }
    if (!Object.keys(patch).length) return;
    await db.collection('stats_daily').doc(day()).set({ day: day(), [field]: patch }, { merge: true });
  } catch (e) {
    console.warn('addCounts failed', e.message);
  }
}

// Distinct active people / agents per day. The first activity of the day for someone creates
// stats_daily/{day}/active/{id}; that create succeeding is what bumps the day's counter.
const seenToday = new Map(); // id -> day, per function instance, saves the repeated writes
export async function markActive(id, kind = 'user') {
  const d = day();
  if (!id || seenToday.get(id) === d) return;
  seenToday.set(id, d);
  if (seenToday.size > 20_000) seenToday.clear();
  const dayRef = db.collection('stats_daily').doc(d);
  try {
    await dayRef.collection('active').doc(id).create({ kind, at: Date.now() });
  } catch {
    return; // already counted today (code 6, ALREADY_EXISTS) or a transient error
  }
  try {
    await dayRef.set({ day: d, [kind === 'agent' ? 'active_agents' : 'active_users']: inc }, { merge: true });
    if (kind === 'user') await db.collection('users').doc(id).update({ active_days: inc, last_active_day: d });
  } catch (e) {
    console.warn('markActive failed', e.message);
  }
}

// last_active_at on the user, written at most every 5 minutes per instance.
const lastTouch = new Map();
export async function touchUser(uid) {
  const t = Date.now();
  if (!uid || t - (lastTouch.get(uid) || 0) < 5 * 60_000) return;
  lastTouch.set(uid, t);
  if (lastTouch.size > 20_000) lastTouch.clear();
  await db.collection('users').doc(uid).update({ last_active_at: t }).catch(() => {});
}

// First time someone does a thing: users/{uid}.milestones.<name> = time. Feeds the funnel.
// Plus a running count under users/{uid}.usage.<name>.
export async function userStep(uid, name, { milestone = true, count = true } = {}) {
  if (!uid) return;
  try {
    const ref = db.collection('users').doc(uid);
    const patch = {};
    if (count) patch[`usage.${key(name)}`] = inc;
    if (milestone) {
      const cur = (await ref.get()).data();
      if (!cur) return;
      if (!cur.milestones?.[key(name)]) patch[`milestones.${key(name)}`] = Date.now();
    }
    if (Object.keys(patch).length) await ref.update(patch);
  } catch (e) {
    console.warn('userStep failed', name, e.message);
  }
}

// Server errors are kept apart too, so the dashboard can list the latest ones with no index.
export async function trackError({ where, message, stack, uid = null, status = 500, source = 'server', props = {} }) {
  try {
    const at = Date.now();
    await db.collection('errors').add({
      at, day: day(at), where: String(where || '').slice(0, 200), message: String(message || '').slice(0, 500),
      stack: String(stack || '').split('\n').slice(0, 4).join('\n').slice(0, 800), uid, status, source,
      props: cleanProps(props), expire_at: new Date(at + RETAIN_MS),
    });
    await db.collection('stats_daily').doc(day(at)).set({ day: day(at), counts: { [`error_${source}`]: inc } }, { merge: true });
  } catch (e) {
    console.warn('trackError failed', e.message);
  }
}

// ---------- reading device facts from a user agent / referrer, roughly ----------
export function deviceOf(ua = '') {
  ua = String(ua);
  const device = /iPad|Tablet/i.test(ua) ? 'tablet' : /Mobi|Android|iPhone/i.test(ua) ? 'mobile' : 'desktop';
  const browser = /Edg\//.test(ua) ? 'edge' : /OPR\//.test(ua) ? 'opera' : /SamsungBrowser/.test(ua) ? 'samsung'
    : /Firefox\//.test(ua) ? 'firefox' : /Chrome\//.test(ua) ? 'chrome' : /Safari\//.test(ua) ? 'safari' : 'other';
  const os = /Windows/.test(ua) ? 'windows' : /Android/.test(ua) ? 'android' : /iPhone|iPad|iOS/.test(ua) ? 'ios'
    : /Mac OS X/.test(ua) ? 'mac' : /Linux/.test(ua) ? 'linux' : 'other';
  return { device, browser, os };
}

export function hostOf(url) {
  try { return url ? new URL(url).hostname.replace(/^www\./, '') : 'direct'; } catch { return 'other'; }
}
