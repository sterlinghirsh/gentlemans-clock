// The page's link to a public clock on the server (crates/gc-server: a room on kitten's room host): one WebSocket of
// kitten-wire messages (wire.schema.json), kept through drops and restarts by kitten's ResumeLink
// (kitten/web/reconnect.ts: the resume token per tab, the retry timings, the notice's words, the give-up and Retry).
// DOM-free: the socket, storage and timers are passed in, so test/net.test.js runs it against the real server binary.
//
// - open({code}) follows a clock; open({game}) makes one. It resolves with the game at the Welcome, or rejects with
//   NOT_FOUND, ROOM_FULL, the server's reason, or UNREACHABLE.
// - update(game) sends the phone's game after a tap; every phone on the clock, this one too, then gets the server's
//   version as a patch (patch.js), which `on.update(game, {mine})` hands to the page. Each Update names the version it
//   was made on, and the server refuses one made on an older version (another phone moved first: `on.refused(reason)`,
//   and the other phone's patch brings the page the game). A tap made while this phone's last one is still on its way
//   waits for that one's patch and goes onto it (a quick double tap is two moves). A tap while the link is down waits
//   and goes at the next Welcome if the clock is still at the version the tap was made on; if another phone moved
//   meanwhile, the tap would undo that move, so it is dropped (`on.refused(TAP_DROPPED)`) and the page gets the game.
// - Back after a drop or a restart, the Welcome carries the whole game (`on.update(game, {resync: true})`).
// - The clock skew: the server's time in the Welcome, then each Pong (a Ping every 15 s also keeps the connection open:
//   kitten-net closes one quiet for 30 s).
import { ResumeLink, LINK_TIMING } from '../../kitten/web/reconnect.ts';
import { encodeMsg, decodeMsg, SCHEMA_HASH } from './wire.ts';
import { mergePatch } from './patch.js';

/** What open() rejects with; the page words each. */
export const NOT_FOUND = 'Game not found.';
export const ROOM_FULL = 'Room full.';
export const UNREACHABLE = 'The server did not answer.';
export const BAD_VERSION = 'A new version is out.';
export const TAP_DROPPED = 'The game changed while you were offline. Your tap didn’t go through.';
export const PING_MS = 15_000;

/** Where a tab keeps its resume token for a clock on a server (sessionStorage: per tab). */
export const tokenKey = (server, code) => `gcToken:${server}:${code}`;

/** The socket's URL for a server origin ('' or null: the page's own). */
export function socketUrl(server, here = globalThis.location) {
  const origin = server || (here ? here.origin : 'http://127.0.0.1:3002');
  return origin.replace(/^http/, 'ws') + '/ws';
}

const realTimers = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); if (typeof t !== 'number') /** @type {{unref?: () => void}} */ (t).unref?.(); return t; },
  clearTimeout: (t) => clearTimeout(t),
  setInterval: (fn, ms) => { const t = setInterval(fn, ms); if (typeof t !== 'number') /** @type {{unref?: () => void}} */ (t).unref?.(); return t; },
  clearInterval: (t) => clearInterval(t),
};
const sessionStore = () => { try { return globalThis.sessionStorage ?? null; } catch { return null; } };
/** @param {import('./wire.ts').Msg} m */
const bytes = (m) => encodeMsg(m).bytes();

/**
 * @typedef {import('./state-types.d.ts').ClockGame} ClockGame
 * @typedef {import('./state-types.d.ts').PublicGame} PublicGame
 * @typedef {{
 *   update?: (game: PublicGame, status: {mine?: boolean, resync?: boolean}) => void,
 *   refused?: (reason: string) => void,
 *   link?: () => void,
 *   restarting?: () => void,
 *   build?: (build: string) => void,
 *   badVersion?: () => void
 * }} ClockHandlers
 */
export class ClockLink {
  /**
   * server: the server's origin ('' for the page's own); on: {update(game, {mine, resync}), refused(reason), link(),
   * restarting(), build(build), badVersion()}. WebSocket, storage, timers and timing are for tests.
   * @param {{server?: string, on?: ClockHandlers, WebSocket?: typeof globalThis.WebSocket,
   *   storage?: import('../../kitten/web/reconnect.ts').LinkStorage | null, timers?: typeof realTimers,
   *   timing?: Partial<import('../../kitten/web/reconnect.ts').LinkTiming>}} options
   */
  constructor({ server = '', on = {}, WebSocket = globalThis.WebSocket, storage = sessionStore(), timers = realTimers, timing = {} } = {}) {
    this.server = server || '';
    this.on = on;
    this.WS = WebSocket;
    this.storage = storage;
    this.timers = timers;
    this.timing = timing;
    /** @type {ResumeLink | null} */
    this.link = null;
    /** @type {WebSocket | null} */
    this.ws = null;
    this.code = '';
    this.slot = -1;
    /** @type {PublicGame | null} */
    this.game = null;
    this.version = 0;
    this.skew = 0; // local minus server, ms
    this.joins = 0;
    /** @type {{resolve: (game: PublicGame) => void, reject: (error: Error) => void} | null} */
    this.pending = null; // open()'s promise callbacks until the first Welcome
    /** @type {ClockGame | null} */
    this.waiting = null; // the next tap's game, not sent yet (the link was down, or the last tap is on its way)
    this.waitingVersion = 0; // the version it is to go onto
    /** @type {{game: ClockGame, base: number} | null} */
    this.sent = null; // the tap on its way: its game and the version it was made on, until its patch or a refusal
    /** @type {ReturnType<typeof setInterval> | null} */
    this.pinger = null;
    this.pingAt = new Map();
    this.nextPing = 1;
  }

  /** Follows the clock `code`, or makes one from `game`.
   * @param {{code?: string, game?: ClockGame | null}} target @returns {Promise<PublicGame>} */
  open({ code = '', game = null }) {
    this.close();
    this.code = code;
    this.joins = 0;
    const making = !code ? JSON.stringify(game) : '';
    const key = tokenKey(this.server || 'here', code || 'new');
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
      this.link = new ResumeLink({
        key, storage: this.storage,
        clock: { now: this.timers.now, setTimeout: this.timers.setTimeout, clearTimeout: this.timers.clearTimeout },
        timing: this.timing,
        open: () => /** @type {import('../../kitten/web/reconnect.ts').LinkSocket} */ (this.socket()),
        hello: (token) => bytes({ type: 'Hello', schema: SCHEMA_HASH, token, room: this.code, game: this.code ? '' : making }),
        message: (data) => this.message(data),
      });
    });
  }

  socket() {
    const ws = this.ws = new this.WS(socketUrl(this.server));
    // Before ResumeLink's own handler: after it has run, see whether the link gave up on a first connect.
    ws.addEventListener?.('close', () => queueMicrotask(() => this.closed(ws)));
    return ws;
  }

  closed(ws) {
    if (ws !== this.ws) { return; }
    this.ws = null;
    const state = this.link?.state;
    if (this.pending && (state === 'closed' || state === 'gave-up')) { this.fail(UNREACHABLE); }
    this.changed();
    // The notice appears a second after a drop: look again then.
    if (state === 'reconnecting') { this.timers.setTimeout(() => this.changed(), (this.timing.noticeAfterMs ?? LINK_TIMING.noticeAfterMs) + 10); }
  }

  fail(why) {
    const p = this.pending;
    this.pending = null;
    if (p) { p.reject(new Error(why)); }
  }

  refuse(why) {
    this.link?.refuse(why);
    this.stopPings();
    this.changed();
  }

  message(data) {
    let m;
    try { m = decodeMsg(new Uint8Array(data)); } catch { return; }
    switch (m.type) {
      case 'Welcome': return this.welcome(m);
      case 'Patch': return this.patch(m);
      case 'Pong': {
        const sent = this.pingAt.get(m.id);
        this.pingAt.delete(m.id);
        if (sent !== undefined) { this.skew = Math.round((sent + this.timers.now()) / 2 - m.now); }
        return;
      }
      case 'Refused':
        if (this.pending) { this.refuse('refused'); return this.fail(m.reason); }
        // The tap on its way was refused: one made after it, onto it, goes nowhere either.
        this.sent = null;
        this.waiting = null;
        return this.on.refused?.(m.reason);
      case 'NoGame': this.refuse('no-game'); return this.fail(NOT_FOUND);
      case 'Full': this.refuse('full'); return this.fail(ROOM_FULL);
      case 'BadVersion': this.refuse('bad-version'); this.fail(BAD_VERSION); return this.on.badVersion?.();
      case 'Restarting': this.link?.serverRestarting(); this.changed(); return this.on.restarting?.();
      default:
    }
  }

  /** @param {import('./wire.ts').WelcomeMsg} w */
  welcome(w) {
    const first = this.code === '';
    this.code = w.code;
    this.slot = w.slot;
    this.version = w.version;
    const game = /** @type {PublicGame} */ (JSON.parse(w.game));
    this.game = game;
    this.skew = Math.round(this.timers.now() - w.now);
    /** @type {ResumeLink} */ (this.link).joined(w.token);
    // A clock this tab made: its token is kept under the clock's code too, so a reload of #game/<code> resumes it.
    if (first) { try { this.storage?.setItem(tokenKey(this.server || 'here', w.code), w.token); } catch { /* no resume */ } }
    ++this.joins;
    this.on.build?.(w.build);
    this.startPings();
    this.ping();
    this.changed();
    if (this.pending) {
      const p = this.pending;
      this.pending = null;
      p.resolve(structuredClone(game));
      return;
    }
    // A tap on its way when the link dropped: if the clock is still at its version, it never arrived, and it goes again
    // (or the tap after it, which holds both). Otherwise it landed or another phone moved (the Welcome can't say which):
    // the Welcome is the game, and a tap made after it is dropped rather than risk undoing another phone's move.
    const sent = this.sent;
    this.sent = null;
    if (sent && sent.base === w.version) { this.waiting ??= sent.game; this.waitingVersion = w.version; }
    else if (sent) { this.waitingVersion = -1; }
    if (this.waiting !== null && this.waitingVersion === w.version) {
      // A tap made while the link was down goes now; its patch brings the page the server's version.
      this.flush();
    } else {
      const dropped = this.waiting !== null;
      this.waiting = null;
      this.on.update?.(structuredClone(game), { resync: true });
      if (dropped) { this.on.refused?.(TAP_DROPPED); }
    }
  }

  patch(p) {
    if (!this.game || p.version !== this.version + 1) {
      // A patch out of order: the whole game again from a fresh Welcome.
      this.ws?.close();
      return;
    }
    this.version = p.version;
    const game = /** @type {PublicGame} */ (mergePatch(this.game, JSON.parse(p.patch)));
    this.game = game;
    const mine = p.by === this.slot;
    this.on.update?.(structuredClone(game), { mine });
    // This phone's tap landed: the one made meanwhile goes onto it.
    if (mine && this.sent) { this.sent = null; this.flush(); }
  }

  /** The phone's game after a tap: sent now, or after the tap on its way lands, or at the next Welcome. */
  update(game) {
    if (!this.link) { return false; }
    // A second tap before the first is answered goes onto the version the first will make.
    if (this.waiting === null) { this.waitingVersion = this.sent ? this.sent.base + 1 : this.version; }
    this.waiting = game;
    this.flush();
    return true;
  }

  /** Sends the waiting tap if nothing is on its way and the clock is at the version it is to go onto. */
  flush() {
    const game = this.waiting;
    if (game === null || this.sent !== null || this.waitingVersion !== this.version) { return; }
    const base = this.version;
    if (this.link?.send(bytes({ type: 'Update', game: JSON.stringify(game), base }))) {
      this.waiting = null;
      this.sent = { game, base };
    }
  }

  ping() {
    const id = this.nextPing++;
    if (this.link?.send(bytes({ type: 'Ping', id }))) { this.pingAt.set(id, this.timers.now()); }
  }
  startPings() { if (this.pinger === null) { this.pinger = this.timers.setInterval(() => this.ping(), PING_MS); } }
  stopPings() { if (this.pinger !== null) { this.timers.clearInterval(this.pinger); this.pinger = null; } }

  changed() { this.on.link?.(); }

  /** What the reconnect notice shows now: {text, retry}. */
  view() { return this.link ? this.link.view() : { text: null, retry: false }; }
  retry() { this.link?.retry(); this.changed(); }
  get state() { return this.link ? this.link.state : 'closed'; }
  get restarting() { return !!this.link?.restarting; }

  /** The page is done with this clock. */
  close() {
    this.stopPings();
    if (this.link) { this.link.close(); }
    this.link = null;
    this.ws = null;
    this.waiting = null;
    this.sent = null;
    this.fail(UNREACHABLE);
  }
}
