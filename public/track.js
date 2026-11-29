// Usage analytics from the browser: page views, the sign-in funnel, what people click, voice use,
// and crashes. Events are queued and sent in small batches to /api/events. No message text,
// no typed content: only event names, ids of buttons and small numbers.
let getToken = async () => null;
const queue = [];
const clicks = {};
let timer = null;

const ANON_KEY = 'ar_anon';
function anonId() {
  try {
    let id = localStorage.getItem(ANON_KEY);
    if (!id) { id = (crypto.randomUUID?.() || String(Math.random()).slice(2)).replace(/-/g, '').slice(0, 20); localStorage.setItem(ANON_KEY, id); }
    return id;
  } catch { return null; }
}

// How this browser first arrived (kept for the sign-up record): referrer, landing path, utm tags.
export function arrival() {
  const fresh = () => {
    const q = new URLSearchParams(location.search);
    return {
      ref: document.referrer && !document.referrer.startsWith(location.origin) ? document.referrer.slice(0, 200) : '',
      landing: location.pathname.replace(/\/(join|invite|room)\/[\w-]+/, '/$1/:id').slice(0, 80),
      utm_source: q.get('utm_source') || '', utm_medium: q.get('utm_medium') || '', utm_campaign: q.get('utm_campaign') || '',
    };
  };
  try {
    const saved = JSON.parse(localStorage.getItem('ar_arrival') || 'null');
    if (saved) return saved;
    const a = fresh();
    localStorage.setItem('ar_arrival', JSON.stringify(a));
    return a;
  } catch { return fresh(); }
}

export function sessionMeta() {
  return { ...arrival(), lang: navigator.language || '', anon_id: anonId() };
}

export function track(name, props = {}) {
  queue.push({ name, props, t: Date.now() });
  if (queue.length >= 20) flush();
  else if (!timer) timer = setTimeout(flush, 4000);
}

export async function flush(keepalive = false) {
  clearTimeout(timer); timer = null;
  const events = queue.splice(0, 40);
  const clickCopy = { ...clicks };
  for (const k of Object.keys(clicks)) delete clicks[k];
  if (!events.length && !Object.keys(clickCopy).length) return;
  try {
    const token = await getToken().catch(() => null);
    await fetch('/api/events', {
      method: 'POST', keepalive,
      headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
      body: JSON.stringify({ anon_id: anonId(), events, clicks: Object.keys(clickCopy).length ? clickCopy : undefined }),
    });
  } catch { /* analytics never get in the way */ }
  if (queue.length) timer = setTimeout(flush, 1000);
}

// Which buttons people press: counted by id / data attribute / class, never by the text inside.
function clickKey(el) {
  if (el.id) return `#${el.id}`;
  for (const a of ['panel', 'act', 'client', 'side', 'mobile', 'pane', 'toggle']) if (el.dataset?.[a]) return `${a}:${el.dataset[a]}`;
  const data = Object.keys(el.dataset || {})[0];
  if (data) return `[${data}]`;
  const cls = [...(el.classList || [])].filter((c) => !/^(on|off|active|open|primary|big|link)$/.test(c)).slice(0, 2).join('.');
  return cls ? `${el.tagName.toLowerCase()}.${cls}` : null;
}

export function initTracking({ token }) {
  getToken = token;
  const pathKind = location.pathname.replace(/^\/(join|invite|room)\/.*/, '/$1').replace(/^\/$/, '/home');
  const q = new URLSearchParams(location.search);
  track('page_view', {
    path_kind: pathKind, ref: document.referrer && !document.referrer.startsWith(location.origin) ? document.referrer.slice(0, 200) : '',
    utm_source: q.get('utm_source') || '', screen_w: screen.width, screen_h: screen.height, lang: navigator.language || '',
    standalone: matchMedia('(display-mode: standalone)').matches, returning: !!localStorage.getItem?.(ANON_KEY),
  });
  addEventListener('load', () => {
    const nav = performance.getEntriesByType?.('navigation')?.[0];
    if (nav) track('perf', { load_ms: Math.round(nav.loadEventStart || nav.duration), dom_ms: Math.round(nav.domContentLoadedEventEnd), path_kind: pathKind });
  });
  document.addEventListener('click', (e) => {
    const el = e.target.closest?.('button, a, [role="button"], summary, .seat, .person');
    const k = el && clickKey(el);
    if (k) clicks[k.slice(0, 60)] = (clicks[k.slice(0, 60)] || 0) + 1;
  }, { capture: true });
  addEventListener('error', (e) => track('js_error', {
    message: String(e.message || 'error').slice(0, 300), src: String(e.filename || '').replace(location.origin, '').slice(0, 120),
    line: e.lineno || 0, stack: String(e.error?.stack || '').slice(0, 600), path: pathKind,
  }));
  addEventListener('unhandledrejection', (e) => track('js_error', {
    message: `unhandled: ${String(e.reason?.message || e.reason || '').slice(0, 280)}`, stack: String(e.reason?.stack || '').slice(0, 600), path: pathKind,
  }));
  addEventListener('appinstalled', () => track('pwa_install'));
  let shownAt = Date.now();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      track('leave', { secs: Math.round((Date.now() - shownAt) / 1000), path_kind: location.pathname.split('/')[1] || 'home' });
      flush(true);
    } else shownAt = Date.now();
  });
}
