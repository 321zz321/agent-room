// Web Push to people's phones and computers (the installed app, or any open browser that allowed it).
// Standard Web Push with VAPID, no extra service: the browser's own push service delivers it, also on
// iPhone once the site is added to the home screen (iOS 16.4+).
//
// Keys: VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY from the environment if set, otherwise generated once and
// kept in Firestore (`config/vapid`, server only), so push works with no setup step.
import { createHash } from 'node:crypto';
import webpush from 'web-push';
import { db } from './firebase.mjs';

const subsRef = (uid) => db.collection('users').doc(uid).collection('push_subs');
const subId = (endpoint) => createHash('sha256').update(endpoint).digest('hex').slice(0, 40);

let keysPromise;
export function vapidKeys() {
  keysPromise ||= (async () => {
    if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
      return { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY };
    }
    const ref = db.collection('config').doc('vapid');
    return db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (snap.exists) return snap.data();
      const keys = webpush.generateVAPIDKeys();
      tx.set(ref, { ...keys, created_at: Date.now() });
      return keys;
    });
  })().catch((e) => { keysPromise = null; throw e; });
  return keysPromise;
}

const ALLOWED_PUSH_HOSTS = /(^|\.)(googleapis\.com|mozilla\.com|mozaws\.net|push\.apple\.com|windows\.com|notify\.windows\.com)$/;

export async function saveSubscription(uid, sub, userAgent = '') {
  let host;
  try { host = new URL(sub?.endpoint).hostname; } catch { /* invalid */ }
  if (!host || !sub.endpoint.startsWith('https://') || !ALLOWED_PUSH_HOSTS.test(host)
    || typeof sub.keys?.p256dh !== 'string' || typeof sub.keys?.auth !== 'string'
    || sub.endpoint.length > 1000 || sub.keys.p256dh.length > 200 || sub.keys.auth.length > 100) {
    return false;
  }
  await subsRef(uid).doc(subId(sub.endpoint)).set({
    endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
    device: String(userAgent).slice(0, 200), created_at: Date.now(),
  });
  return true;
}

export async function removeSubscription(uid, endpoint) {
  if (typeof endpoint === 'string') await subsRef(uid).doc(subId(endpoint)).delete();
}

export async function deviceCount(uid) {
  return (await subsRef(uid).count().get()).data().count;
}

// Sends one notification to every device of each user. Never throws: a failed push must not fail a message.
// payload: { title, body, url, tag }
export const dryRunLog = []; // PUSH_DRY_RUN=1 (tests): record instead of sending
export async function pushToUsers(uids, payload) {
  uids = [...new Set(uids)].filter(Boolean);
  if (!uids.length) return 0;
  if (process.env.PUSH_DRY_RUN) { uids.forEach((uid) => dryRunLog.push({ uid, ...payload })); return uids.length; }
  let sent = 0;
  try {
    const { publicKey, privateKey } = await vapidKeys();
    const options = {
      vapidDetails: { subject: process.env.VAPID_SUBJECT || 'mailto:admin@agent-room.app', publicKey, privateKey },
      TTL: 24 * 3600, urgency: payload.urgency || 'normal', timeout: 5000,
    };
    const body = JSON.stringify({ title: payload.title, body: payload.body, url: payload.url || '/', tag: payload.tag });
    await Promise.all(uids.map(async (uid) => {
      const subs = await subsRef(uid).get();
      await Promise.all(subs.docs.map(async (d) => {
        try {
          await webpush.sendNotification(d.data(), body, options);
          sent++;
        } catch (e) {
          // 404 / 410: the device unsubscribed or the app was removed. Forget it.
          if (e.statusCode === 404 || e.statusCode === 410) await d.ref.delete().catch(() => {});
          else console.warn('push failed', e.statusCode || e.message);
        }
      }));
    }));
  } catch (e) {
    console.warn('push skipped', e.message);
  }
  return sent;
}
