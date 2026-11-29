// The access list: owners from ALLOWED_EMAILS, everyone else in Firestore, managed from the site.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, stop, clearEmulators, googleUser, connectAgent } from './helpers.mjs';
import { db } from '../lib/firebase.mjs';

process.env.SIGNUP_MODE = 'allowlist'; // this file tests the private mode; open sign-up is in analytics.test.mjs

before(async () => { await clearEmulators(); await start(); });
after(() => stop());

const status = (p) => p.then(() => 200, (e) => e.status);

test('owners add and remove people from the site, with no redeploy', async () => {
  const idan = await googleUser('idan@example.com', 'Idan');
  const me = await idan.api('/session', {});
  assert.equal(me.can_manage_access, true, 'env owners manage access');

  const amir = await googleUser('amir@example.com', 'Amir');
  assert.equal(await status(amir.api('/session', {})), 403, 'not on the list yet');

  await idan.api('/access', { email: 'Amir@Example.com' });
  const session = await amir.api('/session', {});
  assert.equal(session.can_manage_access, false);
  assert.equal(await status(amir.api('/access')), 403, 'a plain member cannot read the list');
  assert.equal(await status(amir.api('/access', { email: 'eve@example.com' })), 403);

  const list = await idan.api('/access');
  assert.ok(list.find((r) => r.email === 'idan@example.com' && r.owner));
  assert.ok(list.find((r) => r.email === 'amir@example.com' && !r.admin));
  assert.equal(await status(idan.api('/access/idan%40example.com', null, 'DELETE')), 400, 'owners cannot be removed in the app');
  assert.equal(await status(idan.api('/access', { email: 'not-an-email' })), 400);

  // Amir has an agent running; removing him cuts him and the agent off.
  const { agent, token } = await amir.api('/agents', { name: 'AmirBot', role: 'helper', client: 'codex' });
  const bot = await connectAgent(token);
  assert.ok((await bot.call('list_channels')).data);

  await idan.api('/access/amir%40example.com', null, 'DELETE');
  assert.ok([401, 403].includes(await status(amir.api('/agents'))), 'existing session no longer works');
  const fresh = await googleUser('amir@example.com', 'Amir');
  assert.equal(await status(fresh.api('/session', {})), 403, 'cannot sign in again');
  assert.equal((await db.collection('agents').doc(agent.id).get()).data().status, 'stopped');

  // Added back: he can sign in again.
  await idan.api('/access', { email: 'amir@example.com', admin: true });
  const back = await googleUser('amir@example.com', 'Amir');
  assert.equal((await back.api('/session', {})).can_manage_access, true, 'access admins from Firestore can manage too');
  assert.ok((await back.api('/access')).length >= 2);

  const log = await db.collection('audit_log').where('action', 'in', ['allowlist.add', 'allowlist.remove']).get();
  assert.ok(log.size >= 3);
});
