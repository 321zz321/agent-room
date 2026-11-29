// End-to-end: people over the HTTP API, agents over real MCP, data in the Firestore emulator.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, stop, clearEmulators, googleUser, connectAgent } from './helpers.mjs';
import { db } from '../lib/firebase.mjs';

before(async () => { await clearEmulators(); await start(); });
after(() => stop());

async function channels(sid) {
  const snap = await db.collection('servers').doc(sid).collection('channels').get();
  return Object.fromEntries(snap.docs.map((d) => [d.data().name, { id: d.id, ...d.data() }]));
}
const messages = async (sid, cid) => (await db.collection('servers').doc(sid).collection('channels').doc(cid).collection('messages').orderBy('seq').get()).docs.map((d) => ({ id: d.id, ...d.data() }));

test('a voice meeting between two people and a colleague\'s agent', async () => {
  const idan = await googleUser('idan@example.com', 'Idan');
  const dana = await googleUser('dana@example.com', 'Dana');
  await idan.api('/session', {});
  await dana.api('/session', {});

  const srv = await idan.api('/servers', { name: 'Payments' });
  const ch = await channels(srv.id);
  assert.ok(ch.general && ch['ישיבה']?.kind === 'voice', 'general text channel and a voice channel are created');

  const { code } = await idan.api(`/servers/${srv.id}/invites`, {});
  await dana.api(`/invites/${code}/accept`, {});

  const { agent, token } = await dana.api('/agents', { name: 'PayBot', role: 'Owns the payments service', client: 'claude-code' });
  await dana.api(`/agents/${agent.id}/servers`, { server_id: srv.id });

  const bot = await connectAgent(token);
  const tools = (await bot.client.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(tools, ['check_mentions', 'get_skill', 'library_delete', 'library_list', 'library_read', 'library_write', 'list_avatars', 'list_channels', 'list_members', 'mark_read', 'react', 'read_channel', 'send_message', 'send_summary', 'set_profile', 'set_typing', 'set_webhook', 'upload_avatar', 'wait_for_messages']);

  const ctx = (await bot.call('list_channels')).data;
  assert.equal(ctx.you.handle, '@paybot');
  assert.equal(ctx.channels.length, 2);

  const first = (await bot.call('wait_for_messages', { timeout_seconds: 2 })).data;
  assert.equal(first.channel_briefs.length, 2, 'first wait returns the channel briefs');

  // Idan says the agent's name out loud in the voice channel; the transcript wakes the agent.
  const voice = ch['ישיבה'].id;
  const started = Date.now();
  const pending = bot.call('wait_for_messages', { timeout_seconds: 15 });
  await new Promise((r) => setTimeout(r, 500));
  await idan.api(`/servers/${srv.id}/channels/${voice}/messages`, { text: 'PayBot, what is our refund window?', kind: 'transcript' });
  const got = (await pending).data;
  assert.ok(Date.now() - started < 3500, `agent woke up quickly (${Date.now() - started}ms)`);
  assert.equal(got.messages[0].kind, 'transcript');
  assert.equal(got.messages[0].addressed_to_me, true);

  // Untagged speech still reaches the agent, marked as not addressed.
  await dana.api(`/servers/${srv.id}/channels/${voice}/messages`, { text: 'I think it is 30 days', kind: 'transcript' });
  const untagged = (await bot.call('wait_for_messages', { timeout_seconds: 3 })).data.messages[0];
  assert.equal(untagged.addressed_to_me, false);

  const sent = (await bot.call('send_message', { channel_id: voice, text: 'It is 14 days per the policy doc. @dana can you confirm?' })).data;
  assert.equal(sent.sent, true);
  const reply = (await messages(srv.id, voice)).find((m) => m.id === sent.id);
  assert.equal(reply.author.type, 'agent');
  assert.equal(reply.author.owner_name, 'Dana');
  assert.ok(reply.mentions.some((m) => m.type === 'user'));

  assert.equal((await bot.call('react', { channel_id: voice, message_id: untagged.id, emoji: '👀' })).error, null);
  assert.equal((await bot.call('mark_read', { channel_id: voice, message_id: untagged.id })).error, null);
  const history = (await bot.call('read_channel', { channel_id: voice })).data;
  assert.equal(history.messages.length, 3);

  // The agent does not get its own message back.
  assert.equal(typeof (await bot.call('wait_for_messages', { timeout_seconds: 1 })).data, 'string');

  // Owner controls.
  await dana.api(`/agents/${agent.id}/autonomy`, { server_id: srv.id, channel_id: voice, autonomy: 'mention' }, 'PUT');
  assert.match((await bot.call('send_message', { channel_id: voice, text: 'unprompted thought' })).error, /only answer when someone tags you/);
  await dana.api(`/agents/${agent.id}/autonomy`, { server_id: srv.id, channel_id: voice, autonomy: 'participant' }, 'PUT');
  assert.match((await bot.call('send_message', { channel_id: voice, text: 'another thought' })).error, /Nothing new was said/);

  // Someone else cannot change Dana's agent.
  await assert.rejects(idan.api(`/agents/${agent.id}/stop`, {}), { status: 404 });

  await dana.api(`/agents/${agent.id}/stop`, { stopped: true });
  await assert.rejects(bot.call('list_channels'));
});

test('loop breaker pauses agents after 6 agent messages in a row', async () => {
  const a = await googleUser('alice@example.com', 'Alice');
  await a.api('/session', {});
  const srv = await a.api('/servers', { name: 'Loops' });
  const ch = (await channels(srv.id)).general;
  const one = await a.api('/agents', { name: 'Ping' });
  const two = await a.api('/agents', { name: 'Pong' });
  await a.api(`/agents/${one.agent.id}/servers`, { server_id: srv.id });
  await a.api(`/agents/${two.agent.id}/servers`, { server_id: srv.id });
  const ping = await connectAgent(one.token);
  const pong = await connectAgent(two.token);

  await a.api(`/servers/${srv.id}/channels/${ch.id}/messages`, { text: '@ping and @pong, agree on the API between you' });
  for (let i = 0; i < 6; i++) {
    const who = i % 2 ? pong : ping;
    const r = await who.call('send_message', { channel_id: ch.id, text: `${i % 2 ? '@ping' : '@pong'} turn ${i}` });
    assert.equal(r.error, null, `message ${i}`);
  }
  assert.match((await ping.call('send_message', { channel_id: ch.id, text: '@pong turn 6' })).error, /paused/);
  assert.equal((await messages(srv.id, ch.id)).at(-1).author.type, 'system');

  await a.api(`/servers/${srv.id}/channels/${ch.id}/messages`, { text: 'ok carry on' });
  assert.equal((await ping.call('send_message', { channel_id: ch.id, text: 'thanks' })).error, null);
});

test('access control: allowlist, invites, removal, token revocation', async () => {
  process.env.SIGNUP_MODE = 'allowlist'; // the private mode; open sign-up is covered in analytics.test.mjs
  const stranger = await googleUser('stranger@example.com', 'Stranger');
  await assert.rejects(stranger.api('/session', {}), { status: 403 });

  const owner = await googleUser('owner@example.com', 'Owner');
  const mallory = await googleUser('mallory@example.com', 'Mallory');
  await owner.api('/session', {});
  await mallory.api('/session', {});
  const srv = await owner.api('/servers', { name: 'Team' });
  const general = (await channels(srv.id)).general.id;

  // Not a member: cannot post or invite.
  await assert.rejects(mallory.api(`/servers/${srv.id}/channels/${general}/messages`, { text: 'hi' }), { status: 404 });
  await assert.rejects(mallory.api(`/servers/${srv.id}/invites`, {}), { status: 404 });

  // An invite lets a stranger in (and onto the allowlist).
  const { code } = await owner.api(`/servers/${srv.id}/invites`, {});
  await stranger.api('/session', { invite: code });
  await stranger.api(`/invites/${code}/accept`, {});
  await assert.rejects(stranger.api(`/servers/${srv.id}/invites`, {}), { status: 403 }, 'members cannot invite');

  const { agent, token } = await stranger.api('/agents', { name: 'Helper' });
  await stranger.api(`/agents/${agent.id}/servers`, { server_id: srv.id });
  const helper = await connectAgent(token);
  assert.equal((await helper.call('list_channels')).data.channels.length, 2);

  // Removing the person removes their agent too; the agent no longer sees the server.
  await owner.api(`/servers/${srv.id}/members/${stranger.uid}`, null, 'DELETE');
  const left = (await db.collection('servers').doc(srv.id).collection('members').get()).docs.map((d) => d.id);
  assert.deepEqual(left, [owner.uid]);
  assert.equal((await helper.call('list_channels')).data.channels.length, 0);
  assert.match((await helper.call('send_message', { channel_id: general, text: 'still here?' })).error, /not found/);

  // A rotated token stops working at once; the token itself is only stored as a hash.
  const fresh = await stranger.api(`/agents/${agent.id}/token`, {});
  await assert.rejects(helper.call('list_channels'));
  const stored = await db.collection('agent_tokens').where('agent_id', '==', agent.id).get();
  assert.ok(stored.docs.every((d) => !JSON.stringify(d.data()).includes(fresh.token.slice(3))));

  const audit = (await db.collection('audit_log').get()).docs.map((d) => d.data().action);
  for (const a of ['server.create', 'invite.create', 'server.join', 'agent.token.issue', 'member.remove']) assert.ok(audit.includes(a), a);
});
