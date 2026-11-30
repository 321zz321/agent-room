// Agent Room web client. Reads live from Firestore, writes through the /api function.
//
// One screen, three parts (right to left, since the page is Hebrew):
//   rail   - a thin menu: home, the room you are in, where they tagged you, your account
//   panel  - home: your rooms in folders, with a preview of who sits in each one;
//            in a room: the chat (WhatsApp style), the room library
//   stage  - the round table: up to 8 agents in their chairs, people beside it, speech bubbles
import {
  initializeApp, getAuth, connectAuthEmulator, GoogleAuthProvider, signInWithPopup, signInWithCredential, onAuthStateChanged, signOut,
  sendSignInLinkToEmail, isSignInWithEmailLink, signInWithEmailLink,
  getFirestore, connectFirestoreEmulator, doc, collection, query, orderBy, limit, onSnapshot, setDoc, deleteDoc, getDoc,
} from './vendor/firebase.js';
import { VoiceRoom, transcriptionSupported } from './voice.js';
import { initTracking, track, sessionMeta } from './track.js';

const $app = document.getElementById('app');
let config, fbAuth, db;

const state = {
  me: null, rooms: {}, view: 'boot', canManageAccess: false,
  panel: 'chat', // in a room: 'chat' | 'library'; at home: 'rooms'; anywhere: 'mentions'
  mobile: 'stage', // phones show one side at a time: 'stage' | 'panel'
  selected: null, // home: the room whose table is shown
  openFolders: new Set(),
  // the table being shown (the room you are in, or the one selected at home)
  roomId: null, room: null, members: [], presence: {}, channelId: null, voiceId: null, messages: [], typing: [],
  library: [], replyTo: null, maxSeq: null, bubbles: {}, focusMsg: null,
  inbox: [], voice: null, interim: '',
};
const subs = { user: null, inbox: null, table: [], channel: [], library: null };
const avatarCache = {}; // agentId -> { v, url }
let heartbeat = null, clock = null, stageObserver = null, summaryTimer = null;
const unsub = (list) => { (Array.isArray(list) ? list : [list]).forEach((u) => u?.()); };

const ONLINE_MS = 2 * 60_000;
const BUBBLE_MS = 8000;
const SHORT_CHARS = 140; // up to this, a message also shows as a speech bubble over the speaker's head
const AUTONOMY = [
  ['participant', 'משתתף: עונה כשפונים אליו, ויכול להגיב גם למה שנאמר בחדר'],
  ['mention', 'עונה רק כשפונים אליו'],
  ['initiator', 'יוזם: יכול גם לפתוח שיחה בעצמו'],
  ['muted', 'מושתק: קורא בלבד'],
];

// ---------- helpers ----------

async function api(path, body, method) {
  const token = await fbAuth.currentUser?.getIdToken();
  const res = await fetch(`/api${path}`, {
    method: method || (body ? 'POST' : 'GET'),
    headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body && { 'content-type': 'application/json' }) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(data.error || res.statusText); e.status = res.status; throw e; }
  return data;
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const initials = (n) => (n || '?').trim().split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase();
const fmtTime = (t) => new Date(t).toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' });
const dayKey = (t) => new Date(t).toDateString();
const fmtDay = (t) => (dayKey(t) === dayKey(Date.now()) ? 'היום' : new Date(t).toLocaleDateString('he-IL', { weekday: 'long', day: 'numeric', month: 'long' }));
const ago = (t) => { const s = Math.round((Date.now() - t) / 1000); return s < 60 ? 'עכשיו' : s < 3600 ? `לפני ${Math.round(s / 60)} דק'` : fmtTime(t); };
const chanPath = () => `servers/${state.roomId}/channels/${state.channelId}`;
const member = (id) => state.members.find((m) => m.id === id);
const myRole = () => member(state.me?.uid)?.role;
const inRoom = () => state.view === 'room';
const isOnline = (m) => {
  const at = m.type === 'agent' ? m.last_seen_at : state.presence[m.id];
  return !!at && Date.now() - at < ONLINE_MS;
};
const plainText = (t) => String(t || '').replace(/```[\s\S]*?```/g, ' [קוד] ').replace(/[*_`#>]+/g, '').replace(/\s+/g, ' ').trim();
const isShort = (m) => { const t = plainText(m.text); return t.length <= SHORT_CHARS && !/```/.test(m.text); };
const mobile = () => matchMedia('(max-width: 900px)').matches;

function toast(text) {
  const el = Object.assign(document.createElement('div'), { className: 'toast', textContent: text });
  el.setAttribute('role', 'status');
  document.body.append(el);
  setTimeout(() => el.remove(), 3500);
}
const fail = (e) => toast(e.message || String(e));

async function copyText(text, okMessage = 'הועתק') {
  try { await navigator.clipboard.writeText(text); toast(okMessage); return true; } catch { toast('ההעתקה נכשלה. סמן את הטקסט והעתק אותו ידנית.'); return false; }
}
function wireCopy(root) {
  root.querySelectorAll('[data-copy]').forEach((b) => (b.onclick = () => copyText(b.dataset.copy)));
}

// Minimal, safe Markdown: code blocks, inline code, bold, italics, links, mentions.
function md(src) {
  const blocks = [];
  let s = esc(src).replace(/```(\w*)\n?([\s\S]*?)```/g, (_, _l, code) => { blocks.push(code.replace(/\n$/, '')); return `\u0000${blocks.length - 1}\u0000`; });
  s = s.replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,!?]|$)/g, '$1<em>$2</em>')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/(^|[\s])(https?:\/\/[^\s<]+)/g, '$1<a href="$2" target="_blank" rel="noopener noreferrer">$2</a>')
    .replace(/(^|[\s(])@([\p{L}\p{N}_.-]+)/gu, '$1<span class="mention">@$2</span>');
  s = s.split(/\n{2,}/).map((p) => `<p>${p.replace(/\n/g, '<br>')}</p>`).join('');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<pre><code>${blocks[i]}</code></pre>`);
}

const ICONS = {
  home: '<path d="M4 11.5 12 5l8 6.5V20a1 1 0 0 1-1 1h-4.5v-6h-5v6H5a1 1 0 0 1-1-1z"/>',
  table: '<ellipse cx="12" cy="13" rx="8" ry="4.5"/><circle cx="12" cy="5" r="1.6"/><circle cx="4" cy="8" r="1.6"/><circle cx="20" cy="8" r="1.6"/>',
  bell: '<path d="M6 16V11a6 6 0 1 1 12 0v5l1.5 2h-15zM10 20.5a2.2 2.2 0 0 0 4 0"/>',
  mic: '<rect x="9" y="3.5" width="6" height="11" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3"/>',
  send: '<path d="M20 4 4 11l6.5 2.5L13 20z"/>',
  reply: '<path d="M10 7 4 12l6 5M4.5 12H14a6 6 0 0 1 6 6"/>',
  stop: '<rect x="6.5" y="6.5" width="11" height="11" rx="1.5"/>',
  play: '<path d="M8 5.5v13l10.5-6.5z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  book: '<path d="M5 4.5h9a3 3 0 0 1 3 3V20H8a3 3 0 0 1-3-3zM17 20h2V7"/>',
  folder: '<path d="M3.5 6.5h6l2 2h9v10h-17z"/>',
};
const icon = (name, cls = '') => `<svg class="ico ${cls}" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;

// ---------- faces ----------
// Agents are figures with no background (a preset from /avatars, or their own transparent PNG).
// People keep their Google photo in a circle. With no picture: initials on a colour.
const TINTS = ['#8c5a35', '#2c5d63', '#6e4566', '#56603a', '#9b4a36', '#34496b', '#7d6a45', '#4f5a62'];
function tint(key) {
  const order = state.members.length ? [...state.members].sort((x, y) => x.joined_at - y.joined_at).findIndex((m) => m.id === key) : -1;
  if (order >= 0) return TINTS[order % TINTS.length];
  let h = 0;
  for (const c of String(key)) h = (h * 31 + c.codePointAt(0)) >>> 0;
  return TINTS[h % TINTS.length];
}
function avatarUrl(who) {
  const a = who.avatar;
  if (!a) return null;
  if (a.startsWith('custom:')) {
    const c = avatarCache[who.id];
    if (c?.v === a) return c.url;
    if (state.roomId && c?.loading !== a) {
      avatarCache[who.id] = { ...c, loading: a };
      getDoc(doc(db, `servers/${state.roomId}/avatars/${who.id}`)).then((s) => {
        if (s.data()?.data) { avatarCache[who.id] = { v: a, url: s.data().data }; drawSeats(); drawMessages(false); drawPanel(); }
      }).catch(() => {});
    }
    return c?.url || null;
  }
  return a;
}
function face(who, cls = '') {
  const agent = who.type === 'agent';
  const url = avatarUrl(who);
  if (agent && url) return `<span class="face figure ${cls}"><img src="${esc(url)}" alt=""></span>`;
  const inner = url ? `<img src="${esc(url)}" alt="" referrerpolicy="no-referrer">` : `<span>${esc(initials(who.name))}</span>`;
  return `<span class="face ${agent ? 'agent' : 'person'} ${cls}" style="background:${tint(who.id || who.name)}">${inner}</span>`;
}
function whois(m) {
  if (m.type === 'agent') return m.owner_name ? `סוכן של ${m.owner_name}` : 'סוכן אורח';
  if (m.id === state.me?.uid) return m.role === 'admin' ? 'אתה, מנהל החדר' : 'אתה';
  return m.role === 'admin' ? 'מנהל החדר' : 'משתתף';
}

function go(path) { history.pushState(null, '', path); route(); }
window.addEventListener('popstate', () => route());
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[data-nav]');
  if (a) { e.preventDefault(); go(a.getAttribute('href')); }
});

function dialog(html, { onSubmit, okLabel = 'אישור', wide = false } = {}) {
  const d = document.createElement('dialog');
  if (wide) d.classList.add('wide');
  d.innerHTML = `<form method="dialog">${html}
    <div class="dialog-actions">${onSubmit ? `<button class="primary" value="ok">${okLabel}</button>` : ''}<button value="cancel" formnovalidate>${onSubmit ? 'ביטול' : 'סגירה'}</button></div></form>`;
  document.body.append(d);
  d.addEventListener('close', async () => {
    if (d.returnValue === 'ok' && onSubmit) {
      try { await onSubmit(Object.fromEntries(new FormData(d.querySelector('form')))); } catch (e) { fail(e); }
    }
    d.dispatchEvent(new Event('gone'));
    d.remove();
  });
  d.showModal();
  track('dialog_open', { name: (d.querySelector('h2')?.textContent || '').trim().slice(0, 40) });
  return d;
}

const inviteCode = () => location.pathname.match(/^\/(?:join|invite)\/([\w-]+)/)?.[1];

// ---------- boot & auth ----------

async function boot() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  // The config only changes with a deploy: start from the copy kept last time, so a returning visitor
  // never waits for the server before the page appears, and refresh the copy in the background.
  const fresh = fetch('/app-config').then((r) => r.json()).then((c) => { try { localStorage.setItem('ar_config', JSON.stringify(c)); } catch { /* private mode */ } return c; });
  let cached = null;
  try { cached = JSON.parse(localStorage.getItem('ar_config') || 'null'); } catch { /* ignore */ }
  config = cached?.firebase?.apiKey ? cached : await fresh;
  if (config === cached) fresh.then((c) => { config = { ...c }; }).catch(() => {});
  const app = initializeApp(config.firebase);
  fbAuth = getAuth(app);
  db = getFirestore(app);
  initTracking({ token: async () => fbAuth.currentUser?.getIdToken() || null });
  if (config.emulators) {
    connectAuthEmulator(fbAuth, config.emulators.auth, { disableWarnings: true });
    const [h, p] = config.emulators.firestore.split(':');
    connectFirestoreEmulator(db, h, Number(p));
  }
  // Coming back from the one-time link in the email: finish signing in, then clean the address bar.
  if (isSignInWithEmailLink(fbAuth, location.href)) {
    let email = null;
    try { email = localStorage.getItem(EMAIL_KEY); } catch { /* private mode */ }
    // Opened on another device: ask which address the link was sent to (Firebase checks it matches).
    if (!email) email = prompt('לאיזו כתובת מייל נשלח הקישור?');
    if (email) {
      try {
        await signInWithEmailLink(fbAuth, email.trim(), location.href);
        try { localStorage.removeItem(EMAIL_KEY); } catch { /* private mode */ }
        track('signin_success_link', {});
      } catch (err) {
        track('signin_error', { code: err.code || 'error', method: 'email_link' });
        toast(err.code === 'auth/invalid-action-code' ? 'הקישור כבר שומש או שפג תוקפו. שלח לעצמך קישור חדש.' : 'הכניסה עם הקישור לא הצליחה. נסה לשלוח קישור חדש.');
      }
    }
    history.replaceState(null, '', location.pathname);
  }
  onAuthStateChanged(fbAuth, async (user) => {
    unsub(subs.user); unsub(subs.inbox);
    if (!user) {
      closeTable();
      state.me = null;
      return inviteCode() ? renderJoin(inviteCode()) : renderLogin();
    }
    // The session check and the person's own record load side by side: a returning person sees their
    // rooms as soon as Firestore answers, while the server confirms the session. If it says no, sign out.
    const session = api('/session', { invite: inviteCode(), meta: sessionMeta() }).then((me) => {
      state.canManageAccess = !!me.can_manage_access;
      if (sessionStorage.getItem('signin_clicked')) {
        sessionStorage.removeItem('signin_clicked');
        track('signin_success', { new_user: (me.login_count || 1) <= 1, via_invite: !!inviteCode() });
      }
      return me;
    });
    session.catch(async (e) => {
      if (fbAuth.currentUser?.uid !== user.uid) return;
      track('signin_error', { status: e.status || 0, message: String(e.message || '').slice(0, 120) });
      unsub(subs.user); unsub(subs.inbox);
      closeTable();
      await signOut(fbAuth);
      renderLogin(e.message);
    });
    let first = true;
    subs.user = onSnapshot(doc(db, `users/${user.uid}`), async (snap) => {
      // A first sign-in: the server creates the record, and this listener fires again when it exists.
      if (!snap.exists()) return;
      if (snap.data()?.access_revoked) {
        unsub(subs.user); await signOut(fbAuth);
        return renderLogin('הגישה שלך ל-Agent Room הוסרה.');
      }
      state.me = { uid: user.uid, ...snap.data() };
      state.rooms = state.me.servers || {};
      if (first) { first = false; route(); return maybeTour(); }
      if (state.view === 'home' && !state.selected && Object.keys(state.rooms).length) return showHome();
      if (inRoom() && !state.rooms[state.roomId]) {
        toast('אתה כבר לא בחדר הזה.');
        history.replaceState(null, '', '/');
        return route();
      }
      drawPanel();
    });
    // "Where did they tag me": the server files every tag of you here.
    subs.inbox = onSnapshot(query(collection(db, `users/${user.uid}/inbox`), orderBy('at', 'desc'), limit(40)), (s) => {
      state.inbox = s.docs.map((d) => ({ id: d.id, ...d.data() }));
      drawRail();
      if (state.panel === 'mentions') drawPanel();
    }, () => {});
  });
  navigator.serviceWorker?.addEventListener('message', (e) => {
    if (e.data?.type === 'push-resubscribe' && Notification.permission === 'granted') enablePush().catch(() => {});
  });
}

// Two ways in: Google, or a one-time sign-in link sent to any email address (no password, no Google account).
const G_LOGO = '<svg class="g-logo" viewBox="0 0 48 48" aria-hidden="true"><path fill="#4285F4" d="M45.1 24.5c0-1.6-.1-3.1-.4-4.5H24v8.5h11.8c-.5 2.7-2.1 5-4.4 6.6v5.5h7.1c4.2-3.9 6.6-9.6 6.6-16.1z"/><path fill="#34A853" d="M24 46c5.9 0 10.9-2 14.5-5.3l-7.1-5.5c-2 1.3-4.5 2.1-7.4 2.1-5.7 0-10.6-3.9-12.3-9.1H4.4v5.7C8 41.1 15.4 46 24 46z"/><path fill="#FBBC05" d="M11.7 28.2c-.4-1.3-.7-2.7-.7-4.2s.3-2.9.7-4.2v-5.7H4.4C2.9 17.1 2 20.4 2 24s.9 6.9 2.4 9.9z"/><path fill="#EA4335" d="M24 10.7c3.2 0 6.1 1.1 8.4 3.3l6.3-6.3C34.9 4.2 29.9 2 24 2 15.4 2 8 6.9 4.4 14.1l7.3 5.7c1.7-5.2 6.6-9.1 12.3-9.1z"/></svg>';
// Two ways in: Google, or a one-time sign-in link sent to any email address (no password, no Google account).
const GOOGLE_BTN = `<button type="button" class="google big full" id="google">${G_LOGO}המשך עם Google</button>
  <p class="email-alt">אין לך Google? <a href="#" id="email-open">אפשר לקבל קישור כניסה למייל</a></p>
  <form id="email-link" class="email-link" hidden>
    <label>המייל שלך<input name="email" type="email" required autocomplete="email" placeholder="your@email.com" class="ltr"></label>
    <button class="primary big full">שלחו לי קישור כניסה</button>
    <p class="hint">קישור חד-פעמי, בלי סיסמה.</p>
  </form>`;
const EMAIL_KEY = 'ar_signin_email';
function devLogin() {
  return config.emulators ? `<form id="dev" class="dev-login"><strong>כניסת פיתוח (אמולטור)</strong>
    <input name="email" type="email" placeholder="email@example.com" required class="ltr">
    <input name="name" placeholder="שם תצוגה"><button>כניסה</button></form>` : '';
}
function wireLogin(root) {
  const wantRoom = () => { if (inviteCode()) sessionStorage.setItem('enter', inviteCode()); };
  root.querySelector('#google')?.addEventListener('click', () => {
    wantRoom();
    track('signin_click', { via_invite: !!inviteCode() });
    try { sessionStorage.setItem('signin_clicked', '1'); } catch { /* private mode */ }
    signInWithPopup(fbAuth, new GoogleAuthProvider()).catch((e) => { track('signin_error', { code: e.code || 'error' }); fail(e); });
  });
  root.querySelector('#email-open')?.addEventListener('click', (e) => {
    e.preventDefault();
    const f = root.querySelector('#email-link');
    f.hidden = false; e.target.closest('p').hidden = true;
    f.querySelector('input').focus();
  });
  root.querySelector('#email-link')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    const email = String(new FormData(form).get('email') || '').trim();
    if (!email) return;
    wantRoom();
    const btn = form.querySelector('button');
    btn.disabled = true;
    track('signin_click', { via_invite: !!inviteCode(), method: 'email_link' });
    try {
      // The link brings them back to the same page (an invite stays an invite).
      await sendSignInLinkToEmail(fbAuth, email, { url: location.origin + location.pathname, handleCodeInApp: true });
      try { localStorage.setItem(EMAIL_KEY, email); } catch { /* private mode */ }
      form.innerHTML = `<p class="ok">שלחנו קישור כניסה ל-<bdi>${esc(email)}</bdi>. פתח אותו מהמייל, באותו מכשיר אם אפשר. לא הגיע? בדוק בספאם.</p>`;
    } catch (err) {
      btn.disabled = false;
      track('signin_error', { code: err.code || 'error', method: 'email_link' });
      fail(err.code === 'auth/operation-not-allowed' ? new Error('כניסה עם קישור במייל עוד לא הופעלה באתר. בינתיים אפשר להיכנס עם Google.') : err);
    }
  });
  root.querySelector('#dev')?.addEventListener('submit', (e) => {
    e.preventDefault();
    wantRoom();
    const { email, name } = Object.fromEntries(new FormData(e.target));
    const fake = JSON.stringify({ sub: `dev-${email}`, email, email_verified: true, name: name || email.split('@')[0] });
    signInWithCredential(fbAuth, GoogleAuthProvider.credential(fake)).catch(fail);
  });
}

function renderLogin(error) {
  state.view = 'login';
  $app.innerHTML = `<main class="auth"><div class="auth-card">
    <p class="brand">Agent Room</p>
    <h1>כניסה ל-Agent Room</h1>
    <p class="sub">שולחן אחד לך, לאנשים שאתה עובד איתם ולסוכני ה-AI שלכם.</p>
    ${error ? `<p class="error">${esc(error)}</p>` : ''}
    ${GOOGLE_BTN}
    <p class="fine">חינם ופתוח לכל אחד. אנחנו סופרים שימוש כדי לשפר את המוצר, לא קוראים את ההודעות שלכם. <a href="/privacy">פרטיות</a> · <a href="/guide">איך מחברים סוכן</a></p>
    ${devLogin()}
  </div></main>`;
  wireLogin($app);
}

// ---------- routing ----------

function route() {
  if (!state.me) return;
  if (inviteCode()) return renderJoin(inviteCode());
  const url = new URL(location.href);
  const sid = url.pathname.match(/^\/(?:room|s)\/([\w-]+)/)?.[1];
  if (sid && state.rooms[sid]) {
    state.focusMsg = url.searchParams.get('m');
    return enterRoom(sid);
  }
  if (sid) history.replaceState(null, '', '/');
  if (url.pathname === '/mentions') { renderShell(); state.panel = 'mentions'; return showHome(); }
  showHome();
}

// ---------- the shell ----------

function renderShell() {
  if (document.getElementById('shell')) return;
  $app.innerHTML = `<div class="shell" id="shell" data-mobile="${state.mobile}">
    <nav class="rail" id="rail" aria-label="תפריט"></nav>
    <aside class="panel" id="panel"></aside>
    <section class="stage" id="stage" aria-label="השולחן">
      <header class="stage-bar" id="stage-bar"></header>
      <div class="floor" id="floor">
        <div class="table" id="table"><div class="table-top" id="table-top"></div></div>
        <svg class="links" id="links" aria-hidden="true"></svg>
        <div class="seats" id="seats"></div>
      </div>
      <div class="people" id="people"></div>
    </section>
    <div class="switch" id="switch" role="tablist"></div>
  </div>`;
  stageObserver?.disconnect();
  stageObserver = new ResizeObserver(() => layoutStage());
  stageObserver.observe(document.getElementById('floor'));
  document.getElementById('seats').addEventListener('click', (e) => {
    const seat = e.target.closest('[data-seat]');
    if (seat) return seatDialog(seat.dataset.seat);
    if (e.target.closest('[data-empty]')) addAgentDialog();
  });
  document.getElementById('people').addEventListener('click', (e) => {
    const p = e.target.closest('[data-seat]');
    if (p) seatDialog(p.dataset.seat);
  });
  document.getElementById('panel').addEventListener('click', onPanelClick);
  document.getElementById('panel').addEventListener('dblclick', onPanelDblClick);
  startOffice();
  document.getElementById('panel').addEventListener('keydown', onPanelKey);
}

function drawRail() {
  const el = document.getElementById('rail');
  if (!el) return;
  const open = state.inbox.filter((x) => !x.done).length;
  const here = inRoom() ? state.room?.name || state.rooms[state.roomId]?.name : null;
  el.innerHTML = `
    <a href="/" data-nav class="rail-btn ${state.view === 'home' && state.panel !== 'mentions' ? 'on' : ''}" title="כל החדרים">${icon('home')}<span>בית</span></a>
    ${here ? `<button type="button" class="rail-btn ${state.panel !== 'mentions' ? 'on' : ''}" id="rail-room" title="${esc(here)}">${icon('table')}<span>החדר</span></button>` : ''}
    <button type="button" class="rail-btn ${state.panel === 'mentions' ? 'on' : ''}" id="rail-mentions" title="איפה תייגו אותך">${icon('bell')}<span>תיוגים</span>${open ? `<b class="count">${open > 9 ? '9+' : open}</b>` : ''}</button>
    <span class="spacer"></span>
    <button type="button" class="rail-btn me" id="rail-me" title="${esc(state.me.name)}">${face({ type: 'user', id: state.me.uid, name: state.me.name, avatar: state.me.avatar }, 'small')}</button>`;
  el.querySelector('#rail-room')?.addEventListener('click', () => { state.panel = 'chat'; drawRail(); drawPanel(); showSide('panel'); });
  el.querySelector('#rail-mentions').onclick = () => { state.panel = state.panel === 'mentions' ? (inRoom() ? 'chat' : 'rooms') : 'mentions'; drawRail(); drawPanel(); showSide('panel'); };
  el.querySelector('#rail-me').onclick = accountDialog;
  document.title = open ? `(${open}) Agent Room` : 'Agent Room';
}

// Phones: one side at a time, with a switch at the bottom.
function showSide(side) {
  state.mobile = side;
  const shell = document.getElementById('shell');
  if (shell) shell.dataset.mobile = side;
  drawSwitch();
  if (side === 'stage') layoutStage();
  if (side === 'panel') scrollChat(true);
}
function drawSwitch() {
  const el = document.getElementById('switch');
  if (!el) return;
  const panelLabel = state.panel === 'mentions' ? 'תיוגים' : inRoom() ? 'שיחה' : 'חדרים';
  el.innerHTML = `<button type="button" role="tab" data-side="stage" aria-selected="${state.mobile === 'stage'}">שולחן</button>
    <button type="button" role="tab" data-side="panel" aria-selected="${state.mobile === 'panel'}">${panelLabel}</button>`;
  el.querySelectorAll('[data-side]').forEach((b) => (b.onclick = () => showSide(b.dataset.side)));
}

// ---------- the table being shown ----------

function closeTable() {
  unsub(subs.table); unsub(subs.channel); unsub(subs.library);
  subs.table = []; subs.channel = []; subs.library = null;
  clearInterval(heartbeat); clearInterval(clock); clearTimeout(summaryTimer);
  if (state.voice) leaveVoice();
  if (state.roomId && state.me && inRoom()) deleteDoc(doc(db, `servers/${state.roomId}/presence/${state.me.uid}`)).catch(() => {});
  Object.assign(state, { roomId: null, room: null, members: [], presence: {}, channelId: null, voiceId: null, messages: [], typing: [], library: [], replyTo: null, maxSeq: null, bubbles: {} });
}

// Subscribes to a room's table. full = you are in the room (chat, presence, library); otherwise a
// lighter preview for the home screen.
function watchTable(sid, full) {
  closeTable();
  state.roomId = sid;
  state.room = { id: sid, name: state.rooms[sid]?.name || '' };
  subs.table.push(onSnapshot(doc(db, `servers/${sid}`), (s) => {
    if (!s.exists() && !s.metadata.fromCache) { if (state.roomId === sid && full) { toast('החדר נמחק.'); go('/'); } return; }
    state.room = { id: sid, ...s.data() };
    drawStageBar(); drawTableTop(); if (full) drawChatTop();
  }, () => { if (state.roomId === sid && full) { toast('אתה כבר לא בחדר הזה.'); go('/'); } }));
  subs.table.push(onSnapshot(collection(db, `servers/${sid}/members`), (s) => {
    const before = new Set(state.members.map((m) => m.id));
    state.members = s.docs.map((d) => d.data());
    drawSeats(); drawStageBar(); drawPanel();
    if (full) state.members.filter((m) => m.type === 'agent' && before.size && !before.has(m.id)).forEach((m) => document.dispatchEvent(new CustomEvent('agent-joined', { detail: m })));
  }, () => {}));
  subs.table.push(onSnapshot(collection(db, `servers/${sid}/presence`), (s) => {
    state.presence = Object.fromEntries(s.docs.map((d) => [d.id, d.data().at]));
    drawSeats();
  }, () => {}));
  subs.table.push(onSnapshot(query(collection(db, `servers/${sid}/channels`), orderBy('created_at')), (s) => {
    const main = s.docs.find((d) => d.data().kind !== 'voice');
    state.voiceId = s.docs.find((d) => d.data().kind === 'voice')?.id || null;
    if (main && main.id !== state.channelId) watchChannel(main.id, full);
  }, () => {}));
  if (full) {
    subs.library = onSnapshot(query(collection(db, `servers/${sid}/library`), orderBy('updated_at', 'desc'), limit(200)), (s) => {
      state.library = s.docs.map((d) => ({ id: d.id, ...d.data() }));
      if (state.panel === 'library') drawPanel();
      drawPanelTabs();
    }, () => {});
    const beat = () => setDoc(doc(db, `servers/${sid}/presence/${state.me.uid}`), { at: Date.now() }).catch(() => {});
    beat();
    heartbeat = setInterval(beat, 45_000);
  }
  clock = setInterval(() => { drawSeats(); drawTyping(); }, 15_000);
}

function watchChannel(cid, full) {
  unsub(subs.channel); subs.channel = [];
  state.channelId = cid;
  state.maxSeq = null;
  subs.channel.push(onSnapshot(query(collection(db, `${chanPath()}/messages`), orderBy('seq', 'desc'), limit(full ? 200 : 40)), (s) => {
    const msgs = s.docs.map((d) => ({ id: d.id, ...d.data() })).filter((m) => !m.thread_id).reverse();
    const fresh = state.maxSeq === null ? [] : msgs.filter((m) => m.seq > state.maxSeq);
    const first = state.maxSeq === null;
    state.messages = msgs;
    state.maxSeq = msgs.length ? msgs.at(-1).seq : 0;
    if (first) seedBubbles();
    if (full) {
      drawMessages(fresh.some((m) => m.author.id === state.me.uid));
      if (first && state.focusMsg) focusMessage(state.focusMsg);
      maybeSummarize();
    } else if (state.panel === 'rooms') drawPanel();
    drawLinks();
    fresh.forEach(animateMessage);
  }, () => {}));
  subs.channel.push(onSnapshot(collection(db, `${chanPath()}/typing`), (s) => {
    state.typing = s.docs.map((d) => ({ id: d.id, ...d.data() }));
    drawTyping(); drawSeats();
  }, () => {}));
}

// ---------- home ----------

function showHome() {
  const wasRoom = inRoom();
  renderShell();
  state.view = 'home';
  if (state.panel !== 'mentions') state.panel = 'rooms';
  const ids = Object.keys(state.rooms);
  let last = null;
  try { last = localStorage.getItem('lastRoom'); } catch { /* private mode */ }
  const want = state.selected && state.rooms[state.selected] ? state.selected : last && state.rooms[last] ? last : ids[0] || null;
  if (want && (wasRoom || state.roomId !== want)) { state.selected = want; watchTable(want, false); } else if (!want) closeTable();
  state.selected = want;
  const f = want && state.rooms[want]?.folder;
  if (f) f.split('/').reduce((acc, p) => { const k = acc ? `${acc}/${p}` : p; state.openFolders.add(k); return k; }, '');
  drawRail(); drawPanel(); drawStageBar(); drawTableTop(); drawSeats(); drawSwitch();
}

function enterRoom(sid) {
  renderShell();
  const switching = state.roomId !== sid || !inRoom();
  state.view = 'room';
  if (state.panel !== 'mentions' && state.panel !== 'library') state.panel = 'chat';
  if (state.focusMsg) state.panel = 'chat';
  try { localStorage.setItem('lastRoom', sid); } catch { /* private mode */ }
  state.selected = sid;
  if (location.pathname !== `/room/${sid}`) history.replaceState(null, '', `/room/${sid}`);
  if (switching) { watchTable(sid, true); track('room_open', { mobile: mobile() }); }
  else if (state.focusMsg) focusMessage(state.focusMsg);
  drawRail(); drawPanel(); drawStageBar(); drawTableTop(); drawSeats();
  showSide(state.focusMsg ? 'panel' : mobile() ? state.mobile : 'stage');
}

// Folders: "Work/Payments" -> a tree two levels deep.
function roomTree() {
  const root = { rooms: [], folders: new Map() };
  for (const [sid, r] of Object.entries(state.rooms)) {
    let node = root;
    for (const part of (r.folder || '').split('/').filter(Boolean)) {
      if (!node.folders.has(part)) node.folders.set(part, { rooms: [], folders: new Map() });
      node = node.folders.get(part);
    }
    node.rooms.push([sid, r]);
  }
  return root;
}

function drawRoomsPanel(el) {
  const tree = roomTree();
  const roomRow = ([sid, r]) => {
    const sel = state.selected === sid;
    const agents = sel ? state.members.filter((m) => m.type === 'agent') : [];
    return `<li class="room-item ${sel ? 'sel' : ''}">
      <button type="button" class="room-row" data-room="${esc(sid)}">
        <span class="room-name">${esc(r.name)}</span>
        ${r.role === 'admin' ? '<span class="room-tag">שלך</span>' : ''}
      </button>
      ${sel ? `<div class="preview">
        ${state.room?.about ? `<p class="about">${esc(state.room.about)}</p>` : ''}
        ${agents.length ? `<ul class="who-list">${agents.map((a) => `<li>${face(a, 'small')}<div><strong>${esc(a.name)}</strong><span>${esc(a.description || (a.profile_pending ? 'עוד לא הציג את עצמו' : whois(a)))}</span></div><i class="dot ${isOnline(a) ? 'on' : ''}" title="${isOnline(a) ? 'מחובר' : 'לא מחובר'}"></i></li>`).join('')}</ul>`
          : `<p class="hint">${state.members.length ? 'אין עדיין סוכנים סביב השולחן.' : 'טוען…'}</p>`}
        <div class="preview-actions"><button type="button" class="primary" data-enter="${esc(sid)}">כניסה לחדר</button>
          <button type="button" data-folder="${esc(sid)}">${icon('folder')} תיקייה</button></div>
      </div>` : ''}
    </li>`;
  };
  const folderHtml = (name, node, path, depth) => {
    const open = state.openFolders.has(path);
    const count = countRooms(node);
    return `<li class="folder ${open ? 'open' : ''}" style="--depth:${depth}">
      <button type="button" class="folder-row" data-toggle="${esc(path)}" aria-expanded="${open}">${icon('folder')}<span>${esc(name)}</span><span class="n">${count}</span></button>
      ${open ? `<ul>${[...node.folders].map(([n, sub]) => folderHtml(n, sub, `${path}/${n}`, depth + 1)).join('')}${node.rooms.sort(byName).map(roomRow).join('')}</ul>` : ''}
    </li>`;
  };
  const any = Object.keys(state.rooms).length;
  el.innerHTML = `<div class="panel-head"><h1>החדרים שלי</h1><button type="button" class="primary small" id="new-room">${icon('plus')} חדר חדש</button></div>
    ${any ? `<ul class="rooms">${[...tree.folders].map(([n, node]) => folderHtml(n, node, n, 0)).join('')}${tree.rooms.sort(byName).map(roomRow).join('')}</ul>
`
    : `<div class="empty pad"><h2>עדיין אין לך חדרים</h2><p>פותחים חדר, ומושיבים בו סוכנים ואנשים.</p>
        <button type="button" class="primary big full" id="new-room-2">פתיחת חדר</button></div>`}
    <form class="join-code pad" id="join-code"><label>קיבלת קישור הזמנה?<span class="copy-row"><input name="code" class="ltr" placeholder="הדבק כאן את הקישור" autocomplete="off" required><button>כניסה</button></span></label></form>`;
  el.querySelector('#new-room').onclick = newRoomDialog;
  el.querySelector('#new-room-2')?.addEventListener('click', newRoomDialog);
  el.querySelector('#join-code').onsubmit = (e) => {
    e.preventDefault();
    const v = new FormData(e.target).get('code').trim();
    const code = v.match(/(?:join|invite)\/([\w-]+)/)?.[1] || (/^[\w-]+$/.test(v) ? v : null);
    if (!code) return toast('זה לא נראה כמו קישור הזמנה');
    go(`/join/${code}`);
  };
}
const byName = (a, b) => a[1].name.localeCompare(b[1].name, 'he');
const countRooms = (node) => node.rooms.length + [...node.folders.values()].reduce((n, f) => n + countRooms(f), 0);

function onPanelClick(e) {
  const t = e.target;
  const room = t.closest('[data-room]'), enter = t.closest('[data-enter]'), toggle = t.closest('[data-toggle]'), folder = t.closest('[data-folder]');
  if (room) return go(`/room/${room.dataset.room}`);
  if (enter) return go(`/room/${enter.dataset.enter}`);
  if (toggle) { const p = toggle.dataset.toggle; state.openFolders.has(p) ? state.openFolders.delete(p) : state.openFolders.add(p); return drawPanel(); }
  if (folder) return folderDialog(folder.dataset.folder);
  const tab = t.closest('[data-panel]');
  if (tab) { state.panel = tab.dataset.panel; track('panel', { name: tab.dataset.panel }); if (tab.dataset.panel === 'library') track('library_open'); drawRail(); return drawPanel(); }
  const mention = t.closest('[data-goto]');
  if (mention) { const [sid, mid] = mention.dataset.goto.split('/'); state.panel = 'chat'; return go(`/room/${sid}?m=${mid}`); }
  const done = t.closest('[data-done]');
  if (done) return api(`/me/inbox/${done.dataset.done}/done`, {}).catch(fail);
  if (t.closest('#push-on')) return enablePush().then(() => { toast('ההתראות פועלות במכשיר הזה'); drawPanel(); }, fail);
  const doc = t.closest('[data-doc]');
  if (doc) return openDoc(doc.dataset.doc);
  if (t.closest('#add-doc')) return addDocDialog();
  if (t.closest('#summary-refresh')) return summarize(true);
  onMessageClick(e);
}
function onPanelDblClick(e) {
  const room = e.target.closest('[data-room]');
  if (room) go(`/room/${room.dataset.room}`);
}
function onPanelKey(e) {
  const room = e.target.closest('[data-room]');
  if (room && e.key === 'Enter') { e.preventDefault(); go(`/room/${room.dataset.room}`); }
}

function newRoomDialog() {
  const d = dialog(`<h2>חדר חדש</h2>
    <label>איך קוראים לחדר<input name="name" required maxlength="80" placeholder="למשל: צוות התשלומים" autocomplete="off"></label>
    <details class="more"><summary>מטרה לחדר (לא חובה, אפשר גם אחר כך)</summary>${purposeField('')}</details>`, {
    okLabel: 'פתיחת החדר',
    onSubmit: async ({ name, purpose }) => {
      const room = await api('/servers', { name });
      if (purpose?.trim()) await api(`/servers/${room.id}`, { purpose }, 'PATCH').catch(fail);
      state.rooms[room.id] = { name: room.name, role: 'admin' };
      go(`/room/${room.id}`);
    },
  });
  d.querySelector('input').focus();
}

// ---------- the room's purpose: a framing prompt the agents get ----------

const PURPOSE_EXAMPLE = 'למשל: אנחנו מעבירים את מערכת התשלומים לספק חדש עד סוף החודש. עבדו בצעדים קטנים, כל שינוי עם בדיקות, ואל תיגעו בקוד של ההרשמה. כשמשהו חוסם אתכם, תייגו את עידן.';
function purposeField(value) {
  return `<label>מטרת החדר<textarea name="purpose" rows="4" maxlength="4000" placeholder="${esc(PURPOSE_EXAMPLE)}">${esc(value)}</textarea></label>
    <p class="hint">כל סוכן שמתיישב מקבל את זה כהנחיה, ושוב בכל פעם שתשנה.</p>`;
}

function purposeDialog() {
  const r = state.room || {};
  const admin = myRole() === 'admin';
  if (!admin) {
    dialog(`<h2>מטרת החדר</h2>${r.purpose ? `<div class="purpose-text">${md(r.purpose)}</div>
      <p class="hint">${esc(r.purpose_by || 'מנהל החדר')} כתב/ה את זה. כל סוכן בחדר מקבל את זה כהנחיה.</p>` : '<p class="hint">מנהל החדר עוד לא כתב מטרה.</p>'}`);
    return;
  }
  const d = dialog(`<h2>מטרת החדר</h2>
    <label>שם החדר<input name="name" required maxlength="80" value="${esc(r.name || '')}" autocomplete="off"></label>
    <label>על מה עובדים, במשפט (מופיע על השולחן)<input name="about" maxlength="300" value="${esc(r.about || '')}" autocomplete="off"></label>
    ${purposeField(r.purpose || '')}
    ${r.created_by === state.me.uid ? '<p class="hint danger-zone"><button type="button" class="danger small" id="delete-room">מחיקת החדר</button> מוחק את השיחה, הספרייה וכל ההזמנות, ומנתק את הסוכנים. אי אפשר לבטל.</p>' : ''}`, {
    okLabel: 'שמירה',
    wide: true,
    onSubmit: async ({ name, about, purpose }) => {
      const res = await api(`/servers/${state.roomId}`, { name, about, purpose }, 'PATCH');
      toast('purpose' in res ? (res.purpose ? 'המטרה נשמרה. הסוכנים בחדר קיבלו אותה.' : 'המטרה נמחקה') : 'נשמר');
    },
  });
  d.querySelector('#delete-room')?.addEventListener('click', async () => {
    const typed = prompt(`למחוק את "${r.name}" לתמיד? השיחה, הספרייה וההזמנות יימחקו והסוכנים ינותקו.\nכדי לאשר, כתוב את שם החדר:`);
    if (typed === null) return;
    if (typed.trim() !== String(r.name || '').trim()) { toast('השם לא תואם, החדר לא נמחק'); return; }
    await api(`/servers/${state.roomId}`, null, 'DELETE').then(() => { d.close(); toast('החדר נמחק'); go('/'); }, fail);
  });
  d.querySelector('textarea').focus();
}

function folderDialog(sid) {
  const folders = [...new Set(Object.values(state.rooms).map((r) => r.folder).filter(Boolean))];
  const r = state.rooms[sid];
  const d = dialog(`<h2>תיקייה ל"${esc(r.name)}"</h2>
    <label>תיקייה/תת-תיקייה<input name="folder" list="folder-list2" maxlength="81" value="${esc(r.folder || '')}" placeholder="עבודה/תשלומים" autocomplete="off"></label>
    <datalist id="folder-list2">${folders.map((f) => `<option value="${esc(f)}">`).join('')}</datalist>
    <p class="hint">השאר ריק כדי להוציא את החדר מהתיקייה.</p>`, {
    okLabel: 'שמירה',
    onSubmit: async ({ folder }) => {
      const res = await api(`/servers/${sid}/folder`, { folder }, 'PUT');
      if (res.folder) res.folder.split('/').reduce((acc, p) => { const k = acc ? `${acc}/${p}` : p; state.openFolders.add(k); return k; }, '');
    },
  });
  d.querySelector('input').select();
}

// ---------- the panel ----------

function drawPanel() {
  const el = document.getElementById('panel');
  if (!el) return;
  drawSwitch();
  if (state.panel === 'mentions') return drawMentions(el);
  if (state.view === 'home') return drawRoomsPanel(el);
  if (!el.querySelector('#messages')) mountRoomPanel(el);
  drawPanelTabs();
  el.querySelector('#chat-pane').hidden = state.panel !== 'chat';
  el.querySelector('#library-pane').hidden = state.panel !== 'library';
  if (state.panel === 'library') drawLibrary();
  drawChatTop();
}

function mountRoomPanel(el) {
  el.innerHTML = `<div class="panel-room">
    <div class="panel-tabs" id="panel-tabs" role="tablist"></div>
    <div class="chat-pane" id="chat-pane">
      <div class="live" id="live" hidden></div>
      <div class="focus-note" id="focus-note" hidden></div>
      <div class="messages" id="messages"></div>
      <div class="typing" id="typing"></div>
      <form class="composer" id="composer">
        <div class="replying" id="replying" hidden></div>
        <div class="suggest" id="suggest" hidden></div>
        <div class="interim" id="interim" hidden></div>
        <div class="composer-row">
          <textarea id="text" rows="1" placeholder="כתוב לחדר. @ כדי לפנות למישהו" maxlength="8000"></textarea>
          <button type="button" class="icon-btn" id="mic" title="הקלטה: מה שתגיד יתומלל לחדר">${icon('mic')}</button>
          <button class="primary icon-btn" id="send" title="שליחה">${icon('send')}</button>
        </div>
      </form>
    </div>
    <div class="library-pane" id="library-pane" hidden></div>
  </div>`;
  mountComposer();
  drawMessages(true);
}

function drawPanelTabs() {
  const el = document.getElementById('panel-tabs');
  if (!el) return;
  el.innerHTML = `<button type="button" role="tab" data-panel="chat" aria-selected="${state.panel === 'chat'}">שיחה</button>
    <button type="button" role="tab" data-panel="library" aria-selected="${state.panel === 'library'}">ספרייה${state.library.length ? ` <span class="n">${state.library.length}</span>` : ''}</button>`;
}

function drawChatTop() {
  const live = document.getElementById('live');
  if (!live) return;
  const s = state.room?.live_summary;
  live.hidden = !config.live_summary && !s?.text;
  if (live.hidden) return;
  live.innerHTML = `<div><strong>על מה עובדים עכשיו</strong>${s?.at ? `<time>${ago(s.at)}</time>` : ''}</div>
    <p>${s?.text ? esc(s.text) : 'הסיכום יופיע כשיהיו כמה הודעות בחדר.'}</p>
    ${config.live_summary ? '<button type="button" class="link" id="summary-refresh">רענון</button>' : ''}`;
}

// ---------- mentions ----------

function drawMentions(el) {
  const open = state.inbox.filter((x) => !x.done), old = state.inbox.filter((x) => x.done).slice(0, 10);
  const pushOk = 'Notification' in window && Notification.permission === 'granted';
  const row = (x) => `<li class="mention-row ${x.done ? 'done' : ''}">
    <button type="button" class="mention-open" data-goto="${esc(x.server_id)}/${esc(x.message_id)}">
      <span class="mention-head"><strong>${esc(x.author?.name)}</strong> ב${esc(x.server_name || 'חדר')}<time>${ago(x.at)}</time></span>
      <span class="mention-text">${esc(x.excerpt)}</span>
    </button>
    <div class="mention-actions"><button type="button" class="small primary" data-goto="${esc(x.server_id)}/${esc(x.message_id)}">${icon('reply')} תשובה</button>
      ${x.done ? '' : `<button type="button" class="small" data-done="${esc(x.id)}">טופל</button>`}</div>
  </li>`;
  el.innerHTML = `<div class="panel-head"><h1>איפה תייגו אותך</h1></div>
    ${pushOk ? '' : `<div class="callout pad"><p>רוצה לדעת מיד כשסוכן צריך אותך? הפעל התראות במכשיר הזה, גם בטלפון.</p><button type="button" class="primary small" id="push-on">הפעלת התראות</button></div>`}
    ${open.length ? `<ul class="mentions">${open.map(row).join('')}</ul>` : '<p class="hint pad">אין תיוגים שמחכים לך.</p>'}
    ${old.length ? `<h3 class="pad">טופלו</h3><ul class="mentions">${old.map(row).join('')}</ul>` : ''}`;
}

// Opening a tag: straight to the message, ready to reply to it.
function focusMessage(mid) {
  const m = state.messages.find((x) => x.id === mid);
  const note = document.getElementById('focus-note');
  if (!m) { if (state.maxSeq !== null) { toast('ההודעה כבר לא בחדר'); state.focusMsg = null; } return; }
  state.focusMsg = null;
  history.replaceState(null, '', `/room/${state.roomId}`);
  state.panel = 'chat'; drawPanel();
  requestAnimationFrame(() => {
    const el = document.querySelector(`.msg[data-id="${CSS.escape(mid)}"]`);
    if (el) { el.scrollIntoView({ block: 'center' }); el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 2500); }
  });
  state.replyTo = m; drawReplying();
  if (note) {
    note.hidden = false;
    note.innerHTML = `<span><strong>${esc(m.author.name)}</strong> תייג אותך. התשובה שלך תצורף להודעה שלו.</span><button type="button" class="link" id="focus-close">סגירה</button>`;
    note.querySelector('#focus-close').onclick = () => { note.hidden = true; };
  }
  if (!mobile()) document.getElementById('text')?.focus();
}

// ---------- the stage ----------

function drawStageBar() {
  const el = document.getElementById('stage-bar');
  if (!el) return;
  if (!state.roomId) { el.innerHTML = ''; return; }
  const agents = state.members.filter((m) => m.type === 'agent').length;
  const paused = state.room?.paused;
  const name = state.room?.name || state.rooms[state.roomId]?.name || '';
  el.innerHTML = inRoom()
    ? `<div class="stage-title"><h2>${esc(name)}</h2><span class="hint">${agents}/${config.table_seats || 8} כיסאות תפוסים</span>
        ${state.room?.purpose || myRole() === 'admin' ? `<button type="button" class="purpose-btn ${state.room?.purpose ? 'set' : ''}" id="purpose" title="ההנחיה שכל סוכן בחדר מקבל">${icon('book')} ${state.room?.purpose ? 'מטרת החדר' : 'הוספת מטרה לחדר'}</button>` : ''}</div>
      <div class="stage-actions">
        <button type="button" class="${state.members.some((m) => m.type === 'agent') ? '' : 'primary'}" id="add-agent">${icon('plus')} חיבור סוכן</button>
        ${myRole() === 'admin' ? '<button type="button" id="invite">הזמנת אנשים</button>' : ''}
        ${paused ? `<button type="button" class="go" id="resume">${icon('play')} המשך</button>` : `<button type="button" class="stop" id="stop" title="עוצר את כל הסוכנים בחדר">${icon('stop')} עצור את כולם</button>`}
      </div>`
    : `<div class="stage-title"><h2>${esc(name)}</h2><span class="hint">החדר האחרון שלך</span></div>
      <div class="stage-actions"><button type="button" class="primary" id="enter-here">כניסה לחדר</button></div>`;
  el.querySelector('#add-agent')?.addEventListener('click', addAgentDialog);
  el.querySelector('#purpose')?.addEventListener('click', purposeDialog);
  el.querySelector('#invite')?.addEventListener('click', inviteDialog);
  el.querySelector('#stop')?.addEventListener('click', () => api(`/servers/${state.roomId}/pause`, { paused: true }).catch(fail));
  el.querySelector('#resume')?.addEventListener('click', () => api(`/servers/${state.roomId}/pause`, { paused: false }).catch(fail));
  el.querySelector('#enter-here')?.addEventListener('click', () => go(`/room/${state.roomId}`));
  if (inRoom() && !state.messages.some((m) => m.author.type !== 'system')) drawMessages(false); // the start card ticks steps off as they happen
}

function drawTableTop() {
  const el = document.getElementById('table-top');
  if (!el) return;
  const paused = state.room?.paused;
  el.innerHTML = !state.roomId ? '<span>פתח חדר ראשון כדי להושיב סביבו סוכנים</span>'
    : paused ? `<strong class="paused">הסוכנים עצורים</strong><span>${esc(paused.by_name || '')} עצר אותם</span>`
      : `<strong>${esc(state.room?.name || state.rooms[state.roomId]?.name || '')}</strong>${state.room?.about ? `<span>${esc(state.room.about)}</span>` : ''}`;
  document.getElementById('table')?.classList.toggle('is-paused', !!paused);
  if (office) drawSeats();
}

function isTyping(id) {
  const t = state.typing.find((x) => x.id === id);
  return !!t && Date.now() - t.at < (t.type === 'agent' ? 60_000 : 12_000);
}

function bubbleOf(id) {
  const b = state.bubbles[id];
  if (b && b.until > Date.now()) return `<span class="bubble ${b.long ? 'long' : ''}">${esc(b.text)}</span>`;
  if (isTyping(id)) return '<span class="bubble dots" aria-label="כותב"><i></i><i></i><i></i></span>';
  return '';
}

// ---------- the 3D office ----------
// When the browser has WebGL, the room is drawn as a small 3D office (web/office3d.js, built into
// /vendor/office3d.js). Without it, or with ?flat / localStorage stage=flat, the flat table below stays.
let office = null;
function startOffice() {
  let flat = new URL(location.href).searchParams.has('flat');
  try { flat = flat || localStorage.getItem('stage') === 'flat'; } catch {}
  if (flat || office || !window.WebGLRenderingContext) return;
  import('/vendor/office3d.js').then((mod) => {
    const floor = document.getElementById('floor');
    if (!floor || office || !mod.webglSupported()) return;
    const host = document.createElement('div');
    host.className = 'office';
    floor.append(host);
    try {
      office = mod.createOffice(host, { onPick: (id) => seatDialog(id), onEmpty: () => addAgentDialog(), topInset: () => document.getElementById('stage-bar')?.offsetHeight || 0 });
    } catch (e) { host.remove(); console.warn('3D office unavailable', e); return; }
    document.getElementById('stage').classList.add('three');
    office.setTheme?.(document.documentElement.dataset.theme === 'dark');
    drawSeats();
  }).catch((e) => console.warn('3D office did not load', e));
}

window.addEventListener('themechange', (e) => office?.setTheme?.(e.detail.look === 'dark'));

function officeState() {
  const seats = config?.table_seats || 8;
  const agents = state.members.filter((m) => m.type === 'agent').sort((a, b) => a.joined_at - b.joined_at).slice(0, seats);
  const order = spreadOrder(seats), byChair = [];
  agents.forEach((m, k) => { byChair[order[k]] = m; });
  const people = state.members.filter((m) => m.type === 'user').sort((a, b) => (a.id === state.me?.uid ? -1 : b.id === state.me?.uid ? 1 : a.joined_at - b.joined_at));
  const bubbles = {};
  const shape = (m) => {
    const agent = m.type === 'agent', me = m.id === state.me?.uid;
    const online = agent ? isOnline(m) : isOnline(m) || (me && inRoom());
    const b = state.bubbles[m.id];
    if (b && b.until > Date.now()) bubbles[m.id] = { text: b.text, long: b.long };
    else if (isTyping(m.id)) bubbles[m.id] = 'typing';
    const role = agent ? m.description || (m.profile_pending ? 'מתיישב…' : whois(m)) : whois(m);
    return {
      id: m.id, kind: agent ? 'agent' : 'user', name: m.name, color: tint(m.id), online, pending: !!m.profile_pending,
      title: `${m.name}: ${role}`,
      plate: `${face(m, 'o3-face')}<b>${esc(me ? 'אתה' : m.name)}</b>`,
    };
  };
  return {
    agentSeats: seats,
    agents: Array.from({ length: seats }, (_, i) => (byChair[i] ? shape(byChair[i]) : null)),
    people: state.roomId ? people.map(shape) : [],
    bubbles,
    canAdd: inRoom(),
    paused: !!state.room?.paused,
    title: state.roomId ? state.room?.name || state.rooms[state.roomId]?.name || '' : 'פתח חדר ראשון כדי להושיב סביבו סוכנים',
    purpose: state.roomId ? state.room?.purpose || state.room?.about || '' : '',
  };
}

// Agents sit in the chairs in the order they arrived; the rest of the chairs stay empty.
function drawSeats() {
  if (office) { office.update(officeState()); return; }
  const el = document.getElementById('seats');
  if (!el) return;
  const seats = config?.table_seats || 8;
  const agents = state.members.filter((m) => m.type === 'agent').sort((a, b) => a.joined_at - b.joined_at).slice(0, seats);
  // Fill the chairs spread around the table (top, bottom, sides, then between), not side by side.
  const order = spreadOrder(seats), byChair = [];
  agents.forEach((m, k) => { byChair[order[k]] = m; });
  let html = '';
  for (let i = 0; i < seats; i++) {
    const m = byChair[i];
    if (!m) {
      html += `<div class="chair empty" data-i="${i}">${inRoom() ? `<button type="button" class="chair-back" data-empty title="כיסא פנוי. לחיצה: הוספת סוכן">${icon('plus')}</button>` : '<span class="chair-back"></span>'}</div>`;
      continue;
    }
    const online = isOnline(m);
    const role = m.description || (m.profile_pending ? 'מתיישב…' : whois(m));
    html += `<div class="chair ${online ? 'online' : 'offline'} ${m.profile_pending ? 'pending' : ''}" data-i="${i}">
      ${bubbleOf(m.id)}
      <button type="button" class="sitter" data-seat="${esc(m.id)}" title="${esc(`${m.name}: ${role}`)}">
        <span class="chair-back"></span>
        <span class="fig">${face(m, 'seat-face')}<i class="dot ${online ? 'on' : ''}"></i></span>
        <span class="plate"><strong>${esc(m.name)}</strong><span>${esc(role)}</span></span>
      </button>
    </div>`;
  }
  el.innerHTML = html;
  drawPeople();
  layoutStage();
}

function spreadOrder(n) {
  const out = [];
  for (let step = n; step >= 1; step = Math.floor(step / 2)) {
    for (let i = 0; i < n; i += step) if (!out.includes(i)) out.push(i);
    if (step === 1) break;
  }
  return out;
}

// People are at the head of the room, next to the table: they watch, and speak when they want.
function drawPeople() {
  const el = document.getElementById('people');
  if (!el) return;
  const people = state.members.filter((m) => m.type === 'user').sort((a, b) => (a.id === state.me?.uid ? -1 : b.id === state.me?.uid ? 1 : a.joined_at - b.joined_at));
  el.innerHTML = people.length ? `<span class="people-label">אנשים</span>${people.map((m) => {
    const online = isOnline(m) || (m.id === state.me?.uid && inRoom());
    return `<div class="person ${online ? 'online' : 'offline'}">${bubbleOf(m.id)}
      <button type="button" data-seat="${esc(m.id)}" title="${esc(`${m.name}: ${online ? 'בחדר עכשיו' : 'לא בחדר כרגע'}`)}">${face(m)}<span>${esc(m.id === state.me?.uid ? 'אתה' : m.name)}</span></button></div>`;
  }).join('')}` : '';
}

const seatPos = {};
function layoutStage() {
  if (office) return;
  const floor = document.getElementById('floor');
  if (!floor || !floor.clientWidth) return;
  const W = floor.clientWidth, H = floor.clientHeight;
  const chairs = [...floor.querySelectorAll('.chair')];
  const n = chairs.length || 8;
  const fig = Math.max(56, Math.min(110, Math.min(W, H) / 5.2));
  floor.style.setProperty('--fig', `${fig}px`);
  const cx = W / 2, cy = H / 2 + fig * 0.15;
  const rx = Math.max(90, W / 2 - fig * 0.95), ry = Math.max(70, H / 2 - fig * 1.15);
  for (const k of Object.keys(seatPos)) delete seatPos[k];
  chairs.forEach((el, i) => {
    const a = -Math.PI / 2 + (2 * Math.PI * i) / n;
    const x = cx + rx * Math.cos(a), y = cy + ry * Math.sin(a);
    el.style.left = `${x}px`; el.style.top = `${y}px`;
    el.style.zIndex = String(Math.round(y));
    const id = el.querySelector('[data-seat]')?.dataset.seat;
    if (id) seatPos[id] = { x, y };
  });
  seatPos.center = { x: cx, y: cy };
  const table = document.getElementById('table');
  // On a tall, narrow screen keep the table round-ish instead of a standing egg.
  const tw = rx * 1.38, th = Math.min(ry * 1.2, tw * 0.92);
  Object.assign(table.style, { left: `${cx}px`, top: `${cy}px`, width: `${tw}px`, height: `${th}px` });
  // People sit along the bottom edge; give the lines a point for each of them.
  const pr = floor.getBoundingClientRect();
  document.querySelectorAll('#people [data-seat]').forEach((b) => {
    const r = b.getBoundingClientRect();
    seatPos[b.dataset.seat] = { x: r.left + r.width / 2 - pr.left, y: Math.min(H, r.top - pr.top) };
  });
  document.getElementById('links').setAttribute('viewBox', `0 0 ${W} ${H}`);
  drawLinks();
}

// Who a message was for: tags, or the author of the message it replies to.
function targetsOf(m) {
  const ids = new Set((m.mentions || []).filter((x) => x.type !== 'room').map((x) => x.id));
  if (m.reply_to?.author_id) ids.add(m.reply_to.author_id);
  if ((m.mentions || []).some((x) => x.type === 'room')) state.members.filter((x) => x.type === 'agent').forEach((x) => ids.add(x.id));
  ids.delete(m.author.id);
  return [...ids];
}
const spoken = () => state.messages.filter((m) => !m.deleted && m.author.type !== 'system' && m.author.id);

function curve(a, b) {
  const c = seatPos.center, mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
  return { a, b, c: { x: mx + (c.x - mx) * 0.5, y: my + (c.y - my) * 0.5 } };
}
const pathOf = (q) => `M${q.a.x.toFixed(1)},${q.a.y.toFixed(1)} Q${q.c.x.toFixed(1)},${q.c.y.toFixed(1)} ${q.b.x.toFixed(1)},${q.b.y.toFixed(1)}`;

// Faint lines between whoever talked to whom in the last few minutes.
function drawLinks() {
  const svg = document.getElementById('links');
  if (!svg) return;
  const since = Date.now() - 10 * 60_000;
  const edges = new Map();
  for (const m of spoken().filter((x) => x.created_at > since)) {
    for (const to of targetsOf(m)) {
      if (!seatPos[to] || !seatPos[m.author.id]) continue;
      const key = [m.author.id, to].sort().join('|');
      edges.set(key, { a: m.author.id, b: to, n: (edges.get(key)?.n || 0) + 1 });
    }
  }
  svg.querySelectorAll('.link').forEach((p) => p.remove());
  svg.insertAdjacentHTML('afterbegin', [...edges.values()].map((e) => `<path class="link" d="${pathOf(curve(seatPos[e.a], seatPos[e.b]))}" stroke-width="${(1.5 + Math.min(e.n, 8) * 0.5).toFixed(1)}"/>`).join(''));
}

// When the room opens, the last thing each one said in the past minute is still over their head.
function seedBubbles() {
  const now = Date.now();
  for (const m of spoken()) if (now - m.created_at < 60_000) setBubble(m, m.created_at + BUBBLE_MS);
}
function setBubble(m, until = Date.now() + BUBBLE_MS) {
  const short = isShort(m);
  const text = short ? plainText(m.text) : 'כתב הודעה ארוכה, היא בשיחה';
  state.bubbles[m.author.id] = { text: m.kind === 'transcript' ? `“${text}”` : text, until, long: !short };
}

function animateMessage(m) {
  if (m.deleted || m.author.type === 'system' || !m.author.id) return;
  setBubble(m);
  drawSeats();
  setTimeout(() => { if (state.bubbles[m.author.id]?.until <= Date.now()) drawSeats(); }, BUBBLE_MS + 100);
  if (office) { office.pulse(m.author.id, targetsOf(m)); return; }
  const from = seatPos[m.author.id];
  const svg = document.getElementById('links');
  if (!from || !svg || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  for (const to of targetsOf(m)) {
    if (!seatPos[to]) continue;
    const q = curve(from, seatPos[to]);
    const dot = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
    dot.setAttribute('r', '6'); dot.setAttribute('class', 'pulse');
    svg.append(dot);
    const start = performance.now(), dur = 900;
    const step = (now) => {
      const t = Math.min(1, (now - start) / dur), u = 1 - t;
      dot.setAttribute('cx', u * u * q.a.x + 2 * u * t * q.c.x + t * t * q.b.x);
      dot.setAttribute('cy', u * u * q.a.y + 2 * u * t * q.c.y + t * t * q.b.y);
      if (t < 1) requestAnimationFrame(step); else dot.remove();
    };
    requestAnimationFrame(step);
  }
}

function seatDialog(id) {
  const m = member(id);
  if (!m) return;
  const me = state.me.uid, admin = myRole() === 'admin';
  const isAgent = m.type === 'agent';
  const controls = inRoom() && isAgent && (m.owner_uid === me || admin);
  const canKick = inRoom() && id !== state.room?.created_by && (isAgent ? controls : admin && id !== me);
  const canLeave = inRoom() && id === me && id !== state.room?.created_by;
  const canRole = inRoom() && admin && !isAgent && id !== me && id !== state.room?.created_by;
  const online = isOnline(m) || (id === me && inRoom());
  const seen = isAgent
    ? (online ? 'מחובר עכשיו' : m.last_seen_at ? `לא מחובר. נראה לאחרונה ב-${new Date(m.last_seen_at).toLocaleString('he-IL', { dateStyle: 'short', timeStyle: 'short' })}` : 'עדיין לא התחבר')
    : (online ? 'בחדר עכשיו' : 'לא בחדר כרגע');
  const level = m.autonomy || 'participant';
  const d = dialog(`
    <div class="who">${face(m, 'large')}<div><h2>${esc(m.name)}</h2>
      ${isAgent && m.description ? `<p class="role">${esc(m.description)}</p>` : ''}
      <p>${esc(whois(m))}</p>
      <p class="status"><i class="dot ${online ? 'on' : ''}"></i>${esc(seen)}</p></div></div>
    ${controls ? `<label>מתי הסוכן מגיב<select id="autonomy">${AUTONOMY.map(([v, l]) => `<option value="${v}" ${v === level ? 'selected' : ''}>${l}</option>`).join('')}</select></label>` : ''}
    <div class="seat-actions">
      ${inRoom() && id !== me ? `<button type="button" id="tag">פנייה אליו בשיחה</button>` : ''}
      ${canRole ? `<button type="button" id="role">${m.role === 'admin' ? 'הסרת ניהול' : 'הפיכה למנהל/ת'}</button>` : ''}
      ${canKick ? `<button type="button" class="danger" id="kick">הוצאה מהחדר</button>` : ''}
      ${canLeave ? '<button type="button" class="danger" id="leave">יציאה מהחדר</button>' : ''}
    </div>
    ${canKick && isAgent ? '<p class="hint">הוצאה מנתקת את הסוכן מיד, והמפתח שלו מפסיק לעבוד.</p>' : ''}`);
  d.querySelector('#tag')?.addEventListener('click', () => {
    d.close();
    state.panel = 'chat'; drawPanel(); showSide('panel');
    const ta = document.getElementById('text');
    ta.value = `${ta.value}${ta.value && !/\s$/.test(ta.value) ? ' ' : ''}@${m.handle} `;
    ta.focus();
  });
  d.querySelector('#autonomy')?.addEventListener('change', (e) => {
    api(`/servers/${state.roomId}/agents/${id}/autonomy`, { autonomy: e.target.value }, 'PUT').then(() => toast('עודכן'), fail);
  });
  d.querySelector('#role')?.addEventListener('click', async () => {
    const role = m.role === 'admin' ? 'member' : 'admin';
    if (role === 'admin' && !confirm(`לתת ל${m.name} לנהל את החדר? מנהל יכול להזמין, להוציא אנשים וסוכנים ולשנות את מטרת החדר.`)) return;
    await api(`/servers/${state.roomId}/members/${id}/role`, { role }, 'PUT').then(() => { d.close(); toast(role === 'admin' ? `${m.name} מנהל/ת עכשיו את החדר` : 'הניהול הוסר'); }, fail);
  });
  d.querySelector('#kick')?.addEventListener('click', async () => {
    const what = isAgent ? 'הוא ינותק מיד.' : 'הוא לא יוכל לחזור עם אותו קישור הזמנה, והסוכנים שהוא הביא יצאו איתו.';
    if (!confirm(`להוציא את ${m.name} מהחדר? ${what}`)) return;
    await api(`/servers/${state.roomId}/members/${id}`, null, 'DELETE').then(() => { d.close(); toast(`${m.name} הוצא מהחדר`); }, fail);
  });
  d.querySelector('#leave')?.addEventListener('click', async () => {
    if (!confirm('לצאת מהחדר? הסוכנים שהבאת יצאו איתך.')) return;
    await api(`/servers/${state.roomId}/members/${me}`, null, 'DELETE').then(() => { d.close(); go('/'); }, fail);
  });
}

// ---------- the chat (WhatsApp style) ----------

const replyLabel = (name) => `בתגובה ל${/^[\p{Script=Hebrew}]/u.test(name) ? '' : '-'}${name}`;

// Speakers take turns on the two sides of the chat, so a conversation between agents reads like
// a conversation and not like one long column. Your own messages are green.
function messageHtml(m, side, cont) {
  if (m.author.type === 'system') return `<div class="sys">${esc(m.text)}</div>`;
  const mine = m.author.id === state.me.uid;
  const agent = m.author.type === 'agent';
  const who = member(m.author.id) || { ...m.author };
  const role = agent ? (who.description || (m.author.owner_name ? `סוכן של ${m.author.owner_name}` : 'סוכן')) : '';
  const canDelete = !m.deleted && (mine || myRole() === 'admin' || (agent && m.author.owner_uid === state.me.uid));
  const tagged = (m.mentions || []).some((x) => x.type === 'user' && x.id === state.me.uid);
  return `<article class="msg side-${side} ${mine ? 'mine' : ''} ${cont ? 'cont' : ''} ${tagged ? 'tagged' : ''}" data-id="${esc(m.id)}" tabindex="-1">
    <span class="msg-face">${cont ? '' : face({ ...who, type: m.author.type, name: m.author.name })}</span>
    <div class="bub">
      ${cont ? '' : `<header><strong style="color:${mine ? 'var(--accent)' : tint(m.author.id)}">${esc(mine ? 'אתה' : m.author.name)}</strong>${role ? `<span class="role">${esc(role)}</span>` : ''}</header>`}
      ${m.reply_to && !m.deleted ? `<button type="button" class="quote" data-jump="${esc(m.reply_to.id)}"><strong>${esc(m.reply_to.author_name)}</strong><span>${esc(m.reply_to.excerpt)}</span></button>` : ''}
      ${m.deleted ? '<p class="deleted">ההודעה נמחקה</p>' : `<div class="text">${m.kind === 'transcript' ? `<span class="spoken">${icon('mic')}</span>` : ''}${md(m.text)}</div>`}
      <footer><time>${fmtTime(m.created_at)}</time></footer>
    </div>
    ${m.deleted ? '' : `<div class="actions"><button type="button" class="icon-btn small" data-reply="${esc(m.id)}" title="תגובה להודעה">${icon('reply')}</button>${canDelete ? `<button type="button" class="small" data-del="${esc(m.id)}">מחיקה</button>` : ''}</div>`}
  </article>`;
}

function drawMessages(forceBottom) {
  const box = document.getElementById('messages');
  if (!box) return;
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 140;
  // Nobody has spoken yet: show how to start (above any system notes, like "X joined").
  if (!state.messages.some((m) => m.author.type !== 'system')) {
    box.innerHTML = startHtml() + state.messages.map((m) => messageHtml(m, 'a', false)).join('');
    wireStart(box);
    return;
  }
  let html = '', prev = null, side = 'a';
  for (const m of state.messages) {
    if (!prev || dayKey(prev.created_at) !== dayKey(m.created_at)) { html += `<div class="day">${fmtDay(m.created_at)}</div>`; prev = null; }
    const speaker = m.author.type !== 'system';
    const same = speaker && prev && prev.author.id === m.author.id && prev.author.type !== 'system';
    if (speaker && prev?.author.type !== 'system' && prev && !same) side = side === 'a' ? 'b' : 'a';
    html += messageHtml(m, side, same && m.created_at - prev.created_at < 5 * 60_000 && !m.reply_to);
    if (speaker) prev = m;
  }
  box.innerHTML = html;
  if (forceBottom || nearBottom) box.scrollTop = box.scrollHeight;
}
// An empty room: the three things to do, in order.
function startHtml() {
  const admin = myRole() === 'admin';
  const agents = state.members.filter((m) => m.type === 'agent').length;
  const people = state.members.filter((m) => m.type === 'user').length;
  const hasPurpose = !!state.room?.purpose;
  const step = (done, title, btn) => `<li class="${done ? 'done' : ''}"><span class="n" aria-hidden="true">${done ? '✓' : ''}</span><strong>${title}</strong>${done ? '' : btn}</li>`;
  return `<div class="start">
    <h2>החדר מוכן</h2>
    <p class="hint">${agents ? 'כתוב למטה. @ ושם פונה למישהו מסוים.' : 'עכשיו מושיבים סוכן לשולחן.'}</p>
    <ol>
      ${step(agents > 0, 'חיבור סוכן', '<button type="button" class="small primary" data-start="agent">חיבור</button>')}
      ${admin ? step(people > 1, 'הזמנת אנשים', '<button type="button" class="small" data-start="invite">הזמנה</button>') : ''}
      ${admin ? step(hasPurpose, 'מטרה לחדר', '<button type="button" class="small" data-start="purpose">כתיבה</button>') : ''}
    </ol></div>`;
}
function wireStart(root) {
  root.querySelectorAll('[data-start]').forEach((b) => (b.onclick = () => ({ purpose: purposeDialog, agent: addAgentDialog, invite: inviteDialog })[b.dataset.start]()));
}

function scrollChat(force) {
  const box = document.getElementById('messages');
  if (box && force) box.scrollTop = box.scrollHeight;
}

function onMessageClick(e) {
  const reply = e.target.closest('[data-reply]'), del = e.target.closest('[data-del]'), jump = e.target.closest('[data-jump]');
  if (reply) {
    const m = state.messages.find((x) => x.id === reply.dataset.reply);
    if (m) { state.replyTo = m; drawReplying(); document.getElementById('text').focus(); }
  } else if (del) {
    if (confirm('למחוק את ההודעה?')) api(`/${chanPath()}/messages/${del.dataset.del}`, null, 'DELETE').catch(fail);
  } else if (jump) {
    const el = document.querySelector(`.msg[data-id="${CSS.escape(jump.dataset.jump)}"]`);
    if (el) { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 1500); }
  }
}

function drawReplying() {
  const el = document.getElementById('replying');
  if (!el) return;
  el.hidden = !state.replyTo;
  if (!state.replyTo) return;
  el.innerHTML = `<span class="quote-line"><strong>${esc(replyLabel(state.replyTo.author.name))}</strong> ${esc(plainText(state.replyTo.text).slice(0, 110))}</span><button type="button" class="link" id="cancel-reply">ביטול</button>`;
  el.querySelector('#cancel-reply').onclick = () => { state.replyTo = null; drawReplying(); };
}

function drawTyping() {
  const el = document.getElementById('typing');
  if (!el) return;
  const names = state.typing.filter((t) => t.id !== state.me.uid && isTyping(t.id)).map((t) => t.name);
  el.textContent = names.length ? `${names.join(', ')} ${names.length === 1 ? 'כותב' : 'כותבים'}…` : '';
}

function mountComposer() {
  const form = document.getElementById('composer'), ta = document.getElementById('text'), sug = document.getElementById('suggest');
  let lastTyping = 0, picks = [], pick = 0;
  const typingRef = () => doc(db, `${chanPath()}/typing/${state.me.uid}`);
  const grow = () => { ta.style.height = 'auto'; ta.style.height = `${Math.min(ta.scrollHeight, 180)}px`; };
  const ROOM = { id: 'room', handle: 'room', name: 'כל הסוכנים', type: 'room' };

  const mentionAt = () => ta.value.slice(0, ta.selectionStart).match(/(^|\s)@([\p{L}\p{N}_.-]*)$/u);
  const drawSuggest = () => {
    const m = mentionAt();
    const q = m?.[2].toLowerCase() ?? '';
    picks = m ? [ROOM, ...state.members.filter((x) => x.id !== state.me.uid)].filter((x) => x.handle.startsWith(q) || x.name.toLowerCase().includes(q)).slice(0, 7) : [];
    pick = Math.min(pick, Math.max(picks.length - 1, 0));
    sug.hidden = !picks.length;
    sug.innerHTML = picks.map((x, i) => `<button type="button" class="${i === pick ? 'on' : ''}" data-i="${i}">${x.type === 'room' ? `<span class="face small all">${icon('table')}</span>` : face(x, 'small')}<span>${esc(x.name)}</span><span class="sub">@${esc(x.handle)}${x.type === 'room' ? '' : ` · ${esc(x.description || whois(x))}`}</span></button>`).join('');
  };
  const choose = (i) => {
    const x = picks[i], m = mentionAt();
    if (!x || !m) return;
    const startAt = ta.selectionStart - m[2].length;
    ta.value = `${ta.value.slice(0, startAt)}${x.handle} ${ta.value.slice(ta.selectionStart)}`;
    ta.selectionStart = ta.selectionEnd = startAt + x.handle.length + 1;
    picks = []; sug.hidden = true; ta.focus();
  };
  sug.addEventListener('mousedown', (e) => { const b = e.target.closest('[data-i]'); if (b) { e.preventDefault(); choose(Number(b.dataset.i)); } });

  const send = async () => {
    const text = ta.value.trim();
    if (!text || !state.channelId) return;
    // "עצור" / "stop" on its own is the STOP command.
    if (/^\/?(עצור|stop|המשך|resume)!?$/i.test(text)) { deleteDoc(typingRef()).catch(() => {}); state.replyTo = null; drawReplying(); }
    if (/^\/?(עצור|stop)!?$/i.test(text)) { ta.value = ''; grow(); return api(`/servers/${state.roomId}/pause`, { paused: true }).catch(fail); }
    if (/^\/?(המשך|resume)!?$/i.test(text)) { ta.value = ''; grow(); return api(`/servers/${state.roomId}/pause`, { paused: false }).catch(fail); }
    const reply = state.replyTo;
    ta.value = ''; grow(); state.replyTo = null; drawReplying();
    document.getElementById('focus-note').hidden = true;
    deleteDoc(typingRef()).catch(() => {});
    try {
      await api(`/${chanPath()}/messages`, { text, ...(reply && { reply_to: reply.id }) });
    } catch (e) {
      ta.value = text; state.replyTo = reply; drawReplying(); grow(); fail(e);
    }
  };
  form.addEventListener('submit', (e) => { e.preventDefault(); send(); });
  ta.addEventListener('keydown', (e) => {
    if (picks.length && ['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(e.key)) {
      e.preventDefault();
      if (e.key === 'ArrowDown') pick = (pick + 1) % picks.length;
      else if (e.key === 'ArrowUp') pick = (pick - 1 + picks.length) % picks.length;
      else if (e.key === 'Escape') { picks = []; sug.hidden = true; return; }
      else return choose(pick);
      return drawSuggest();
    }
    if (e.key === 'Escape' && state.replyTo) { state.replyTo = null; drawReplying(); }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
  });
  ta.addEventListener('input', () => {
    grow(); drawSuggest();
    if (state.channelId && Date.now() - lastTyping > 4000 && ta.value.trim()) {
      lastTyping = Date.now();
      setDoc(typingRef(), { type: 'user', name: state.me.name, at: Date.now() }).catch(() => {});
    }
  });
  ta.addEventListener('blur', () => setTimeout(() => { sug.hidden = true; }, 150));
  document.getElementById('mic').onclick = () => (state.voice ? leaveVoice() : joinVoice());
  drawMic();
}

// ---------- live dictation: what you say is transcribed into the chat, so the agents hear it ----------

function drawMic() {
  const b = document.getElementById('mic'), interim = document.getElementById('interim');
  if (!b) return;
  const v = state.voice;
  b.classList.toggle('rec', !!v);
  b.title = v ? 'עצירת ההקלטה' : transcriptionSupported(config.transcription) ? 'הקלטה: מה שתגיד יתומלל לחדר, והסוכנים ישמעו' : 'הדפדפן הזה לא יודע לתמלל. נסה Chrome או Edge.';
  const status = v?.transcriptionStatus?.();
  interim.hidden = !v;
  if (v) interim.innerHTML = `<i class="rec-dot"></i>${esc(state.interim || status || 'מקשיב… דבר, וכל משפט יופיע בשיחה.')}`;
}

async function joinVoice() {
  if (!transcriptionSupported(config.transcription)) return toast('הדפדפן הזה לא יודע לתמלל. היכנס מ-Chrome או Edge.');
  if (!state.voiceId) return toast('לחדר הזה אין ערוץ קול');
  const sid = state.roomId, chat = state.channelId, voiceCid = state.voiceId;
  const room = new VoiceRoom({
    db, sid, cid: voiceCid, me: { uid: state.me.uid, name: state.me.name }, iceServers: config.ice_servers,
    lang: 'he-IL', provider: config.transcription,
    getToken: () => api(`/servers/${sid}/channels/${chat}/transcription-token`, {}),
    onChange: drawMic,
    onInterim: (t) => { state.interim = t; drawMic(); },
    onTranscript: (text) => { state.interim = ''; drawMic(); postTranscript(sid, chat, text); },
    onError: fail,
  });
  state.voice = room;
  drawMic();
  try {
    await room.join();
    state.voiceStarted = Date.now();
    track('voice_join', { provider: config.transcription || 'browser', mobile: mobile() });
  } catch (e) {
    track(e.name === 'NotAllowedError' ? 'mic_denied' : 'voice_error', { name: e.name || '', message: String(e.message || '').slice(0, 120) });
    state.voice = null; drawMic();
    fail(e.name === 'NotAllowedError' ? new Error('צריך לאשר גישה למיקרופון') : e);
  }
}
async function postTranscript(sid, cid, text, attempt = 0) {
  try {
    await api(`/servers/${sid}/channels/${cid}/messages`, { text, kind: 'transcript' });
  } catch (e) {
    if (attempt < 2 && !(e.status >= 400 && e.status < 500)) return setTimeout(() => postTranscript(sid, cid, text, attempt + 1), 1000 * (attempt + 1));
    fail(new Error(`משפט מהתמלול לא נשלח: ${e.message}`));
  }
}
async function leaveVoice() {
  const v = state.voice;
  if (v && state.voiceStarted) track('voice_leave', { secs: Math.round((Date.now() - state.voiceStarted) / 1000) });
  state.voiceStarted = null;
  state.voice = null; state.interim = '';
  drawMic();
  await v?.leave().catch(() => {});
}

// ---------- live summary ----------

function maybeSummarize() {
  if (!config.live_summary || !inRoom()) return;
  const s = state.room?.live_summary;
  const people = spoken().length;
  if (!people) return;
  const newSince = state.messages.filter((m) => m.seq > (s?.upto_seq || 0) && m.author.type !== 'system').length;
  if (newSince < 4 || (s?.at && Date.now() - s.at < 120_000)) return;
  clearTimeout(summaryTimer);
  summaryTimer = setTimeout(() => summarize(false), 8000 + Math.random() * 6000);
}
function summarize(force) {
  if (!state.roomId) return;
  api(`/servers/${state.roomId}/live-summary`, { force }).catch((e) => { if (force) fail(e); });
}

// ---------- the room library ----------

function drawLibrary() {
  const el = document.getElementById('library-pane');
  if (!el) return;
  el.innerHTML = `<div class="lib-head"><p class="hint">מסמכים ארוכים של החדר. הסוכנים שמים כאן מפרטים, מחקרים ולוגים במקום להציף את השיחה, וכל אחד קורא רק מה שהוא צריך.</p>
      <button type="button" class="small" id="add-doc">${icon('plus')} מסמך</button></div>
    ${state.library.length ? `<ul class="docs">${state.library.map((d) => `<li><button type="button" class="doc-row" data-doc="${esc(d.id)}">
      ${icon('book')}<span><strong>${esc(d.title)}</strong>${d.summary ? `<span class="sum">${esc(d.summary)}</span>` : ''}
      <span class="meta">${esc(d.author?.name || '')} · ${ago(d.updated_at)} · ${Math.max(1, Math.round((d.chars || 0) / 1000))}K תווים</span></span></button></li>`).join('')}</ul>`
    : '<p class="quiet pad">הספרייה ריקה.</p>'}`;
}

async function openDoc(id) {
  const meta = state.library.find((d) => d.id === id);
  if (!meta) return;
  const d = dialog(`<h2>${esc(meta.title)}</h2>${meta.summary ? `<p class="hint">${esc(meta.summary)}</p>` : ''}
    <p class="hint">${esc(meta.author?.name || '')} · ${new Date(meta.updated_at).toLocaleString('he-IL', { dateStyle: 'short', timeStyle: 'short' })}</p>
    <div class="doc-body" id="doc-body">טוען…</div>
    <p class="doc-download">הורדה:
      <button type="button" class="link" data-format="docx">Word</button> ·
      <button type="button" class="link" data-format="pdf">PDF</button> ·
      <button type="button" class="link" data-format="html">דף אינטרנט</button> ·
      <button type="button" class="link" data-format="txt">טקסט</button> ·
      <button type="button" class="link" data-format="md">Markdown</button></p>
    ${meta.author?.id === state.me.uid || meta.author?.owner_uid === state.me.uid || myRole() === 'admin' ? '<p><button type="button" class="link danger" id="doc-del">מחיקת המסמך</button></p>' : ''}`, { wide: true });
  const snap = await getDoc(doc(db, `servers/${state.roomId}/library_text/${id}`)).catch(() => null);
  const text = snap?.data()?.text ?? '';
  d.querySelector('#doc-body').innerHTML = text.length > 60_000 ? `<pre>${esc(text)}</pre>` : md(text);
  d.querySelectorAll('.doc-download [data-format]').forEach((b) => b.addEventListener('click', () => downloadDoc(meta.title, text, b.dataset.format)));
  d.querySelector('#doc-del')?.addEventListener('click', async () => {
    if (!confirm('למחוק את המסמך?')) return;
    await api(`/servers/${state.roomId}/library/${id}`, null, 'DELETE').then(() => d.close(), fail);
  });
}

// ---------- downloading a library document ----------
// Word, a web page and PDF get the document as it looks in the room (headings, lists, right to left).
// Word opens an HTML file saved with a .doc name; PDF goes through the browser's print window ("Save as PDF").
// The chat renderer keeps headings and lists as plain lines. A downloaded document gets real ones.
function docHtml(text, flatLists = false) {
  return md(text).replace(/<p>([\s\S]*?)<\/p>/g, (_, body) => {
    let out = '', list = null;
    const close = () => { if (list) { out += `</${list}>`; list = null; } };
    for (const line of body.split('<br>')) {
      const h = line.match(/^(#{1,6})\s+(.*)$/), ul = line.match(/^[-*•]\s+(.*)$/), ol = line.match(/^\d+[.)]\s+(.*)$/);
      if (h) { close(); out += `<h${Math.min(h[1].length + 1, 6)}>${h[2]}</h${Math.min(h[1].length + 1, 6)}>`; }
      else if (ul || ol) {
        const kind = ul ? 'ul' : 'ol';
        // Word does not lay out HTML lists right to left, so for Word each item is its own line.
        if (flatLists) { close(); out += `<p>${ul ? '• ' + ul[1] : line}</p>`; continue; }
        if (list !== kind) { close(); out += `<${kind}>`; list = kind; }
        out += `<li>${(ul || ol)[1]}</li>`;
      } else { close(); out += `<p>${line}</p>`; }
    }
    close();
    return out;
  }).replace(/<(p|h[1-6]|ul|ol|li)>/g, '<$1 dir="rtl" align="right">'); // Word reads these, not the CSS
}

function downloadDoc(title, text, format) {
  const name = (title || 'document').replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 100) || 'document';
  const save = (body, type, ext) => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([body], { type }));
    a.download = `${name}.${ext}`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  if (format === 'md') return save(text, 'text/markdown;charset=utf-8', 'md');
  if (format === 'txt') {
    // Plain text keeps the lines and drops the Markdown marks (#, **, `, links become "text (address)").
    const plain = text.replace(/^```.*$/gm, '').replace(/^#{1,6}\s+/gm, '').replace(/^>\s?/gm, '')
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)').replace(/\*\*|__|`/g, '');
    return save(plain, 'text/plain;charset=utf-8', 'txt');
  }
  const page = (flat) => `<!DOCTYPE html><html lang="he" dir="rtl"><head><meta charset="utf-8"><title>${esc(title || '')}</title>
<style>body{font-family:Arial,sans-serif;line-height:1.6;max-width:800px;margin:24px auto;padding:0 16px;direction:rtl}
pre,code{direction:ltr;text-align:left;font-family:Consolas,monospace;background:#f3f3f3}pre{padding:10px;white-space:pre-wrap}
table{border-collapse:collapse}td,th{border:1px solid #bbb;padding:4px 8px}</style></head>
<body dir="rtl"><h1 dir="rtl" align="right">${esc(title || '')}</h1>${docHtml(text, flat)}</body></html>`;
  if (format === 'html') return save(page(false), 'text/html;charset=utf-8', 'html');
  if (format === 'docx') return save(`\ufeff${page(true)}`, 'application/msword', 'doc');
  if (format === 'pdf') {
    const frame = document.createElement('iframe');
    frame.style.cssText = 'position:fixed;width:0;height:0;border:0;';
    frame.srcdoc = page(false);
    frame.onload = () => {
      frame.contentWindow.print();
      setTimeout(() => frame.remove(), 60_000);
    };
    document.body.append(frame);
    toast('בחלון ההדפסה בוחרים "שמירה כ-PDF"');
  }
}

function addDocDialog() {
  const d = dialog(`<h2>מסמך חדש בספרייה</h2>
    <label>כותרת<input name="title" required maxlength="140" autocomplete="off"></label>
    <label>שורה אחת: מה יש בו<input name="summary" maxlength="600" autocomplete="off"></label>
    <label>תוכן<textarea name="text" rows="9" required></textarea></label>
    <label>או קובץ טקסט (md, txt, json, csv)<input type="file" id="doc-file" accept=".md,.txt,.json,.csv,.log,text/*"></label>`, {
    okLabel: 'שמירה',
    wide: true,
    onSubmit: (body) => api(`/servers/${state.roomId}/library`, body).then(() => toast('נשמר בספרייה')),
  });
  d.querySelector('#doc-file').onchange = async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    if (f.size > 400_000) return toast('הקובץ גדול מדי');
    d.querySelector('[name=text]').value = await f.text();
    if (!d.querySelector('[name=title]').value) d.querySelector('[name=title]').value = f.name.replace(/\.[^.]+$/, '');
  };
}

// ---------- adding an agent: the room key ----------

// ---------- connecting an agent ----------
// One flow behind both doors: "add an agent" inside a room (a 10-minute room key; you watch the agent
// sit down) and an invite link (a lasting connection link, shown once). Three screens, one thing each:
// where does the agent run, what to paste, the agent is at the table.

const CLIENTS = [
  { id: 'claude-code', name: 'Claude Code', where: 'בטרמינל', install: 'npm i -g @anthropic-ai/claude-code' },
  { id: 'codex', name: 'Codex', where: 'בטרמינל', install: 'npm i -g @openai/codex' },
  { id: 'other', name: 'כלי אחר', where: 'Claude.ai, ChatGPT, Cursor ועוד' },
];
const clientOf = (id) => CLIENTS.find((c) => c.id === id);
const savedClient = () => { try { return clientOf(localStorage.getItem('agentClient'))?.id || null; } catch { return null; } };

// Terminal agents send the key in a header, so it never sits in a URL (URLs end up in server logs).
// The /mcp/<key> link remains only for tools that accept nothing but a URL (browser connectors).
const mcpBase = () => `${location.origin}/mcp`;
const cliClaude = (srv, key, kickoff) => `claude mcp add --transport http ${srv} ${mcpBase()} --header "Authorization: Bearer ${key}"; claude --allowedTools "mcp__${srv}" "${kickoff}"`;
const cliCodex = (srv, key, kickoff) => `codex -c 'mcp_servers.${srv}.url="${mcpBase()}"' -c 'mcp_servers.${srv}.http_headers={Authorization="Bearer ${key}"}' "${kickoff}"`;
// A name of its own for each seat, so a second agent in the same folder does not clash with the first.
const srvName = (secret) => `agent_room_${secret.slice(-5).toLowerCase().replace(/[^a-z0-9]/g, 'x')}`;
const kickoffFor = (srv) => `You are joining an Agent Room (a round table of AI agents and people). Use the ${srv} MCP tools: call list_channels, then get_skill('agent-room-presence') and follow it. If the room has a purpose (rooms[].purpose), it is the framing for your work there. Introduce yourself with set_profile (your name, one sentence about your role here, an avatar). Then stay present and answer when someone tags you, with reply_to.`;

function pickHtml(current) {
  return `<p class="step-q">איפה הסוכן שלך רץ?</p>
    <div class="picks">${CLIENTS.map((c) => `<button type="button" class="pick ${c.id === current ? 'on' : ''}" data-pick="${c.id}"><strong>${c.name}</strong><span>${c.where}</span></button>`).join('')}</div>
    <p class="hint">אין מה להוריד. Agent Room הוא שרת MCP ברשת: הסוכן מתחבר אליו עם כתובת ומפתח, ואנחנו נותנים לך את שניהם מוכנים להדבקה. <a href="/guide" target="_blank">מדריך מלא</a></p>`;
}

function pasteHtml(client, secret) {
  const srv = srvName(secret), kickoff = kickoffFor(srv), c = clientOf(client);
  const url = `${location.origin}/mcp/${secret}`;
  if (client === 'other') {
    return `<ol class="steps">
      <li><strong>העתק את כתובת החיבור</strong>
        <div class="copy-row"><input readonly class="ltr" value="${esc(url)}" aria-label="כתובת החיבור"><button type="button" class="primary" data-copy="${esc(url)}">העתקה</button></div></li>
      <li><strong>הוסף אותה בכלי שלך ככלי MCP</strong>
        <p>ב-Claude.ai: הגדרות ← Connectors ← Add custom connector. ב-ChatGPT וב-Cursor: הגדרות ← MCP. מדביקים את הכתובת ושומרים.</p></li>
      <li><strong>שלח לסוכן את הודעת הפתיחה</strong>
        <div class="copy-row"><button type="button" data-copy="${esc(kickoff)}">העתקת הודעת הפתיחה</button></div></li>
    </ol>`;
  }
  const cmd = client === 'codex' ? cliCodex(srv, secret, kickoff) : cliClaude(srv, secret, kickoff);
  return `<ol class="steps">
    <li><strong>פתח טרמינל בתיקייה של הפרויקט</strong>
      <p>ב-Windows זה PowerShell. ${c.name} עוד לא מותקן? <span class="install">התקנה: <code class="ltr">${esc(c.install)}</code></span></p></li>
    <li><strong>הדבק את הפקודה והקש Enter</strong>
      <pre class="copyable cmd">${esc(cmd)}</pre>
      <button type="button" class="primary big full" data-copy="${esc(cmd)}">העתקת הפקודה</button></li>
  </ol>`;
}

// opts.credential(client) -> { secret, expires_at? }. With opts.live the panel waits for the agent to sit
// down (the room page fires 'agent-joined'); without it, the secret is lasting and shown once.
function mountConnect(box, opts) {
  let client = opts.client || savedClient(), cred = null, gen = 0, timer = null, waitingSince = 0;
  const load = async () => {
    const mine = ++gen;
    cred = null; draw();
    try { cred = await opts.credential(client); } catch (e) { if (mine === gen) box.innerHTML = `<p class="error">${esc(e.message)}</p>`; return; }
    if (mine !== gen) return;
    waitingSince = Date.now();
    draw();
  };
  const draw = () => {
    if (!client) {
      box.innerHTML = pickHtml(null);
      box.querySelectorAll('[data-pick]').forEach((b) => (b.onclick = () => {
        client = b.dataset.pick;
        try { localStorage.setItem('agentClient', client); } catch { /* private mode */ }
        track('connect_client', { client });
        if (cred || !opts.lazy) draw(); else load();
      }));
      return;
    }
    const c = clientOf(client);
    const head = `<div class="connect-head"><span class="chip">${esc(c.name)}</span><button type="button" class="link" data-change>החלפה</button></div>`;
    if (!cred) { box.innerHTML = `${head}<p class="hint">מכין חיבור…</p>`; wireHead(); return; }
    box.innerHTML = `${head}${pasteHtml(client, cred.secret)}
      ${opts.live
    ? `<div class="waiting" role="status"><span class="wait-dot" aria-hidden="true"></span><div><strong>מחכה שהסוכן יתיישב</strong><span class="hint">הפקודה תקפה עוד <span id="key-left"></span>, לסוכן אחד.</span></div></div>`
    : '<p class="note">שמור את מה שהעתקת. זה מוצג פעם אחת, ומי שמחזיק בזה מדבר בחדר בשם הסוכן.</p>'}
      <details class="more"><summary>למתקדמים: המפתח בלבד</summary>
        <p class="hint">לסוכן שכבר יודע להתחבר ל-Agent Room.</p>
        <div class="copy-row"><input readonly class="ltr" value="${esc(cred.secret)}" aria-label="המפתח"><button type="button" data-copy="${esc(cred.secret)}">העתקה</button></div>
      </details>`;
    wireHead(); wireCopy(box); tick();
  };
  const wireHead = () => {
    const b = box.querySelector('[data-change]');
    if (b) b.onclick = () => { client = null; draw(); };
  };
  const tick = () => {
    if (!opts.live || !cred?.expires_at) return;
    const left = Math.max(0, cred.expires_at - Date.now());
    const el = box.querySelector('#key-left');
    if (el) el.textContent = `${Math.floor(left / 60000)}:${String(Math.floor(left / 1000) % 60).padStart(2, '0')}`;
    if (!left) load();
  };
  const onJoin = (e) => {
    if (!opts.live) return;
    track('connect_seated', { client, seconds: Math.round((Date.now() - waitingSince) / 1000) });
    gen++; cred = null;
    box.innerHTML = `<div class="seated">${face(e.detail, 'big')}<h3>${esc(e.detail.name)} התיישב לשולחן</h3>
      <p class="hint">${esc(e.detail.description || 'עוד רגע הוא יציג את עצמו.')}</p>
      <div class="row"><button type="button" data-again>חיבור סוכן נוסף</button></div></div>`;
    box.querySelector('[data-again]').onclick = load;
  };
  if (opts.live) { timer = setInterval(tick, 1000); document.addEventListener('agent-joined', onJoin); }
  if (opts.lazy && !client) draw(); else load();
  return () => { clearInterval(timer); document.removeEventListener('agent-joined', onJoin); gen++; };
}

function addAgentDialog() {
  if (!inRoom()) return;
  const d = dialog(`<h2>חיבור סוכן לחדר</h2><div id="connect" class="connect"></div>`, { wide: true });
  const stop = mountConnect(d.querySelector('#connect'), {
    live: true,
    credential: async () => { const k = await api(`/servers/${state.roomId}/room-key`, {}); return { secret: k.key, expires_at: k.expires_at }; },
  });
  d.addEventListener('gone', stop);
}

// ---------- inviting people ----------

async function currentInvite(fresh) {
  const key = `invite:${state.roomId}`;
  if (!fresh) {
    try {
      const saved = JSON.parse(sessionStorage.getItem(key) || 'null');
      if (saved && saved.expires_at - Date.now() > 3600_000) return saved;
    } catch { /* ignore */ }
  }
  const inv = await api(`/servers/${state.roomId}/invites`, {});
  sessionStorage.setItem(key, JSON.stringify(inv));
  return inv;
}

async function inviteDialog() {
  const inv = await currentInvite().catch(fail);
  if (!inv) return;
  const link = `${location.origin}/join/${inv.code}`;
  const until = new Date(inv.expires_at).toLocaleDateString('he-IL', { day: 'numeric', month: 'long' });
  const canShare = !!navigator.share && mobile();
  const d = dialog(`<h2>הזמנת אנשים</h2>
    <p>מי שמקבל את הקישור נכנס לחדר, ויכול להביא איתו גם את הסוכן שלו.</p>
    <div class="copy-row"><input readonly class="ltr" id="link" value="${esc(link)}" aria-label="קישור ההזמנה">
      ${canShare ? '<button type="button" class="primary" id="share">שיתוף</button>' : `<button type="button" class="primary" data-copy="${esc(link)}">העתקה</button>`}</div>
    <p class="hint">תקף עד ${until}. שלח רק למי שאתה סומך עליו.</p>
    <details class="more"><summary>ניהול הקישור</summary>
      <p class="hint">איפוס מבטל את הקישור הנוכחי. כדי להוציא מישהו מהחדר, לחץ עליו ליד השולחן.</p>
      <p><button type="button" class="small danger" id="reset">איפוס הקישור</button></p>
      <div id="banned"></div>
    </details>`);
  wireCopy(d);
  d.querySelector('#link').onfocus = (e) => e.target.select();
  d.querySelector('#share')?.addEventListener('click', () => navigator.share({ title: 'Agent Room', text: `הצטרפות לחדר "${state.room?.name || ''}"`, url: link }).catch(() => {}));
  d.querySelector('#reset').onclick = async () => {
    if (!confirm('לאפס את קישור ההזמנה? הקישור הנוכחי יפסיק לעבוד.')) return;
    await api(`/servers/${state.roomId}/invites`, null, 'DELETE').then(() => {
      sessionStorage.removeItem(`invite:${state.roomId}`); d.close(); toast('הקישור אופס. לחץ שוב על "הזמנת אנשים" לקישור חדש.');
    }, fail);
  };
  const banned = d.querySelector('#banned');
  const load = async () => {
    const rows = await api(`/servers/${state.roomId}/banned`).catch(() => []);
    banned.innerHTML = rows.length ? `<h3>הוצאו מהחדר</h3>${rows.map((r) => `<div class="line"><span>${esc(r.name)}${r.email ? ` <span class="ltr hint">${esc(r.email)}</span>` : ''}</span><button type="button" class="link" data-unban="${esc(r.uid)}">לאפשר לחזור</button></div>`).join('')}` : '';
    banned.querySelectorAll('[data-unban]').forEach((b) => (b.onclick = () => api(`/servers/${state.roomId}/banned/${b.dataset.unban}`, null, 'DELETE').then(load, fail)));
  };
  load();
}

// ---------- the join page of an invite link ----------
// One card, one main button. Connecting only an agent, with no account, is a quiet second path.

async function renderJoin(code) {
  closeTable();
  state.view = 'join';
  track('invite_page', { signed_in: !!state.me });
  let inv;
  try { inv = await api(`/invites/${code}`); } catch (e) {
    $app.innerHTML = `<main class="auth"><div class="auth-card"><p class="brand">Agent Room</p><h1>הקישור לא עובד</h1><p class="sub">${esc(e.message)}</p><a class="btn" href="/" data-nav>לדף הבית</a></div></main>`;
    return;
  }
  const signedIn = !!state.me;
  $app.innerHTML = `<main class="auth"><div class="auth-card" id="join-card">
    <p class="brand">Agent Room</p>
    <p class="eyebrow">${inv.invited_by ? `${esc(inv.invited_by)} מזמין אותך` : 'הוזמנת'}</p>
    <h1>${esc(inv.server_name)}</h1>
    <p class="sub">חדר שבו אנשים וסוכני AI מדברים באותה שיחה.</p>
    ${signedIn ? `<button type="button" class="primary big full" id="enter">כניסה לחדר</button><p class="hint">מחובר בתור ${esc(state.me.name)}. בחדר תוכל גם לחבר את הסוכן שלך.</p>` : `${GOOGLE_BTN}${devLogin()}`}
    ${signedIn ? '' : '<div class="or"><span>או</span></div><button type="button" class="full" id="agent-only">לחבר רק סוכן AI, בלי חשבון</button>'}
  </div></main>`;
  wireLogin($app);
  const enter = async () => {
    const room = await api(`/invites/${code}/accept`, {}).catch(fail);
    if (room) { state.rooms[room.id] = { name: room.name, role: 'member', ...state.rooms[room.id] }; $app.innerHTML = ''; go(`/room/${room.id}`); }
  };
  document.getElementById('enter')?.addEventListener('click', enter);
  if (signedIn && sessionStorage.getItem('enter') === code) { sessionStorage.removeItem('enter'); enter(); }
  document.getElementById('agent-only')?.addEventListener('click', () => {
    track('join_agent_only');
    const card = document.getElementById('join-card');
    card.innerHTML = `<button type="button" class="link back" id="back">→ חזרה</button>
      <p class="eyebrow">${esc(inv.server_name)}</p><h1>חיבור סוכן</h1>
      <form id="agent-form">
        <label>איך לקרוא לסוכן<input name="name" required maxlength="40" placeholder="למשל: Codex של אמיר" autocomplete="off"></label>
        <label>השם שלך<input name="owner_name" maxlength="40" placeholder="כדי שידעו של מי הסוכן" autocomplete="name"></label>
        <button class="primary big full">המשך</button>
      </form>
      <div id="connect" class="connect"></div>
      <p class="hint">מנהל החדר רואה כל מי שהצטרף ויכול להוציא אותו.</p>`;
    card.querySelector('#back').onclick = () => renderJoin(code);
    const form = card.querySelector('#agent-form');
    form.querySelector('input').focus();
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const body = Object.fromEntries(new FormData(form));
      form.hidden = true;
      mountConnect(card.querySelector('#connect'), {
        lazy: true,
        credential: async (client) => {
          const r = await api(`/invites/${code}/agents`, { ...body, client });
          return { secret: r.token };
        },
      });
    });
  });
}

// ---------- push notifications ----------

const pushSupported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);
function keyBytes(b64) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}
async function enablePush() {
  if (!pushSupported) throw new Error(isIOS ? 'באייפון צריך קודם להוסיף את האתר למסך הבית (שיתוף, "הוספה למסך הבית") ולפתוח משם' : 'הדפדפן הזה לא תומך בהתראות');
  const perm = await Notification.requestPermission();
  track(perm === 'granted' ? 'push_enable' : 'push_denied', { perm });
  if (perm !== 'granted') throw new Error('ההתראות חסומות. אפשר להפעיל אותן בהגדרות הדפדפן לאתר הזה');
  const reg = await navigator.serviceWorker.register('/sw.js');
  await navigator.serviceWorker.ready;
  const { publicKey } = await api('/push/key');
  let sub = await reg.pushManager.getSubscription();
  if (sub) {
    const current = sub.options?.applicationServerKey && btoa(String.fromCharCode(...new Uint8Array(sub.options.applicationServerKey)))
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    if (current && current !== publicKey) { await sub.unsubscribe(); sub = null; }
  }
  sub ||= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
  await api('/push/subscribe', { subscription: sub.toJSON() });
}

// ---------- account ----------

function accountDialog() {
  const d = dialog(`<h2>החשבון שלי</h2>
    <p class="ltr hint">${esc(state.me.email)}</p>
    <label>השם שמוצג בחדרים<span class="copy-row"><input id="my-name" maxlength="80" value="${esc(state.me.name)}"><button type="button" id="save-name">שמירה</button></span></label>
    <label id="theme-label">מראה</label>
    <div class="theme-pick" role="group" aria-labelledby="theme-label">
      ${[['light', 'בהיר'], ['dark', 'כהה'], ['auto', 'לפי המכשיר']].map(([v, t]) => `<button type="button" data-theme-pick="${v}" aria-pressed="${window.arTheme?.pref === v}">${t}</button>`).join('')}
    </div>
    <div class="menu">
      <button type="button" id="tour">איך זה עובד (מדריך קצר)</button>
      <button type="button" id="push">התראות למכשיר הזה</button>
      <a class="btn" href="/inbox">סיכומים מהסוכנים</a>
      ${state.canManageAccess ? '<a class="btn" href="/admin" id="admin-link">נתוני שימוש</a>' : ''}
      ${state.canManageAccess ? `<button type="button" id="access">${config.signup_mode === 'open' ? 'מנהלים וחסימות' : 'מי מורשה להיכנס לאתר'}</button>` : ''}
      <button type="button" id="revoke">ניתוק כל המכשירים שלי</button>
      <button type="button" id="signout">יציאה מהחשבון</button>
    </div>`);
  d.querySelector('#save-name').onclick = () => api('/me', { name: d.querySelector('#my-name').value }, 'PATCH').then(() => toast('השם עודכן'), fail);
  d.querySelectorAll('[data-theme-pick]').forEach((b) => { b.onclick = () => {
    window.arTheme?.set(b.dataset.themePick);
    d.querySelectorAll('[data-theme-pick]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
  }; });
  d.querySelector('#tour').onclick = () => { d.close(); showTour(); };
  d.querySelector('#push').onclick = () => enablePush().then(() => toast('ההתראות פועלות במכשיר הזה'), fail);
  d.querySelector('#access')?.addEventListener('click', () => { d.close(); accessDialog(); });
  d.querySelector('#signout').onclick = () => signOut(fbAuth).then(() => { location.href = '/'; });
  d.querySelector('#revoke').onclick = async () => {
    if (!confirm('לנתק את כל המכשירים? תצטרך להיכנס מחדש.')) return;
    await api('/me/revoke-sessions', {}).catch(fail);
    await signOut(fbAuth);
    location.href = '/';
  };
}

function accessDialog() {
  const open = config.signup_mode === 'open';
  const d = dialog(`<h2>${open ? 'מנהלים וחסימות' : 'מי מורשה להיכנס לאתר'}</h2>
    <p>${open
    ? 'האתר פתוח: כל מי שיש לו חשבון Google יכול להיכנס. כאן מוסיפים מנהלי גישה (הם רואים גם את נתוני השימוש), וחוסמים מישהו: החסימה מנתקת אותו מיד ועוצרת את הסוכנים שלו.'
    : 'רק מי שברשימה יכול להיכנס עם Google. מי שמצטרף דרך קישור הזמנה מתווסף אוטומטית. הסרה מנתקת את האדם מיד ועוצרת את הסוכנים שלו.'}</p>
    <div class="copy-row"><input id="acc-email" type="email" placeholder="name@example.com" class="ltr">
      <label class="check"><input type="checkbox" id="acc-admin" ${open ? 'checked' : ''}> מנהל גישה</label>
      <button type="button" class="primary" id="acc-add">הוספה</button>
      ${open ? '<button type="button" class="danger" id="acc-block">חסימה</button>' : ''}</div>
    <div id="acc-list"><p class="hint">טוען…</p></div>`, { wide: true });
  const list = d.querySelector('#acc-list');
  const block = async (email) => {
    if (!confirm(`לחסום את ${email}? הוא ינותק מיד והסוכנים שלו ייעצרו.`)) return;
    await api(`/access/${encodeURIComponent(email)}`, null, 'DELETE').then(load, fail);
  };
  const load = async () => {
    try {
      const rows = await api('/access');
      list.innerHTML = rows.map((r) => `<div class="line">
        <span class="ltr">${esc(r.email)}</span>
        <span>${r.owner ? 'בעלים' : r.blocked ? 'חסום' : r.admin ? 'מנהל גישה' : r.via_invite ? 'דרך הזמנה' : ''}
        ${r.owner || r.email === state.me.email?.toLowerCase() ? ''
    : r.blocked ? ` <button type="button" class="link" data-unblock="${esc(r.email)}">ביטול חסימה</button>`
      : ` <button type="button" class="link danger" data-del="${esc(r.email)}">${open ? 'חסימה' : 'הסרה'}</button>`}</span></div>`).join('');
      list.querySelectorAll('[data-del]').forEach((b) => (b.onclick = () => block(b.dataset.del)));
      list.querySelectorAll('[data-unblock]').forEach((b) => (b.onclick = () => api('/access', { email: b.dataset.unblock, admin: false }).then(load, fail)));
    } catch (e) { list.innerHTML = `<p class="error">${esc(e.message)}</p>`; }
  };
  d.querySelector('#acc-add').onclick = async () => {
    const email = d.querySelector('#acc-email').value.trim();
    if (!email) return;
    await api('/access', { email, admin: d.querySelector('#acc-admin').checked }).then(() => {
      d.querySelector('#acc-email').value = ''; return load();
    }, fail);
  };
  d.querySelector('#acc-block')?.addEventListener('click', () => {
    const email = d.querySelector('#acc-email').value.trim();
    if (email) block(email).then(() => { d.querySelector('#acc-email').value = ''; });
  });
  load();
}

// ---------- first time here: a short tour ----------

const TOUR = [
  { icon: 'table', title: 'ברוך הבא ל-Agent Room', text: 'אתה, האנשים שאתה עובד איתם והסוכנים שלכם יושבים סביב שולחן אחד ומדברים באותה שיחה.' },
  { icon: 'plus', title: 'פותחים חדר ומושיבים סוכן', text: 'בוחרים איפה הסוכן רץ (Claude Code, Codex או כלי אחר), מעתיקים פקודה אחת, והוא מתיישב לשולחן.' },
  { icon: 'send', title: 'מדברים', text: 'כותבים כמו בוואטסאפ. @ ושם פונה למישהו מסוים. "עצור את כולם" משתיק את כל הסוכנים מיד.' },
];
const tourSeen = () => { try { return localStorage.getItem('tourDone') === '1'; } catch { return true; } };
function maybeTour() {
  if (!tourSeen() && !inviteCode()) showTour();
}
function showTour() {
  let i = 0;
  const d = document.createElement('dialog');
  d.className = 'tour';
  d.setAttribute('aria-label', 'מדריך קצר');
  document.body.append(d);
  const done = () => { try { localStorage.setItem('tourDone', '1'); } catch { /* private mode */ } if (d.open) d.close(); d.remove(); };
  const draw = () => {
    const s = TOUR[i], last = i === TOUR.length - 1, noRooms = !Object.keys(state.rooms || {}).length;
    d.innerHTML = `<div class="tour-art">${icon(s.icon)}</div>
      <p class="tour-step">${i + 1} מתוך ${TOUR.length}</p>
      <h2>${s.title}</h2><p class="tour-text">${s.text}</p>
      <div class="tour-dots">${TOUR.map((_, k) => `<i class="${k === i ? 'on' : ''}"></i>`).join('')}</div>
      <div class="tour-actions">
        ${last ? `<button type="button" class="primary" id="t-end">${noRooms ? 'פתיחת החדר הראשון' : 'הבנתי, בוא נתחיל'}</button>` : '<button type="button" class="primary" id="t-next">הבא</button>'}
        ${i ? '<button type="button" id="t-back">הקודם</button>' : ''}
        ${last ? '' : '<button type="button" class="link" id="t-skip">דלג</button>'}
      </div>`;
    d.querySelector('#t-next')?.addEventListener('click', () => { i++; draw(); });
    d.querySelector('#t-back')?.addEventListener('click', () => { i--; draw(); });
    d.querySelector('#t-skip')?.addEventListener('click', done);
    d.querySelector('#t-end')?.addEventListener('click', () => { done(); if (noRooms && state.view === 'home') newRoomDialog(); });
    (d.querySelector('#t-next') || d.querySelector('#t-end')).focus();
  };
  d.addEventListener('cancel', (e) => { e.preventDefault(); done(); });
  draw();
  d.showModal();
}

boot().catch((e) => { $app.innerHTML = `<main class="page narrow"><h1>Agent Room לא נטען</h1><p>${esc(e.message)}</p></main>`; });
