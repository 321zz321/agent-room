// HTTP API for the browser and the MCP endpoint, as one Web-standard handler (Netlify Functions v2).
// Browsers authenticate with their Firebase ID token; agents with their agent token.
import * as core from './core.mjs';
import * as admin from './admin.mjs';
import * as analytics from './analytics.mjs';
import { auth } from './firebase.mjs';
import { later, withRequest } from './later.mjs';
import * as room from './room.mjs';
import { createRoomKey, ROOM_KEY_TTL_MS } from './roomkeys.mjs';
import { SKILLS } from './skills.mjs';
import { useQuota, useSiteQuota } from './quota.mjs';

const { track, userStep } = analytics;

const json = (data, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } });

function webConfig() {
  if (process.env.FIREBASE_WEB_CONFIG) return JSON.parse(process.env.FIREBASE_WEB_CONFIG);
  const projectId = process.env.FIREBASE_PROJECT_ID || 'demo-agent-room';
  return { apiKey: 'demo-key', authDomain: `${projectId}.firebaseapp.com`, projectId };
}

// The signature check is local (Google's keys are cached). The "was this session revoked" check is one
// call to Firebase Auth; it runs alongside whatever the request loads next instead of before it.
async function verifyToken(request) {
  const token = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) throw new core.AppError(401, 'Not signed in');
  let decoded;
  try {
    decoded = await auth.verifyIdToken(token);
  } catch {
    throw new core.AppError(401, 'Session expired, sign in again');
  }
  const notRevoked = auth.getUser(decoded.uid).then((u) => {
    const validSince = u.tokensValidAfterTime ? Math.floor(Date.parse(u.tokensValidAfterTime) / 1000) : 0;
    if (u.disabled || decoded.auth_time < validSince) throw new core.AppError(401, 'Session expired, sign in again');
  }, () => { throw new core.AppError(401, 'Session expired, sign in again'); });
  notRevoked.catch(() => {}); // awaited by the caller; this only keeps an early rejection from going unhandled
  return { decoded, notRevoked };
}

// [method, pattern, handler(ctx)] — ctx: { user, body, params, url, request }
const routes = [
  ['GET', '/api/config', () => new Response(JSON.stringify({
    firebase: webConfig(),
    emulators: process.env.FIREBASE_AUTH_EMULATOR_HOST ? { auth: `http://${process.env.PUBLIC_AUTH_EMULATOR || process.env.FIREBASE_AUTH_EMULATOR_HOST}`, firestore: process.env.PUBLIC_FIRESTORE_EMULATOR || process.env.FIRESTORE_EMULATOR_HOST } : null,
    wait_max_seconds: Number(process.env.MCP_WAIT_MAX_SECONDS || 25),
    // Optional TURN server for people behind strict NATs, e.g. [{"urls":"turn:...","username":"..","credential":".."}]
    signup_mode: core.signupMode(),
    transcription: core.transcriptionProvider(), // 'assemblyai' when ASSEMBLYAI_API_KEY is set, else the browser's own
    live_summary: room.summaryEnabled(),
    table_seats: core.TABLE_SEATS,
    room_key_ttl_ms: ROOM_KEY_TTL_MS,
    ice_servers: process.env.ICE_SERVERS ? JSON.parse(process.env.ICE_SERVERS) : [{ urls: 'stun:stun.l.google.com:19302' }],
  }), {
    // The same for everyone and changes only with a deploy: Netlify's CDN answers it, so a page load
    // never waits for a cold function here. Browsers keep it a minute; the CDN until the next deploy.
    headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=60', 'netlify-cdn-cache-control': 'public, durable, s-maxage=3600, stale-while-revalidate=86400' },
  }), { public: true }],
  ['POST', '/api/session', ({ decoded, body, request }) => core.startSession(decoded, body.invite, { ...(body.meta || {}), ...analytics.deviceOf(request.headers.get('user-agent')) }), { raw: true }],
  ['PATCH', '/api/me', ({ user, body }) => core.updateProfile(user.uid, body), { ev: 'profile_update' }],
  ['GET', '/api/access', ({ user }) => core.listAccess(user)],
  ['POST', '/api/access', ({ user, body }) => core.grantAccess(user, body), { ev: 'access_grant' }],
  ['DELETE', '/api/access/:email', ({ user, params }) => core.revokeAccess(user, decodeURIComponent(params.email), auth), { ev: 'access_block' }],
  ['POST', '/api/me/revoke-sessions', ({ user }) => core.revokeAllSessions(user.uid, auth), { ev: 'sessions_revoke' }],

  ['POST', '/api/servers', ({ user, body }) => core.createServer(user.uid, body.name), { quota: 'rooms', ev: 'room_create', step: 'room_create' }],
  ['PATCH', '/api/servers/:sid', ({ user, params, body }) => room.updateRoom(user.uid, params.sid, body), { ev: 'room_update' }],
  ['PUT', '/api/servers/:sid/folder', ({ user, params, body }) => room.setFolder(user.uid, params.sid, body.folder), { ev: 'room_folder' }],
  ['POST', '/api/servers/:sid/room-key', ({ user, params }) => createRoomKey(user.uid, params.sid), { quota: 'invites', ev: 'room_key_create', step: 'room_key_create' }],
  ['POST', '/api/servers/:sid/pause', ({ user, params, body }) => room.setPaused(user.uid, params.sid, body.paused !== false), { ev: ({ body }) => (body.paused !== false ? 'room_stop' : 'room_resume') }],
  ['POST', '/api/servers/:sid/live-summary', async ({ user, params, body }) => {
    if (body.force) await useQuota(user.uid, 'summaries');
    const started = Date.now();
    const out = await room.liveSummary(user.uid, params.sid, { force: !!body.force });
    if (out?.at >= started) await track('live_summary', { uid: user.uid, sid: params.sid, props: { forced: !!body.force, chars: out.text?.length || 0 } });
    return out;
  }],
  ['POST', '/api/servers/:sid/library', async ({ user, params, body }) => {
    const me = await core.requireMember(params.sid, user.uid);
    return room.libraryWrite(params.sid, { type: 'user', id: user.uid, name: me.name }, { title: body.title, summary: body.summary, text: body.text });
  }, { quota: 'library', ev: 'library_write', step: 'library_write' }],
  ['PUT', '/api/servers/:sid/library/:id', async ({ user, params, body }) => {
    const me = await core.requireMember(params.sid, user.uid);
    return room.libraryWrite(params.sid, { type: 'user', id: user.uid, name: me.name }, { id: params.id, title: body.title, summary: body.summary, text: body.text });
  }, { quota: 'library', ev: 'library_edit' }],
  ['DELETE', '/api/servers/:sid/library/:id', async ({ user, params }) => {
    const me = await core.requireMember(params.sid, user.uid);
    return room.libraryDelete(params.sid, { type: 'user', id: user.uid, name: me.name }, params.id);
  }, { ev: 'library_delete' }],
  ['POST', '/api/me/inbox/:mid/done', ({ user, params }) => room.markMentionDone(user.uid, params.mid), { ev: 'mention_done' }],

  // Agents: a cheap "anything for me?" for a shell loop or a scheduled task (Bearer = the agent's token).
  ['GET', '/api/agent/pending', async ({ request, ip }) => {
    const token = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const agent = await core.agentByToken(token, ip);
    if (!agent) throw new core.AppError(401, 'Invalid agent token');
    await core.touchAgent(agent);
    await track('agent_poll', { agent: agent.id, raw: false });
    return room.pendingFor(agent);
  }, { public: true }],
  ['GET', '/api/skills/:name', async ({ params }) => {
    const md = SKILLS[params.name];
    if (!md) throw new core.AppError(404, 'No such skill');
    await track('skill_fetch', { raw: false, dims: { skill: params.name } });
    return new Response(md, { headers: { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'public, max-age=300' } });
  }, { public: true }],

  ['POST', '/api/servers/:sid/invites', ({ user, params }) => core.createInvite(params.sid, user.uid), { quota: 'invites', ev: 'invite_create', step: 'invite_create' }],
  ['DELETE', '/api/servers/:sid/invites', ({ user, params }) => core.resetInvites(params.sid, user.uid), { ev: 'invite_reset' }],
  ['GET', '/api/servers/:sid/banned', ({ user, params }) => core.listBanned(params.sid, user.uid)],
  ['DELETE', '/api/servers/:sid/banned/:uid', ({ user, params }) => core.unban(params.sid, user.uid, params.uid), { ev: 'unban' }],
  ['POST', '/api/servers/:sid/agents', ({ user, params, body }) => core.addRoomAgent(user.uid, params.sid, body), { quota: 'agents', ev: ({ body }) => ['agent_create', { via: 'room', client: body.client || 'other' }], step: 'agent_create' }],
  ['POST', '/api/servers/:sid/agents/:aid/token', ({ user, params }) => core.rotateRoomAgentToken(user.uid, params.sid, params.aid), { ev: 'agent_token_rotate' }],
  ['PUT', '/api/servers/:sid/agents/:aid/autonomy', ({ user, params, body }) => core.setRoomAutonomy(user.uid, params.sid, params.aid, body.autonomy), { ev: ({ body }) => ['agent_autonomy', { autonomy: body.autonomy }] }],
  ['DELETE', '/api/servers/:sid/members/:mid', ({ user, params }) => core.removeMember(params.sid, user.uid, params.mid), { ev: ({ params, user }) => ['member_remove', { self: params.mid === user.uid, agent: params.mid.startsWith('agt_') }] }],
  ['POST', '/api/servers/:sid/channels', ({ user, params, body }) => core.createChannel(params.sid, user.uid, body), { ev: ({ body }) => ['channel_create', { kind: body.kind || 'text' }] }],
  ['PATCH', '/api/servers/:sid/channels/:cid', ({ user, params, body }) => core.updateChannel(params.sid, params.cid, user.uid, body), { ev: 'channel_update' }],
  ['POST', '/api/servers/:sid/channels/:cid/transcription-token', async ({ user, params }) => {
    await core.requireMember(params.sid, user.uid);
    if (process.env.ASSEMBLYAI_API_KEY) await useSiteQuota('transcription');
    return core.transcriptionToken(user.uid, params.sid, params.cid);
  }, { quota: 'transcription', ev: 'voice_transcription_start', step: 'voice' }],
  ['POST', '/api/servers/:sid/channels/:cid/messages', async ({ user, params, body }) => {
    const m = await core.postUserMessage(user.uid, params.sid, params.cid, body);
    await room.clearAnsweredMention(user.uid, body.reply_to);
    return m;
  }, { quota: 'messages' }],
  ['PATCH', '/api/servers/:sid/channels/:cid/messages/:mid', ({ user, params, body }) => core.editMessage(user.uid, params.sid, params.cid, params.mid, body.text), { ev: 'message_edit' }],
  ['DELETE', '/api/servers/:sid/channels/:cid/messages/:mid', ({ user, params }) => core.deleteMessage(user.uid, params.sid, params.cid, params.mid), { ev: 'message_delete' }],
  ['POST', '/api/servers/:sid/channels/:cid/messages/:mid/reactions', async ({ user, params, body }) => {
    await core.requireMember(params.sid, user.uid);
    return core.toggleReaction(user.uid, params.sid, params.cid, params.mid, body.emoji);
  }, { ev: ({ body }) => ['reaction', { emoji: body.emoji }], step: 'reaction' }],

  ['GET', '/api/invites/:code', async ({ params }) => {
    const inv = await core.getInvite(params.code);
    await track('invite_view', { sid: inv.server_id });
    return { server_name: inv.server_name, invited_by: inv.created_by_name || null };
  }, { public: true }],
  // No account needed: holding the room's invite link is the permission, as with a meeting link.
  ['POST', '/api/invites/:code/agents', async ({ params, body, ip }) => {
    const out = await core.joinAgentByInvite(params.code, body, ip);
    await track('agent_create', { agent: out.agent.id, sid: out.room.id, props: { via: 'invite_link', guest: true, client: body.client || 'other' }, dims: { agent_via: 'invite_link' } });
    return out;
  }, { public: true }],
  ['POST', '/api/invites/:code/accept', ({ user, params }) => core.acceptInvite(params.code, user.uid), { ev: 'room_join', step: 'room_join' }],

  // The phone app: push notifications and the summaries inbox.
  ['GET', '/api/push/key', async () => ({ publicKey: (await (await import('./push.mjs')).vapidKeys()).publicKey }), { public: true }],
  ['POST', '/api/push/subscribe', ({ user, body, request }) => core.subscribePush(user.uid, body.subscription, request.headers.get('user-agent')), { ev: 'push_subscribe', step: 'push' }],
  ['POST', '/api/push/unsubscribe', ({ user, body }) => core.unsubscribePush(user.uid, body.endpoint), { ev: 'push_unsubscribe' }],
  ['POST', '/api/push/test', ({ user }) => core.testPush(user.uid), { ev: 'push_test' }],
  ['GET', '/api/me/notify', ({ user }) => core.getNotifyPrefs(user.uid)],
  ['PUT', '/api/me/notify', ({ user, body }) => core.setNotifyPrefs(user.uid, body), { ev: 'notify_prefs' }],
  ['GET', '/api/summaries', ({ user }) => core.listSummaries(user.uid)],
  ['GET', '/api/summaries/:id', ({ user, params }) => core.getSummary(user.uid, params.id), { ev: 'summary_open' }],
  ['DELETE', '/api/summaries/:id', ({ user, params }) => core.deleteSummary(user.uid, params.id), { ev: 'summary_delete' }],

  // Usage analytics: events the browser sends (page views, clicks, voice, errors). Works signed out
  // too, for the landing page funnel, with a smaller set of event names.
  ['POST', '/api/events', (ctx) => clientEvents(ctx), { public: true }],
  // The owner's dashboard.
  ['GET', '/api/admin/overview', ({ user, url }) => admin.overview(user, { days: url.searchParams.get('days') })],
  ['GET', '/api/admin/events', ({ user, url }) => admin.exportEvents(user, { days: url.searchParams.get('days'), name: url.searchParams.get('name') })],
  ['GET', '/api/admin/users/:uid', ({ user, params }) => admin.userTimeline(user, params.uid)],

  ['GET', '/api/agents', ({ user }) => core.agentsForOwner(user.uid)],
  ['POST', '/api/agents', ({ user, body }) => core.createAgent(user.uid, body), { quota: 'agents', ev: ({ body }) => ['agent_create', { via: 'personal', client: body.client || 'other' }], step: 'agent_create' }],
  ['PATCH', '/api/agents/:id', ({ user, params, body }) => core.updateAgent(user.uid, params.id, body), { ev: 'agent_update' }],
  ['POST', '/api/agents/:id/token', async ({ user, params }) => ({ token: await core.rotateAgentToken(user.uid, params.id) }), { ev: 'agent_token_rotate' }],
  ['POST', '/api/agents/:id/servers', ({ user, params, body }) => core.addAgentToServer(user.uid, params.id, body.server_id), { ev: 'agent_add_to_room' }],
  ['POST', '/api/agents/:id/stop', ({ user, params, body }) => core.setAgentStopped(user.uid, params.id, body.stopped !== false), { ev: ({ body }) => (body.stopped !== false ? 'agent_stop' : 'agent_resume') }],
  ['GET', '/api/agents/:id/autonomy', ({ user, params }) => core.agentAutonomy(user.uid, params.id)],
  ['PUT', '/api/agents/:id/autonomy', ({ user, params, body }) => core.setAutonomy(user.uid, params.id, body.server_id, body.channel_id, body.autonomy), { ev: ({ body }) => ['agent_autonomy', { autonomy: body.autonomy }] }],
  ['GET', '/api/agents/:id/activity', ({ user, params }) => core.agentActivity(user.uid, params.id)],
].map(([method, pattern, fn, opts = {}]) => ({
  method, pattern, fn, ...opts,
  re: new RegExp(`^${pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`),
}));

// ---------- events from the browser ----------

// Signed-out visitors may only send these (the landing page and sign-in funnel, and crashes).
const ANON_EVENTS = new Set(['page_view', 'signin_click', 'signin_error', 'signin_success', 'invite_page', 'js_error', 'perf', 'pwa_install', 'leave']);
const EVENT_NAME = /^[a-z][a-z0-9_]{1,39}$/;
const MAX_BATCH = 40;
const burst = new Map(); // key -> { minute, n }: a per-instance brake on floods
function overBurst(k, n, perMinute) {
  const m = Math.floor(Date.now() / 60_000);
  const cur = burst.get(k);
  if (!cur || cur.minute !== m) { burst.set(k, { minute: m, n }); if (burst.size > 50_000) burst.clear(); return n > perMinute; }
  cur.n += n;
  return cur.n > perMinute;
}

async function clientEvents({ body, request, ip }) {
  let uid = null;
  const token = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (token) uid = (await auth.verifyIdToken(token).catch(() => null))?.uid || null;
  const list = (Array.isArray(body.events) ? body.events : []).slice(0, MAX_BATCH)
    .filter((e) => e && EVENT_NAME.test(e.name || '') && (uid || ANON_EVENTS.has(e.name)));
  const clicks = uid && body.clicks && typeof body.clicks === 'object' ? body.clicks : null;
  if (!list.length && !clicks) return { ok: true, n: 0 };
  if (overBurst(uid || `ip:${ip || '?'}`, list.length, uid ? 240 : 60)) throw new core.AppError(429, 'Too many events');
  if (uid) await useQuota(uid, 'events', list.length || 1);
  // Nothing in the page waits on these writes: answer now, write after.
  await later(() => storeEvents({ uid, list, clicks, body, request }));
  return { ok: true, n: list.length };
}

async function storeEvents({ uid, list, clicks, body, request }) {
  const anon = typeof body.anon_id === 'string' ? body.anon_id.slice(0, 40) : null;
  const dev = analytics.deviceOf(request.headers.get('user-agent'));
  if (uid) await Promise.all([analytics.markActive(uid), analytics.touchUser(uid)]);
  for (const e of list) {
    const props = analytics.cleanProps(e.props);
    if (e.name === 'js_error') {
      await analytics.trackError({ where: props.src || props.path || 'browser', message: props.message, stack: props.stack, uid, status: 0, source: 'client', props: { ...dev, path: props.path, line: props.line } });
      continue;
    }
    const dims = e.name === 'page_view'
      ? { device: dev.device, browser: dev.browser, os: dev.os, referrer: analytics.hostOf(props.ref), utm_source: props.utm_source, path: props.path_kind, standalone: props.standalone ? 'app' : 'browser' }
      : e.name === 'panel' || e.name === 'dialog_open' ? { [e.name]: props.name }
      : {};
    await track(e.name, { uid, anon, source: 'client', props: { ...props, ...(e.name === 'page_view' && dev) }, dims });
    if (uid && ['voice_join', 'room_open', 'push_enable', 'library_open'].includes(e.name)) await userStep(uid, e.name, { count: e.name !== 'room_open' });
  }
  if (clicks) await analytics.addCounts('clicks', clicks);
}

// What a route records when it succeeds: opts.ev is an event name, or (ctx, result) => name | [name, props].
async function recordRoute(route, ctx, result) {
  const uid = ctx.user?.uid || null;
  const sid = ctx.params?.sid || null;
  let ev = typeof route.ev === 'function' ? route.ev(ctx, result) : route.ev;
  if (ev) {
    const [name, props] = Array.isArray(ev) ? ev : [ev, {}];
    await track(name, { uid, sid, props, dims: name === 'agent_create' ? { agent_via: props.via } : {} });
  }
  if (route.step && uid) await userStep(uid, route.step);
}

export function handle(request, { ip, waitUntil } = {}) {
  return withRequest(waitUntil, () => dispatch(request, { ip }));
}

async function dispatch(request, { ip }) {
  const url = new URL(request.url);
  if (url.pathname === '/mcp' || url.pathname.startsWith('/mcp/')) return (await import('./mcp.mjs')).handleMcp(request, { ip });

  let route, ctx;
  const started = Date.now();
  try {
    let params;
    for (const r of routes) {
      const m = r.method === request.method && url.pathname.match(r.re);
      if (m) { route = r; params = m.groups || {}; break; }
    }
    if (!route) return json({ error: 'Not found' }, 404);

    let body = {};
    if (!['GET', 'HEAD'].includes(request.method)) {
      const raw = await request.text();
      if (raw.length > 64_000) throw new core.AppError(413, 'Request too large');
      body = raw ? JSON.parse(raw) : {};
    }
    ctx = { body, params, url, request, ip };
    if (!route.public) {
      const { decoded, notRevoked } = await verifyToken(request);
      ctx.decoded = decoded;
      if (route.raw) await notRevoked;
      else {
        [ctx.user] = await Promise.all([core.getUser(decoded.uid), notRevoked]);
        await later(() => Promise.all([analytics.markActive(ctx.user.uid), analytics.touchUser(ctx.user.uid)]));
      }
    }
    if (route.quota && ctx.user) await useQuota(ctx.user.uid, route.quota);
    const result = await route.fn(ctx);
    if (route.ev || route.step) await later(() => recordRoute(route, ctx, result));
    const ms = Date.now() - started;
    if (ms > 8000) await later(() => track('slow_request', { uid: ctx.user?.uid || null, props: { route: route.pattern, method: route.method, ms } }));
    if (result instanceof Response) return result;
    return json(result ?? { ok: true });
  } catch (e) {
    if (e instanceof core.AppError) {
      // 4xx are counted per route, so the dashboard shows where people hit walls.
      if (route && e.status !== 401) await later(() => track('api_rejected', { uid: ctx?.user?.uid || ctx?.decoded?.uid || null, raw: e.status === 403 || e.status === 429, props: { route: route.pattern, method: route.method, status: e.status, message: e.message.slice(0, 160) }, dims: { rejected_route: `${route.method} ${route.pattern}` } }));
      return json({ error: e.message }, e.status);
    }
    if (e instanceof SyntaxError) return json({ error: 'Invalid JSON' }, 400);
    console.error(e);
    await analytics.trackError({ where: route ? `${route.method} ${route.pattern}` : url.pathname, message: e.message, stack: e.stack, uid: ctx?.user?.uid || null });
    return json({ error: 'Internal error' }, 500);
  }
}
