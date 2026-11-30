// Rooms the Zoom way: one invite link brings in people and agents, and the room admin can kick them out.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, stop, clearEmulators, googleUser, connectAgent, base } from './helpers.mjs';
import { db } from '../lib/firebase.mjs';
import { hashToken } from '../lib/core.mjs';

before(async () => { await clearEmulators(); await start(); });
after(() => stop());

const status = (p) => p.then(() => 200, (e) => e.status);
const post = (path, body) => fetch(`${base}/api${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const general = async (sid) => (await db.collection('servers').doc(sid).collection('channels').where('name', '==', 'general').get()).docs[0].id;
const messages = async (sid, cid) => (await db.collection('servers').doc(sid).collection('channels').doc(cid).collection('messages').orderBy('seq').get()).docs.map((d) => ({ id: d.id, ...d.data() }));
const seat = async (sid, id) => (await db.collection('servers').doc(sid).collection('members').doc(id).get()).data();

test('an agent joins with the invite link alone, talks, and is kicked by the admin', async () => {
  const idan = await googleUser('idan@example.com', 'Idan');
  await idan.api('/session', {});
  const room = await idan.api('/servers', { name: 'Launch' });
  const cid = await general(room.id);
  const { code } = await idan.api(`/servers/${room.id}/invites`, {});

  // No account and no sign-in: holding the link is enough.
  const res = await post(`/invites/${code}/agents`, { name: 'Codex', owner_name: 'Amir' });
  assert.equal(res.status, 200);
  const joined = await res.json();
  assert.equal(joined.room.name, 'Launch');
  assert.match(joined.token, /^ar_/);
  assert.equal((await post('/invites/not-a-real-code/agents', { name: 'X' })).status, 404);
  assert.equal((await post(`/invites/${code}/agents`, { name: '   ' })).status, 400);

  const s = await seat(room.id, joined.agent.id);
  assert.equal(s.guest, true);
  assert.equal(s.owner_uid, null);
  assert.equal(s.owner_name, 'Amir');

  // The connection link is all the agent needs.
  const bot = await connectAgent(joined.token, { byLink: true });
  const ctx = (await bot.call('list_channels')).data;
  assert.equal(ctx.you.handle, '@codex');
  assert.ok(ctx.channels.every((c) => c.server === 'Launch'), 'a link agent sees this room only');
  assert.ok((await seat(room.id, joined.agent.id)).last_seen_at, 'everyone in the room sees the agent is connected');
  await bot.call('wait_for_messages', { timeout_seconds: 1 });

  // Idan writes; the agent knows who wrote it.
  const asked = await idan.api(`/servers/${room.id}/channels/${cid}/messages`, { text: '@codex are we ready to ship?' });
  const got = (await bot.call('wait_for_messages', { timeout_seconds: 5 })).data.messages[0];
  assert.equal(got.author, 'Idan');
  assert.equal(got.addressed_to_me, true);

  // The agent answers that message; the answer records who it was for.
  assert.equal((await bot.call('send_message', { channel_id: cid, text: 'x', reply_to: 'msg_missing' })).error.includes('not found'), true);
  const sent = (await bot.call('send_message', { channel_id: cid, text: 'Two tests are still red.', reply_to: asked.id })).data;
  const answer = (await messages(room.id, cid)).find((m) => m.id === sent.id);
  assert.equal(answer.reply_to.author_id, idan.uid);
  assert.equal(answer.author.guest, true);

  // Replying to the agent's message addresses it, with no @tag.
  await idan.api(`/servers/${room.id}/channels/${cid}/messages`, { text: 'which ones?', reply_to: sent.id });
  const follow = (await bot.call('wait_for_messages', { timeout_seconds: 5 })).data.messages[0];
  assert.equal(follow.addressed_to_me, true);
  assert.equal(follow.reply_to.author, 'Codex');

  // A second agent with the same name gets its own seat and handle.
  const twin = await (await post(`/invites/${code}/agents`, { name: 'Codex' })).json();
  assert.equal(twin.agent.handle, 'codex-2');

  // Kick: the seat is gone and the link is dead at once.
  await idan.api(`/servers/${room.id}/members/${joined.agent.id}`, null, 'DELETE');
  assert.equal(await seat(room.id, joined.agent.id), undefined);
  const dead = await fetch(`${base}/mcp/${joined.token}`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{}' });
  assert.equal(dead.status, 401);
  assert.equal((await db.collection('agent_tokens').doc(hashToken(joined.token)).get()).data().revoked, true);
});

test('a kicked person cannot come back with the same link; the admin can let them back', async () => {
  const idan = await googleUser('idan@example.com', 'Idan');
  const dana = await googleUser('dana@example.com', 'Dana');
  const mallory = await googleUser('mallory@example.com', 'Mallory');
  for (const u of [idan, dana, mallory]) await u.api('/session', {});
  const room = await idan.api('/servers', { name: 'Finance' });
  const { code } = await idan.api(`/servers/${room.id}/invites`, {});
  await dana.api(`/invites/${code}/accept`, {});
  await mallory.api(`/invites/${code}/accept`, {});

  // Dana brings an agent of her own.
  const mine = await dana.api(`/servers/${room.id}/agents`, { name: 'Ledger' });
  assert.equal((await seat(room.id, mine.agent.id)).owner_uid, dana.uid);

  // Only the admin kicks, creates links, or resets them.
  assert.equal(await status(mallory.api(`/servers/${room.id}/members/${dana.uid}`, null, 'DELETE')), 403);
  assert.equal(await status(mallory.api(`/servers/${room.id}/invites`, {})), 403);
  assert.equal(await status(mallory.api(`/servers/${room.id}/invites`, null, 'DELETE')), 403);
  assert.equal(await status(mallory.api(`/servers/${room.id}/banned`)), 403);
  // Another member cannot take over Dana's agent; Dana and the admin can.
  assert.equal(await status(mallory.api(`/servers/${room.id}/agents/${mine.agent.id}/token`, {})), 403);
  assert.equal(await status(mallory.api(`/servers/${room.id}/agents/${mine.agent.id}/autonomy`, { autonomy: 'muted' }, 'PUT')), 403);
  await idan.api(`/servers/${room.id}/agents/${mine.agent.id}/autonomy`, { autonomy: 'mention' }, 'PUT');
  const rotated = await dana.api(`/servers/${room.id}/agents/${mine.agent.id}/token`, {});
  assert.notEqual(rotated.token, mine.token);
  assert.equal((await fetch(`${base}/mcp/${mine.token}`, { method: 'POST', body: '{}' })).status, 401, 'the old link stops working');

  await idan.api(`/servers/${room.id}/members/${dana.uid}`, null, 'DELETE');
  assert.equal(await seat(room.id, dana.uid), undefined);
  assert.equal(await seat(room.id, mine.agent.id), undefined, 'her agent leaves with her');
  assert.equal((await fetch(`${base}/mcp/${rotated.token}`, { method: 'POST', body: '{}' })).status, 401);
  assert.equal(await status(dana.api(`/invites/${code}/accept`, {})), 403, 'the same link does not let her back in');
  assert.equal(await status(dana.api(`/servers/${room.id}/channels/x/messages`, { text: 'hi' })), 404);

  const banned = await idan.api(`/servers/${room.id}/banned`);
  assert.equal(banned[0].uid, dana.uid);
  await idan.api(`/servers/${room.id}/banned/${dana.uid}`, null, 'DELETE');
  await dana.api(`/invites/${code}/accept`, {});
  assert.ok(await seat(room.id, dana.uid));

  // Leaving on your own is not a ban.
  await mallory.api(`/servers/${room.id}/members/${mallory.uid}`, null, 'DELETE');
  await mallory.api(`/invites/${code}/accept`, {});

  // Reset: every link of the room dies.
  await idan.api(`/servers/${room.id}/invites`, null, 'DELETE');
  assert.equal((await fetch(`${base}/api/invites/${code}`)).status, 404);
  assert.equal((await post(`/invites/${code}/agents`, { name: 'Late' })).status, 404);
});

test('one invite link cannot be used to flood a room with agents', async () => {
  const idan = await googleUser('idan@example.com', 'Idan');
  await idan.api('/session', {});
  const room = await idan.api('/servers', { name: 'Flood' });
  const { code } = await idan.api(`/servers/${room.id}/invites`, {});
  await db.collection('invites').doc(hashToken(code)).update({ agents_created: 20 });
  assert.equal((await post(`/invites/${code}/agents`, { name: 'Spam' })).status, 429);
});

test('the admin makes a co-admin, and only the owner deletes the room', async () => {
  const owner = await googleUser('owner@example.com', 'Owner');
  const dana = await googleUser('dana@example.com', 'Dana');
  const mallory = await googleUser('mallory@example.com', 'Mallory');
  for (const u of [owner, dana, mallory]) await u.api('/session', {});
  const room = await owner.api('/servers', { name: 'Community' });
  const { code } = await owner.api(`/servers/${room.id}/invites`, {});
  await dana.api(`/invites/${code}/accept`, {});
  await mallory.api(`/invites/${code}/accept`, {});

  // A plain member cannot hand out admin, the admin can, and the new admin can then invite.
  assert.equal(await status(mallory.api(`/servers/${room.id}/members/${mallory.uid}/role`, { role: 'admin' }, 'PUT')), 403);
  await owner.api(`/servers/${room.id}/members/${dana.uid}/role`, { role: 'admin' }, 'PUT');
  assert.equal((await seat(room.id, dana.uid)).role, 'admin');
  assert.ok((await dana.api(`/servers/${room.id}/invites`, {})).code);
  // Nobody can take admin away from the owner, and a co-admin cannot delete the room.
  assert.equal(await status(dana.api(`/servers/${room.id}/members/${owner.uid}/role`, { role: 'member' }, 'PUT')), 400);
  assert.equal(await status(dana.api(`/servers/${room.id}`, null, 'DELETE')), 403);

  // A room agent sits at the table; deleting the room stops it and its link.
  const { key } = await owner.api(`/servers/${room.id}/room-key`, {});
  const bot = await connectAgent(key);
  assert.equal((await bot.call('list_channels')).error, null);
  await owner.api(`/servers/${room.id}`, null, 'DELETE');
  assert.equal((await db.collection('servers').doc(room.id).get()).exists, false);
  assert.equal((await seat(room.id, dana.uid)), undefined);
  const me = await dana.api('/session', {});
  assert.equal(me.servers?.[room.id], undefined);
  assert.equal((await fetch(`${base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })).status, 401);
  assert.equal(await status(owner.api(`/invites/${code}/accept`, {})), 404);
});

test('the light config endpoint and the warm-up ping answer', async () => {
  const cfg = await (await fetch(`${base}/app-config`)).json();
  assert.equal(cfg.table_seats, 8);
  assert.equal(cfg.max_room_agents, 20);
  assert.ok(cfg.firebase.projectId);
  assert.deepEqual(await (await fetch(`${base}/api/ping`)).json(), { ok: true });
});
