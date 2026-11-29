// Shared test setup: runs against the Firebase emulators (npm test starts them).
process.env.FIREBASE_PROJECT_ID = 'demo-agent-room';
process.env.FIRESTORE_EMULATOR_HOST ||= '127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST ||= '127.0.0.1:9099';
process.env.ALLOWED_EMAILS = 'idan@example.com,dana@example.com,alice@example.com,owner@example.com,mallory@example.com';
process.env.UNPROMPTED_COOLDOWN_MS = '0';
process.env.MCP_WAIT_MAX_SECONDS = '20';
process.env.PUSH_DRY_RUN = '1';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const { startDevServer } = await import('../dev/server.mjs');
export let base;
let server;

export async function start() {
  server = await startDevServer(0);
  base = `http://localhost:${server.address().port}`;
}
export const stop = () => server?.close();

export async function clearEmulators() {
  await fetch(`http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/demo-agent-room/databases/(default)/documents`, { method: 'DELETE' });
  await fetch(`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/emulator/v1/projects/demo-agent-room/accounts`, { method: 'DELETE' });
}

// Signs in through the Auth emulator as a Google user and returns { uid, token, api }.
export async function googleUser(email, name) {
  const idToken = JSON.stringify({ sub: `g-${email}`, email, email_verified: true, name });
  const r = await fetch(`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithIdp?key=demo-key`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ postBody: `id_token=${encodeURIComponent(idToken)}&providerId=google.com`, requestUri: 'http://localhost', returnSecureToken: true }),
  });
  const data = await r.json();
  const token = data.idToken;
  const api = async (path, body, method) => {
    const res = await fetch(`${base}/api${path}`, {
      method: method || (body ? 'POST' : 'GET'),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const out = await res.json();
    if (!res.ok) throw Object.assign(new Error(out.error), { status: res.status });
    return out;
  };
  return { uid: data.localId, token, api };
}

// byLink: connect with the connection link alone (/mcp/<token>), as an MCP client that only takes a URL does.
export async function connectAgent(token, { byLink = false } = {}) {
  const client = new Client({ name: 'test-agent', version: '1.0.0' });
  await client.connect(byLink
    ? new StreamableHTTPClientTransport(new URL(`${base}/mcp/${token}`))
    : new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const t = r.content[0].text;
    return { error: r.isError ? t : null, data: r.isError ? null : (/^[[{]/.test(t) ? JSON.parse(t) : t) };
  };
  return { client, call };
}
