// A smooth restart of the real server (hornet-web kitten/README.md "Restarts"): two phones in a public game with its
// clock running, SIGTERM, a new process on the same port and DATA_DIR, and the phones back with their resume tokens.
// The new process holds the same game, puts both phones back in its room before they read it, and has not charged the
// running turn for the restart. Waits are on events, log lines and the process's exit, never on time; each has a cap
// that fails the test naming what was pending.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { io } = require('socket.io-client');

const PAGE = 'https://sterlinghirsh.com';
// GC_SERVER_ENTRY=.tmp/server/main.cjs runs the same test against the deploy's esbuild bundle (npm run bundle).
const ENTRY = process.env.GC_SERVER_ENTRY || 'server/main.js';
const RESTARTING = 'kitten:restarting', TOKEN = 'kitten:token', BUILD = 'kitten:build';

/** `promise`, or a failure naming `what` once `ms` have passed (a cap: it fails, it never carries on). */
function within(promise, what, ms = 10_000) {
   let timer;
   const cap = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms); // allow-fixed-wait: a cap
   });
   return Promise.race([promise, cap]).finally(() => clearTimeout(timer));
}

/** The server as a child process; resolves once its listening line names the port. */
function startServer(env) {
   const child = spawn(process.execPath, [ENTRY], {
      env: { ...process.env, HOST: '127.0.0.1', ALLOWED_ORIGINS: PAGE, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
   child.out = '';
   child.exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
   child.stderr.on('data', (d) => { child.out += d; });
   const listening = new Promise((resolve, reject) => {
      child.stdout.on('data', (d) => {
         child.out += d;
         const m = /listening on 127\.0\.0\.1:(\d+)/.exec(child.out);
         if (m) { resolve(Number(m[1])); }
      });
      child.exited.then(({ code }) => reject(new Error(`the server exited (${code}) before listening:\n${child.out}`)));
   });
   return within(listening, 'the server\'s listening line').then((port) => { child.port = port; return child; });
}

/** A phone: no reconnection of its own (the test reconnects it, as socket.io would, with the token it was given). */
function phone(port, token = '') {
   const s = io(`http://127.0.0.1:${port}`, { path: '/ws', addTrailingSlash: false, transports: ['websocket'],
      reconnection: false, forceNew: true, extraHeaders: { Origin: PAGE }, auth: { token } });
   s.log = [];
   s.token = token;
   s.on(TOKEN, (t) => { s.token = t; });
   s.on(BUILD, (b) => { s.build = b; });
   s.on(RESTARTING, () => s.log.push('restarting'));
   s.on('disconnect', (reason) => s.log.push(`disconnect ${reason}`));
   s.connected$ = within(new Promise((resolve, reject) => { s.on('connect', resolve); s.on('connect_error', reject); }),
      'a phone to connect');
   return s;
}
const call = (s, ev, model) => within(new Promise((resolve) => s.emit(ev, { model }, (e, g) => resolve([e, g]))), `${ev}'s answer`);
const next = (s, ev, what) => within(new Promise((resolve) => s.once(ev, resolve)), what);

async function scrape(port) {
   const text = await (await fetch(`http://127.0.0.1:${port}/metrics`)).text();
   const samples = {};
   for (const line of text.split('\n')) {
      const m = /^([a-z_]+(?:\{[^}]*\})?) (\S+)$/.exec(line);
      if (m) { samples[m[1]] = Number(m[2]); }
   }
   return samples;
}

test('restart: both phones back in their game, with the running turn paused for the restart', async (t) => {
   const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-restart-'));
   t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
   const first = await startServer({ PORT: '0', DATA_DIR: dataDir, BUILD_ID: 'restart-b1' });
   t.after(() => first.kill('SIGKILL'));
   const port = first.port;

   // Alice's phone makes a public game for two; Bob's joins it by code; Alice starts her clock.
   const a = phone(port), b = phone(port);
   t.after(() => { a.close(); b.close(); });
   await Promise.all([a.connected$, b.connected$]);
   assert.strictEqual(a.build, 'restart-b1', 'the server says its build as a phone connects');
   const players = [{ name: 'Alice', guid: 'g1', color: 'red' }, { name: 'Bob', guid: 'g2', color: 'blue' }];
   const [e1, made] = await call(a, 'create', { public: true, time_per_turn: 5, time_per_game: 600, players });
   assert.strictEqual(e1, null);
   const code = made.join_code;
   const [e2] = await call(b, 'read', { join_code: code });
   assert.strictEqual(e2, null);
   assert.match(a.token, /^[0-9a-f]{32}$/, 'a resume token for the clock it opened');
   assert.match(b.token, /^[0-9a-f]{32}$/);
   assert.notStrictEqual(a.token, b.token);
   const started = next(b, 'update', 'Bob to hear the clock start');
   const [e3, running] = await call(a, 'update', { ...made, state: 'active',
      players: [{ ...players[0], state: 'playing', date_turn_started: new Date().toISOString() }, players[1]] });
   assert.strictEqual(e3, null);
   const dtsBefore = Date.parse(running.players[0].date_turn_started);
   assert.ok(dtsBefore > 0, 'the server stamped the turn\'s start');
   await started;

   // SIGTERM: both phones hear the restart, then lose the connection; the process exits 0 with its handoff written.
   const aGone = next(a, 'disconnect', 'Alice\'s phone to be disconnected');
   const bGone = next(b, 'disconnect', 'Bob\'s phone to be disconnected');
   first.kill('SIGTERM');
   await Promise.all([aGone, bGone]);
   assert.deepStrictEqual(a.log, ['restarting', 'disconnect transport close']);
   assert.deepStrictEqual(b.log, ['restarting', 'disconnect transport close']);
   assert.deepStrictEqual(await within(first.exited, 'the first server to exit'), { code: 0, signal: null });
   assert.match(first.out, /stopped for a restart in \d+ ms: a handoff of 1 room\(s\) and 2 token\(s\)/);
   assert.ok(fs.existsSync(path.join(dataDir, 'handoff.json')), 'the handoff is in DATA_DIR');
   assert.ok(fs.existsSync(path.join(dataDir, 'games.json')), 'and the games, as before');

   // The next process, on the same port and DATA_DIR.
   const tSpawn = Date.now();
   const second = await startServer({ PORT: String(port), DATA_DIR: dataDir, BUILD_ID: 'restart-b1' });
   const tReady = Date.now();
   t.after(() => second.kill('SIGKILL'));
   assert.match(second.out, /restored 1 game\(s\); resumed 1 running clock\(s\) after \d+\.\d+ s paused; 2 resume token\(s\)/);
   assert.ok(fs.existsSync(path.join(dataDir, 'handoff.json.old')) && !fs.existsSync(path.join(dataDir, 'handoff.json')),
      'read once and retired');

   // Both phones come back with their tokens.
   const a2 = phone(port, a.token), b2 = phone(port, b.token);
   t.after(() => { a2.close(); b2.close(); });
   await Promise.all([a2.connected$, b2.connected$]);

   // The same game and players, and the turn paused from the save to the restore: its start moved on by exactly the
   // time the server was away, so the time Alice has used is what it was when the first process stopped.
   const [e4, after] = await call(a2, 'read', { join_code: code });
   assert.strictEqual(e4, null);
   assert.deepStrictEqual(after.players.map((p) => [p.name, p.guid, p.state]), [['Alice', 'g1', 'playing'], ['Bob', 'g2', 'waiting']]);
   assert.strictEqual(after.state, 'active');
   const savedAt = JSON.parse(fs.readFileSync(path.join(dataDir, 'handoff.json.old'), 'utf8')).savedAt;
   const shift = Date.parse(after.players[0].date_turn_started) - dtsBefore;
   const restoredAt = savedAt + shift;
   assert.ok(restoredAt >= tSpawn && restoredAt <= tReady,
      `the clock ran again at the restore (${restoredAt}), between the second process's start (${tSpawn}) and its listening (${tReady})`);
   t.diagnostic(`paused ${shift} ms: SIGTERM's save at ${savedAt}, the restore ${restoredAt - tSpawn} ms after the new process was spawned`);

   // Bob's phone is in the game's room again without reading it: it hears Alice's next update.
   const heard = next(b2, 'update', 'Bob\'s phone to hear Alice\'s update after the restart (its token put it back in the room)');
   const [e5] = await call(a2, 'update', { ...after, players: [after.players[0], { ...after.players[1], color: 'green' }] });
   assert.strictEqual(e5, null);
   assert.strictEqual((await heard).players[1].color, 'green');

   // What the deploy reads back.
   const m = await scrape(port);
   assert.strictEqual(m.kitten_rooms_restored_total, 1);
   assert.strictEqual(m.kitten_players_resumed_total, 2);
   assert.ok(m.kitten_handoff_bytes > 0);
   assert.ok(m.kitten_handoff_age_seconds >= 0);

   // A token whose phone is still connected (a copy of the tab) is a new phone, not a second resume.
   const copy = phone(port, a2.token);
   t.after(() => copy.close());
   await copy.connected$;
   assert.strictEqual((await scrape(port)).kitten_players_resumed_total, 2);

   second.kill('SIGTERM');
   assert.deepStrictEqual(await within(second.exited, 'the second server to exit'), { code: 0, signal: null });
});
