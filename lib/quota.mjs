// Daily limits per person. Agent Room is open to anyone with a Google account, so whatever costs
// money or could be abused (rooms, agents, invites, transcription, AI summaries, messages) has a
// generous daily cap. Each cap can be changed with an env var, e.g. QUOTA_ROOMS=50.
import { db, FieldValue } from './firebase.mjs';
import { AppError } from './core.mjs';
import { day, track } from './analytics.mjs';

export const QUOTAS = {
  rooms: 20, // new rooms a day
  agents: 40, // new agents (personal or in a room) a day
  invites: 60, // invite links and room keys a day
  transcription: 10, // live-transcription sessions a day (each up to 1 hour, paid per minute: ~$0.45 an hour)
  summaries: 300, // live AI summaries requested a day
  messages: 3000, // chat messages a day
  library: 300, // room library writes a day
  events: 20000, // analytics events sent from the browser a day
};

export const limitOf = (name) => Number(process.env[`QUOTA_${name.toUpperCase()}`]) || QUOTAS[name];

// Count one use of `name` for this person today; throws 429 past the cap.
export async function useQuota(uid, name, n = 1) {
  if (!uid) return;
  const limit = limitOf(name);
  const ref = db.collection('users').doc(uid).collection('quota').doc(day());
  const used = await db.runTransaction(async (tx) => {
    const cur = (await tx.get(ref)).data()?.[name] || 0;
    if (cur + n > limit) return null;
    tx.set(ref, { [name]: FieldValue.increment(n) }, { merge: true });
    return cur + n;
  });
  if (used === null) {
    await track('quota_hit', { uid, props: { quota: name, limit } });
    throw new AppError(429, `הגעת למכסה היומית (${limit}) לפעולה הזאת. אפשר להמשיך מחר.`);
  }
  return used;
}

// Whole-site daily caps on what costs money per call. Sign-up is open, so per-person caps alone
// would let someone with many Google accounts run up the bill. QUOTA_SITE_<NAME> overrides.
export const SITE_QUOTAS = {
  transcription: 100, // live-transcription sessions a day, everyone together: at most ~100 hours, ~$45 a day
  summaries: 2000, // AI summary calls a day, everyone together
};
export const siteLimitOf = (name) => Number(process.env[`QUOTA_SITE_${name.toUpperCase()}`]) || SITE_QUOTAS[name];

export async function useSiteQuota(name, n = 1) {
  const limit = siteLimitOf(name);
  const ref = db.collection('quota_site').doc(day());
  const ok = await db.runTransaction(async (tx) => {
    const cur = (await tx.get(ref)).data()?.[name] || 0;
    if (cur + n > limit) return false;
    tx.set(ref, { [name]: FieldValue.increment(n) }, { merge: true });
    return true;
  });
  if (!ok) {
    await track('site_quota_hit', { props: { quota: name, limit } });
    throw new AppError(429, 'השירות הזה הגיע למכסה היומית של האתר. נסו שוב מחר.');
  }
}
