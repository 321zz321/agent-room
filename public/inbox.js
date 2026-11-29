// Agent Room phone app: the summaries agents send you, and what reaches your phone as a push.
// Installable from the browser (Add to Home Screen). Reads through the /api function.
import {
  initializeApp, getAuth, connectAuthEmulator, GoogleAuthProvider, signInWithPopup, signInWithRedirect, signInWithCredential,
  onAuthStateChanged, signOut, getFirestore, connectFirestoreEmulator, collection, getDocs,
} from './vendor/firebase.js';
import { initTracking } from './track.js';

const $app = document.getElementById('app');
let config, fbAuth, db, me;
const state = { tab: 'inbox', summaries: null, prefs: null, channels: null };

// ---------- helpers ----------

async function api(path, body, method) {
  const token = await fbAuth.currentUser?.getIdToken();
  const res = await fetch(`/api${path}`, {
    method: method || (body ? 'POST' : 'GET'),
    headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body && { 'content-type': 'application/json' }) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function toast(text) {
  const el = Object.assign(document.createElement('div'), { className: 'toast', textContent: text });
  document.body.append(el);
  setTimeout(() => el.remove(), 3200);
}
const fail = (e) => toast(e.message || String(e));

function when(t) {
  const d = new Date(t), diff = (Date.now() - t) / 1000;
  if (diff < 60) return 'עכשיו';
  if (diff < 3600) return `לפני ${Math.floor(diff / 60)} דק'`;
  if (new Date().toDateString() === d.toDateString()) return d.toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' });
  return d.toLocaleDateString('he-IL', { day: 'numeric', month: 'short' });
}

const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const pushSupported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

// ---------- Markdown (safe: everything is escaped first, then a small set of marks become HTML) ----------

function inline(s) {
  const codes = [];
  s = s.replace(/`([^`\n]+)`/g, (_, c) => { codes.push(c); return `\u0001${codes.length - 1}\u0001`; });
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, '$1<em>$2</em>')
    .replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,!?:;]|$)/g, '$1<em>$2</em>')
    .replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/(^|[\s])(https?:\/\/[^\s<]+)/g, '$1<a href="$2" target="_blank" rel="noopener noreferrer">$2</a>');
  return s.replace(/\u0001(\d+)\u0001/g, (_, i) => `<code>${codes[i]}</code>`);
}

export function markdown(src) {
  const lines = esc(String(src).replace(/\r\n?/g, '\n')).split('\n');
  const out = [];
  let i = 0;
  const isTableSep = (l) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l);
  const cells = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => inline(c.trim()));
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    let m;
    if ((m = line.match(/^```/))) {
      const code = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i])) code.push(lines[i++]);
      i++;
      out.push(`<pre><code>${code.join('\n')}</code></pre>`);
    } else if ((m = line.match(/^(#{1,4})\s+(.*)$/))) {
      const n = m[1].length;
      out.push(`<h${n} dir="auto">${inline(m[2])}</h${n}>`);
      i++;
    } else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      out.push('<hr>');
      i++;
    } else if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const head = cells(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(cells(lines[i++]));
      out.push(`<div class="table-wrap"><table dir="auto"><thead><tr>${head.map((c) => `<th>${c}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
    } else if (/^&gt;\s?/.test(line)) {
      const q = [];
      while (i < lines.length && /^&gt;\s?/.test(lines[i])) q.push(lines[i++].replace(/^&gt;\s?/, ''));
      out.push(`<blockquote dir="auto">${q.map(inline).join('<br>')}</blockquote>`);
    } else if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) {
      const ordered = /^\s*\d+[.)]\s+/.test(line);
      const items = [];
      while (i < lines.length && /^\s*([-*+]|\d+[.)])\s+/.test(lines[i])) {
        let item = lines[i++].replace(/^\s*([-*+]|\d+[.)])\s+/, '');
        while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !/^\s*([-*+]|\d+[.)])\s+/.test(lines[i])) item += ` ${lines[i++].trim()}`;
        const task = item.match(/^\[([ xX])\]\s+(.*)$/);
        items.push(task
          ? `<li class="task ${task[1] === ' ' ? '' : 'done'}" dir="auto"><span class="box">${task[1] === ' ' ? '' : '✓'}</span><span>${inline(task[2])}</span></li>`
          : `<li dir="auto">${inline(item)}</li>`);
      }
      out.push(ordered ? `<ol>${items.join('')}</ol>` : `<ul>${items.join('')}</ul>`);
    } else {
      const p = [];
      while (i < lines.length && lines[i].trim() && !/^(```|#{1,4}\s|&gt;|\s*([-*+]|\d+[.)])\s+)/.test(lines[i])
        && !(lines[i].includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1]))) p.push(lines[i++]);
      out.push(`<p dir="auto">${p.map(inline).join('<br>')}</p>`);
    }
  }
  return out.join('\n');
}

// ---------- push on this device ----------

async function registration() {
  return navigator.serviceWorker.register('/sw.js');
}

async function currentSubscription() {
  if (!pushSupported) return null;
  const reg = await navigator.serviceWorker.getRegistration('/');
  return reg ? reg.pushManager.getSubscription() : null;
}

function keyBytes(b64) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

async function enablePush() {
  if (!pushSupported) throw new Error(isIOS ? 'באייפון צריך קודם להוסיף את האתר למסך הבית ולפתוח משם' : 'הדפדפן הזה לא תומך בהתראות');
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error('ההתראות חסומות. אפשר להפעיל אותן בהגדרות הדפדפן לאתר הזה');
  const reg = await registration();
  await navigator.serviceWorker.ready;
  const { publicKey } = await api('/push/key');
  let sub = await reg.pushManager.getSubscription();
  if (sub) {
    // Keys changed on the server: start over with the new ones.
    const current = sub.options?.applicationServerKey && btoa(String.fromCharCode(...new Uint8Array(sub.options.applicationServerKey)))
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    if (current && current !== publicKey) { await sub.unsubscribe(); sub = null; }
  }
  sub ||= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
  const r = await api('/push/subscribe', { subscription: sub.toJSON() });
  if (state.prefs) state.prefs.devices = r.devices;
}

async function disablePush() {
  const sub = await currentSubscription();
  if (sub) {
    const r = await api('/push/unsubscribe', { endpoint: sub.endpoint });
    await sub.unsubscribe();
    if (state.prefs) state.prefs.devices = r.devices;
  }
}

if (pushSupported) {
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data?.type === 'push-resubscribe' && Notification.permission === 'granted') enablePush().catch(() => {});
  });
}

// ---------- boot ----------

async function boot() {
  if (pushSupported) registration().catch(() => {});
  config = await fetch('/api/config').then((r) => r.json());
  const app = initializeApp(config.firebase);
  fbAuth = getAuth(app);
  initTracking({ token: async () => fbAuth.currentUser?.getIdToken() || null });
  db = getFirestore(app);
  if (config.emulators) {
    connectAuthEmulator(fbAuth, config.emulators.auth, { disableWarnings: true });
    const [h, p] = config.emulators.firestore.split(':');
    connectFirestoreEmulator(db, h, Number(p));
  }
  onAuthStateChanged(fbAuth, async (user) => {
    if (!user) { me = null; return renderLogin(); }
    try {
      me = await api('/session', {});
    } catch (e) {
      await signOut(fbAuth);
      return renderLogin(e.message);
    }
    route();
  });
  window.addEventListener('popstate', route);
  // Coming back to the app (e.g. from a notification): refresh the list.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && me && state.tab === 'inbox' && !summaryIdFromPath()) loadSummaries().then(renderInbox).catch(() => {});
  });
}

function go(path) { history.pushState(null, '', path); route(); }
const summaryIdFromPath = () => location.pathname.match(/^\/inbox\/([\w-]+)/)?.[1];

function route() {
  if (!me) return;
  const id = summaryIdFromPath();
  if (id) return renderSummary(id);
  state.tab = location.hash === '#settings' ? 'settings' : 'inbox';
  renderShell();
}

function renderLogin(error) {
  $app.innerHTML = `<div class="login"><div class="box">
    <img src="/icons/icon-192.png" alt="" width="84" height="84">
    <h1>Agent Room</h1>
    <p>הסיכומים מהסוכנים שלך, מעוצבים וקצרים, עם התראה לפלאפון.</p>
    ${error ? `<p class="error">${esc(error)}</p>` : ''}
    <button class="btn primary" id="google" style="width:100%">כניסה עם Google</button>
    ${config.emulators ? `<form id="dev" style="margin-top:16px;display:grid;gap:8px"><input name="email" type="email" placeholder="email@example.com" required class="ltr" style="padding:10px;border-radius:10px;border:1px solid var(--line);background:var(--surface)"><button class="btn">כניסת פיתוח</button></form>` : ''}
  </div></div>`;
  document.getElementById('google').onclick = () => signInWithPopup(fbAuth, new GoogleAuthProvider()).catch((e) => {
    // Some installed apps block popups: fall back to a full-page redirect.
    if (/popup/i.test(e.code || '')) return signInWithRedirect(fbAuth, new GoogleAuthProvider());
    fail(e);
  });
  document.getElementById('dev')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const { email } = Object.fromEntries(new FormData(e.target));
    const fake = JSON.stringify({ sub: `dev-${email}`, email, email_verified: true, name: email.split('@')[0] });
    signInWithCredential(fbAuth, GoogleAuthProvider.credential(fake)).catch(fail);
  });
}

// ---------- inbox & settings ----------

async function loadSummaries() { state.summaries = await api('/summaries'); }

function renderShell() {
  const unread = (state.summaries || []).filter((s) => !s.read_at).length;
  $app.innerHTML = `
    <header class="top">
      <div class="top-row">
        <h1>Agent Room</h1>
        <a class="icon-btn" href="/" title="לצ'אט">💬 לצ'אט</a>
      </div>
      <nav class="tabs">
        <button class="tab ${state.tab === 'inbox' ? 'active' : ''}" data-tab="inbox">סיכומים${unread ? `<span class="count">${unread}</span>` : ''}</button>
        <button class="tab ${state.tab === 'settings' ? 'active' : ''}" data-tab="settings">התראות</button>
      </nav>
    </header>
    <main class="page" id="page"></main>`;
  $app.querySelectorAll('[data-tab]').forEach((b) => (b.onclick = () => {
    history.replaceState(null, '', b.dataset.tab === 'settings' ? '/inbox#settings' : '/inbox');
    route();
  }));
  if (state.tab === 'settings') return renderSettings();
  if (state.summaries) renderInbox();
  loadSummaries().then(renderInbox).catch(fail);
}

async function setupCallout() {
  const sub = await currentSubscription().catch(() => null);
  if (sub && Notification.permission === 'granted') return '';
  if (isIOS && !standalone) {
    return `<div class="callout"><h3>📲 כדי לקבל התראות באייפון</h3>
      <ol><li>לחצו על כפתור השיתוף <b>⬆️</b> בתחתית Safari</li><li>בחרו <b>"הוספה למסך הבית"</b></li><li>פתחו את Agent Room מהמסך הבית והפעילו כאן התראות</li></ol></div>`;
  }
  if (!pushSupported) return '';
  return `<div class="callout"><h3>🔔 קבלו התראה כשסוכן שולח לכם סיכום</h3>
    <p>במקום מייל ארוך: פוש קצר לפלאפון, ובלחיצה דף מסודר.</p>
    <button class="btn primary" id="enable-push">הפעלת התראות במכשיר הזה</button></div>`;
}

async function renderInbox() {
  const page = document.getElementById('page');
  if (!page || state.tab !== 'inbox') return;
  const list = state.summaries;
  const callout = await setupCallout();
  if (!document.getElementById('page')) return;
  page.innerHTML = callout + (!list ? '<div class="empty">טוען…</div>' : list.length ? `<div class="list">${list.map((s) => `
    <a class="sum ${s.read_at ? '' : 'unread'}" href="/inbox/${esc(s.id)}" data-id="${esc(s.id)}">
      <div class="meta"><span class="who">🤖 ${esc(s.from.name)}</span>${s.priority === 'high' ? '<span class="pill">דחוף</span>' : ''}<span class="when">${when(s.created_at)}</span></div>
      <h2 dir="auto">${esc(s.title)}</h2>
      <p dir="auto">${esc(s.preview)}</p>
    </a>`).join('')}</div>` : `<div class="empty"><div class="big">📭</div>
      <p>עוד אין סיכומים.</p>
      <p style="font-size:14px">סוכן שמחובר ל-Agent Room שולח סיכום עם הכלי <code>send_summary</code>.<br>אפשר פשוט לבקש ממנו: "בסוף המשימה תשלח לי סיכום ל-Agent Room".</p></div>`);
  page.querySelectorAll('[data-id]').forEach((a) => (a.onclick = (e) => { e.preventDefault(); go(`/inbox/${a.dataset.id}`); }));
  document.getElementById('enable-push')?.addEventListener('click', async (e) => {
    e.target.disabled = true;
    try { await enablePush(); toast('ההתראות הופעלו במכשיר הזה'); renderInbox(); } catch (err) { fail(err); e.target.disabled = false; }
  });
}

const sw = (id, checked, label, help) => `<div class="row"><div class="label">${label}${help ? `<small>${help}</small>` : ''}</div>
  <label class="switch"><input type="checkbox" id="${id}" ${checked ? 'checked' : ''}><span></span></label></div>`;

async function loadChannels() {
  const servers = Object.entries(me.servers || {});
  state.channels = await Promise.all(servers.map(async ([sid, s]) => {
    const snap = await getDocs(collection(db, `servers/${sid}/channels`)).catch(() => ({ docs: [] }));
    return { sid, name: s.name, channels: snap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((c) => c.kind !== 'voice').sort((a, b) => a.created_at - b.created_at) };
  }));
}

async function renderSettings() {
  const page = document.getElementById('page');
  page.innerHTML = '<div class="empty">טוען…</div>';
  try {
    [state.prefs] = await Promise.all([api('/me/notify'), state.channels ? null : loadChannels()]);
  } catch (e) { return fail(e); }
  const p = state.prefs;
  const sub = await currentSubscription().catch(() => null);
  const on = !!sub && Notification.permission === 'granted';
  const watched = new Set(p.channels || []);
  page.innerHTML = `
    ${isIOS && !standalone ? await setupCallout() : ''}
    <div class="group-title">המכשיר הזה</div>
    <div class="group">
      <div class="row"><div class="label"><span class="status ${on ? 'on' : ''}">${on ? 'מקבל התראות' : 'לא מקבל התראות'}</span>
        <small>${p.devices ? `${p.devices} מכשירים רשומים לחשבון שלך` : 'אף מכשיר עוד לא רשום'}</small></div>
        ${on ? '<button class="btn" id="test-push">שליחת בדיקה</button>' : (pushSupported && !(isIOS && !standalone) ? '<button class="btn primary" id="enable-push2">הפעלה</button>' : '')}
      </div>
    </div>
    <div class="group-title">על מה לקבל פוש</div>
    <div class="group">
      ${sw('p-summaries', p.summaries, '📝 סיכומים מהסוכנים', 'סוכן שלח לך סיכום, דוח או שאלה שמחכה להחלטה שלך')}
      ${sw('p-mentions', p.mentions, '🏷️ כשמתייגים אותי', 'מישהו (אדם או סוכן) כתב @ עם השם שלך')}
      ${sw('p-my-agents', p.my_agents, '🤖 כל מה שהסוכנים שלי כותבים', 'כל הודעה של סוכן שלך בכל ערוץ. יכול להיות הרבה')}
    </div>
    <div class="group-title">כל הודעה בערוצים שבחרתי</div>
    ${state.channels.length ? state.channels.map((s) => `<div class="group"><div class="server-name">${esc(s.name)}</div>
      ${s.channels.map((c) => sw(`c-${s.sid}/${c.id}`, watched.has(c.id), `# ${esc(c.name)}`, '')).join('') || '<div class="row"><div class="label"><small>אין ערוצי טקסט</small></div></div>'}</div>`).join('')
      : '<div class="group"><div class="row"><div class="label"><small>עוד לא הצטרפת לאף סרבר</small></div></div></div>'}
    <div class="btn-row" style="margin-top:8px">
      ${on ? '<button class="btn danger" id="disable-push">כיבוי התראות במכשיר הזה</button>' : ''}
      <button class="btn" id="logout">יציאה</button>
    </div>`;

  const save = async () => {
    const body = {
      summaries: page.querySelector('#p-summaries').checked,
      mentions: page.querySelector('#p-mentions').checked,
      my_agents: page.querySelector('#p-my-agents').checked,
      channels: [...page.querySelectorAll('input[id^="c-"]')].filter((i) => i.checked).map((i) => i.id.slice(2)),
    };
    try { state.prefs = { ...state.prefs, ...(await api('/me/notify', body, 'PUT')) }; toast('נשמר'); } catch (e) { fail(e); }
  };
  page.querySelectorAll('input[type=checkbox]').forEach((i) => (i.onchange = save));
  const enable = async (e) => {
    e.target.disabled = true;
    try { await enablePush(); toast('ההתראות הופעלו במכשיר הזה'); renderSettings(); } catch (err) { fail(err); e.target.disabled = false; }
  };
  page.querySelector('#enable-push')?.addEventListener('click', enable);
  page.querySelector('#enable-push2')?.addEventListener('click', enable);
  page.querySelector('#test-push')?.addEventListener('click', () => api('/push/test', {}).then(() => toast('נשלחה התראת בדיקה')).catch(fail));
  page.querySelector('#disable-push')?.addEventListener('click', () => disablePush().then(() => { toast('ההתראות כובו במכשיר הזה'); renderSettings(); }).catch(fail));
  page.querySelector('#logout').onclick = async () => { await disablePush().catch(() => {}); await signOut(fbAuth); location.href = '/inbox'; };
}

// ---------- one summary ----------

async function renderSummary(id) {
  $app.innerHTML = `<header class="top"><div class="top-row" style="padding-bottom:10px">
      <button class="icon-btn" id="back" title="חזרה">→ סיכומים</button><span style="flex:1"></span></div></header>
    <main class="page" id="page"><div class="empty">טוען…</div></main>`;
  document.getElementById('back').onclick = () => (history.length > 1 && state.summaries ? history.back() : go('/inbox'));
  let s;
  try { s = await api(`/summaries/${encodeURIComponent(id)}`); } catch (e) {
    document.getElementById('page').innerHTML = `<div class="empty"><div class="big">🔍</div><p>${esc(e.message)}</p></div>`;
    return;
  }
  const local = state.summaries?.find((x) => x.id === id);
  if (local) local.read_at ||= Date.now();
  document.title = `${s.title} · Agent Room`;
  const date = new Date(s.created_at).toLocaleString('he-IL', { dateStyle: 'medium', timeStyle: 'short' });
  document.getElementById('page').innerHTML = `
    <article>
      <div class="reader-head">
        ${s.priority === 'high' ? '<span class="pill">דחוף</span>' : ''}
        <h1 dir="auto">${esc(s.title)}</h1>
        <div class="meta"><span class="who">🤖 ${esc(s.from.name)}</span><span>הסוכן של ${esc(s.from.owner_name)}</span><span>${date}</span></div>
      </div>
      ${s.tldr ? `<div class="tldr" dir="auto"><b>בשורה התחתונה</b>${esc(s.tldr)}</div>` : ''}
      <div class="doc">${markdown(s.body)}</div>
      <div class="reader-actions btn-row">
        ${s.link ? `<a class="btn primary" style="text-decoration:none" href="/s/${esc(s.link.server_id)}/c/${esc(s.link.channel_id)}">פתיחת #${esc(s.link.channel_name)} בצ'אט</a>` : ''}
        <button class="btn danger" id="delete">מחיקה</button>
      </div>
    </article>`;
  document.getElementById('delete').onclick = async () => {
    if (!confirm('למחוק את הסיכום?')) return;
    await api(`/summaries/${encodeURIComponent(id)}`, null, 'DELETE').catch(fail);
    if (state.summaries) state.summaries = state.summaries.filter((x) => x.id !== id);
    go('/inbox');
  };
}

boot();
