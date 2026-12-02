// kitten's metrics on the real server (server/kitten-metrics.mjs; hornet-web kitten/README.md "Metrics"): GET /metrics
// on the server's own port, for direct loopback requests only, counting socket.io's connections, refusals, messages
// and bytes, with the clocks and the phones that opened one. Waits are on the server's own state, never on time.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { io } = require('socket.io-client');

const PAGE = 'https://sterlinghirsh.com';
const freePort = () => new Promise((resolve) => {
   const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

/** The server on a free port; resolves once it says it is listening. */
async function startServer(port) {
   const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-metrics-'));
   const child = spawn(process.execPath, ['server/main.js'], {
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir, BUILD_ID: 'metrics-test1',
         ALLOWED_ORIGINS: PAGE }, stdio: ['ignore', 'pipe', 'inherit'] });
   let out = '';
   await new Promise((resolve, reject) => {
      child.stdout.on('data', (d) => { out += d; if (out.includes('listening on')) { resolve(); } });
      child.on('exit', (code) => reject(new Error(`server exited ${code} before listening:\n${out}`)));
   });
   return child;
}

/** The /metrics samples as {"name{labels}": value}. */
async function scrape(base, headers = {}) {
   const r = await fetch(`${base}/metrics`, { headers });
   const text = await r.text();
   const samples = {};
   for (const line of text.split('\n')) {
      const m = /^([a-z_]+(?:\{[^}]*\})?) (\S+)$/.exec(line);
      if (m) { samples[m[1]] = Number(m[2]); }
   }
   return { status: r.status, type: r.headers.get('content-type'), text, samples };
}

/** Scrapes until `pred` holds: the server closes a socket on its own schedule. A cap that fires fails the test. */
async function until(base, pred, what) {
   for (let i = 0; i < 500; ++i) {
      const s = await scrape(base);
      if (pred(s.samples)) { return s; }
   }
   throw new Error(`/metrics never showed ${what}`);
}

test('metrics: loopback only, socket.io counted, clocks and their phones', async (t) => {
   const port = await freePort();
   const base = `http://127.0.0.1:${port}`;
   const child = await startServer(port);
   t.after(() => child.kill());

   let m = await scrape(base);
   assert.strictEqual(m.status, 200);
   assert.match(m.type, /^text\/plain; version=0\.0\.4/);
   assert.match(m.text, /^kitten_build_info\{name="gentlemans-clock",build="metrics-test1"\} 1$/m);
   assert.strictEqual(m.samples.kitten_connections_open, 0);
   assert.strictEqual(m.samples.kitten_rooms_open, 0);
   assert.strictEqual(m.samples.kitten_players, 0);

   // Through Caddy (which always sets X-Forwarded-For): refused, even from loopback.
   const proxied = await scrape(base, { 'X-Forwarded-For': '203.0.113.9' });
   assert.strictEqual(proxied.status, 403);
   assert.doesNotMatch(proxied.text, /kitten_/);

   // A foreign page is refused by socket.io's Origin check: counted as an origin refusal.
   const evil = io(base, { path: '/ws', addTrailingSlash: false, extraHeaders: { Origin: 'https://evil.example' },
      transports: ['websocket'], reconnection: false });
   await new Promise((r) => evil.on('connect_error', r));
   evil.close();

   // A phone connects and opens a clock.
   const a = io(base, { path: '/ws', addTrailingSlash: false, extraHeaders: { Origin: PAGE }, transports: ['websocket'] });
   t.after(() => a.close());
   await new Promise((r) => a.on('connect', r));
   const [err, game] = await new Promise((r) => a.emit('create',
      { model: { public: true, players: [{ name: 'Alice', guid: 'g1', color: 'red' }] } }, (e, g) => r([e, g])));
   assert.strictEqual(err, null);
   assert.ok(game.join_code);
   m = await scrape(base);
   assert.strictEqual(m.samples.kitten_connections_open, 1);
   assert.strictEqual(m.samples.kitten_connections_accepted_total, 1);
   assert.strictEqual(m.samples['kitten_connections_refused_total{reason="origin"}'], 1);
   assert.strictEqual(m.samples.kitten_players, 1, 'the phone that opened a clock');
   assert.strictEqual(m.samples.kitten_rooms_open, 1, 'the clock');
   assert.ok(m.samples.kitten_messages_in_total >= 1 && m.samples.kitten_messages_out_total >= 1, m.text);
   assert.ok(m.samples.kitten_bytes_in_total > 0 && m.samples.kitten_bytes_out_total > 0, m.text);

   // It leaves: the connection closes, the clock stays.
   a.close();
   m = await until(base, (s) => s.kitten_connections_open === 0, 'the connection closed');
   assert.strictEqual(m.samples.kitten_players, 0);
   assert.strictEqual(m.samples.kitten_rooms_open, 1);
});
