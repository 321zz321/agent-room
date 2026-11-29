// The owner's usage dashboard (/admin): everything collected by analytics.mjs, summed up.
// Only owners (ALLOWED_EMAILS) and access admins may read it, because it lists people's emails.
import { db } from './firebase.mjs';
import { AppError, canManageAccess, signupMode } from './core.mjs';
import { day } from './analytics.mjs';

const DAY_MS = 24 * 3600_000;

export async function requireOwner(user) {
  if (!(await canManageAccess(user.email))) throw new AppError(403, 'רק בעלי האתר רואים את נתוני השימוש');
}

const sumInto = (target, src = {}) => { for (const [k, v] of Object.entries(src)) if (typeof v === 'number') target[k] = (target[k] || 0) + v; return target; };
const sumDims = (target, src = {}) => { for (const [dim, m] of Object.entries(src)) sumInto(target[dim] ||= {}, m); return target; };
const top = (m = {}, n = 15) => Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, n);

// Steps of the funnel, in order, read from users/{uid}.milestones.
const FUNNEL = [
  ['signup', 'נרשמו'],
  ['room', 'יצרו חדר או הצטרפו לחדר'],
  ['message', 'כתבו הודעה'],
  ['agent_create', 'הוסיפו סוכן'],
  ['agent_connected', 'סוכן שלהם התחבר בפועל'],
  ['tagged_agent', 'תייגו סוכן'],
  ['voice', 'השתמשו בקול'],
  ['came_back', 'חזרו ביום אחר'],
];

export async function overview(user, { days = 30 } = {}) {
  await requireOwner(user);
  days = Math.min(Math.max(Number(days) || 30, 1), 365);
  const t = Date.now();
  const from = day(t - (days - 1) * DAY_MS);

  const [statsSnap, usersSnap, serversSnap, agentsSnap, eventsSnap, errorsSnap] = await Promise.all([
    db.collection('stats_daily').get(),
    db.collection('users').limit(5000).get(),
    db.collection('servers').limit(3000).get(),
    db.collection('agents').limit(5000).get(),
    db.collection('events').orderBy('at', 'desc').limit(3000).get(),
    db.collection('errors').orderBy('at', 'desc').limit(60).get(),
  ]);

  // ---- counters per day ----
  const byDay = new Map(statsSnap.docs.map((d) => [d.id, d.data()]));
  const series = [];
  const range = { counts: {}, dims: {}, clicks: {} };
  const allTime = {};
  for (const d of byDay.values()) sumInto(allTime, d.counts);
  for (let i = days - 1; i >= 0; i--) {
    const k = day(t - i * DAY_MS);
    const d = byDay.get(k) || {};
    series.push({ day: k, active_users: d.active_users || 0, active_agents: d.active_agents || 0, counts: d.counts || {} });
    sumInto(range.counts, d.counts);
    sumDims(range.dims, d.dims);
    sumInto(range.clicks, d.clicks);
  }

  // ---- people ----
  const users = usersSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
  const byUid = new Map(users.map((u) => [u.id, u]));
  const activeWithin = (ms) => users.filter((u) => u.last_active_at && t - u.last_active_at < ms).length;
  const people = users.map((u) => {
    const m = u.milestones || {};
    return {
      id: u.id, email: u.email, name: u.name, avatar: u.avatar || null, created_at: u.created_at || null, last_active_at: u.last_active_at || null,
      active_days: u.active_days || (u.created_at ? 1 : 0), logins: u.login_count || 0, rooms: Object.keys(u.servers || {}).length,
      messages: (u.usage?.message || 0), voice_messages: u.usage?.voice_message || 0, agents_created: u.usage?.agent_create || 0,
      milestones: m, signup: u.signup || {}, revoked: !!u.access_revoked,
    };
  }).sort((a, b) => (b.last_active_at || 0) - (a.last_active_at || 0));

  const reached = (u, step) => {
    const m = u.milestones || {};
    if (step === 'signup') return true;
    if (step === 'room') return !!(m.room_create || m.room_join);
    if (step === 'voice') return !!(m.voice || m.voice_message || m.voice_join);
    if (step === 'came_back') return (u.active_days || 1) >= 2;
    return !!m[step];
  };
  const cohort = people.filter((u) => !u.created_at || u.created_at >= t - days * DAY_MS);
  const funnel = FUNNEL.map(([step, label]) => ({ step, label, all: people.filter((u) => reached(u, step)).length, range: cohort.filter((u) => reached(u, step)).length }));

  // Came back within 7 days of signing up, for people who signed up at least 7 days ago.
  const old = people.filter((u) => u.created_at && u.created_at < t - 7 * DAY_MS);
  const retention = { eligible: old.length, returned: old.filter((u) => u.active_days >= 2).length };

  // ---- rooms ----
  const rooms = serversSnap.docs.map((d) => {
    const r = d.data();
    const owner = byUid.get(r.created_by);
    return {
      id: d.id, name: r.name, created_at: r.created_at || null, owner: owner?.email || r.created_by,
      messages_user: r.stats?.messages_user || 0, messages_agent: r.stats?.messages_agent || 0, last_message_at: r.stats?.last_message_at || null,
      paused: !!r.paused,
    };
  }).sort((a, b) => (b.messages_user + b.messages_agent) - (a.messages_user + a.messages_agent));
  await Promise.all(rooms.slice(0, 40).map(async (r) => {
    const members = await db.collection('servers').doc(r.id).collection('members').get();
    r.people = members.docs.filter((m) => m.data().type === 'user').length;
    r.agents = members.docs.filter((m) => m.data().type === 'agent').length;
  }));

  // ---- agents ----
  const agents = agentsSnap.docs.map((d) => d.data());
  const agentStats = {
    total: agents.length,
    connected_ever: agents.filter((a) => a.first_connected_at || a.last_seen_at).length,
    online_now: agents.filter((a) => a.status === 'active' && a.last_seen_at && t - a.last_seen_at < 2 * 60_000).length,
    active_7d: agents.filter((a) => a.last_seen_at && t - a.last_seen_at < 7 * DAY_MS).length,
    guests: agents.filter((a) => a.guest).length,
    stopped: agents.filter((a) => a.status === 'stopped').length,
    by_client: agents.reduce((m, a) => ((m[a.client || 'other'] = (m[a.client || 'other'] || 0) + 1), m), {}),
  };

  // ---- recent activity and when people use it (Israel time) ----
  const events = eventsSnap.docs.map((d) => d.data());
  const hours = Array(24).fill(0);
  const weekdays = Array(7).fill(0);
  const hourFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Jerusalem', hour: 'numeric', hourCycle: 'h23', weekday: 'short' });
  const WD = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  for (const e of events) {
    if (!e.uid || e.source === 'client' && e.name === 'heartbeat') continue;
    const parts = Object.fromEntries(hourFmt.formatToParts(new Date(e.at)).map((p) => [p.type, p.value]));
    hours[Number(parts.hour) % 24]++;
    weekdays[WD[parts.weekday] ?? 0]++;
  }
  const who = (uid) => (uid && byUid.get(uid)?.email) || null;
  const recent = events.slice(0, 200).map((e) => ({ at: e.at, name: e.name, who: who(e.uid) || (e.anon_id ? `anon:${String(e.anon_id).slice(0, 6)}` : null), agent: e.agent_id || null, room: e.server_id || null, props: e.props || {}, source: e.source }));
  const errors = errorsSnap.docs.map((d) => ({ ...d.data(), who: who(d.data().uid) }));

  return {
    generated_at: t, days, from, signup_mode: signupMode(),
    kpis: {
      users: users.length,
      new_today: users.filter((u) => u.created_at && day(u.created_at) === day(t)).length,
      new_7d: users.filter((u) => u.created_at && t - u.created_at < 7 * DAY_MS).length,
      new_range: cohort.length,
      dau: byDay.get(day(t))?.active_users || 0,
      wau: activeWithin(7 * DAY_MS), mau: activeWithin(30 * DAY_MS),
      rooms: rooms.length, agents: agents.length, agents_online: agentStats.online_now,
      messages_range: (range.counts.message_user || 0) + (range.counts.message_agent || 0),
      errors_range: (range.counts.error_server || 0) + (range.counts.error_client || 0),
    },
    series, counts_range: top(range.counts, 80), counts_all: top(allTime, 80),
    dims: Object.fromEntries(Object.entries(range.dims).map(([k, m]) => [k, top(m, 20)])),
    clicks: top(range.clicks, 40),
    funnel, retention, people, rooms: rooms.slice(0, 200), agent_stats: agentStats,
    hours, weekdays, recent, errors,
  };
}

// Raw events for a period, to download and analyse elsewhere (e.g. hand the JSON to Claude).
export async function exportEvents(user, { days = 7, name } = {}) {
  await requireOwner(user);
  days = Math.min(Math.max(Number(days) || 7, 1), 90);
  const since = Date.now() - days * DAY_MS;
  const snap = await db.collection('events').where('at', '>=', since).orderBy('at', 'desc').limit(20000).get();
  const users = new Map((await db.collection('users').get()).docs.map((d) => [d.id, d.data().email]));
  return snap.docs.map((d) => d.data()).filter((e) => !name || e.name === name)
    .map(({ expire_at, ...e }) => ({ ...e, email: e.uid ? users.get(e.uid) || null : null, iso: new Date(e.at).toISOString() }));
}

// One person's story: profile, rooms and their last events.
export async function userTimeline(user, uid) {
  await requireOwner(user);
  const u = (await db.collection('users').doc(uid).get()).data();
  if (!u) throw new AppError(404, 'No such user');
  const ev = await db.collection('events').where('uid', '==', uid).limit(1000).get();
  const events = ev.docs.map((d) => d.data()).sort((a, b) => b.at - a.at).slice(0, 300)
    .map((e) => ({ at: e.at, name: e.name, room: e.server_id, agent: e.agent_id, props: e.props || {}, source: e.source }));
  const agents = (await db.collection('agents').where('owner_uid', '==', uid).get()).docs.map((d) => {
    const a = d.data();
    return { id: d.id, name: a.name, client: a.client, status: a.status, created_at: a.created_at, last_seen_at: a.last_seen_at || null };
  });
  return {
    id: uid, email: u.email, name: u.name, created_at: u.created_at, last_active_at: u.last_active_at, active_days: u.active_days || 1,
    logins: u.login_count || 0, signup: u.signup || {}, milestones: u.milestones || {}, usage: u.usage || {},
    rooms: Object.entries(u.servers || {}).map(([id, r]) => ({ id, name: r.name, role: r.role })), agents, events,
  };
}
