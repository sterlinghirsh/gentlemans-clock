// The phone's link to the clock server across dropped connections and server restarts: kitten's rules for a page
// (hornet-web kitten/README.md "Restarts"; kitten/web/reconnect.ts at 36323a090773), around socket.io's own
// reconnection rather than kitten's ResumeLink, which drives a plain WebSocket. DOM-free, and the clock is passed in,
// so test/client-link.test.js steps it.
//
// - Retries: socket.io's, 0.5 s growing to 4 s with jitter (SOCKET_OPTIONS; its backoff doubles, where kitten's grows
//   1.5x). After two minutes away the link gives up (stops socket.io) until the page's Retry button.
// - Notice: none for the first second after a drop; then "Reconnecting…", or "Server updating, back in a moment" once
//   the server said it is restarting (its 'kitten:restarting').
// - Resume token: the server gives one with each clock the phone opens ('kitten:token'); it is kept in sessionStorage
//   (per tab, per server) and sent in every handshake, so the server puts the phone back in its clock's room.
// - Version: a server from another build ('kitten:build') reloads the page at its next natural break, at most once per
//   tab for a pair of builds, so a stale cache can't loop.

/** kitten/server-node/restart.mjs's socket.io events, and the server's build (this game's own, not kitten's yet). */
export const RESTARTING_EVENT = 'kitten:restarting';
export const TOKEN_EVENT = 'kitten:token';
export const BUILD_EVENT = 'kitten:build';

/** socket.io's reconnection: 0.5 s, doubling to 4 s, each wait 50% either way at random. */
export const SOCKET_OPTIONS = { reconnectionDelay: 500, reconnectionDelayMax: 4000, randomizationFactor: 0.5 };

/** kitten's LINK_TIMING (the parts a socket.io page uses). */
export const LINK_TIMING = { noticeAfterMs: 1000, giveUpAfterMs: 120_000 };

/** kitten's LINK_TEXT, word for word. */
export const LINK_TEXT = {
  reconnecting: 'Reconnecting…',
  restarting: 'Server updating, back in a moment',
  gaveUp: 'Lost the connection to the server.',
  gaveUpRestarting: 'The server is taking a while to come back.',
  reloading: 'A new version is out: reloading…',
};

const realClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
};

/** Where a tab keeps its resume token for a server. */
export const tokenKey = (server) => `gcToken:${server}`;

/**
 * The link's state for one socket. The page tells it what socket.io reported (connected, dropped, restarting); it
 * stops and starts socket.io through `stop` and `start`, and calls `onChange` when what it shows changes.
 * States: 'connecting' (the first connect), 'joined', 'reconnecting' (dropped after it was joined), 'gave-up', 'closed'.
 */
export function createLink({ clock = realClock, stop = () => {}, start = () => {}, onChange = () => {}, timing = {} } = {}) {
  const t = { ...LINK_TIMING, ...timing };
  let state = 'connecting';
  let restarting = false;
  let noticeAt = Infinity;
  let joins = 0;
  const timers = { notice: null, giveUp: null };
  const clear = (k) => { if (timers[k] !== null) { clock.clearTimeout(timers[k]); timers[k] = null; } };
  const away = (now, showAt) => {
    state = 'reconnecting';
    noticeAt = showAt;
    clear('notice');
    clear('giveUp');
    if (showAt > now) { timers.notice = clock.setTimeout(() => { timers.notice = null; onChange(); }, showAt - now); }
    timers.giveUp = clock.setTimeout(() => {
      timers.giveUp = null;
      if (state !== 'reconnecting') { return; }
      state = 'gave-up';
      stop();
      onChange();
    }, t.giveUpAfterMs);
    onChange();
  };
  return {
    get state() { return state; },
    /** The server said it is restarting since the last connect. */
    get restarting() { return restarting; },
    /** Connects so far: a server answer counts as after a restart only once this has moved on. */
    get joins() { return joins; },
    /** socket.io connected (the first time, or back after a drop or a retry). */
    connected() {
      if (state === 'closed') { return; }
      state = 'joined';
      restarting = false;
      noticeAt = Infinity;
      ++joins;
      clear('notice');
      clear('giveUp');
      onChange();
    },
    /** socket.io lost the connection (not one the page closed): its reconnection is on the way. */
    dropped() {
      if (state !== 'joined') { return; }
      const now = clock.now();
      away(now, now + t.noticeAfterMs);
    },
    /** The server's 'kitten:restarting': the coming drop is a restart. */
    serverRestarting() {
      if (restarting) { return; }
      restarting = true;
      onChange();
    },
    /** The give-up's Retry button: connect again at once, with the notice showing. */
    retry() {
      if (state !== 'gave-up') { return; }
      const now = clock.now();
      away(now, now);
      start();
    },
    /** The page is done with the server (it left the game). */
    close() {
      state = 'closed';
      clear('notice');
      clear('giveUp');
    },
    /** What to show now: a line of text (null: nothing) and whether to offer Retry. */
    view(now = clock.now()) {
      if (state === 'reconnecting' && now >= noticeAt) {
        return { text: restarting ? LINK_TEXT.restarting : LINK_TEXT.reconnecting, retry: false };
      }
      if (state === 'gave-up') { return { text: restarting ? LINK_TEXT.gaveUpRestarting : LINK_TEXT.gaveUp, retry: true }; }
      return { text: null, retry: false };
    },
  };
}

/**
 * The clock the page reads, held still from a server restart's message until the server answers again after it: the
 * server pauses a running turn while it restarts, so the page shows it paused, and a tap meanwhile settles the turn at
 * the moment the server stopped.
 */
export function createFreeze(read = () => Date.now()) {
  let at = null;
  return {
    now: () => (at === null ? read() : at),
    get frozen() { return at !== null; },
    freeze() { if (at === null) { at = read(); } },
    unfreeze() { at = null; },
  };
}

/**
 * A server of another build: the key of the (page build -> server build) pair when the page should reload for it, or
 * null (the same build, a dev build on either side, or this tab already reloaded for that pair).
 */
export function reloadFor(pageBuild, serverBuild, storage) {
  if (!pageBuild || !serverBuild || pageBuild === 'dev' || serverBuild === 'dev' || pageBuild === serverBuild) { return null; }
  const key = `gcReloaded:${pageBuild}>${serverBuild}`;
  try { if (storage && storage.getItem(key) !== null) { return null; } } catch { return null; }
  return key;
}

/** A natural break for a reload: not in a running game, or the page hidden. Never mid-turn on screen. */
export function atBreak({ view, game, hidden }) {
  return !!hidden || view !== 'game' || !game || game.state !== 'active';
}

/** Marks the reload for `key` and says whether it may happen: only when the tab will remember it (storage that takes
 * the write but can't give it back would loop). */
export function markReload(key, storage) {
  try {
    storage.setItem(key, 'reloaded');
    return storage.getItem(key) === 'reloaded';
  } catch { return false; }
}
