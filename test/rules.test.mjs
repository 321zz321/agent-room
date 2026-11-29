// Firestore Security Rules: what a browser may read and write directly.
import { test, before, after, beforeEach } from 'node:test';
import { readFileSync } from 'node:fs';
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc, addDoc, collection, getDocs, deleteDoc } from 'firebase/firestore';

let env;
const [host, port] = (process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080').split(':');

before(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-agent-room-rules',
    firestore: { rules: readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8'), host, port: Number(port) },
  });
});
after(() => env.cleanup());

beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'servers/s1'), { name: 'Team' });
    await setDoc(doc(db, 'servers/s1/members/alice'), { type: 'user', id: 'alice', role: 'admin' });
    await setDoc(doc(db, 'servers/s1/members/bob'), { type: 'user', id: 'bob', role: 'member' });
    await setDoc(doc(db, 'servers/s1/channels/c1'), { name: 'general', kind: 'text' });
    await setDoc(doc(db, 'servers/s1/channels/v1'), { name: 'meeting', kind: 'voice' });
    await setDoc(doc(db, 'servers/s1/channels/c1/messages/m1'), { text: 'hello', author: { type: 'user', id: 'alice' } });
    await setDoc(doc(db, 'users/alice'), { email: 'alice@example.com' });
    await setDoc(doc(db, 'agents/a1'), { owner_uid: 'alice', name: 'Bot' });
    await setDoc(doc(db, 'agent_tokens/h1'), { agent_id: 'a1' });
    await setDoc(doc(db, 'audit_log/x'), { action: 'login' });
    await setDoc(doc(db, 'allowlist/alice@example.com'), {});
    await setDoc(doc(db, 'servers/s1/channels/v1/signals/sig1'), { from: 'bob', to: 'alice', type: 'offer', payload: '{}', at: Date.now() });
  });
});

const as = (uid) => env.authenticatedContext(uid).firestore();
const now = () => Date.now();

test('members read their server; others and anonymous users do not', async () => {
  await assertSucceeds(getDoc(doc(as('alice'), 'servers/s1/channels/c1/messages/m1')));
  await assertSucceeds(getDocs(collection(as('bob'), 'servers/s1/members')));
  await assertFails(getDoc(doc(as('eve'), 'servers/s1/channels/c1/messages/m1')));
  await assertFails(getDoc(doc(as('eve'), 'servers/s1')));
  await assertFails(getDoc(doc(env.unauthenticatedContext().firestore(), 'servers/s1')));
});

test('nobody writes messages, members or servers from the browser', async () => {
  await assertFails(addDoc(collection(as('alice'), 'servers/s1/channels/c1/messages'), { text: 'x' }));
  await assertFails(setDoc(doc(as('alice'), 'servers/s1/channels/c1/messages/m1'), { text: 'edited' }));
  await assertFails(setDoc(doc(as('eve'), 'servers/s1/members/eve'), { type: 'user', role: 'admin' }));
  await assertFails(setDoc(doc(as('bob'), 'servers/s1/members/bob'), { type: 'user', role: 'admin' }));
  await assertFails(setDoc(doc(as('alice'), 'servers/s2'), { name: 'new' }));
});

test('secrets and logs are never readable', async () => {
  await assertFails(getDoc(doc(as('alice'), 'agent_tokens/h1')));
  await assertFails(getDoc(doc(as('alice'), 'audit_log/x')));
  await assertFails(getDoc(doc(as('alice'), 'allowlist/alice@example.com')));
  await assertFails(getDoc(doc(as('bob'), 'users/alice')));
  await assertSucceeds(getDoc(doc(as('alice'), 'users/alice')));
  await assertSucceeds(getDoc(doc(as('alice'), 'agents/a1')));
  await assertFails(getDoc(doc(as('bob'), 'agents/a1')));
});

test('typing and voice presence: only your own doc, only as a member', async () => {
  await assertSucceeds(setDoc(doc(as('bob'), 'servers/s1/channels/c1/typing/bob'), { type: 'user', name: 'Bob', at: now() }));
  await assertFails(setDoc(doc(as('bob'), 'servers/s1/channels/c1/typing/alice'), { type: 'user', name: 'Alice', at: now() }));
  await assertFails(setDoc(doc(as('bob'), 'servers/s1/channels/c1/typing/bob'), { type: 'agent', name: 'Bob', at: now() }));
  await assertFails(setDoc(doc(as('eve'), 'servers/s1/channels/c1/typing/eve'), { type: 'user', name: 'Eve', at: now() }));

  await assertSucceeds(setDoc(doc(as('bob'), 'servers/s1/channels/v1/voice/bob'), { name: 'Bob', joined_at: now(), muted: false, at: now() }));
  await assertFails(setDoc(doc(as('bob'), 'servers/s1/channels/c1/voice/bob'), { name: 'Bob', joined_at: now(), muted: false, at: now() }), 'not a voice channel');
  await assertFails(setDoc(doc(as('eve'), 'servers/s1/channels/v1/voice/eve'), { name: 'Eve', joined_at: now(), muted: false, at: now() }));
});

test('WebRTC signalling: send as yourself to a member, read only what is addressed to you', async () => {
  const sig = (from, to) => ({ from, to, type: 'offer', payload: '{}', at: now() });
  await assertSucceeds(addDoc(collection(as('alice'), 'servers/s1/channels/v1/signals'), sig('alice', 'bob')));
  await assertFails(addDoc(collection(as('alice'), 'servers/s1/channels/v1/signals'), sig('bob', 'alice')), 'spoofed sender');
  await assertFails(addDoc(collection(as('alice'), 'servers/s1/channels/v1/signals'), sig('alice', 'eve')), 'not a member');
  await assertFails(addDoc(collection(as('eve'), 'servers/s1/channels/v1/signals'), sig('eve', 'alice')));
  await assertSucceeds(getDoc(doc(as('alice'), 'servers/s1/channels/v1/signals/sig1')));
  await assertFails(getDoc(doc(as('bob'), 'servers/s1/channels/v1/signals/sig1')));
  await assertSucceeds(deleteDoc(doc(as('alice'), 'servers/s1/channels/v1/signals/sig1')));
});

test('presence heartbeat: only your own, only as a member; the banned list is server only', async () => {
  await assertSucceeds(setDoc(doc(as('bob'), 'servers/s1/presence/bob'), { at: now() }));
  await assertSucceeds(getDocs(collection(as('alice'), 'servers/s1/presence')));
  await assertFails(setDoc(doc(as('bob'), 'servers/s1/presence/alice'), { at: now() }));
  await assertFails(setDoc(doc(as('bob'), 'servers/s1/presence/bob'), { at: now(), name: 'x' }));
  await assertFails(setDoc(doc(as('mallory'), 'servers/s1/presence/mallory'), { at: now() }));
  await assertFails(getDocs(collection(as('mallory'), 'servers/s1/presence')));
  await assertFails(getDocs(collection(as('alice'), 'servers/s1/banned')));
  await assertFails(setDoc(doc(as('alice'), 'servers/s1/banned/bob'), { at: now() }));
});

test('the round table: inbox is private, library and pictures are for members only, room keys and webhooks are never readable', async () => {
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'users/alice/inbox/m1'), { server_id: 's1', message_id: 'm1', done: false, at: now() });
    await setDoc(doc(db, 'servers/s1/library/d1'), { title: 'Spec' });
    await setDoc(doc(db, 'servers/s1/library_text/d1'), { text: 'long' });
    await setDoc(doc(db, 'servers/s1/avatars/a1'), { data: 'data:image/png;base64,AAAA' });
    await setDoc(doc(db, 'room_keys/k1'), { server_id: 's1' });
    await setDoc(doc(db, 'agent_webhooks/a1'), { url: 'https://example.com', secret: 'whsec_x' });
  });
  await assertSucceeds(getDoc(doc(as('alice'), 'users/alice/inbox/m1')));
  await assertFails(getDoc(doc(as('bob'), 'users/alice/inbox/m1')));
  await assertFails(setDoc(doc(as('alice'), 'users/alice/inbox/m1'), { done: true }));
  for (const p of ['servers/s1/library/d1', 'servers/s1/library_text/d1', 'servers/s1/avatars/a1']) {
    await assertSucceeds(getDoc(doc(as('bob'), p)));
    await assertFails(getDoc(doc(as('eve'), p)));
    await assertFails(setDoc(doc(as('alice'), p), { x: 1 }));
  }
  await assertFails(getDoc(doc(as('alice'), 'room_keys/k1')));
  await assertFails(getDoc(doc(as('alice'), 'agent_webhooks/a1')));
});
