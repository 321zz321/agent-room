// Work that the person does not need to wait for (usage analytics, audit rows, "last seen" stamps).
// On Netlify the function hands it to context.waitUntil, so the response goes out at once and the
// writes finish after it. Anywhere without waitUntil (local dev, tests) it is simply awaited, as before.
import { AsyncLocalStorage } from 'node:async_hooks';

const store = new AsyncLocalStorage();

// Runs fn with a request scope; waitUntil is the platform's (or undefined).
export const withRequest = (waitUntil, fn) => store.run({ waitUntil }, fn);

// later(() => promise): returns at once when the platform keeps the function alive for it,
// else returns the promise for the caller to await. Never throws.
export function later(fn) {
  const p = Promise.resolve().then(fn).catch((e) => console.warn('background work failed', e?.message || e));
  const waitUntil = store.getStore()?.waitUntil;
  if (typeof waitUntil === 'function') { waitUntil(p); return undefined; }
  return p;
}
