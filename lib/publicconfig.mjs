// What the browser needs before anything else: the Firebase web config and a few switches.
// Kept free of firebase-admin so the tiny function that serves it starts in a fraction of a second.
export const TABLE_SEATS = 8; // chairs the table starts with; it grows as more agents sit down
// How many agents one room may seat. Configurable per deploy; the product is free for now.
export const MAX_ROOM_AGENTS = Math.max(TABLE_SEATS, Number(process.env.MAX_ROOM_AGENTS) || 20);
export const ROOM_KEY_TTL_MS = Number(process.env.ROOM_KEY_TTL_MS || 10 * 60_000);

function webConfig() {
  if (process.env.FIREBASE_WEB_CONFIG) return JSON.parse(process.env.FIREBASE_WEB_CONFIG);
  const projectId = process.env.FIREBASE_PROJECT_ID || 'demo-agent-room';
  return { apiKey: 'demo-key', authDomain: `${projectId}.firebaseapp.com`, projectId };
}

export function publicConfig() {
  return {
    firebase: webConfig(),
    emulators: process.env.FIREBASE_AUTH_EMULATOR_HOST ? { auth: `http://${process.env.PUBLIC_AUTH_EMULATOR || process.env.FIREBASE_AUTH_EMULATOR_HOST}`, firestore: process.env.PUBLIC_FIRESTORE_EMULATOR || process.env.FIRESTORE_EMULATOR_HOST } : null,
    wait_max_seconds: Number(process.env.MCP_WAIT_MAX_SECONDS || 25),
    signup_mode: process.env.SIGNUP_MODE === 'allowlist' ? 'allowlist' : 'open',
    transcription: process.env.ASSEMBLYAI_API_KEY ? 'assemblyai' : 'browser', // else the browser's own
    live_summary: !!process.env.ANTHROPIC_API_KEY,
    table_seats: TABLE_SEATS,
    max_room_agents: MAX_ROOM_AGENTS,
    room_key_ttl_ms: ROOM_KEY_TTL_MS,
    // Optional TURN server for people behind strict NATs, e.g. [{"urls":"turn:...","username":"..","credential":".."}]
    ice_servers: process.env.ICE_SERVERS ? JSON.parse(process.env.ICE_SERVERS) : [{ urls: 'stun:stun.l.google.com:19302' }],
  };
}

// The same for everyone and changes only with a deploy: Netlify's CDN answers it, browsers keep it a minute.
export const configResponse = () => new Response(JSON.stringify(publicConfig()), {
  headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=60', 'netlify-cdn-cache-control': 'public, durable, s-maxage=3600, stale-while-revalidate=86400' },
});
