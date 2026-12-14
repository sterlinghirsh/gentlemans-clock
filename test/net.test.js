// The page's link (client/src/net.js) against the real server binary (crates/gc-server, built by `pnpm test` first):
// making a clock, following it, a tap's patch reaching every phone, the codes nobody made, the 50-phone cap, and a
// restart that brings the phones back to their seats with the clock. Each server gets its own port (0) and data folder;
// every wait is on a message or an exit, never on time.
import test from 'node:test';
import assert from 'node:assert';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClockLink, NOT_FOUND, ROOM_FULL } from '../client/src/net.js';
import * as M from '../client/src/model.js';

const BIN = join(execFileSync('node', ['scripts/cargo.mjs', '--print-target-dir'], { encoding: 'utf8' }).trim(), 'release', 'gc-server');

/** A server on `bind` with its handoff in `dir`: resolves with its origin once it listens. */
function start(dir, bind = '127.0.0.1:0') {
  const proc = spawn(BIN, ['--bind', bind], { env: { ...process.env, DATA_DIR: dir, BUILD_ID: 'test' }, stdio: ['ignore', 'ignore', 'pipe'] });
  const exited = new Promise((r) => proc.on('exit', (code) => r(code)));
  return new Promise((resolve, reject) => {
    let err = '';
    proc.stderr.on('data', (d) => {
      err += d;
      const m = /on ws:\/\/([\d.:]+) /.exec(err); // the whole address: a chunk can end mid-port
      if (m) { resolve({ proc, exited, origin: `http://${m[1]}`, bind: m[1] }); }
    });
    proc.on('exit', (code) => reject(new Error(`gc-server exited ${code}: ${err}`)));
  });
}

function memoryStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); } };
}

/** Real timers, except that while `held` the reconnect waits are kept until `release()` runs them. */
function holdableTimers() {
  const kept = [];
  const t = {
    held: false,
    now: () => Date.now(),
    setTimeout: (fn, ms) => (t.held ? (kept.push(fn), -1) : setTimeout(fn, ms)),
    clearTimeout: (id) => clearTimeout(id),
    setInterval: (fn, ms) => { const i = setInterval(fn, ms); i.unref(); return i; },
    clearInterval: (i) => clearInterval(i),
    release() { t.held = false; for (const fn of kept.splice(0)) { fn(); } },
  };
  return t;
}

/** A phone: its link, and a queue of what the server told it. */
function phone(origin, timers = undefined) {
  const heard = [];
  let wake = null;
  const note = (x) => { heard.push(x); if (wake) { const w = wake; wake = null; w(); } };
  const link = new ClockLink({
    server: origin, storage: memoryStorage(), timing: { firstRetryMs: 20, jitterMs: 0, maxRetryMs: 50 }, timers,
    on: { update: (g, how) => note({ update: g, ...how }), restarting: () => note({ restarting: true }),
      refused: (reason) => note({ refused: reason }) },
  });
  /** The next thing heard that `pick` accepts. */
  async function next(pick = () => true) {
    for (;;) {
      const i = heard.findIndex(pick);
      if (i >= 0) { return heard.splice(i, 1)[0]; }
      await new Promise((r) => { wake = r; });
    }
  }
  return { link, next };
}

function twoPlayerGame() {
  const g = M.newGame({}, Date.now());
  g.public = true;
  return g;
}

test('a made clock is followed by its code; a tap reaches every phone as a patch, marked as its own on the tapper', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gc-net-'));
  const s = await start(dir);
  t.after(() => { s.proc.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }); });
  const a = phone(s.origin), b = phone(s.origin);
  const made = await a.link.open({ game: twoPlayerGame() });
  assert.match(made.join_code, /^[a-z0-9]{5}$/);
  assert.equal(a.link.code, made.join_code);
  const followed = await b.link.open({ code: made.join_code.toUpperCase() });
  assert.deepStrictEqual(followed.players.map((p) => p.name), ['Player 1', 'Player 2']);

  const tapped = M.startClock(M.clone(made), 0, Date.now(), a.link.skew);
  assert.ok(a.link.update(tapped));
  const [ua, ub] = await Promise.all([a.next((x) => x.update), b.next((x) => x.update)]);
  assert.equal(ua.mine, true);
  assert.equal(ub.mine, false);
  assert.equal(ub.update.state, 'active');
  assert.equal(ub.update.players[0].state, 'playing');
  assert.equal(typeof ub.update.players[0].date_turn_started, 'number', 'the server stamps the turn in its ms');
  assert.deepStrictEqual(ua.update, ub.update);
  a.link.close(); b.link.close();
});

test('a code nobody made is not found; the 51st phone on a clock is refused as full', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gc-net-'));
  const s = await start(dir);
  t.after(() => { s.proc.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }); });
  await assert.rejects(phone(s.origin).link.open({ code: 'zzzzz' }), { message: NOT_FOUND });
  const first = phone(s.origin);
  const g = await first.link.open({ game: twoPlayerGame() });
  const rest = Array.from({ length: 49 }, () => phone(s.origin));
  await Promise.all(rest.map((p) => p.link.open({ code: g.join_code })));
  const late = phone(s.origin);
  await assert.rejects(late.link.open({ code: g.join_code }), { message: ROOM_FULL });
  assert.equal(late.link.state, 'refused');
  for (const p of [first, ...rest]) { p.link.close(); }
});

test('a restart: the phones hear it, come back to their seats, and the clock is still there', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gc-net-'));
  let s = await start(dir);
  t.after(() => { s.proc.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }); });
  const a = phone(s.origin), b = phone(s.origin);
  const g = await a.link.open({ game: twoPlayerGame() });
  await b.link.open({ code: g.join_code });
  const slots = [a.link.slot, b.link.slot];
  a.link.update(M.startClock(M.clone(g), 0, Date.now(), a.link.skew));
  const running = (await a.next((x) => x.update)).update;
  await b.next((x) => x.update);

  s.proc.kill('SIGTERM');
  await Promise.all([a.next((x) => x.restarting), b.next((x) => x.restarting)]);
  assert.equal(await s.exited, 0, 'a stop hands the clocks over and exits 0');
  // Alice taps Next while the server is away: the tap waits, and goes onto the restored clock (still the same version).
  assert.ok(a.link.update(M.nextPlayer(M.clone(running), Date.now(), a.link.skew)));
  s = await start(dir, s.bind);
  const [ra, rb] = await Promise.all([a.next((x) => x.mine), b.next((x) => x.update && x.update.players[1].state === 'playing')]);
  assert.equal(ra.update.join_code, g.join_code);
  assert.equal(ra.update.players[1].state, 'playing', 'her Next went through');
  assert.deepStrictEqual(rb.update.players.map((p) => p.guid), g.players.map((p) => p.guid));
  assert.deepStrictEqual([a.link.slot, b.link.slot], slots, 'back in their seats by their tokens');
  assert.equal(a.link.link.counters.resumes, 1);
  a.link.close(); b.link.close();
});

test('a tap made while the link was down goes when nobody else moved meanwhile, and is dropped when someone did', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gc-net-'));
  const s = await start(dir);
  t.after(() => { s.proc.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }); });
  const timers = holdableTimers();
  const a = phone(s.origin, timers), b = phone(s.origin);
  const g = await a.link.open({ game: twoPlayerGame() });
  await b.link.open({ code: g.join_code });
  /** Drops Alice's socket and holds her reconnect until `timers.release()`. */
  const drop = async () => {
    timers.held = true;
    const ws = /** @type {WebSocket} */ (a.link.ws);
    await new Promise((r) => { ws.addEventListener('close', r); ws.close(); });
    assert.equal(a.link.state, 'reconnecting');
  };

  // Nobody moves while Alice is away: her tap goes at the Welcome.
  await drop();
  assert.ok(a.link.update(M.startClock(M.clone(g), 0, Date.now(), a.link.skew)));
  timers.release();
  const mine = await a.next((x) => x.update);
  assert.equal(mine.mine, true);
  assert.equal(mine.update.players[0].state, 'playing');
  await b.next((x) => x.update);

  // Bob moves the turn on while Alice is away; her stale tap would undo it, so it's dropped and she gets his game.
  await drop();
  const stale = M.pauseClock(M.clone(mine.update), Date.now(), a.link.skew);
  a.link.update(stale);
  assert.ok(b.link.update(M.nextPlayer(M.clone(/** @type {any} */ (b.link.game)), Date.now(), b.link.skew)));
  const bobs = (await b.next((x) => x.update)).update;
  timers.release();
  const back = await a.next((x) => x.update);
  assert.equal(back.resync, true);
  assert.deepStrictEqual(back.update, bobs, 'Bob\'s move stands');
  assert.match((await a.next((x) => x.refused)).refused, /changed/);
  // The server took nothing from Alice: Bob's next tap is the very next version.
  b.link.update(M.pauseClock(M.clone(bobs), Date.now(), b.link.skew));
  await Promise.all([a.next((x) => x.update), b.next((x) => x.update)]);
  assert.deepStrictEqual([a.link.version, b.link.version], [4, 4], 'made (1), Alice\'s first tap (2), Bob\'s Next (3), his pause (4)');
  a.link.close(); b.link.close();
});

test('a phone\'s own double tap goes as two moves; two phones tapping at once, the later is refused and the first stands', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gc-net-'));
  const s = await start(dir);
  t.after(() => { s.proc.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }); });
  const a = phone(s.origin), b = phone(s.origin);
  const g = await a.link.open({ game: twoPlayerGame() });
  await b.link.open({ code: g.join_code });

  // Alice taps Start then Next before her first patch comes back: the second waits for it and goes onto it.
  const started = M.startClock(M.clone(g), 0, Date.now(), a.link.skew);
  a.link.update(started);
  a.link.update(M.nextPlayer(M.clone(started), Date.now(), a.link.skew));
  await a.next((x) => x.update && x.update.players[1].state === 'playing');
  assert.equal(a.link.version, 3, 'made (1), Start (2), Next (3)');

  // Both tap on version 3 before either hears the other: one goes, the other is refused, and nothing is undone.
  await b.next(() => b.link.version === 3);
  b.link.update(M.pauseClock(M.clone(/** @type {any} */ (b.link.game)), Date.now(), b.link.skew));
  a.link.update(M.nextPlayer(M.clone(/** @type {any} */ (a.link.game)), Date.now(), a.link.skew));
  const refused = await Promise.race([a.next((x) => x.refused).then((x) => ['a', x.refused]), b.next((x) => x.refused).then((x) => ['b', x.refused])]);
  assert.match(refused[1], /Another phone/);
  await Promise.all([a.next((x) => x.update && a.link.version === 4), b.next((x) => x.update && b.link.version === 4)]);
  assert.deepStrictEqual(a.link.game, b.link.game);
  assert.equal(a.link.version, 4, 'one of the two taps, not both');
  a.link.close(); b.link.close();
});
