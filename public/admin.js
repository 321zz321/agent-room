// The owner's usage dashboard: who signed up, what they did, where they got stuck.
// Reads /api/admin/* (owners and access admins only).
import { initializeApp, getAuth, connectAuthEmulator, GoogleAuthProvider, signInWithPopup, onAuthStateChanged } from './vendor/firebase.js';

const $app = document.getElementById('app');
let fbAuth, data, days = 30, metric = 'active_users', funnelScope = 'all', peopleSort = 'last_active_at', peopleQuery = '';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (n) => Number(n || 0).toLocaleString('he-IL');
const when = (t) => {
  if (!t) return '—';
  const s = (Date.now() - t) / 1000;
  if (s < 60) return 'עכשיו';
  if (s < 3600) return `לפני ${Math.floor(s / 60)} דק'`;
  if (s < 86400) return `לפני ${Math.floor(s / 3600)} שע'`;
  if (s < 30 * 86400) return `לפני ${Math.floor(s / 86400)} ימים`;
  return new Date(t).toLocaleDateString('he-IL');
};
const stamp = (t) => (t ? new Date(t).toLocaleString('he-IL', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');

// Event names in plain Hebrew (anything missing shows its code name).
const LABELS = {
  page_view: 'צפייה בדף', signin_click: 'לחיצה על כניסה', signin_success: 'כניסה הצליחה', signin_error: 'כניסה נכשלה',
  user_signup: 'הרשמה', user_login: 'כניסה', room_create: 'חדר נוצר', room_join: 'הצטרפות לחדר', room_open: 'פתיחת חדר',
  message_user: 'הודעה מאדם', message_agent: 'הודעה מסוכן', agent_create: 'סוכן נוסף', agent_first_connect: 'סוכן התחבר לראשונה',
  agent_tool: 'כלי MCP של סוכן', agent_poll: 'סוכן בודק הודעות', voice_join: 'כניסה לקול', voice_leave: 'יציאה מקול',
  voice_transcription_start: 'תמלול התחיל', mic_denied: 'מיקרופון נחסם', invite_create: 'קישור הזמנה נוצר', invite_view: 'צפייה בהזמנה',
  invite_page: 'דף הזמנה', room_key_create: 'מפתח חדר נוצר', room_stop: 'STOP נלחץ', room_resume: 'חדר חודש', live_summary: 'סיכום חי',
  library_write: 'מסמך לספרייה', library_open: 'פתיחת ספרייה', reaction: 'תגובת אימוג׳י', message_edit: 'עריכת הודעה', message_delete: 'מחיקת הודעה',
  dialog_open: 'פתיחת חלון', panel: 'מעבר לשונית', push_enable: 'התראות הופעלו', push_denied: 'התראות נחסמו', push_subscribe: 'מנוי התראות',
  error_server: 'שגיאת שרת', error_client: 'שגיאת דפדפן', error_mcp: 'שגיאת MCP', api_rejected: 'פעולה נדחתה', quota_hit: 'מכסה יומית מוצתה',
  leave: 'יציאה מהדף', perf: 'זמן טעינה', mcp_rejected: 'חיבור סוכן נדחה', signin_rejected: 'כניסה נדחתה', signin_blocked: 'כניסה חסומה',
  skill_fetch: 'סקיל נטען', slow_request: 'בקשה איטית', member_remove: 'הוצאה מחדר', channel_create: 'ערוץ נוצר',
};
const label = (k) => LABELS[k] || k;

const METRICS = [
  ['active_users', 'אנשים פעילים'], ['user_signup', 'הרשמות'], ['message_user', 'הודעות אנשים'], ['message_agent', 'הודעות סוכנים'],
  ['room_create', 'חדרים חדשים'], ['agent_first_connect', 'סוכנים שהתחברו'], ['active_agents', 'סוכנים פעילים'],
  ['voice_join', 'כניסות לקול'], ['page_view', 'צפיות בדף'], ['errors', 'שגיאות'],
];
const metricValue = (d, m) => (m === 'active_users' || m === 'active_agents' ? d[m]
  : m === 'errors' ? (d.counts.error_server || 0) + (d.counts.error_client || 0) + (d.counts.error_mcp || 0) : d.counts[m] || 0);

// ---------- charts (plain SVG, one series, one hue) ----------

const tip = Object.assign(document.createElement('div'), { className: 'tip', hidden: true });
document.body.append(tip);
document.addEventListener('pointerover', (e) => {
  const t = e.target.closest?.('[data-tip]');
  if (!t) { tip.hidden = true; return; }
  tip.textContent = t.dataset.tip; tip.hidden = false;
});
document.addEventListener('pointermove', (e) => { if (!tip.hidden) { tip.style.left = `${e.clientX + 12}px`; tip.style.top = `${e.clientY - 30}px`; } });

function columns(values, labels, tips) {
  const W = 600, H = 190, top = 10, bottom = 22, left = 30;
  const max = Math.max(1, ...values);
  const nice = max <= 5 ? max : Math.ceil(max / 4) * 4;
  const plotH = H - top - bottom, n = values.length, slot = (W - left) / n, bw = Math.max(2, slot - 2);
  const y = (v) => top + plotH - (v / nice) * plotH;
  const grid = [0, 0.5, 1].map((f) => `<line class="gl" x1="${left}" x2="${W}" y1="${y(nice * f)}" y2="${y(nice * f)}"/><text x="${left - 4}" y="${y(nice * f) + 4}" text-anchor="end">${Math.round(nice * f)}</text>`).join('');
  const every = Math.ceil(n / 8);
  const bars = values.map((v, i) => {
    const x = left + i * slot + 1, h = Math.max(v ? 2 : 0, top + plotH - y(v));
    const r = Math.min(4, bw / 2, h);
    // rounded data end (top), square at the baseline
    const path = h ? `<path class="b" fill="var(--bar)" d="M${x},${top + plotH} V${top + plotH - h + r} Q${x},${top + plotH - h} ${x + r},${top + plotH - h} H${x + bw - r} Q${x + bw},${top + plotH - h} ${x + bw},${top + plotH - h + r} V${top + plotH} Z"/>` : '';
    return `<g data-tip="${esc(tips[i])}"><rect class="hit" x="${x - 1}" y="${top}" width="${slot}" height="${plotH}"/>${path}</g>${i % every === 0 ? `<text x="${x + bw / 2}" y="${H - 6}" text-anchor="middle">${esc(labels[i])}</text>` : ''}`;
  }).join('');
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="תרשים">${grid}${bars}</svg>`;
}

function hbars(rows, { fmt = num, labeler = label } = {}) {
  if (!rows.length) return '<p class="muted">אין עדיין נתונים</p>';
  const max = Math.max(1, ...rows.map((r) => r[1]));
  return `<div class="hbars">${rows.map(([k, v]) => `<div class="hbar" data-tip="${esc(`${labeler(k)}: ${fmt(v)}`)}"><span class="lab">${esc(labeler(k))}</span><span class="track"><span class="fill" style="width:${(v / max) * 100}%"></span></span><span class="val">${fmt(v)}</span></div>`).join('')}</div>`;
}

// ---------- api ----------

async function api(path) {
  const token = await fbAuth.currentUser.getIdToken();
  const res = await fetch(`/api${path}`, { headers: { authorization: `Bearer ${token}` } });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(out.error || res.statusText), { status: res.status });
  return out;
}

function download(name, text, type) {
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([text], { type })), download: name });
  document.body.append(a); a.click(); a.remove();
}

// ---------- render ----------

function render() {
  const k = data.kpis;
  const dimsCard = (title, key, sub = '') => `<section class="card"><h2>${title}</h2>${sub ? `<p class="sub">${sub}</p>` : ''}${hbars(data.dims[key] || [], { labeler: (x) => x })}</section>`;
  const funnelRows = data.funnel.map((f) => [f.label, f[funnelScope]]);
  const base = funnelRows[0]?.[1] || 1;
  $app.innerHTML = `
  <header>
    <h1>Agent Room · נתוני שימוש</h1>
    <div class="controls">
      ${[7, 30, 90].map((d) => `<button type="button" data-days="${d}" aria-pressed="${days === d}">${d} ימים</button>`).join('')}
      <button type="button" id="refresh">רענון</button>
      <button type="button" id="dl-events">הורדת אירועים (JSON)</button>
      <button type="button" id="dl-users">הורדת משתמשים (CSV)</button>
      <a href="/">חזרה לאתר</a>
    </div>
  </header>
  <main>
    <p class="muted">הרשמה: <b>${data.signup_mode === 'open' ? 'פתוחה לכל חשבון Google' : 'רק מרשימה'}</b> · עודכן ${stamp(data.generated_at)} · הטווח: ${data.days} ימים אחרונים (שעון ישראל לשעות, UTC לימים)</p>
    <div class="kpis">
      ${[[k.users, 'משתמשים רשומים'], [k.new_today, 'נרשמו היום'], [k.new_7d, 'נרשמו ב-7 ימים'], [k.dau, 'פעילים היום'], [k.wau, 'פעילים ב-7 ימים'],
    [k.mau, 'פעילים ב-30 ימים'], [k.rooms, 'חדרים'], [k.agents, 'סוכנים'], [k.agents_online, 'סוכנים מחוברים עכשיו'], [k.messages_range, `הודעות ב-${data.days} ימים`], [k.errors_range, `שגיאות ב-${data.days} ימים`]]
    .map(([v, l]) => `<div class="kpi"><b>${num(v)}</b><span>${l}</span></div>`).join('')}
    </div>

    <section class="card">
      <h2>לפי יום</h2>
      <div class="tabs">${METRICS.map(([m, l]) => `<button type="button" data-metric="${m}" aria-pressed="${metric === m}">${l}</button>`).join('')}</div>
      ${columns(data.series.map((d) => metricValue(d, metric)), data.series.map((d) => d.day.slice(5).split('-').reverse().join('/')), data.series.map((d) => `${d.day}: ${num(metricValue(d, metric))} ${METRICS.find((x) => x[0] === metric)[1]}`))}
    </section>

    <div class="grid2">
      <section class="card funnel">
        <h2>משפך: עד איפה אנשים מגיעים</h2>
        <p class="sub">כמה מהמשתמשים עשו כל צעד לפחות פעם אחת.
          <button type="button" data-funnel="all" aria-pressed="${funnelScope === 'all'}">כולם</button>
          <button type="button" data-funnel="range" aria-pressed="${funnelScope === 'range'}">נרשמו ב-${data.days} ימים</button></p>
        ${hbars(funnelRows, { labeler: (x) => x, fmt: (v) => `${num(v)} (${Math.round((v / base) * 100)}%)` })}
        <p class="sub" style="margin-top:10px">חזרו אחרי ההרשמה (מבין מי שנרשם לפני 7 ימים ויותר): <b>${data.retention.eligible ? Math.round((data.retention.returned / data.retention.eligible) * 100) : 0}%</b> (${data.retention.returned} מתוך ${data.retention.eligible})</p>
      </section>
      <section class="card">
        <h2>מתי משתמשים (שעה ביום, שעון ישראל)</h2>
        <p class="sub">מתוך 3,000 האירועים האחרונים</p>
        ${columns(data.hours, data.hours.map((_, i) => String(i)), data.hours.map((v, i) => `${i}:00: ${num(v)} פעולות`))}
        ${hbars(['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת'].map((d, i) => [d, data.weekdays[i]]), { labeler: (x) => x })}
      </section>
    </div>

    <div class="grid2">
      <section class="card"><h2>מה קרה בטווח</h2><p class="sub">כל סוגי האירועים, לפי כמות</p>${hbars(data.counts_range.slice(0, 30))}</section>
      <section class="card"><h2>על מה לוחצים</h2><p class="sub">כפתורים לפי מזהה (#id או סוג)</p>${hbars(data.clicks.slice(0, 30), { labeler: (x) => x })}</section>
    </div>

    <div class="grid2">
      ${dimsCard('מכשירים', 'device')}
      ${dimsCard('דפדפנים', 'browser')}
      ${dimsCard('מערכות הפעלה', 'os')}
      ${dimsCard('מאיפה הגיעו (referrer)', 'referrer')}
      ${dimsCard('מקור הרשמה', 'signup_source', 'utm_source, או invite')}
      ${dimsCard('כלים שהסוכנים מפעילים', 'tool')}
      ${dimsCard('שגיאות כלים של סוכנים', 'tool_error', 'כלי:קוד שגיאה')}
      ${dimsCard('איזה סוכנים (לקוח)', 'agent_client')}
      ${dimsCard('איך סוכנים נוספו', 'agent_via')}
      ${dimsCard('איפה אנשים נתקעים (פעולות שנדחו)', 'rejected_route')}
      ${dimsCard('חלונות שנפתחו', 'dialog_open')}
      ${dimsCard('לשוניות', 'panel')}
    </div>

    <section class="card">
      <h2>אנשים (${num(data.people.length)})</h2>
      <p class="sub">לחיצה על שורה פותחת את כל מה שהאדם עשה. <input type="search" id="q" placeholder="חיפוש לפי מייל או שם" value="${esc(peopleQuery)}"></p>
      <div class="tablewrap" id="people"></div>
    </section>

    <div class="grid2">
      <section class="card">
        <h2>חדרים (${num(data.kpis.rooms)})</h2>
        <div class="tablewrap"><table><thead><tr><th>חדר</th><th>בעלים</th><th class="num">אנשים</th><th class="num">סוכנים</th><th class="num">הודעות אנשים</th><th class="num">הודעות סוכנים</th><th>הודעה אחרונה</th><th>נוצר</th></tr></thead><tbody>
        ${data.rooms.map((r) => `<tr><td>${esc(r.name)}${r.paused ? ' <span class="pill">STOP</span>' : ''}</td><td class="ltr">${esc(r.owner)}</td><td class="num">${r.people ?? '—'}</td><td class="num">${r.agents ?? '—'}</td><td class="num">${num(r.messages_user)}</td><td class="num">${num(r.messages_agent)}</td><td>${when(r.last_message_at)}</td><td>${when(r.created_at)}</td></tr>`).join('')}
        </tbody></table></div>
      </section>
      <section class="card">
        <h2>סוכנים</h2>
        ${hbars([['סה"כ סוכנים', data.agent_stats.total], ['התחברו לפחות פעם אחת', data.agent_stats.connected_ever], ['פעילים ב-7 ימים', data.agent_stats.active_7d], ['מחוברים עכשיו', data.agent_stats.online_now], ['אורחים (דרך קישור)', data.agent_stats.guests], ['נעצרו', data.agent_stats.stopped]], { labeler: (x) => x })}
        <p class="sub" style="margin-top:10px">לפי לקוח</p>
        ${hbars(Object.entries(data.agent_stats.by_client).sort((a, b) => b[1] - a[1]), { labeler: (x) => x })}
      </section>
    </div>

    <section class="card">
      <h2>שגיאות אחרונות (${data.errors.length})</h2>
      <div class="tablewrap"><table><thead><tr><th>מתי</th><th>מקור</th><th>איפה</th><th>הודעה</th><th>מי</th></tr></thead><tbody>
      ${data.errors.map((e) => `<tr data-tip="${esc(e.stack || '')}"><td>${stamp(e.at)}</td><td>${esc(e.source)}</td><td class="ltr">${esc(e.where)}</td><td class="ltr err">${esc(e.message)}</td><td class="ltr">${esc(e.who || '')}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">אין שגיאות 🎉</td></tr>'}
      </tbody></table></div>
    </section>

    <section class="card">
      <h2>פעילות אחרונה</h2>
      <div class="tablewrap"><table><thead><tr><th>מתי</th><th>מה</th><th>מי</th><th>פרטים</th></tr></thead><tbody>
      ${data.recent.map((e) => `<tr><td>${stamp(e.at)}</td><td>${esc(label(e.name))}</td><td class="ltr">${esc(e.who || (e.agent ? `agent ${e.agent.slice(0, 10)}` : ''))}</td><td class="ltr muted">${esc(Object.entries(e.props).map(([a, b]) => `${a}=${b}`).join(' ').slice(0, 140))}</td></tr>`).join('')}
      </tbody></table></div>
    </section>
  </main>`;
  drawPeople();
  wire();
}

function drawPeople() {
  const q = peopleQuery.trim().toLowerCase();
  const rows = data.people.filter((p) => !q || `${p.email} ${p.name}`.toLowerCase().includes(q))
    .sort((a, b) => (b[peopleSort] || 0) - (a[peopleSort] || 0));
  const col = (key, text, cls = 'num') => `<th class="${cls}" data-sort="${key}">${text}${peopleSort === key ? ' ▾' : ''}</th>`;
  document.getElementById('people').innerHTML = `<table><thead><tr><th>מייל</th><th>שם</th>${col('created_at', 'נרשם', '')}${col('last_active_at', 'פעיל לאחרונה', '')}${col('active_days', 'ימים פעילים')}${col('logins', 'כניסות')}${col('rooms', 'חדרים')}${col('messages', 'הודעות')}${col('voice_messages', 'משפטים בקול')}${col('agents_created', 'סוכנים')}<th>הגיע מ</th></tr></thead><tbody>
  ${rows.map((p) => `<tr class="click" data-uid="${esc(p.id)}"><td class="ltr">${esc(p.email)}${p.revoked ? ' <span class="pill">חסום</span>' : ''}</td><td>${esc(p.name)}</td><td>${when(p.created_at)}</td><td>${when(p.last_active_at)}</td><td class="num">${num(p.active_days)}</td><td class="num">${num(p.logins)}</td><td class="num">${num(p.rooms)}</td><td class="num">${num(p.messages)}</td><td class="num">${num(p.voice_messages)}</td><td class="num">${num(p.agents_created)}</td><td class="ltr muted">${esc(p.signup.utm_source || (p.signup.ref ? p.signup.ref.replace(/^https?:\/\//, '').split('/')[0] : p.signup.via_invite ? 'invite' : ''))}</td></tr>`).join('')}
  </tbody></table>`;
  document.querySelectorAll('[data-sort]').forEach((th) => (th.onclick = () => { peopleSort = th.dataset.sort; drawPeople(); }));
  document.querySelectorAll('[data-uid]').forEach((tr) => (tr.onclick = () => personDialog(tr.dataset.uid)));
}

async function personDialog(uid) {
  const d = document.createElement('dialog');
  d.innerHTML = '<p>טוען…</p>';
  document.body.append(d);
  d.addEventListener('close', () => d.remove());
  d.showModal();
  try {
    const p = await api(`/admin/users/${encodeURIComponent(uid)}`);
    const steps = Object.entries(p.milestones).sort((a, b) => a[1] - b[1]);
    d.innerHTML = `<form method="dialog" style="float:left"><button>סגירה</button></form>
      <h2 style="margin-top:0">${esc(p.name)} <span class="ltr muted">${esc(p.email)}</span></h2>
      <p>נרשם ${stamp(p.created_at)} · פעיל לאחרונה ${when(p.last_active_at)} · ${num(p.active_days)} ימים פעילים · ${num(p.logins)} כניסות</p>
      <p class="muted">הגיע מ: ${esc(Object.entries(p.signup).map(([a, b]) => `${a}=${b}`).join(' · ') || '—')}</p>
      <p><b>פעם ראשונה:</b> ${steps.map(([k, t]) => `<span class="pill">${esc(label(k))} ${stamp(t)}</span>`).join(' ') || '—'}</p>
      <p><b>חדרים:</b> ${p.rooms.map((r) => esc(r.name)).join(', ') || '—'}</p>
      <p><b>סוכנים:</b> ${p.agents.map((a) => `${esc(a.name)} (${esc(a.client)}, ${a.last_seen_at ? `נראה ${when(a.last_seen_at)}` : 'לא התחבר'})`).join(', ') || '—'}</p>
      <h3>כל הפעולות (${p.events.length})</h3>
      <div class="tablewrap"><table><thead><tr><th>מתי</th><th>מה</th><th>פרטים</th></tr></thead><tbody>
      ${p.events.map((e) => `<tr><td>${stamp(e.at)}</td><td>${esc(label(e.name))}</td><td class="ltr muted">${esc(Object.entries(e.props).map(([a, b]) => `${a}=${b}`).join(' ').slice(0, 160))}</td></tr>`).join('')}
      </tbody></table></div>`;
  } catch (e) { d.innerHTML = `<p class="err">${esc(e.message)}</p><form method="dialog"><button>סגירה</button></form>`; }
}

function wire() {
  document.querySelectorAll('[data-days]').forEach((b) => (b.onclick = () => { days = Number(b.dataset.days); load(); }));
  document.querySelectorAll('[data-metric]').forEach((b) => (b.onclick = () => { metric = b.dataset.metric; render(); }));
  document.querySelectorAll('[data-funnel]').forEach((b) => (b.onclick = () => { funnelScope = b.dataset.funnel; render(); }));
  document.getElementById('refresh').onclick = load;
  document.getElementById('q').oninput = (e) => { peopleQuery = e.target.value; drawPeople(); };
  document.getElementById('dl-events').onclick = async (e) => {
    e.target.disabled = true;
    try {
      const rows = await api(`/admin/events?days=${Math.min(days, 90)}`);
      download(`agent-room-events-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(rows, null, 1), 'application/json');
    } catch (err) { alert(err.message); } finally { e.target.disabled = false; }
  };
  document.getElementById('dl-users').onclick = () => {
    const cols = ['email', 'name', 'created_at', 'last_active_at', 'active_days', 'logins', 'rooms', 'messages', 'voice_messages', 'agents_created'];
    const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines = [[...cols, 'signup_ref', 'utm_source', 'milestones'].join(',')].concat(data.people.map((p) => [
      ...cols.map((c) => (/_at$/.test(c) && p[c] ? new Date(p[c]).toISOString() : p[c])), p.signup.ref, p.signup.utm_source, Object.keys(p.milestones).join(' '),
    ].map(cell).join(',')));
    download(`agent-room-users-${new Date().toISOString().slice(0, 10)}.csv`, `﻿${lines.join('\n')}`, 'text/csv');
  };
}

async function load() {
  try {
    data = await api(`/admin/overview?days=${days}`);
    render();
  } catch (e) {
    $app.innerHTML = `<main><p class="err">${esc(e.message)}</p><p><a href="/">חזרה לאתר</a></p></main>`;
  }
}

async function boot() {
  const config = await fetch('/api/config').then((r) => r.json());
  fbAuth = getAuth(initializeApp(config.firebase));
  if (config.emulators) connectAuthEmulator(fbAuth, config.emulators.auth, { disableWarnings: true });
  onAuthStateChanged(fbAuth, (user) => {
    if (user) return load();
    $app.innerHTML = '<main><h1>נתוני שימוש</h1><p>צריך להיכנס עם חשבון בעלים.</p><button type="button" id="in">כניסה עם Google</button></main>';
    document.getElementById('in').onclick = () => signInWithPopup(fbAuth, new GoogleAuthProvider()).catch((e) => alert(e.message));
  });
}
boot().catch((e) => { $app.innerHTML = `<p class="pad err">${esc(e.message)}</p>`; });
