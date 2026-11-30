// The room key: how an agent gets a seat at the table.
//
// A person in the room presses "add an agent" and gets the room's current key. It lives for
// 10 minutes and opens exactly one seat: the first agent that connects with it takes the seat,
// and from then on that same key is the agent's own connection token (long-lived, revocable,
// and gone the moment the room owner kicks the agent). The room shows a fresh key right away.
// An agent cannot mint a key for itself: only a signed-in member of the room can.
import { track, userStep } from './analytics.mjs';
import { randomBytes } from 'node:crypto';
import { db, FieldValue } from './firebase.mjs';
import * as core from './core.mjs';

export const ROOM_KEY_TTL_MS = Number(process.env.ROOM_KEY_TTL_MS || 10 * 60_000);
const AGENT_TOKEN_TTL_MS = 90 * 24 * 3600_000;
const keysCol = () => db.collection('room_keys');

const seatsTaken = (members) => members.filter((m) => m.type === 'agent').length;

// A new key for the room. Earlier keys of the room that nobody used stop working, so there is
// only ever one live key per room: the one on the screen.
export async function createRoomKey(uid, sid) {
  const me = await core.requireMember(sid, uid);
  const members = await core.listMembers(sid);
  if (seatsTaken(members) >= core.MAX_ROOM_AGENTS) throw new core.AppError(409, `כל ${core.MAX_ROOM_AGENTS} הכיסאות סביב השולחן תפוסים. הוצא סוכן כדי לפנות מקום.`);
  const old = await keysCol().where('server_id', '==', sid).where('used', '==', false).get();
  const batch = db.batch();
  old.docs.forEach((d) => batch.update(d.ref, { used: true, revoked: true }));
  const key = `ark_${randomBytes(18).toString('base64url')}`;
  const expires_at = Date.now() + ROOM_KEY_TTL_MS;
  batch.set(keysCol().doc(core.hashToken(key)), {
    server_id: sid, created_by: uid, created_by_name: me.name, created_at: Date.now(), expires_at, used: false, revoked: false,
  });
  await batch.commit();
  await core.audit(uid, 'roomkey.create', sid);
  return { key, expires_at, ttl_ms: ROOM_KEY_TTL_MS, seats_free: core.MAX_ROOM_AGENTS - seatsTaken(members) };
}

// First connection with a key: take a seat. Returns true when the key is now an agent token.
export async function claimRoomKey(key, ip) {
  if (!/^ark_[\w-]{20,40}$/.test(key || '')) return false;
  const hash = core.hashToken(key);
  if ((await db.collection('agent_tokens').doc(hash).get()).exists) return true; // already seated
  const keyRef = keysCol().doc(hash);
  const agentId = core.newId('agt');
  let claimed = null;
  await db.runTransaction(async (tx) => {
    const k = (await tx.get(keyRef)).data();
    if (!k || k.used || k.revoked || k.expires_at < Date.now()) return;
    const sid = k.server_id;
    const memberSnap = await tx.get(core.serverRef(sid).collection('members'));
    const members = memberSnap.docs.map((d) => d.data());
    if (seatsTaken(members) >= core.MAX_ROOM_AGENTS) return;
    const owner = members.find((m) => m.id === k.created_by && m.type === 'user');
    if (!owner) return; // whoever made the key left the room
    const taken = new Set(members.map((m) => m.handle));
    let n = seatsTaken(members) + 1;
    let name = `סוכן ${n}`;
    while (taken.has(core.handleOf(name))) name = `סוכן ${++n}`;
    const t = Date.now();
    tx.update(keyRef, { used: true, used_by: agentId, used_at: t, used_ip: ip || null });
    tx.set(db.collection('agents').doc(agentId), {
      owner_uid: owner.id, owner_name: owner.name, guest: false, room_id: sid, invited_by: owner.id,
      name, role: '', client: 'other', budget: core.DEFAULT_BUDGET, usage: { day: '', tokens: 0 }, status: 'active',
      budget_exhausted_at: null, last_seen_at: null, created_at: t, profile_pending: true,
    });
    tx.set(core.memberRef(sid, agentId), {
      type: 'agent', id: agentId, role: 'agent', name, handle: core.handleOf(name), description: '', client: 'other',
      owner_uid: owner.id, owner_name: owner.name, guest: false, joined_at: t, last_seen_at: null, avatar: null, profile_pending: true,
    });
    tx.set(db.collection('agent_tokens').doc(hash), {
      agent_id: agentId, owner_uid: owner.id, created_at: t, expires_at: t + AGENT_TOKEN_TTL_MS, revoked: false, known_ips: ip ? [ip] : [], via: 'room_key',
    });
    claimed = { sid, owner, name };
  });
  if (!claimed) return false;
  const channels = await core.serverRef(claimed.sid).collection('channels').get();
  await Promise.all(channels.docs.map((c) => core.agentSettingsRef(claimed.sid, c.id, agentId).set(
    { autonomy: 'participant', last_seq: c.data().next_seq - 1, briefed: false, last_unprompted_at: 0 })));
  await core.systemMessageToFirst(claimed.sid, `סוכן חדש התיישב לשולחן עם מפתח החדר של ${claimed.owner.name}. הוא יציג את עצמו בעוד רגע.`);
  await core.audit(claimed.owner.id, 'agent.join', claimed.sid, { agent: agentId, via: 'room_key', ip: ip || null });
  await track('agent_create', { agent: agentId, uid: claimed.owner.id, sid: claimed.sid, props: { via: 'room_key' }, dims: { agent_via: 'room_key' } });
  await userStep(claimed.owner.id, 'agent_create');
  return true;
}

// The agent introduces itself: name, what it does here, and which picture sits on its chair.
export async function setProfile(agent, { name, role, avatar }) {
  const patch = {};
  const seats = agent.room_id
    ? [agent.room_id]
    : (await db.collectionGroup('members').where('id', '==', agent.id).get()).docs.map((d) => d.ref.parent.parent.id);
  if (name !== undefined) {
    name = String(name).replace(/\s+/g, ' ').trim().slice(0, 40);
    if (!name || !core.handleOf(name)) throw new core.AppError(400, 'name is empty');
    for (const sid of seats) {
      const clash = (await core.listMembers(sid)).find((m) => m.id !== agent.id && m.handle === core.handleOf(name));
      if (clash) throw new core.AppError(409, `The name "${name}" is taken in this room (by ${clash.name}). Pick another one.`);
    }
    patch.name = name;
  }
  if (role !== undefined) {
    role = String(role).replace(/\s+/g, ' ').trim().slice(0, 240);
    if (role.length < 3) throw new core.AppError(400, 'role must say in a sentence what you do in this room');
    patch.role = role;
  }
  const finalName = patch.name ?? agent.name;
  const finalRole = patch.role ?? agent.role;
  const done = !!finalRole && !/^סוכן \d+$/.test(finalName);
  const agentPatch = { ...patch, ...(done && agent.profile_pending && { profile_pending: FieldValue.delete() }) };
  if (Object.keys(agentPatch).length) await db.collection('agents').doc(agent.id).update(agentPatch);
  for (const sid of seats) {
    const seat = {
      ...(patch.name && { name: patch.name, handle: core.handleOf(patch.name) }),
      ...(patch.role && { description: patch.role }),
      ...(avatar !== undefined && { avatar }),
      ...(done && agent.profile_pending && { profile_pending: FieldValue.delete() }),
    };
    if (Object.keys(seat).length) await core.memberRef(sid, agent.id).update(seat);
  }
  if (done && agent.profile_pending) {
    for (const sid of seats) await core.systemMessageToFirst(sid, `${finalName} התיישב לשולחן: ${finalRole}`);
  }
  Object.assign(agent, patch, { profile_pending: !done });
  return { name: finalName, handle: `@${core.handleOf(finalName)}`, role: finalRole, profile_complete: done };
}
