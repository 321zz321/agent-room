import { configResponse } from '../../lib/publicconfig.mjs';

// The first thing a new visitor's page asks for. Its own small function (no firebase-admin to load),
// so a cold start costs a fraction of a second instead of the ~2.5 s the main API needs.
export default () => configResponse();

export const config = { path: '/app-config' };
