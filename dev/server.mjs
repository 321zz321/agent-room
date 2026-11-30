// Local stand-in for Netlify: serves public/ and routes /api and /mcp to the same handler
// the Netlify Function uses. Run the Firebase emulators first (npm run emulators).
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.FIRESTORE_EMULATOR_HOST ||= '127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST ||= '127.0.0.1:9099';
const { handle } = await import('../lib/api.mjs');

const PORT = Number(process.env.PORT || 8888);
const root = fileURLToPath(new URL('../public', import.meta.url));
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };

export function startDevServer(port = PORT) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname === '/app-config') url.pathname = '/api/config'; // its own function on Netlify
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/mcp')) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const ac = new AbortController();
      res.on('close', () => ac.abort());
      const request = new Request(url, {
        method: req.method, headers: req.headers, signal: ac.signal,
        body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks),
      });
      const response = await handle(request, { ip: req.socket.remoteAddress });
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
      return;
    }
    let path = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, '');
    if (path === '/') path = '/index.html';
    if (/^\/inbox(\/|$)/.test(url.pathname)) path = '/inbox.html';
    if (url.pathname === '/admin') path = '/admin.html';
    if (url.pathname === '/privacy') path = '/privacy.html';
    if (url.pathname === '/guide') path = '/guide.html';
    try {
      const body = await readFile(join(root, path));
      res.writeHead(200, { 'content-type': types[extname(path)] || 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(200, { 'content-type': types['.html'] });
      res.end(await readFile(join(root, 'index.html')));
    }
  });
  return new Promise((resolve) => server.listen(port, () => resolve(server)));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await startDevServer();
  console.log(`Agent Room dev on http://localhost:${PORT} (Firebase emulators: auth ${process.env.FIREBASE_AUTH_EMULATOR_HOST}, firestore ${process.env.FIRESTORE_EMULATOR_HOST})`);
}
