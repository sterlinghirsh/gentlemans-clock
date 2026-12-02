// The page's link to the server across drops and restarts (client/src/link.js; hornet-web kitten/README.md "Restarts"):
// the notice's delay and words, giving up and Retry, socket.io's retry timings, the clock held still through a restart,
// and the version reload at a natural break, once per pair of builds. A fake clock steps every timer: nothing waits.
const test = require('node:test');
const assert = require('node:assert');
const load = () => import('../client/src/link.js');

/** Timers that run only when the test moves the clock on. */
function fakeClock(t0 = 1_000_000) {
  let now = t0, next = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) { const id = next++; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimeout(id) { timers.delete(id); },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...timers].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) { break; }
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = end;
    },
    get pending() { return timers.size; },
  };
}

function memoryStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); } };
}

test('socket.io retries at 0.5 s growing to 4 s with jitter; the words are kitten\'s', async () => {
  const L = await load();
  assert.deepStrictEqual(L.SOCKET_OPTIONS, { reconnectionDelay: 500, reconnectionDelayMax: 4000, randomizationFactor: 0.5 });
  assert.deepStrictEqual(L.LINK_TEXT, {
    reconnecting: 'Reconnecting…',
    restarting: 'Server updating, back in a moment',
    gaveUp: 'Lost the connection to the server.',
    gaveUpRestarting: 'The server is taking a while to come back.',
    reloading: 'A new version is out: reloading…',
  });
  assert.strictEqual(L.RESTARTING_EVENT, 'kitten:restarting');
  assert.strictEqual(L.TOKEN_EVENT, 'kitten:token');
});

test('a drop shows nothing for a second, then Reconnecting…; back again, nothing', async () => {
  const L = await load();
  const clock = fakeClock();
  let changes = 0;
  const link = L.createLink({ clock, onChange: () => { ++changes; } });
  assert.strictEqual(link.state, 'connecting');
  link.dropped();
  assert.strictEqual(link.state, 'connecting', 'a first connect that fails is the page\'s join error, not a drop');
  link.connected();
  assert.deepStrictEqual([link.state, link.joins], ['joined', 1]);
  link.dropped();
  assert.strictEqual(link.state, 'reconnecting');
  assert.deepStrictEqual(link.view(), { text: null, retry: false });
  const before = changes;
  clock.advance(999);
  assert.deepStrictEqual(link.view(), { text: null, retry: false });
  clock.advance(1);
  assert.deepStrictEqual(link.view(), { text: 'Reconnecting…', retry: false });
  assert.ok(changes > before, 'the page was told to show the notice');
  link.connected();
  assert.deepStrictEqual([link.state, link.joins, link.view().text, clock.pending], ['joined', 2, null, 0]);
});

test('after the server\'s restarting message: Server updating; it clears on the next connect', async () => {
  const L = await load();
  const clock = fakeClock();
  const link = L.createLink({ clock });
  link.connected();
  link.serverRestarting();
  link.dropped();
  clock.advance(1000);
  assert.deepStrictEqual(link.view(), { text: 'Server updating, back in a moment', retry: false });
  link.connected();
  assert.strictEqual(link.restarting, false);
  link.dropped();
  clock.advance(1000);
  assert.strictEqual(link.view().text, 'Reconnecting…', 'a later plain drop is not a restart');
});

test('two minutes away: it stops socket.io and offers Retry, which tries at once with the notice showing', async () => {
  const L = await load();
  const clock = fakeClock();
  const calls = [];
  const link = L.createLink({ clock, stop: () => calls.push('stop'), start: () => calls.push('start') });
  link.connected();
  link.serverRestarting();
  link.dropped();
  clock.advance(119_999);
  assert.deepStrictEqual([link.state, calls], ['reconnecting', []]);
  clock.advance(1);
  assert.deepStrictEqual([link.state, calls], ['gave-up', ['stop']]);
  assert.deepStrictEqual(link.view(), { text: 'The server is taking a while to come back.', retry: true });
  link.retry();
  assert.deepStrictEqual([link.state, calls], ['reconnecting', ['stop', 'start']]);
  assert.deepStrictEqual(link.view(), { text: 'Server updating, back in a moment', retry: false }, 'shown at once');
  clock.advance(120_000);
  assert.strictEqual(link.state, 'gave-up', 'gives up again after another two minutes');
  link.retry();
  link.connected();
  assert.deepStrictEqual([link.state, link.view().text], ['joined', null]);

  const plain = L.createLink({ clock });
  plain.connected();
  plain.dropped();
  clock.advance(120_000);
  assert.deepStrictEqual(plain.view(), { text: 'Lost the connection to the server.', retry: true });
  plain.close();
  assert.deepStrictEqual([plain.state, plain.view().text], ['closed', null]);
  plain.connected();
  assert.strictEqual(plain.state, 'closed', 'a closed link stays closed');
});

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
