// The page's link to a public clock on the server (crates/gc-server: a room on kitten's room host): one WebSocket of
// kitten-wire messages (wire.schema.json), kept through drops and restarts by kitten's ResumeLink
// (kitten/web/reconnect.ts: the resume token per tab, the retry timings, the notice's words, the give-up and Retry).
// DOM-free: the socket, storage and timers are passed in, so test/net.test.js runs it against the real server binary.
//
// - open({code}) follows a clock; open({game}) makes one. It resolves with the game at the Welcome, or rejects with
//   NOT_FOUND, ROOM_FULL, the server's reason, or UNREACHABLE.
// - update(game) sends the phone's game after a tap; every phone on the clock, this one too, then gets the server's
//   version as a patch (patch.js), which `on.update(game, {mine})` hands to the page. A tap while the link is down waits
//   and goes at the next Welcome (as socket.io buffered it).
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
  setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
  clearTimeout: (t) => clearTimeout(t),
  setInterval: (fn, ms) => { const t = setInterval(fn, ms); t.unref?.(); return t; },
  clearInterval: (t) => clearInterval(t),
};
const sessionStore = () => { try { return globalThis.sessionStorage ?? null; } catch { return null; } };
const bytes = (m) => encodeMsg(m).bytes();

export class ClockLink {
  /**
   * server: the server's origin ('' for the page's own); on: {update(game, {mine, resync}), refused(reason), link(),
   * restarting(), build(build), badVersion()}. WebSocket, storage, timers and timing are for tests.
   */
  constructor({ server = '', on = {}, WebSocket = globalThis.WebSocket, storage = sessionStore(), timers = realTimers, timing = {} } = {}) {
    Object.assign(this, { server: server || '', on, WS: WebSocket, storage, timers, timing });
    this.link = null;
    this.ws = null;
    this.code = '';
    this.slot = -1;
    this.game = null;
    this.version = 0;
    this.skew = 0; // local minus server, ms
    this.joins = 0;
    this.pending = null; // open()'s promise callbacks until the first Welcome
    this.waiting = null; // a tap's game while the link was down
    this.pinger = null;
    this.pingAt = new Map();
    this.nextPing = 1;
  }

  /** Follows the clock `code`, or makes one from `game`: the game at the Welcome. */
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
        open: () => this.socket(),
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
        return this.on.refused?.(m.reason);
      case 'NoGame': this.refuse('no-game'); return this.fail(NOT_FOUND);
      case 'Full': this.refuse('full'); return this.fail(ROOM_FULL);
      case 'BadVersion': this.refuse('bad-version'); this.fail(BAD_VERSION); return this.on.badVersion?.();
      case 'Restarting': this.link?.serverRestarting(); this.changed(); return this.on.restarting?.();
      default:
    }
  }

  welcome(w) {
    const first = this.code === '';
    this.code = w.code;
    this.slot = w.slot;
    this.version = w.version;
    this.game = JSON.parse(w.game);
    this.skew = Math.round(this.timers.now() - w.now);
    this.link.joined(w.token);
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
      p.resolve(structuredClone(this.game));
    } else if (this.waiting !== null) {
      // A tap made while the link was down goes now; its patch brings the page the server's version.
      const g = this.waiting;
      this.waiting = null;
      this.send(g);
    } else {
      this.on.update?.(structuredClone(this.game), { resync: true });
    }
  }

  patch(p) {
    if (!this.game || p.version !== this.version + 1) {
      // A patch out of order: the whole game again from a fresh Welcome.
      this.ws?.close();
      return;
    }
    this.version = p.version;
    this.game = mergePatch(this.game, JSON.parse(p.patch));
    this.on.update?.(structuredClone(this.game), { mine: p.by === this.slot });
  }

  /** The phone's game after a tap. */
  update(game) {
    if (!this.link) { return false; }
    if (!this.send(game)) { this.waiting = game; }
    return true;
  }

  send(game) { return !!this.link?.send(bytes({ type: 'Update', game: JSON.stringify(game) })); }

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
    this.fail(UNREACHABLE);
  }
}
