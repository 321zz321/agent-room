// Open sign-up, blocking, daily quotas and the usage analytics behind /admin.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, stop, clearEmulators, googleUser, connectAgent, base } from './helpers.mjs';
import { db } from '../lib/firebase.mjs';

process.env.SIGNUP_MODE = 'open';
process.env.QUOTA_ROOMS = '3';

before(async () => { await clearEmulators(); await start(); });
after(() => stop());

const status = (p) => p.then(() => 200, (e) => e.status);
const events = async (name) => (await db.collection('events').where('name', '==', name).get()).docs.map((d) => d.data());
const today = () => new Date().toISOString().slice(0, 10);

test('anyone with Google signs in, and what they do is recorded', async () => {
  const stranger = await googleUser('stranger@gmail.com', 'Stranger');
  const me = await stranger.api('/session', { meta: { ref: 'https://www.facebook.com/x', utm_source: 'fb', landing: '/' } });
  assert.equal(me.signup_mode, 'open');
  assert.equal(me.can_manage_access, false);
  const signup = await events('user_signup');
  assert.equal(signup.length, 1);
  assert.equal(signup[0].props.utm_source, 'fb');
  assert.equal(signup[0].props.email_domain, 'gmail.com');
  const user = (await db.collection('users').doc(stranger.uid).get()).data();
  assert.ok(user.milestones.signup);
  assert.equal(user.signup.ref, 'https://www.facebook.com/x');

  const room = await stranger.api('/servers', { name: 'Test room' });
  const chans = await db.collection('servers').doc(room.id).collection('channels').get();
  const general = chans.docs.find((c) => c.data().name === 'general');
  await stranger.api(`/servers/${room.id}/channels/${general.id}/messages`, { text: 'hello there' });

  const msg = await events('message_user');
  assert.equal(msg.length, 1);
  assert.equal(msg[0].props.chars, 11);
  assert.equal(msg[0].props.text, undefined, 'message text is never stored in analytics');
  assert.equal(msg[0].server_id, room.id);
  const day = (await db.collection('stats_daily').doc(today()).get()).data();
  assert.ok(day.counts.room_create >= 1 && day.counts.message_user >= 1 && day.counts.user_signup >= 1);
  assert.ok(day.active_users >= 1);
  const after = (await db.collection('users').doc(stranger.uid).get()).data();
  assert.ok(after.milestones.room_create && after.milestones.message);
  assert.equal(after.usage.message, 1);
  assert.equal((await db.collection('servers').doc(room.id).get()).data().stats.messages_user, 1);

  // An agent connecting for the first time.
  const { token } = await stranger.api(`/servers/${room.id}/agents`, { name: 'Helper', client: 'codex' });
  const bot = await connectAgent(token);
  await bot.call('list_channels');
  assert.equal((await events('agent_first_connect')).length, 1);
  assert.ok((await events('agent_tool')).some((e) => e.props.tool === 'list_channels'));
  assert.ok((await db.collection('users').doc(stranger.uid).get()).data().milestones.agent_connected);

  // Daily quota (3 rooms in this test, one used).
  await stranger.api('/servers', { name: 'r2' });
  await stranger.api('/servers', { name: 'r3' });
  assert.equal(await status(stranger.api('/servers', { name: 'r4' })), 429);
  assert.equal((await events('quota_hit')).length, 1);
});

test('the browser sends events; signed out only the landing funnel', async () => {
  const post = (body, token) => fetch(`${base}/api/events`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) }, body: JSON.stringify(body),
  }).then((r) => r.json());
  const anon = await post({ anon_id: 'abc', events: [{ name: 'page_view', props: { path_kind: '/home', ref: 'https://t.co/x' } }, { name: 'room_open' }, { name: 'BAD NAME' }] });
  assert.equal(anon.n, 1, 'room_open needs a signed-in user, bad names are dropped');
  const pv = await events('page_view');
  assert.equal(pv[0].anon_id, 'abc');
  const u = await googleUser('clicker@gmail.com', 'Clicker');
  await u.api('/session', {});
  const r = await post({ events: [{ name: 'voice_join', props: { provider: 'browser', nested: { x: 1 } } }, { name: 'js_error', props: { message: 'boom', src: '/app.js' } }], clicks: { '#google': 2, 'panel:library': 1 } }, u.token);
  assert.equal(r.n, 2);
  const vj = await events('voice_join');
  assert.equal(vj[0].uid, u.uid);
  assert.equal(vj[0].props.nested, '[object Object]', 'props are flattened to strings');
  const errs = (await db.collection('errors').get()).docs.map((d) => d.data());
  assert.ok(errs.some((e) => e.message === 'boom' && e.source === 'client'));
  const day = (await db.collection('stats_daily').doc(today()).get()).data();
  assert.equal(day.clicks['#google'], 2);
  assert.equal(day.dims.referrer['t_co'], 1);
});

test('owners block people and read the dashboard; others cannot', async () => {
  const idan = await googleUser('idan@example.com', 'Idan');
  await idan.api('/session', {});
  const eve = await googleUser('eve@gmail.com', 'Eve');
  await eve.api('/session', {});
  assert.equal(await status(eve.api('/admin/overview')), 403);

  await idan.api('/access/eve%40gmail.com', null, 'DELETE');
  const again = await googleUser('eve@gmail.com', 'Eve');
  assert.equal(await status(again.api('/session', {})), 403, 'a blocked email cannot sign in');
  assert.ok((await idan.api('/access')).find((r) => r.email === 'eve@gmail.com' && r.blocked));
  await idan.api('/access', { email: 'eve@gmail.com' });
  assert.equal(await status((await googleUser('eve@gmail.com', 'Eve')).api('/session', {})), 200, 'unblocked');

  const o = await idan.api('/admin/overview?days=7');
  assert.ok(o.kpis.users >= 3);
  assert.equal(o.series.length, 7);
  assert.equal(o.funnel[0].step, 'signup');
  assert.ok(o.people.find((p) => p.email === 'stranger@gmail.com' && p.messages === 1));
  assert.ok(o.rooms.length >= 1);
  assert.ok(o.counts_range.find(([k]) => k === 'message_user'));
  const stranger = o.people.find((p) => p.email === 'stranger@gmail.com');
  const tl = await idan.api(`/admin/users/${stranger.id}`);
  assert.ok(tl.events.find((e) => e.name === 'room_create'));
  const ev = await idan.api('/admin/events?days=1');
  assert.ok(ev.length > 5 && ev.every((e) => e.iso));
});
