// `pnpm run dev`: the server (crates/gc-server, release build) on 127.0.0.1:3002 and the built page (dist/) on
// http://127.0.0.1:7197, pointed at it. Ctrl-C stops both. The ports are gentlemans-clock's in projman's registry.
// Rebuild the page with `pnpm run build` (REALTIME_ORIGIN as below) after a client change; restart this for a server one.
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';

const SERVER = '127.0.0.1:3002', PAGE = 7197;
execFileSync('node', ['scripts/build-client.mjs'], { stdio: 'inherit', env: { ...process.env, REALTIME_ORIGIN: `http://${SERVER}` } });
const server = spawn('node', ['scripts/cargo.mjs', 'run', '--release', '-q', '-p', 'gc-server', '--bin', 'gc-server', '--', '--bind', SERVER], { stdio: 'inherit' });
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.ico': 'image/x-icon' };
const page = createServer(async (req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^(\.\.[/\\])+/, '');
  const file = join('dist', path.endsWith('/') ? `${path}index.html` : path);
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(body);
  } catch { res.writeHead(404); res.end('not found'); }
});
page.listen(PAGE, '127.0.0.1', () => console.log(`page: http://127.0.0.1:${PAGE}/ (server ws://${SERVER}/ws)`));
const stop = () => { server.kill('SIGTERM'); page.close(); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
server.on('exit', (code) => { page.close(); process.exitCode = code ?? 0; });
