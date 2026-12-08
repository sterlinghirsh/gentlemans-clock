// A room of 50 (Sterling, 2026-12-08: every timeline game's room holds 50, well above practical use) and kitten's
// ingest budget (kitten/README.md "Input"), on the real server: 50 socket.io bots in one clock, an update that reaches
// all of them, the 51st refused with ROOM_FULL, a 51-player clock refused, and a burst past 60 a second dropped and
// counted. Every wait is on an event (a log line, an answer, a message); a cap that fires fails, naming what was pending.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { io } = require('socket.io-client');

const PAGE = 'https://sterlinghirsh.com';
const CAP = 50;

function within(promise, ms, what) {
   let timer;
   const cap = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what}: not within ${ms} ms`)), ms); }); // allow-fixed-wait: a cap, and a failure when it fires
   return Promise.race([promise, cap]).finally(() => clearTimeout(timer));
}

async function startServer(t) {
   const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-cap-'));
   const child = spawn(process.execPath, ['server/main.js'], {
      env: { ...process.env, PORT: '0', HOST: '127.0.0.1', DATA_DIR: dataDir, BUILD_ID: 'cap50', ALLOWED_ORIGINS: PAGE },
      stdio: ['ignore', 'pipe', 'pipe'] });
   t.after(() => { child.kill('SIGKILL'); fs.rmSync(dataDir, { recursive: true, force: true }); });
   let out = '';
   const port = await within(new Promise((resolve, reject) => {
      child.stdout.on('data', (d) => { out += d; const m = /listening on 127\.0\.0\.1:(\d+)/.exec(out); if (m) { resolve(Number(m[1])); } });
      child.stderr.on('data', (d) => { out += d; });
      child.on('exit', (code) => reject(new Error(`the server exited (${code}) before it listened:\n${out}`)));
   }), 5000, 'the server listening');
   return `http://127.0.0.1:${port}`;
}

const call = (s, ev, model) => new Promise((resolve) => s.emit(ev, { model, options: {} }, (e, g) => resolve([e, g])));
const player = (i) => ({ name: `P${i}`, guid: `guid${i}`, color: 'red', state: 'waiting', game_time_used: 0, turn_time_used: 0,
   date_turn_started: null });

test('a clock holds 50 phones and 50 players; the 51st is refused as full', async (t) => {
   const base = await startServer(t);
   const bots = [];
   const bot = () => {
      const s = io(base, { path: '/ws', addTrailingSlash: false, extraHeaders: { Origin: PAGE }, transports: ['websocket'],
         reconnection: false });
      bots.push(s);
      return s;
   };
   t.after(() => bots.forEach((s) => s.close()));

   const [tooMany] = await call(bot(), 'create', { players: Array.from({ length: CAP + 1 }, (_, i) => player(i)), public: true });
   assert.deepStrictEqual(tooMany, { error: 'Invalid players.' }, '51 players on one clock are refused');
   bots.pop().close();

   const owner = bot();
   const [ce, game] = await call(owner, 'create', { players: Array.from({ length: CAP }, (_, i) => player(i)), public: true });
   assert.strictEqual(ce, null);
   assert.strictEqual(game.players.length, CAP, 'a clock with 50 players');
   const code = game.join_code;

   const others = Array.from({ length: CAP - 1 }, bot);
   const reads = await within(Promise.all(others.map((s) => call(s, 'read', { join_code: code }))), 10000, '49 phones reading the clock');
   reads.forEach(([e, g], i) => { assert.strictEqual(e, null, `phone ${i + 2}`); assert.strictEqual(g.join_code, code); });

   // The room holds all 50: the owner's update reaches the other 49.
   const heard = others.map((s) => new Promise((r) => s.once('update', r)));
   const turn = { ...game, state: 'active', players: game.players.map((p, i) => (i === 0 ? { ...p, state: 'playing', date_turn_started: new Date().toISOString() } : p)) };
   const [ue] = await call(owner, 'update', turn);
   assert.strictEqual(ue, null);
   const updates = await within(Promise.all(heard), 10000, 'the update reaching 49 phones');
   assert.ok(updates.every((g) => g.players[0].state === 'playing' && g.players.length === CAP));

   // The 51st phone is refused with the message the page shows (client/src/net.js ROOM_FULL), and stays out of the room.
   const late = bot();
   const [fe, fg] = await call(late, 'read', { join_code: code });
   assert.deepStrictEqual(fe, { error: 'Room full.', full: CAP });
   assert.strictEqual(fg, null);
   const [ufe] = await call(late, 'update', turn);
   assert.deepStrictEqual(ufe, { error: 'Room full.', full: CAP }, 'nor can it edit its way in');
   let leaked = false;
   late.on('update', () => { leaked = true; });
   const again = others.map((s) => new Promise((r) => s.once('update', r)));
   await call(owner, 'update', { ...turn, state: 'paused' });
   await within(Promise.all(again), 10000, 'the second update reaching 49 phones');
   assert.strictEqual(leaked, false, 'the refused phone hears nothing of the room');

   const m = await (await fetch(`${base}/metrics`)).text();
   assert.match(m, /^gentlemans_clock_room_full_total 2$/m);
   assert.match(m, /^kitten_connections_open 51$/m);
   assert.match(m, /^kitten_players 50$/m, 'kitten_players: the 50 in the room');
});

test("kitten's ingest budget: a burst past 120 is dropped unhandled and counted", async (t) => {
   const base = await startServer(t);
   const s = io(base, { path: '/ws', addTrailingSlash: false, extraHeaders: { Origin: PAGE }, transports: ['websocket'], reconnection: false });
   t.after(() => s.close());
   await within(new Promise((r) => s.on('connect', r)), 5000, 'connecting');
   const N = 300;
   let answered = 0;
   for (let i = 0; i < N; ++i) { s.emit('time', () => { ++answered; }); }
   // The bucket refills at 60 a second: after 50 ms there are tokens again, so this marker is handled, and since a
   // socket's messages are handled in order, its answer means all 300 before it were handled or dropped.
   await new Promise((r) => setTimeout(r, 50)); // allow-fixed-wait: a rate limit (one token every 1/60 s)
   await within(new Promise((r) => s.emit('time', r)), 5000, 'the marker after the burst');
   assert.ok(answered >= 120 && answered <= 130, `the burst of 120 (plus what refilled meanwhile): ${answered}`);
   const m = await (await fetch(`${base}/metrics`)).text();
   assert.match(m, new RegExp(`^kitten_messages_dropped_total\\{reason="rate"\\} ${N - answered}$`, 'm'));
   assert.match(m, /^kitten_closes_total\{reason="flood"\} 0$/m);
});
