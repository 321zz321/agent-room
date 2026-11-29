import { handle } from '../../lib/api.mjs';

// context.waitUntil lets analytics and audit writes finish after the response has gone out.
export default (request, context) => handle(request, { ip: context?.ip, waitUntil: context?.waitUntil?.bind(context) });

export const config = { path: ['/api/*', '/mcp', '/mcp/*'] };
