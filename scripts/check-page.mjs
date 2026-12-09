// The page against the real server in headless Chrome (run in a broker gpu-browser lease, which gives
// KITTEN_QA_BROWSER_PORT; without one kitten's qa-browser starts its own):
//   node kitten/devtools/broker.ts run --need gpu-browser@local --expect 30 -- node scripts/check-page.mjs
// Builds the page, starts gc-server on its own port with its own data folder, serves dist/ pointed at it, and drives two
// phones: phone A makes a clock public, phone B follows its code, A taps the clock and B shows the turn running; then
// the server restarts and B is back on the clock. The pages are muted (no AudioContext) and every wait is on state.
// CHECK_URL=https://gmclk.com runs the same two phones against a live site instead: no build, no local server and no
// restart (never restart a live server from a test).
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { launchQaBrowser } from '../kitten/devtools/lib/qa-browser.mjs';

const LIVE = process.env.CHECK_URL ? process.env.CHECK_URL.replace(/\/+$/, '') : null;
const BIN = LIVE ? null : join(execFileSync('node', ['scripts/cargo.mjs', '--print-target-dir'], { encoding: 'utf8' }).trim(), 'release', 'gc-server');
if (!LIVE) { execFileSync('node', ['scripts/build-client.mjs'], { stdio: 'inherit', env: { ...process.env, BUILD_ID: 'check' } }); }
const dir = LIVE ? null : mkdtempSync(join(tmpdir(), 'gc-check-'));

function startServer(bind = '127.0.0.1:0') {
  const proc = spawn(BIN, ['--bind', bind], { env: { ...process.env, DATA_DIR: dir, BUILD_ID: 'check' }, stdio: ['ignore', 'ignore', 'pipe'] });
  const exited = new Promise((r) => proc.on('exit', r));
  return new Promise((resolve, reject) => {
    let err = '';
    proc.stderr.on('data', (d) => { err += d; const m = /on ws:\/\/([\d.:]+) /.exec(err); if (m) { resolve({ proc, exited, addr: m[1] }); } });
    proc.on('exit', (c) => reject(new Error(`gc-server exited ${c}: ${err}`)));
  });
}

let server = LIVE ? null : await startServer();
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
const http = createServer(async (req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^(\.\.[/\\])+/, '');
  const file = join('dist', path.endsWith('/') ? `${path}index.html` : path);
  try {
    let body = await readFile(file);
    if (file.endsWith('index.html')) { body = body.toString().replace('window.GC_SERVER = null', `window.GC_SERVER = "http://${server.addr}"`); }
    res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(body);
  } catch { res.writeHead(404); res.end(); }
});
if (!LIVE) { await new Promise((r) => http.listen(0, '127.0.0.1', r)); }
const origin = LIVE || `http://127.0.0.1:${http.address().port}`;

// Muted: no Web Audio at all, so the turn chime can't play.
const initScript = 'delete window.AudioContext; delete window.webkitAudioContext; window.AudioContext = undefined; window.webkitAudioContext = undefined;';
const browser = await launchQaBrowser('gentlemans-clock-check', { forwardPorts: [] });
const t0 = performance.now();
const step = (s) => console.log(`check: ${s} (${Math.round(performance.now() - t0)} ms)`);
let failed = false;
const pages = {};
try {
  const a = await browser.newPage({ initScript, gesture: true, viewport: { width: 390, height: 844, deviceScaleFactor: 1, mobile: true } });
  const b = await browser.newPage({ initScript, gesture: true, viewport: { width: 390, height: 844, deviceScaleFactor: 1, mobile: true } });
  Object.assign(pages, { a, b });
  await a.navigate(`${origin}/#new`);
  // The form is static HTML; app.js is deferred, so its submit handler is attached by the time the load event fires.
  await a.waitFor(`document.readyState === 'complete' && !!document.getElementById('newGameForm')`, 10000);
  await a.evaluate(`document.getElementById('newGameForm').requestSubmit()`);
  await a.waitFor(`document.querySelectorAll('#roster .prow').length === 2`, 10000);
  await a.evaluate(`document.getElementById('publicBtn').click()`);
  const code = await a.waitFor(`(/^#game\\/([a-z0-9]{5})$/.exec(location.hash) || [])[1]`, 10000);
  step(`A made clock ${code}`);
  await b.navigate(`${origin}/#game/${code.toUpperCase()}`);
  await b.waitFor(`document.querySelectorAll('#roster .prow').length === 2 && !document.getElementById('game').classList.contains('running')`, 10000);
  step('B follows it, paused');
  await a.evaluate(`document.getElementById('stage').click()`);
  await b.waitFor(`document.getElementById('game').classList.contains('running') && document.querySelector('#roster .prow[aria-current]') === document.querySelectorAll('#roster .prow')[0]`, 10000);
  step("A's tap reached B: Player 1's turn runs");
  await a.evaluate(`document.getElementById('stage').click()`);
  await b.waitFor(`document.querySelector('#roster .prow[aria-current]') === document.querySelectorAll('#roster .prow')[1]`, 10000);
  step('and Next: Player 2');
  if (LIVE) {
    await b.evaluate(`document.getElementById('stage').click()`);
    await a.waitFor(`document.querySelector('#roster .prow[aria-current]') === document.querySelectorAll('#roster .prow')[0] && document.getElementById('game').classList.contains('running')`, 10000);
    step("B's tap reached A: Player 1 again");
    await a.evaluate(`document.getElementById('stage').click()`);
    await b.waitFor(`document.querySelector('#roster .prow[aria-current]') === document.querySelectorAll('#roster .prow')[1]`, 10000);
    step("A's tap reached B: Player 2 again");
  } else {
  const addr = server.addr;
  server.proc.kill('SIGTERM');
  if (await server.exited !== 0) { throw new Error('the server did not stop cleanly'); }
  server = await startServer(addr);
  step('server restarted');
  await b.evaluate(`document.getElementById('stage').click()`);
  await a.waitFor(`document.querySelector('#roster .prow[aria-current]') === document.querySelectorAll('#roster .prow')[0] && document.getElementById('game').classList.contains('running')`, 15000);
  step("after the restart B's tap reached A: Player 1 again");
  }
  const errors = [...a.errors, ...b.errors];
  if (errors.length) { throw new Error(`page errors: ${errors.join('\n')}`); }
  console.log('check: passed');
} catch (e) {
  failed = true;
  console.error(`check: FAILED: ${e.message}`);
  if (process.env.CHECK_DEBUG) {
    for (const [n, p] of Object.entries(pages)) {
      console.error(`page ${n}:`, await p.evaluate(`JSON.stringify({ hash: location.hash, server: window.GC_SERVER, rows: document.querySelectorAll('#roster .prow').length, text: document.body.innerText.slice(0, 600) })`).catch((x) => x.message), p.errors);
    }
  }
} finally {
  await browser.close();
  if (!LIVE) {
    server.proc.kill('SIGKILL');
    http.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
process.exit(failed ? 1 : 0);
