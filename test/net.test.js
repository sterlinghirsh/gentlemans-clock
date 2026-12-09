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

/** A phone: its link, and a queue of what the server told it. */
function phone(origin) {
  const heard = [];
  let wake = null;
  const note = (x) => { heard.push(x); if (wake) { const w = wake; wake = null; w(); } };
  const link = new ClockLink({
    server: origin, storage: memoryStorage(), timing: { firstRetryMs: 20, jitterMs: 0, maxRetryMs: 50 },
    on: { update: (g, how) => note({ update: g, ...how }), restarting: () => note({ restarting: true }) },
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

  s.proc.kill('SIGTERM');
  await Promise.all([a.next((x) => x.restarting), b.next((x) => x.restarting)]);
  assert.equal(await s.exited, 0, 'a stop hands the clocks over and exits 0');
  s = await start(dir, s.bind);
  const [ra, rb] = await Promise.all([a.next((x) => x.resync), b.next((x) => x.resync)]);
  assert.equal(ra.update.join_code, g.join_code);
  assert.deepStrictEqual(rb.update.players.map((p) => p.guid), g.players.map((p) => p.guid));
  assert.deepStrictEqual([a.link.slot, b.link.slot], slots, 'back in their seats by their tokens');
  assert.equal(a.link.link.counters.resumes, 1);
  a.link.close(); b.link.close();
});
