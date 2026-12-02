// Vendored from hornet-web kitten/server-node/restart.mjs at 36323a090773 (kitten/README.md "Restarts"); change it there.
// kitten/server-node/restart.mjs: smooth restarts for a Node game server (kitten/README.md "Restarts"), the same contract
// as kitten-net's for Rust games (crates/kitten-net: handoff.rs, resume.rs, signals.rs). On SIGTERM or SIGINT (a deploy,
// a reboot, Ctrl-C) the server stops accepting, tells its players it is restarting, saves its rooms to
// $DATA_DIR/handoff.json atomically, closes every game socket with 1012 (Service Restart) and exits 0; the next process
// loads the handoff when it is fresh and from the same game and wire version, restores its rooms, and the players come
// back to their seats with the resume tokens their pages kept. No dependencies; Node 22 or later. A plain ES module: a
// CommonJS server require()s it (Node 22.12 and later), and esbuild bundles it either way.
//
//   import {createTokens, loadHandoff, onShutdown, tokenOf} from './kitten-restart.mjs';
//   const tokens = createTokens({metrics});                     // resume tokens: token -> the game's player key
//   const h = loadHandoff({game: 'my-game', wire: PROTOCOL, metrics});   // null, or {rooms, ...}: restore them first
//   if (h) { for (const r of h.rooms) game.restoreRoom(r.id, r.state); tokens.restore(h.tokens); }
//   onShutdown(() => ({rooms: game.rooms.map(r => ({id: r.id, state: r.toJSON()})), tokens: tokens.save()}),
//     {game: 'my-game', wire: PROTOCOL, server: httpServer, io});            // socket.io: restarting event, then close
//
// A player's hello carries its token: a socket.io page sends it as the handshake's auth (`io(url, {auth: cb =>
// cb({token: sessionStorage.getItem(key) ?? ''})})`, read again at every reconnect; tokenOf(socket) on the server), a
// plain WebSocket page in its first message. tokens.claim(token, conn) gives the player's key back when the token is
// known and nobody else is using it; tokens.issue(key, conn) makes a token for a new player, which the server sends in
// its welcome. Games vendor this file as a copy whose first line names this path and the hornet-web commit
// (kitten/vendor.json "node"); change it here, then copy it again.

import {randomBytes} from 'node:crypto';
import {closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync} from 'node:fs';
import {join} from 'node:path';

export const HANDOFF_FILE = 'handoff.json';
/** Where a handoff goes once read: never restored twice. */
export const HANDOFF_OLD = 'handoff.json.old';
/** WebSocket close code 1012, Service Restart: the page reconnects and says "Server updating". */
export const CLOSE_SERVICE_RESTART = 1012;
/** The socket.io event a server emits before it closes for a restart (a plain WebSocket game sends its own message). */
export const RESTARTING_EVENT = 'kitten:restarting';
/** The socket.io event that gives a page its resume token after it joined. */
export const TOKEN_EVENT = 'kitten:token';
export const TOKEN_TTL_MS = 600_000;
export const MAX_AGE_MS = 300_000;

const TOKEN_RE = /^[0-9a-f]{32}$/;
/** A new resume token: 16 random bytes as 32 hex digits, as kitten-net's. */
export const newToken = () => randomBytes(16).toString('hex');
export const isToken = t => typeof t === 'string' && TOKEN_RE.test(t);
/** A socket.io socket's resume token from its handshake's auth ({token}), or '' (none, or not a token). */
export const tokenOf = socket => { const t = socket?.handshake?.auth?.token; return isToken(t) ? t : ''; };

/**
 * The resume tokens of a server: token -> the game's key for the player (a player id, or {room, slot}), the connection
 * using it, and when its player left. A token lapses `ttlMs` (10 min) after its player left; lapsed tokens go when the
 * table is next touched (no timers).
 * @param {{ttlMs?: number, now?: () => number, metrics?: {playerResumed(): void}}} [opts]
 */
export function createTokens({ttlMs = TOKEN_TTL_MS, now = Date.now, metrics} = {}) {
  /** @type {Map<string, {key: unknown, conn: unknown, leftAt: number}>} */
  const all = new Map();
  const counters = {issued: 0, resumed: 0, lapsed: 0};
  const lapse = () => {
    const t = now();
    for (const [token, e] of all) if (e.conn === null && t - e.leftAt >= ttlMs) { all.delete(token); counters.lapsed++; }
  };
  return {
    counters,
    get size() { return all.size; },
    /** A new player: a new token for `key`, in use by `conn`. */
    issue(key, conn) {
      lapse();
      const token = newToken();
      all.set(token, {key, conn, leftAt: 0});
      counters.issued++;
      return token;
    },
    /** A hello with `token`: the player's key when the token is known and nobody is using it (else null: a new
     * player, or a copy of a tab whose original is still connected); it is then in use by `conn`. */
    claim(token, conn) {
      lapse();
      const e = isToken(token) ? all.get(token) : undefined;
      if (!e || e.conn !== null) return null;
      e.conn = conn;
      counters.resumed++;
      metrics?.playerResumed?.();
      return e.key;
    },
    /** `conn` left: its token waits for it to come back. */
    leave(conn) {
      const t = now();
      for (const e of all.values()) if (e.conn === conn) { e.conn = null; e.leftAt = t; }
      lapse();
    },
    /** The game gave the player's place away: the token starts afresh. */
    drop(token) { all.delete(token); },
    /** The keys of tokens whose players are away (a seat they hold). */
    away() { lapse(); return [...all.values()].filter(e => e.conn === null).map(e => e.key); },
    /** For a handoff: every token, those in use as leaving now. */
    save() { const t = now(); return [...all].map(([token, e]) => ({token, key: e.key, leftAt: e.conn === null ? e.leftAt : t})); },
    /** From a handoff (adding to the table): every player away, the ones the restart cut off from now. */
    restore(list, savedAt = now()) {
      const t = now();
      for (const e of list ?? []) if (isToken(e?.token)) all.set(e.token, {key: e.key, conn: null, leftAt: e.leftAt >= savedAt ? t : e.leftAt});
      lapse();
      return all.size;
    },
  };
}

/**
 * Writes `$dir/handoff.json` atomically (a temporary file, synced, renamed over it; the folder synced): the next
 * process finds the whole of one handoff or none. Returns its size in bytes.
 */
export function writeHandoff(dir, handoff) {
  mkdirSync(dir, {recursive: true});
  const body = Buffer.from(JSON.stringify(handoff));
  const tmp = join(dir, `${HANDOFF_FILE}.tmp-${process.pid}`);
  try {
    const fd = openSync(tmp, 'w', 0o600);
    try { writeSync(fd, body); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, join(dir, HANDOFF_FILE));
  } catch (e) { rmSync(tmp, {force: true}); throw e; }
  try { const d = openSync(dir, 'r'); try { fsyncSync(d); } finally { closeSync(d); } } catch { /* not every platform syncs a folder */ }
  return body.length;
}

/**
 * The previous process's handoff, read once and retired (renamed handoff.json.old) whatever it holds: the handoff when it
 * is from `game` and `wire` and at most `maxAgeMs` old, else null, and one log line says why.
 * @param {{dir?: string, game: string, wire?: string | number, maxAgeMs?: number, now?: () => number,
 *   log?: (line: string) => void, metrics?: {handoffLoaded(h: {bytes: number, ageMs: number}): void}}} opts
 * @returns {null | {game: string, build: string, wire: string, savedAt: number, ageMs: number, bytes: number, rooms: any[], tokens?: any[]}}
 */
export function loadHandoff({dir = process.env.DATA_DIR, game, wire = '', maxAgeMs = MAX_AGE_MS, now = Date.now, log = line => console.log(`[kitten] ${line}`), metrics} = /** @type {any} */ ({})) {
  if (!dir) return null;
  const path = join(dir, HANDOFF_FILE);
  let text;
  try { text = readFileSync(path, 'utf8'); } catch (e) {
    if (/** @type {any} */ (e).code !== 'ENOENT') log(`the handoff in ${dir} was not restored: ${/** @type {Error} */ (e).message}`);
    return null;
  }
  try { renameSync(path, join(dir, HANDOFF_OLD)); } catch (e) {
    log(`the handoff in ${dir} was not restored: it could not be retired, so it would be restored again (${/** @type {Error} */ (e).message})`);
    return null;
  }
  const ignore = why => { log(`the handoff in ${dir} was not restored: ${why}`); return null; };
  let h;
  try { h = JSON.parse(text); } catch { return ignore('it is not JSON (a damaged file)'); }
  if (h?.kitten !== 1 || !Array.isArray(h.rooms) || typeof h.savedAt !== 'number') return ignore('not a kitten handoff (format 1)');
  const ageMs = now() - h.savedAt;
  if (h.game !== game) return ignore(`it is ${JSON.stringify(h.game)}'s, not ${JSON.stringify(game)}'s`);
  if (String(h.wire) !== String(wire)) return ignore(`it was written under wire version ${h.wire} (build ${h.build}), and this build speaks ${wire}`);
  if (ageMs < -60_000) return ignore(`it is stamped ${Math.round(-ageMs / 1000)} s in the future (the clock moved back?)`);
  if (ageMs > maxAgeMs) return ignore(`it is ${(ageMs / 1000).toFixed(1)} s old, over the ${maxAgeMs / 1000} s limit`);
  const bytes = Buffer.byteLength(text);
  metrics?.handoffLoaded?.({bytes, ageMs: Math.max(0, ageMs)});
  log(`a handoff of ${h.rooms.length} room(s) from build ${h.build}, ${(Math.max(0, ageMs) / 1000).toFixed(1)} s old (${bytes} bytes)`);
  return {...h, ageMs: Math.max(0, ageMs), bytes};
}

/** Closes plain WebSocket connections for a restart: `message` first when given, then close(1012); resolves when each
 * has closed or `waitMs` has passed (so the close frames are out before the process exits). Duck-typed: `ws`'s
 * WebSocket, or a game's own (send, close(code, reason), and a 'close' event through once or addEventListener). */
export async function closeForRestart(sockets, {message, waitMs = 1000} = {}) {
  const list = [...sockets];
  const closed = list.map(s => new Promise(done => {
    if (s.readyState === 3) return done();
    if (typeof s.once === 'function') s.once('close', done);
    else if (typeof s.addEventListener === 'function') s.addEventListener('close', done, {once: true});
    else done();
  }));
  for (const s of list) {
    try { if (message !== undefined) s.send(message); } catch { /* already going */ }
    try { s.close(CLOSE_SERVICE_RESTART, 'restarting'); } catch { /* already gone */ }
  }
  let timer;
  await Promise.race([Promise.all(closed), new Promise(done => { timer = setTimeout(done, waitMs); })]); // allow-fixed-wait: a cap on the close handshakes
  clearTimeout(timer);
}

/**
 * SIGTERM and SIGINT stop the server for a restart. In order: stop accepting (`server.close()`, `stopAccepting`), tell
 * the players (`io.emit(RESTARTING_EVENT)`, `restarting`), save (`save()`, sync or async: an object written as the
 * handoff's body with at least `rooms`, or null for none), write $DATA_DIR/handoff.json, close the game sockets
 * (socket.io: its engine's connections, so pages reconnect on their own; `sockets()`: closeForRestart with
 * `message`; `close`), then exit 0. Past `capMs` it exits 1 whatever is left. A second signal a second or more after the
 * first exits at once; one within the second (a terminal's Ctrl-C forwarded twice) is the same stop.
 * Returns {stop(why), uninstall()}: stop runs the same steps without a signal.
 * @param {() => any} save
 * @param {{game: string, build?: string, wire?: string | number, dir?: string, server?: {close(): unknown},
 *   stopAccepting?: () => unknown, io?: any, restarting?: () => unknown, sockets?: () => Iterable<any>, message?: unknown,
 *   close?: () => unknown, capMs?: number, closeWaitMs?: number, exit?: (code: number) => void, log?: (line: string) => void,
 *   now?: () => number, timer?: (fn: () => void, ms: number) => () => void, signals?: boolean}} opts
 */
export function onShutdown(save, opts) {
  const {game, build = process.env.BUILD_ID || 'dev', wire = '', dir = process.env.DATA_DIR, capMs = 5000, closeWaitMs = 1000,
    exit = code => process.exit(code), log = line => console.log(`[kitten] ${line}`), now = Date.now, signals = true,
    timer = (fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); }} = opts;
  if (typeof game !== 'string' || game === '') throw new TypeError('onShutdown: game (the name) is required');
  /** @type {Promise<void> | null} */
  let stopping = null;
  let firstSignal = 0;
  const stop = (why = 'stop') => stopping ??= (async () => {
    const t0 = now();
    const cancelCap = timer(() => { log(`${why}: the stop took over ${capMs} ms; exiting without waiting`); exit(1); }, capMs);
    let what = 'no handoff';
    try {
      try { (opts.server ?? opts.io?.httpServer)?.close(); } catch { /* not listening */ }
      await opts.stopAccepting?.();
      const engine = opts.io?.engine;
      const ioClients = engine?.clients ? Object.values(engine.clients) : [];
      opts.io?.emit?.(RESTARTING_EVENT);
      await opts.restarting?.();
      let body = null;
      try { body = await save(); } catch (e) { what = `the game's save failed (${/** @type {Error} */ (e).message}), so no handoff`; }
      if (body && !dir) what = `${body.rooms?.length ?? 0} room(s) saved but no DATA_DIR, so no handoff`;
      else if (body) {
        const handoff = {kitten: 1, game, build, wire: String(wire), savedAt: now(), ...body};
        try {
          const bytes = writeHandoff(dir, handoff);
          what = `a handoff of ${handoff.rooms?.length ?? 0} room(s) and ${handoff.tokens?.length ?? 0} token(s), ${bytes} bytes, in ${join(dir, HANDOFF_FILE)}`;
        } catch (e) { what = `the handoff could not be written to ${dir}: ${/** @type {Error} */ (e).message}`; }
      }
      if (opts.io) await closeForRestart(ioClients.map(c => ({readyState: c.readyState === 'closed' ? 3 : 1, once: (ev, f) => c.once(ev, f), send() {}, close: () => c.close()})), {waitMs: closeWaitMs});
      if (opts.sockets) await closeForRestart(opts.sockets(), {message: opts.message, waitMs: closeWaitMs});
      await opts.close?.();
      log(`stopped for a restart in ${now() - t0} ms: ${what}`);
    } finally {
      cancelCap();
      exit(0);
    }
  })();
  const onSignal = sig => {
    const t = now();
    if (!firstSignal) { firstSignal = t; log(`${sig}: stopping for a restart (the rooms go to the next process)`); void stop(sig); }
    else if (t - firstSignal >= 1000) { log(`${sig} again while stopping: exiting now, without waiting`); exit(1); }
  };
  if (signals) { process.on('SIGTERM', onSignal); process.on('SIGINT', onSignal); }
  return {
    stop,
    uninstall() { process.off('SIGTERM', onSignal); process.off('SIGINT', onSignal); },
  };
}
