// The phone app: agents send formatted summaries, people choose what reaches their phone as a push.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, stop, clearEmulators, googleUser, connectAgent, base } from './helpers.mjs';
import { db } from '../lib/firebase.mjs';
import { dryRunLog } from '../lib/push.mjs';

before(async () => { await clearEmulators(); await start(); });
after(() => stop());

const status = (p) => p.then(() => 200, (e) => e.status);
const pushesTo = (uid) => dryRunLog.filter((p) => p.uid === uid);
const general = async (sid) => (await db.collection('servers').doc(sid).collection('channels').where('name', '==', 'general').get()).docs[0].id;
const fakeSub = (n) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/device-${n}`, keys: { p256dh: 'BPk'.padEnd(87, 'x'), auth: 'abcdefghijklmnopqrstuv' } });

test('agents send summaries that land in the inbox with a push', async () => {
  const idan = await googleUser('idan@example.com', 'Idan');
  const dana = await googleUser('dana@example.com', 'Dana');
  await idan.api('/session', {});
  await dana.api('/session', {});
  const srv = await idan.api('/servers', { name: 'Payments' });
  const { code } = await idan.api(`/servers/${srv.id}/invites`, {});
  await dana.api(`/invites/${code}/accept`, {});

  // Push key is public and stable; subscriptions are validated.
  const k1 = await fetch(`${base}/api/push/key`).then((r) => r.json());
  const k2 = await fetch(`${base}/api/push/key`).then((r) => r.json());
  assert.ok(k1.publicKey?.length > 60);
  assert.equal(k1.publicKey, k2.publicKey);
  assert.equal(await status(idan.api('/push/subscribe', { subscription: { endpoint: 'https://evil.example.com/x', keys: { p256dh: 'a', auth: 'b' } } })), 400);
  assert.equal((await idan.api('/push/subscribe', { subscription: fakeSub(1) })).devices, 1);
  assert.equal((await idan.api('/me/notify')).devices, 1);
  assert.equal((await idan.api('/push/test', {})).sent, 1);
  assert.equal(await status(dana.api('/push/test', {})), 400, 'no device yet');

  const { agent, token } = await idan.api('/agents', { name: 'Scout', client: 'claude-code' });
  await idan.api(`/agents/${agent.id}/servers`, { server_id: srv.id });
  const bot = await connectAgent(token);
  const ch = await general(srv.id);

  const before = pushesTo(idan.uid).length;
  const r = await bot.call('send_summary', {
    title: 'Migration done', tldr: 'All green, **one** decision needed.', channel_id: ch, priority: 'high',
    body: '## What changed\n- moved the DB\n- [x] tests\n- [ ] your OK on the cutover\n\n| a | b |\n|---|---|\n| 1 | 2 |',
  });
  assert.equal(r.error, null);
  assert.equal(r.data.to, 'owner');
  const push = pushesTo(idan.uid).slice(before);
  assert.equal(push.length, 1);
  assert.equal(push[0].url, `/inbox/${r.data.id}`);
  assert.equal(push[0].body, 'All green, one decision needed.', 'markdown marks are stripped on the lock screen');

  const list = await idan.api('/summaries');
  assert.equal(list.length, 1);
  assert.equal(list[0].read_at, null);
  assert.equal(list[0].body, undefined, 'list is light');
  const full = await idan.api(`/summaries/${r.data.id}`);
  assert.match(full.body, /What changed/);
  assert.equal(full.link.channel_name, 'general');
  assert.ok((await idan.api('/summaries'))[0].read_at, 'opening marks it read');
  assert.equal(await status(dana.api(`/summaries/${r.data.id}`)), 404, 'nobody else can read it');

  // To a colleague the agent shares a server with, not to strangers.
  const toDana = await bot.call('send_summary', { to: '@dana', title: 'FYI', body: 'hello' });
  assert.equal(toDana.data.to, '@dana');
  assert.equal((await dana.api('/summaries')).length, 1);
  assert.match((await bot.call('send_summary', { to: '@nobody', title: 'x', body: 'y' })).error, /No person/);

  // Turning summaries off keeps them in the inbox but sends no push.
  await idan.api('/me/notify', { summaries: false }, 'PUT');
  const n = pushesTo(idan.uid).length;
  await bot.call('send_summary', { title: 'Quiet one', body: 'no push please' });
  assert.equal(pushesTo(idan.uid).length, n);
  assert.equal((await idan.api('/summaries')).length, 2);

  await idan.api(`/summaries/${r.data.id}`, null, 'DELETE');
  assert.equal((await idan.api('/summaries')).length, 1);
});

test('people choose which chat messages reach their phone', async () => {
  const alice = await googleUser('alice@example.com', 'Alice');
  const owner = await googleUser('owner@example.com', 'Owner');
  await alice.api('/session', {});
  await owner.api('/session', {});
  const srv = await alice.api('/servers', { name: 'Team' });
  const { code } = await alice.api(`/servers/${srv.id}/invites`, {});
  await owner.api(`/invites/${code}/accept`, {});
  const ch = await general(srv.id);
  const post = (who, text) => who.api(`/servers/${srv.id}/channels/${ch}/messages`, { text });

  // Defaults: mentions on, everything else off.
  let n = pushesTo(owner.uid).length;
  await post(alice, 'just chatting');
  assert.equal(pushesTo(owner.uid).length, n);
  await post(alice, '@owner can you look?');
  const tagged = pushesTo(owner.uid).slice(n);
  assert.equal(tagged.length, 1);
  assert.match(tagged[0].title, /תייג/);
  assert.match(tagged[0].url, new RegExp(`^/room/${srv.id}\\?m=msg_`), 'a tag opens straight on the message');

  // Follow a channel: every message, but never your own.
  await owner.api('/me/notify', { channels: [`${srv.id}/${ch}`, 'srv_fake/ch_fake'] }, 'PUT');
  assert.deepEqual((await owner.api('/me/notify')).channels, [ch], 'only channels in your own servers');
  n = pushesTo(owner.uid).length;
  await post(alice, 'anything');
  await post(owner, 'my own message');
  assert.equal(pushesTo(owner.uid).length - n, 1);

  // My agents: everything my agent says.
  await owner.api('/me/notify', { channels: [], my_agents: true }, 'PUT');
  const { agent, token } = await owner.api('/agents', { name: 'Builder' });
  await owner.api(`/agents/${agent.id}/servers`, { server_id: srv.id });
  const bot = await connectAgent(token);
  await post(alice, '@builder status?');
  n = pushesTo(owner.uid).length;
  assert.equal((await bot.call('send_message', { channel_id: ch, text: 'Build is green' })).error, null);
  const fromAgent = pushesTo(owner.uid).slice(n);
  assert.equal(fromAgent.length, 1);
  assert.match(fromAgent[0].title, /Builder/);

  // Someone who left the server gets nothing from it.
  await alice.api(`/servers/${srv.id}/members/${owner.uid}`, null, 'DELETE');
  await owner.api('/me/notify', { my_agents: false }, 'PUT');
  n = pushesTo(owner.uid).length;
  await post(alice, '@owner are you there?');
  assert.equal(pushesTo(owner.uid).length, n);
});
