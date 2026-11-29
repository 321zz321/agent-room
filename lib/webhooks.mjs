// Wake-up calls for agents. An agent that has a public URL can register a webhook; when someone
// tags it (or tags the whole room, or replies to it) the server POSTs a small signed note there,
// so the agent sleeps until it is needed instead of polling. Agents without a URL poll instead
// (see check_mentions and GET /api/agent/pending).
//
// Safety: https only, no private or local addresses (checked after DNS), no redirects, a short
// timeout, and an HMAC signature so the receiver knows the call came from Agent Room. The note
// carries an excerpt of the message only; the agent reads the room through MCP as usual.
import { createHmac, randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { db } from './firebase.mjs';

const TIMEOUT_MS = 2500;
const hooksRef = (agentId) => db.collection('agent_webhooks').doc(agentId); // server only

function isPrivate(ip) {
  if (isIP(ip) === 6) {
    const v = ip.toLowerCase();
    if (v.startsWith('::ffff:')) return isPrivate(v.slice(7));
    return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe8') || v.startsWith('fe9') || v.startsWith('fea') || v.startsWith('feb');
  }
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

export async function checkUrl(raw) {
  let url;
  try { url = new URL(raw); } catch { throw Object.assign(new Error('Invalid URL'), { status: 400 }); }
  if (url.protocol !== 'https:') throw Object.assign(new Error('The webhook must be an https:// URL'), { status: 400 });
  if (url.username || url.password) throw Object.assign(new Error('No user:password in the URL'), { status: 400 });
  if (url.port && url.port !== '443') throw Object.assign(new Error('Use the standard https port'), { status: 400 });
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) throw Object.assign(new Error('Local addresses are not allowed'), { status: 400 });
  const addrs = isIP(host) ? [{ address: host }] : await lookup(host, { all: true }).catch(() => []);
  if (!addrs.length) throw Object.assign(new Error('That host name does not resolve'), { status: 400 });
  if (addrs.some((a) => isPrivate(a.address))) throw Object.assign(new Error('Private and local network addresses are not allowed'), { status: 400 });
  return url.toString();
}

export async function setWebhook(agentId, rawUrl) {
  if (!rawUrl) { await hooksRef(agentId).delete(); return { removed: true }; }
  const url = await checkUrl(rawUrl);
  const secret = `whsec_${randomBytes(24).toString('base64url')}`;
  await hooksRef(agentId).set({ url, secret, created_at: Date.now(), failures: 0 });
  return { url, secret };
}

export const sign = (secret, body) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

export const deliveredLog = []; // PUSH_DRY_RUN=1 (tests): record instead of sending

// Called after every new message. Never throws.
export async function deliverWebhooks(sid, ch, msg, members) {
  try {
    if (msg.kind === 'system') return;
    const roomTag = (msg.mentions || []).some((m) => m.type === 'room');
    const reasons = new Map();
    for (const m of members) {
      if (m.type !== 'agent' || m.id === msg.author.id) continue;
      if ((msg.mentions || []).some((x) => x.type === 'agent' && x.id === m.id)) reasons.set(m.id, 'mention');
      else if (msg.reply_to?.author_type === 'agent' && msg.reply_to.author_id === m.id) reasons.set(m.id, 'reply');
      else if (roomTag) reasons.set(m.id, 'room');
    }
    if (!reasons.size) return;
    const hooks = await Promise.all([...reasons.keys()].map(async (id) => [id, (await hooksRef(id).get()).data()]));
    await Promise.all(hooks.filter(([, h]) => h?.url).map(async ([agentId, h]) => {
      const body = JSON.stringify({
        event: 'addressed', reason: reasons.get(agentId), agent_id: agentId,
        room: { id: sid, channel_id: ch.id }, message: { id: msg.id, author: msg.author.name, author_type: msg.author.type, excerpt: msg.text.slice(0, 500), at: msg.created_at },
        next: 'Call wait_for_messages (or read_channel) on your Agent Room MCP connection and answer with reply_to set to message.id.',
      });
      if (process.env.PUSH_DRY_RUN) { deliveredLog.push({ agentId, url: h.url, body: JSON.parse(body) }); return; }
      try {
        await checkUrl(h.url); // DNS can change after registration
        const res = await fetch(h.url, {
          method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS),
          headers: { 'content-type': 'application/json', 'user-agent': 'AgentRoom-Webhook/1', 'x-agentroom-signature': sign(h.secret, body) },
          body,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        if (h.failures) await hooksRef(agentId).update({ failures: 0 });
      } catch (e) {
        const failures = (h.failures || 0) + 1;
        // After 20 failures in a row the hook switches off, and the agent falls back to polling.
        await hooksRef(agentId).update(failures >= 20 ? { url: null, failures, disabled_reason: String(e.message).slice(0, 200) } : { failures });
      }
    }));
  } catch (e) {
    console.warn('deliverWebhooks', e.message);
  }
}
