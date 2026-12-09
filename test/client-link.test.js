// The page's helpers around kitten's ResumeLink (client/src/link.js; kitten/README.md "Restarts"): the clock held still
// through a restart, and the version reload at a natural break, once per pair of builds. The link itself (retries, the
// notice, Retry) is kitten's, tested there; test/net.test.js runs it against the server.
import test from 'node:test';
import assert from 'node:assert';
const load = () => import('../client/src/link.js');

function memoryStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); } };
}

test('the clock held still through a restart: the display and a tap read the moment it stopped', async () => {
  const L = await load();
  const M = await import('../client/src/model.js');
  let t = Date.parse('2026-12-01T20:00:00Z');
  const clock = L.createFreeze(() => t);
  const g = M.newGame({ perTurn: 5, perGame: 60 }, t);
  M.startClock(g, 0, clock.now());
  t += 3000;
  clock.freeze();                       // the server's restarting message, 3 s into the turn
  t += 4000;                            // the restart takes 4 s
  assert.strictEqual(clock.frozen, true);
  assert.deepStrictEqual(M.timeLeft(g, g.players[0], clock.now()), { gameTimeLeft: 60, turnTimeLeft: 2 }, 'still 2 s of turn left');
  M.nextPlayer(g, clock.now());         // a tap meanwhile settles the turn at the stop
  assert.deepStrictEqual([g.players[0].game_time_used, g.players[0].turn_time_used], [0, 0]);
  clock.freeze();
  clock.unfreeze();                     // the server answered after the reconnect
  assert.deepStrictEqual([clock.frozen, clock.now()], [false, t]);
});

test('another build reloads at a natural break, never mid-turn, once per pair of builds', async () => {
  const L = await load();
  const s = memoryStorage();
  assert.strictEqual(L.reloadFor('b1', 'b1', s), null, 'the same build');
  assert.strictEqual(L.reloadFor('dev', 'b2', s), null, 'a dev page');
  assert.strictEqual(L.reloadFor('b1', 'dev', s), null, 'a dev server');
  assert.strictEqual(L.reloadFor('b1', '', s), null);
  const key = L.reloadFor('b1', 'b2', s);
  assert.strictEqual(key, 'gcReloaded:b1>b2');

  const running = { state: 'active' }, paused = { state: 'paused' };
  assert.strictEqual(L.atBreak({ view: 'game', game: running, hidden: false }), false, 'mid-turn: wait');
  assert.strictEqual(L.atBreak({ view: 'game', game: running, hidden: true }), true, 'the page hidden');
  assert.strictEqual(L.atBreak({ view: 'game', game: paused, hidden: false }), true, 'paused');
  assert.strictEqual(L.atBreak({ view: 'home', game: null, hidden: false }), true);

  assert.strictEqual(L.markReload(key, s), true);
  assert.strictEqual(L.reloadFor('b1', 'b2', s), null, 'this tab already reloaded for b1 -> b2 (a stale cache can\'t loop)');
  assert.strictEqual(L.reloadFor('b2', 'b3', s), 'gcReloaded:b2>b3', 'a later pair may reload again');
  const forgetful = { getItem: () => null, setItem: () => {} };
  assert.strictEqual(L.markReload('gcReloaded:x>y', forgetful), false, 'storage that forgets: no reload (it would loop)');
  const refusing = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
  assert.strictEqual(L.reloadFor('b1', 'b2', refusing), null);
  assert.strictEqual(L.markReload('k', refusing), false);
});
