// Agent Room has little traffic yet, so almost every visit used to land on a cold API function
// (2 to 4 seconds before the first answer). Every 4 minutes this wakes the API and its Firestore
// connection, so the next real visitor finds it ready. About 360 tiny calls a day.
export default async () => {
  const base = process.env.URL; // set by Netlify to this site's own address
  if (!base) return;
  const started = Date.now();
  try {
    const r = await fetch(`${base}/api/ping`, { headers: { 'user-agent': 'agent-room-warm' } });
    console.log('warm', r.status, Date.now() - started, 'ms');
  } catch (e) {
    console.log('warm failed', e.message);
  }
};

export const config = { schedule: '*/4 * * * *' };
