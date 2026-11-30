// The live summary is written in Hebrew, and an answer that drifted to English is asked for once more.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, stop, clearEmulators, googleUser } from './helpers.mjs';
import { db } from '../lib/firebase.mjs';
import { liveSummary } from '../lib/room.mjs';

before(async () => { await clearEmulators(); await start(); });
after(() => stop());

const general = async (sid) => (await db.collection('servers').doc(sid).collection('channels').where('name', '==', 'general').get()).docs[0].id;
const reply = (text) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text }] });
const fakeModel = (answers) => {
  const calls = [];
  return { calls, messages: { create: async (req) => { calls.push(req); return reply(answers[calls.length - 1]); } } };
};

test('the summary asks in Hebrew and retries once when the answer is mostly English', async () => {
  const idan = await googleUser('idan@example.com', 'Idan');
  await idan.api('/session', {});
  const room = await idan.api('/servers', { name: 'Launch' });
  const cid = await general(room.id);
  await idan.api(`/servers/${room.id}/channels/${cid}/messages`, { text: 'Claude, please draft the article outline' });

  // One fake for the whole test: the room module keeps the first client it is given.
  const model = fakeModel(['They are drafting the article outline.', 'עובדים על ראשי הפרקים של המאמר.', 'ה-Claude Agent הציע מבנה למאמר, ומחכים לתשובות של בעל הפרויקט.']);
  const out = await liveSummary(idan.uid, room.id, { force: true }, model);
  assert.equal(model.calls.length, 2);
  assert.equal(out.text, 'עובדים על ראשי הפרקים של המאמר.');
  assert.match(model.calls[0].system, /בעברית/);
  assert.match(model.calls[0].messages[0].content, /בעברית בלבד/);

  // A Hebrew answer with English names in it is kept as is, with no second call.
  await idan.api(`/servers/${room.id}/channels/${cid}/messages`, { text: 'שלב הבא' });
  const out2 = await liveSummary(idan.uid, room.id, { force: true }, model);
  assert.equal(model.calls.length, 3);
  assert.match(out2.text, /^ה-Claude/);
});
