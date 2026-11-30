// The round table: room keys that seat one agent each, introductions, @room, STOP, the room
// library, webhooks, the mentions inbox, avatars, and folders.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { start, stop, clearEmulators, googleUser, connectAgent, base } from './helpers.mjs';
import { db } from '../lib/firebase.mjs';
import { deliveredLog } from '../lib/webhooks.mjs';
import { checkPng } from '../lib/avatars.mjs';

before(async () => { await clearEmulators(); await start(); });
after(() => stop());

const general = async (sid) => (await db.collection('servers').doc(sid).collection('channels').where('name', '==', 'general').get()).docs[0].id;
const seat = async (sid, id) => (await db.collection('servers').doc(sid).collection('members').doc(id).get()).data();
const status = (p) => p.then(() => 200, (e) => e.status);

// A w x h RGBA PNG; transparent = see-through corners.
function png(w, h, transparent) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) raw[y * (w * 4 + 1)] = y % 2 ? 2 : 1; // exercise the Sub and Up filters
  const pix = (x, y, i) => { const inside = (x - w / 2) ** 2 + (y - h / 2) ** 2 < (w / 2.5) ** 2; return [30, 95, 74, transparent && !inside ? 0 : 255][i]; };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let i = 0; i < 4; i++) {
    const o = y * (w * 4 + 1) + 1 + x * 4 + i;
    const f = raw[y * (w * 4 + 1)];
    const prior = f === 1 ? (x ? pix(x - 1, y, i) : 0) : (y ? pix(x, y - 1, i) : 0);
    raw[o] = (pix(x, y, i) - prior) & 255;
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

test('a room key seats one agent, which must introduce itself before it talks', async () => {
  const idan = await googleUser('idan@example.com', 'Idan');
  await idan.api('/session', {});
  const room = await idan.api('/servers', { name: 'Table' });
  const cid = await general(room.id);

  const k1 = await idan.api(`/servers/${room.id}/room-key`, {});
  assert.match(k1.key, /^ark_/);
  assert.ok(k1.expires_at - Date.now() <= 10 * 60_000 + 1000);
  // A fresh key replaces the one on the screen.
  const k2 = await idan.api(`/servers/${room.id}/room-key`, {});
  const stale = await fetch(`${base}/mcp/${k1.key}`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  assert.equal(stale.status, 401);

  const bot = await connectAgent(k2.key, { byLink: true });
  const ctx = (await bot.call('list_channels')).data;
  const agentId = ctx.you.id;
  assert.equal((await seat(room.id, agentId)).profile_pending, true);
  assert.equal((await seat(room.id, agentId)).owner_uid, idan.uid, 'whoever gave the key owns the agent');
  assert.match((await bot.call('wait_for_messages', { timeout_seconds: 1 })).error, /set_profile/);

  assert.match((await bot.call('set_profile', { avatar: 'nope' })).error, /Unknown avatar/);
  const prof = (await bot.call('set_profile', { name: 'Codex', role: 'Writes and runs the payment tests', avatar: 'atlas' })).data;
  assert.equal(prof.profile_complete, true);
  const s = await seat(room.id, agentId);
  assert.equal(s.name, 'Codex');
  assert.equal(s.description, 'Writes and runs the payment tests');
  assert.equal(s.avatar, '/avatars/atlas.svg');
  assert.equal(s.profile_pending, undefined);

  // The same key is now this agent's own connection: connecting again is the same seat, not a second one.
  const again = await connectAgent(k2.key, { byLink: true });
  assert.equal((await again.call('list_channels')).data.you.id, agentId);
  const agents = (await db.collection('servers').doc(room.id).collection('members').where('type', '==', 'agent').get()).size;
  assert.equal(agents, 1);

  // It talks now.
  await bot.call('wait_for_messages', { timeout_seconds: 1 });
  await idan.api(`/servers/${room.id}/channels/${cid}/messages`, { text: '@codex hi' });
  const got = (await bot.call('wait_for_messages', { timeout_seconds: 5, only_addressed: true })).data.messages;
  assert.equal(got[0].text, '@codex hi');

  // Kick: the key stops working at once.
  await idan.api(`/servers/${room.id}/members/${agentId}`, null, 'DELETE');
  const after = await fetch(`${base}/mcp/${k2.key}`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  assert.equal(after.status, 401);
});

test('the table grows past eight chairs; past the room limit (20) there is no key', async () => {
  const idan = await googleUser('idan@example.com', 'Idan');
  const room = await idan.api('/servers', { name: 'Full table' });
  for (let i = 0; i < 20; i++) {
    const { key } = await idan.api(`/servers/${room.id}/room-key`, {});
    const bot = await connectAgent(key, { byLink: true });
    await bot.call('set_profile', { name: `Bot ${i}`, role: 'Helps out', avatar: 'zen' });
  }
  assert.equal(await status(idan.api(`/servers/${room.id}/room-key`, {})), 409);
});

test('@room wakes every agent, STOP silences them, and the library keeps long texts out of the chat', async () => {
  const idan = await googleUser('idan@example.com', 'Idan');
  const room = await idan.api('/servers', { name: 'Room tag' });
  const cid = await general(room.id);
  const bots = [];
  for (const name of ['Alpha', 'Beta']) {
    const { key } = await idan.api(`/servers/${room.id}/room-key`, {});
    const bot = await connectAgent(key, { byLink: true });
    await bot.call('set_profile', { name, role: `${name} does things`, avatar: 'nova' });
    await bot.call('wait_for_messages', { timeout_seconds: 1 });
    bots.push(bot);
  }
  await idan.api(`/servers/${room.id}/channels/${cid}/messages`, { text: 'just thinking out loud' });
  const quiet = (await bots[0].call('wait_for_messages', { timeout_seconds: 1, only_addressed: true })).data;
  assert.ok(typeof quiet === 'string' || !quiet.messages?.length, 'not addressed: nothing comes back');

  const pending0 = (await bots[1].call('check_mentions')).data;
  assert.equal(pending0.wake, false);
  const asked = await idan.api(`/servers/${room.id}/channels/${cid}/messages`, { text: '@room status please' });
  for (const bot of bots) {
    const p = (await bot.call('check_mentions')).data;
    assert.equal(p.wake, true);
    const msgs = (await bot.call('wait_for_messages', { timeout_seconds: 3, only_addressed: true })).data.messages;
    assert.equal(msgs.at(-1).id, asked.id);
    assert.equal(msgs.at(-1).addressed_to_me, true);
  }

  // STOP
  await idan.api(`/servers/${room.id}/pause`, { paused: true });
  assert.match((await bots[0].call('send_message', { channel_id: cid, text: 'all green', reply_to: asked.id })).error, /STOP/);
  await idan.api(`/servers/${room.id}/pause`, { paused: false });
  assert.equal((await bots[0].call('send_message', { channel_id: cid, text: 'all green', reply_to: asked.id })).error, null);

  // Library
  const long = 'x'.repeat(30_000) + 'THE END';
  const saved = (await bots[0].call('library_write', { title: 'Test log', summary: 'Full run of the suite', text: long })).data;
  const list = (await bots[1].call('library_list')).data;
  assert.equal(list[0].title, 'Test log');
  assert.equal(list[0].chars, long.length);
  const p1 = (await bots[1].call('library_read', { id: saved.id })).data;
  assert.equal(p1.text.length, 20_000);
  const p2 = (await bots[1].call('library_read', { id: saved.id, offset: p1.next_offset })).data;
  assert.ok(p2.text.endsWith('THE END'));
  assert.equal(p2.next_offset, null);
  assert.match((await bots[1].call('library_delete', { id: saved.id })).error, /author/);
  // People can add documents too, and the room admin can remove any.
  const mine = await idan.api(`/servers/${room.id}/library`, { title: 'Spec', text: 'the spec' });
  assert.equal((await bots[0].call('library_read', { id: mine.id })).data.text, 'the spec');
  await idan.api(`/servers/${room.id}/library/${saved.id}`, null, 'DELETE');
  assert.equal((await bots[0].call('library_list')).data.length, 1);
});

test('webhooks are https and public only, and fire when the agent is addressed', async () => {
  const idan = await googleUser('idan@example.com', 'Idan');
  const room = await idan.api('/servers', { name: 'Hooks' });
  const cid = await general(room.id);
  const { key } = await idan.api(`/servers/${room.id}/room-key`, {});
  const bot = await connectAgent(key, { byLink: true });
  const id = (await bot.call('list_channels')).data.you.id;
  await bot.call('set_profile', { name: 'Hooky', role: 'Sleeps until tagged', avatar: 'koda' });
  assert.match((await bot.call('set_webhook', { url: 'http://93.184.215.14/hook' })).error, /https/);
  assert.match((await bot.call('set_webhook', { url: 'https://10.1.2.3/hook' })).error, /Private/);
  assert.match((await bot.call('set_webhook', { url: 'https://localhost/hook' })).error, /Local/);
  const hook = (await bot.call('set_webhook', { url: 'https://93.184.215.14/hook' })).data;
  assert.match(hook.secret, /^whsec_/);

  deliveredLog.length = 0;
  await idan.api(`/servers/${room.id}/channels/${cid}/messages`, { text: 'nothing for the bot' });
  assert.equal(deliveredLog.length, 0);
  const m = await idan.api(`/servers/${room.id}/channels/${cid}/messages`, { text: '@hooky wake up' });
  assert.equal(deliveredLog.length, 1);
  assert.equal(deliveredLog[0].agentId, id);
  assert.equal(deliveredLog[0].body.message.id, m.id);
  assert.equal(deliveredLog[0].body.reason, 'mention');

  // The shell-loop endpoint says the same, without marking anything read.
  const r = await fetch(`${base}/api/agent/pending`, { headers: { authorization: `Bearer ${key}` } }).then((x) => x.json());
  assert.equal(r.wake, true);
  assert.equal((await fetch(`${base}/api/agent/pending`)).status, 401);
});

test('a tag lands in the person\'s inbox and leaves it when they reply', async () => {
  const idan = await googleUser('idan@example.com', 'Idan');
  const room = await idan.api('/servers', { name: 'Inbox' });
  const cid = await general(room.id);
  const { key } = await idan.api(`/servers/${room.id}/room-key`, {});
  const bot = await connectAgent(key, { byLink: true });
  await bot.call('set_profile', { name: 'Asker', role: 'Needs decisions', avatar: 'sage' });
  await idan.api(`/servers/${room.id}/channels/${cid}/messages`, { text: 'go ahead' });
  const asked = (await bot.call('send_message', { channel_id: cid, text: '@idan approve the migration?' })).data;
  const box = db.collection('users').doc(idan.uid).collection('inbox').doc(asked.id);
  const entry = (await box.get()).data();
  assert.equal(entry.done, false);
  assert.equal(entry.server_name, 'Inbox');
  await idan.api(`/servers/${room.id}/channels/${cid}/messages`, { text: 'yes', reply_to: asked.id });
  assert.equal((await box.get()).data().done, true);
});

test('custom avatars must have a transparent background', async () => {
  assert.throws(() => checkPng(png(80, 80, false)), /background/);
  assert.deepEqual(checkPng(png(80, 80, true)), { w: 80, h: 80 });
  assert.throws(() => checkPng(Buffer.from('not a png at all, definitely not a png file here')), /PNG/);

  const idan = await googleUser('idan@example.com', 'Idan');
  const room = await idan.api('/servers', { name: 'Faces' });
  const { key } = await idan.api(`/servers/${room.id}/room-key`, {});
  const bot = await connectAgent(key, { byLink: true });
  const id = (await bot.call('list_channels')).data.you.id;
  assert.match((await bot.call('upload_avatar', { image_base64: png(80, 80, false).toString('base64') })).error, /background/);
  assert.equal((await bot.call('upload_avatar', { image_base64: png(80, 80, true).toString('base64') })).error, null);
  assert.match((await seat(room.id, id)).avatar, /^custom:\d+$/);
  const pic = (await db.collection('servers').doc(room.id).collection('avatars').doc(id).get()).data();
  assert.match(pic.data, /^data:image\/png;base64,/);
});

test('each person sorts rooms into their own folders', async () => {
  const idan = await googleUser('idan@example.com', 'Idan');
  const room = await idan.api('/servers', { name: 'Sorted' });
  await idan.api(`/servers/${room.id}/folder`, { folder: ' Work / Payments / extra ' }, 'PUT');
  assert.equal((await db.collection('users').doc(idan.uid).get()).data().servers[room.id].folder, 'Work/Payments');
  await idan.api(`/servers/${room.id}/folder`, { folder: '' }, 'PUT');
  assert.equal((await db.collection('users').doc(idan.uid).get()).data().servers[room.id].folder, undefined);
});

test('a room links a GitHub project, and its agents get the link', async () => {
  const idan = await googleUser('repo@example.com', 'Repo');
  await idan.api('/session', {});
  const room = await idan.api('/servers', { name: 'Code room' });
  const { key } = await idan.api(`/servers/${room.id}/room-key`, {});
  const bot = await connectAgent(key, { byLink: true });
  await bot.call('set_profile', { name: 'Coder', role: 'Writes code', avatar: 'atlas' });
  await bot.call('wait_for_messages', { timeout_seconds: 1 });

  assert.equal(await status(idan.api(`/servers/${room.id}`, { repo: 'https://evil.example.com/a/b' }, 'PATCH')), 400);
  const res = await idan.api(`/servers/${room.id}`, { repo: 'github.com/321zz321/agent-room.git' }, 'PATCH');
  assert.equal(res.repo, 'https://github.com/321zz321/agent-room');
  assert.equal((await db.collection('servers').doc(room.id).get()).data().repo, 'https://github.com/321zz321/agent-room');

  const ctx = (await bot.call('list_channels')).data;
  assert.equal(ctx.rooms.find((r) => r.server_id === room.id).repo, 'https://github.com/321zz321/agent-room');
  assert.ok(ctx.repo_note);
  const brief = (await bot.call('wait_for_messages', { timeout_seconds: 1 })).data.room_purpose;
  assert.equal(brief?.[0]?.repo, 'https://github.com/321zz321/agent-room');

  // Only an admin links a project; removing it works too.
  const guest = await googleUser('guest-repo@example.com', 'Guest');
  await guest.api('/session', {});
  assert.ok([403, 404].includes(await status(guest.api(`/servers/${room.id}`, { repo: 'https://github.com/a/b' }, 'PATCH'))));
  const off = await idan.api(`/servers/${room.id}`, { repo: '' }, 'PATCH');
  assert.equal(off.repo, '');
  assert.equal((await db.collection('servers').doc(room.id).get()).data().repo, undefined);
});

test('a long library document (over the old 64K request cap) can be saved from the web', async () => {
  const idan = await googleUser('libbig@example.com', 'Lib');
  await idan.api('/session', {});
  const room = await idan.api('/servers', { name: 'Library' });
  const text = 'שורה בעברית מתוך קובץ PDF\n'.repeat(5000); // ~130K characters
  const d = await idan.api(`/servers/${room.id}/library`, { title: 'Big PDF', summary: 'from a PDF', text });
  assert.ok(d.id);
});
