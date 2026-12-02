// Vendored from hornet-web kitten/server-node/metrics.mjs at 36323a090773 (kitten/README.md "Metrics"); change it there.
// kitten/server-node/metrics.mjs: kitten's metrics for a Node game server (kitten/README.md "Metrics"). The same
// Prometheus text and kitten_* names as kitten-net (crates/kitten-net/src/metrics.rs), at GET /metrics on the game
// server's own port, answered only to direct loopback requests. No dependencies; Node 22 or later. A plain ES module:
// a CommonJS server require()s it (Node 22.12 and later), and esbuild bundles it either way.
//
//   import {createMetrics, attachSocketIo} from './kitten-metrics.mjs';
//   const metrics = createMetrics({name: 'my-game', build: process.env.BUILD_ID});
//   metrics.players(() => game.playerCount());    // optional gauges, read at each scrape
//   metrics.roomsOpen(() => game.rooms.size);
//   attachSocketIo(io, metrics, {forbiddenReason: 'origin'});   // socket.io: connections, refusals, messages, bytes,
//                                                 // and /metrics ('origin': its allowRequest is the Origin check)
//   metrics.restarts();                           // a server that hands its rooms over (kitten/README.md "Restarts";
//                                                 // ./kitten-restart.mjs reports to it): the restart lines
//
// A server with its own WebSocket code answers /metrics itself and counts its game connections:
//
//   http.createServer((req, res) => { if (metrics.serve(req, res)) return; ... });   // or attachHttp(server, metrics)
//   const conn = metrics.connection(socket);      // an accepted game connection; closes with its socket
//   conn.received(payloadBytes); conn.sent(payloadBytes);   // each data message
//   metrics.refused('full');                      // a refused one: full, per_ip, origin, bad_request, or another reason
//
// A game's own lines: metrics.counter('mygame_thumps_total').inc(), metrics.gauge('mygame_queue', () => q.length).
// Games vendor this file as a copy whose first line names this path and the hornet-web commit (kitten/vendor.json
// "node"); change it here, then copy it again.

import {monitorEventLoopDelay} from 'node:perf_hooks';

/** Content type of Prometheus' text format. */
export const CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';
/** The refusal reasons every Node server shows from the start (kitten-net's, less `spawn`, which is about its threads). */
const REASONS = ['full', 'per_ip', 'origin', 'bad_request'];
/** engine.io's connection errors (its Server.errors) as refusal reasons: 1 a session it doesn't know (a page polling a
 * server that restarted), 4 its allowRequest said no (these games' Origin check); 0, 2, 3 and 5 are bad requests. */
const ENGINE_REFUSALS = {1: 'unknown_session', 4: 'forbidden'};
/** The event loop's lag is reported over the last window of at least this long (a scrape rolls it; no timer). */
const LAG_WINDOW_MS = 10_000;
const NAME_RE = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

const esc = s => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
const num = v => Number.isNaN(v) ? 'NaN' : v === Infinity ? '+Inf' : v === -Infinity ? '-Inf' : String(v);
/** A payload's size in bytes: a string's UTF-8 length, or a buffer's. */
export const byteSize = data => data == null ? 0 : typeof data === 'string' ? Buffer.byteLength(data) : (data.byteLength ?? 0);

/**
 * True for a request that came straight from this host, not through a proxy: a loopback peer, and no X-Forwarded-For
 * (Caddy always sets it, so a widened proxy route still can't read the numbers).
 * @param {import('node:http').IncomingMessage} req
 */
export function isDirectLoopback(req) {
  const a = req.socket?.remoteAddress ?? '';
  return (a === '::1' || a.startsWith('127.') || a.startsWith('::ffff:127.')) && req.headers['x-forwarded-for'] === undefined;
}

/**
 * The metrics of one game server.
 * @param {object} opts
 * @param {string} opts.name the game (kitten_build_info's name label)
 * @param {string} [opts.build] the build its /health reports (kitten_build_info's build label; the deploy checks it):
 *   default BUILD_ID from the environment, else 'dev'
 * @param {string} [opts.path] default /metrics
 * @param {'connected' | 'always' | false} [opts.lag] when to measure the event loop's lag: while a game connection is
 *   open (the default: no timer while nobody plays, kitten/README.md rule 9), always, or never
 * @param {number} [opts.lagResolutionMs] the lag sampler's interval (default 20)
 * @param {() => number} [opts.now] milliseconds, for the lag window (tests)
 * @param {(resolutionMs: number) => LagHistogram} [opts.lagMonitor] the sampler (tests; default perf_hooks')
 */
export function createMetrics({name, build = process.env.BUILD_ID || 'dev', path = '/metrics', lag = 'connected',
  lagResolutionMs = 20, now = () => performance.now(), lagMonitor = r => monitorEventLoopDelay({resolution: r})} = /** @type {any} */ ({})) {
  if (typeof name !== 'string' || name === '') throw new TypeError('createMetrics: name (the game) is required');
  const s = {accepted: 0, open: 0, messagesIn: 0, bytesIn: 0, messagesOut: 0, bytesOut: 0};
  const refusals = new Map(REASONS.map(r => [r, 0]));
  /** @type {number | (() => number) | null} */
  let players = null;
  /** @type {number | (() => number) | null} */
  let rooms = null;
  /** Restarts (kitten/README.md "Restarts"): null until the server says it keeps them; then what it took over. */
  /** @type {{roomsRestored: number, playersResumed: number, handoffBytes: number, handoffAgeMs: number} | null} */
  let restart = null;
  const restartOn = () => (restart ??= {roomsRestored: 0, playersResumed: 0, handoffBytes: 0, handoffAgeMs: 0});
  /** The game's own families, in the order made: name -> {type, samples (label text -> value), fn}. */
  const families = new Map();

  // The event loop's lag: perf_hooks' sampler, on only while needed. Its values include its own interval.
  /** @type {LagHistogram | null} */
  let monitor = null;
  let windowStart = 0;
  let last = {p99: 0, max: 0};
  const lagOn = () => {
    if (lag === false) return;
    if (!monitor) { monitor = lagMonitor(lagResolutionMs); windowStart = now(); }
    monitor.enable();
  };
  const lagOff = () => { if (monitor && lag === 'connected') monitor.disable(); };
  const seconds = ns => Math.max(0, ns - lagResolutionMs * 1e6) / 1e9;
  const windowOf = h => h.count > 0 ? {p99: seconds(h.percentile(99)), max: seconds(h.max)} : {p99: 0, max: 0};
  /** p99 and max over the last window and the current one: 10 to 20 s, or since the scrape before (at least 10 s). */
  const lagNow = () => {
    if (!monitor) return {p99: 0, max: 0};
    let cur = windowOf(monitor);
    if (now() - windowStart >= LAG_WINDOW_MS) {
      last = cur;
      cur = {p99: 0, max: 0};
      monitor.reset();
      windowStart = now();
    }
    return {p99: Math.max(last.p99, cur.p99), max: Math.max(last.max, cur.max)};
  };
  if (lag === 'always') lagOn();

  const family = (fname, type) => {
    if (!NAME_RE.test(fname)) throw new TypeError(`metrics: '${fname}' is not a metric name`);
    if (fname.startsWith('kitten_')) throw new TypeError(`metrics: ${fname}: kitten_* names are the contract's (kitten/README.md "Metrics")`);
    if (type === 'counter' && !fname.endsWith('_total')) throw new TypeError(`metrics: counter ${fname} should end in _total`);
    let f = families.get(fname);
    if (f && f.type !== type) throw new TypeError(`metrics: ${fname} is a ${f.type}, not a ${type}`);
    if (!f) families.set(fname, f = {type, samples: new Map(), fn: null});
    return f;
  };
  const labelText = labels => {
    const keys = Object.keys(labels ?? {});
    for (const k of keys) if (!LABEL_RE.test(k)) throw new TypeError(`metrics: '${k}' is not a label name`);
    return keys.length ? `{${keys.map(k => `${k}="${esc(labels[k])}"`).join(',')}}` : '';
  };
  const read = v => {
    if (typeof v !== 'function') return v;
    try { return Number(v()); } catch { return NaN; }
  };

  const metrics = {
    name, path,
    get build() { return build; },
    /** A game connection the server accepted (counted once it is open: a probe or a refused upgrade is not one). Its
     * `received` and `sent` count data messages (payload bytes); `close` is once only, and runs when `socket` closes. */
    connection(socket = undefined) {
      s.accepted++;
      if (++s.open === 1) lagOn();
      let closed = false;
      const conn = {
        received(bytes = 0) { s.messagesIn++; s.bytesIn += bytes; },
        sent(bytes = 0) { s.messagesOut++; s.bytesOut += bytes; },
        close() {
          if (closed) return;
          closed = true;
          if (--s.open === 0) lagOff();
        },
        get closed() { return closed; },
      };
      socket?.once?.('close', () => conn.close());
      return conn;
    },
    /** A connection refused before it opened: full, per_ip, origin, bad_request (kitten-net's reasons), or another. */
    refused(reason = 'bad_request') {
      const r = String(reason);
      refusals.set(r, (refusals.get(r) ?? 0) + 1);
    },
    /** kitten_players: those who joined (not every socket). A number, or a function read at each scrape. */
    players(v) { players = v; },
    /** kitten_rooms_open: rooms (matches, lobbies, games) the server holds now, occupied or not. A number or a function. */
    roomsOpen(v) { rooms = v; },
    /** The server keeps restarts (kitten/README.md "Restarts"): kitten_rooms_restored_total, kitten_players_resumed_total,
     * kitten_handoff_bytes and kitten_handoff_age_seconds from the first scrape (0 until something is restored). */
    restarts() { restartOn(); },
    /** The previous process's handoff was read (kitten-restart.mjs loadHandoff): its size and age. */
    handoffLoaded({bytes = 0, ageMs = 0} = {}) { const r = restartOn(); r.handoffBytes = bytes; r.handoffAgeMs = ageMs; },
    /** Rooms the game restored from it. */
    roomsRestored(n = 1) { restartOn().roomsRestored += n; },
    /** A player back in their seat with their resume token (kitten-restart.mjs createTokens counts it when given these
     * metrics). */
    playerResumed() { restartOn().playersResumed++; },
    /** A counter of the game's own (its name ends in _total): `inc(by = 1, labels)`. */
    counter(fname) {
      const f = family(fname, 'counter');
      return {inc(by = 1, labels = undefined) { const k = labelText(labels); f.samples.set(k, (f.samples.get(k) ?? 0) + Number(by)); }};
    },
    /** A gauge of the game's own: `set(value, labels)`, or `fn` read at each scrape. */
    gauge(fname, fn = undefined) {
      const f = family(fname, 'gauge');
      if (typeof fn === 'function') f.fn = fn;
      return {set(v, labels = undefined) { f.samples.set(labelText(labels), Number(v)); }};
    },
    /** What the scrape counts so far (tests, logs). */
    snapshot() { return {...s, refused: Object.fromEntries(refusals), players: read(players), roomsOpen: read(rooms), restart: restart && {...restart}}; },
    /** The Prometheus text. */
    render() {
      const out = [];
      const line = (n, type, v) => { out.push(`# TYPE ${n} ${type}`, `${n} ${num(v)}`); };
      out.push('# TYPE kitten_build_info gauge', `kitten_build_info{name="${esc(name)}",build="${esc(build)}"} 1`);
      line('kitten_uptime_seconds', 'gauge', Math.round(process.uptime() * 1000) / 1000);
      line('kitten_connections_open', 'gauge', s.open);
      line('kitten_connections_accepted_total', 'counter', s.accepted);
      out.push('# TYPE kitten_connections_refused_total counter');
      for (const [r, v] of refusals) out.push(`kitten_connections_refused_total{reason="${esc(r)}"} ${v}`);
      line('kitten_messages_in_total', 'counter', s.messagesIn);
      line('kitten_bytes_in_total', 'counter', s.bytesIn);
      line('kitten_messages_out_total', 'counter', s.messagesOut);
      line('kitten_bytes_out_total', 'counter', s.bytesOut);
      if (players !== null) line('kitten_players', 'gauge', read(players));
      if (rooms !== null) line('kitten_rooms_open', 'gauge', read(rooms));
      if (restart) {
        line('kitten_rooms_restored_total', 'counter', restart.roomsRestored);
        line('kitten_players_resumed_total', 'counter', restart.playersResumed);
        line('kitten_handoff_bytes', 'gauge', restart.handoffBytes);
        line('kitten_handoff_age_seconds', 'gauge', Math.round(restart.handoffAgeMs) / 1000);
      }
      const mem = process.memoryUsage();
      line('kitten_process_resident_bytes', 'gauge', mem.rss);
      line('kitten_process_heap_used_bytes', 'gauge', mem.heapUsed);
      line('kitten_process_heap_total_bytes', 'gauge', mem.heapTotal);
      const cpu = process.cpuUsage();
      line('kitten_process_cpu_seconds_total', 'counter', (cpu.user + cpu.system) / 1e6);
      const l = lagNow();
      line('kitten_event_loop_lag_seconds', 'gauge', l.p99);
      line('kitten_event_loop_lag_max_seconds', 'gauge', l.max);
      for (const [fname, f] of families) {
        out.push(`# TYPE ${fname} ${f.type}`);
        if (f.fn) out.push(`${fname} ${num(read(f.fn))}`);
        for (const [k, v] of f.samples) out.push(`${fname}${k} ${num(v)}`);
      }
      return out.join('\n') + '\n';
    },
    /**
     * Answers `path`: the text to a direct loopback GET or HEAD, 403 to anything that came through a proxy or from
     * another host, 405 to other methods. Returns false for every other path, so the caller handles it.
     * @param {import('node:http').IncomingMessage} req
     * @param {import('node:http').ServerResponse} res
     */
    serve(req, res) {
      if ((req.url ?? '/').split('?')[0] !== path) return false;
      const plain = {'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store'};
      if (!isDirectLoopback(req)) {
        res.writeHead(403, plain);
        res.end('metrics: direct loopback requests only\n');
      } else if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, {...plain, allow: 'GET, HEAD'});
        res.end('GET only\n');
      } else {
        const body = metrics.render();
        res.writeHead(200, {'content-type': CONTENT_TYPE, 'cache-control': 'no-store', 'content-length': Buffer.byteLength(body)});
        res.end(req.method === 'HEAD' ? undefined : body);
      }
      return true;
    },
  };
  return metrics;
}

/**
 * Serves `metrics` on an http server ahead of its own request handlers: call it once the server has them
 * (http.createServer(handler), and after socket.io has attached). Other paths reach the handlers as before.
 * @param {import('node:http').Server} server
 * @param {ReturnType<typeof createMetrics>} metrics
 */
export function attachHttp(server, metrics) {
  const mark = Symbol.for('kitten.metrics');
  if (server[mark]) return server;
  const handlers = server.listeners('request');
  server.removeAllListeners('request');
  server.on('request', function (req, res) {
    if (metrics.serve(req, res)) return;
    for (const h of handlers) h.call(this, req, res);
  });
  server[mark] = metrics;
  return server;
}

/**
 * Counts a socket.io server's game traffic at its engine (engine.io): each client connection while it is open, the
 * handshakes it refused (by engine.io's error), and its message packets and their payload bytes both ways (an emit, an
 * ack, a binary attachment each; pings are not messages). Serves /metrics on io's http server unless `serve: false`.
 * `forbiddenReason` names the refusals of its allowRequest: 'origin' for a game whose allowRequest is its Origin
 * check, as kitten-net counts those (default 'forbidden').
 * @param {any} io a socket.io Server attached to its http server
 * @param {ReturnType<typeof createMetrics>} metrics
 */
export function attachSocketIo(io, metrics, {serve = true, forbiddenReason = 'forbidden'} = {}) {
  const engine = io?.engine;
  if (!engine || typeof engine.on !== 'function') throw new TypeError('attachSocketIo: no engine yet: give socket.io its http server first (new Server(httpServer, ...))');
  engine.on('connection', raw => {
    const conn = metrics.connection();
    raw.on('packet', p => { if (p?.type === 'message') conn.received(byteSize(p.data)); });
    raw.on('packetCreate', p => { if (p?.type === 'message') conn.sent(byteSize(p.data)); });
    raw.once('close', () => conn.close());
  });
  engine.on('connection_error', err => metrics.refused(err?.code === 4 ? forbiddenReason : ENGINE_REFUSALS[err?.code] ?? 'bad_request'));
  if (serve && io.httpServer) attachHttp(io.httpServer, metrics);
  return io;
}

/**
 * @typedef {object} LagHistogram perf_hooks' IntervalHistogram, as far as this module uses it (nanoseconds)
 * @property {() => unknown} enable
 * @property {() => unknown} disable
 * @property {() => void} reset
 * @property {(p: number) => number} percentile
 * @property {number} max
 * @property {number} count
 */
