// The Node server's capacity baseline (kitten's docs/server-scorecard.md, "before" for the port onto kitten's rooms):
// socket.io phones against server/main.js, the same scenario the Rust port's bots run (crates/gc-server/src/bin/bots.rs):
// --phones phones follow one clock of --players players; every --every ms the phone whose player is on the clock
// taps Next (model.js nextPlayer, sent as `update`), so every phone hears each turn. One `[result] {json}` line over the
// window after a warm-up: wire bytes each phone got per second (payload plus WebSocket framing, as kitten's bots count),
// the server's CPU (ps) and memory at idle, connected and at the end, and messages per phone per second.
//   node scripts/bots-socketio.mjs [--phones 50] [--players 50] [--every 2000] [--warm 2] [--seconds 20]
// It starts its own server on a free port with a temporary DATA_DIR and stops it at the end.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { io } from 'socket.io-client';
import * as M from '../client/src/model.js';

const arg = (name, d) => { const i = process.argv.indexOf(name); return i > 0 ? Number(process.argv[i + 1]) : d; };
const PHONES = arg('--phones', 50), PLAYERS = arg('--players', 50), EVERY = arg('--every', 2000);
const WARM = arg('--warm', 2), SECONDS = arg('--seconds', 20);
const PAGE = 'https://gmclk.com';

const dataDir = mkdtempSync(join(tmpdir(), 'gc-bots-'));
const child = spawn(process.execPath, ['server/main.js'], {
  env: { ...process.env, PORT: '0', HOST: '127.0.0.1', DATA_DIR: dataDir, BUILD_ID: 'capacity', ALLOWED_ORIGINS: PAGE },
  stdio: ['ignore', 'pipe', 'inherit'] });
const stop = () => { child.kill('SIGKILL'); rmSync(dataDir, { recursive: true, force: true }); };
process.on('exit', stop);
const port = await new Promise((resolve, reject) => {
  let out = '';
  child.stdout.on('data', (d) => { out += d; const m = /listening on 127\.0\.0\.1:(\d+)/.exec(out); if (m) resolve(Number(m[1])); });
  child.on('exit', (c) => reject(new Error(`server exited ${c}`)));
});
const base = `http://127.0.0.1:${port}`;

/** [cpu seconds, rss MB, threads] of the server process. */
function ps() {
  const [time, rss] = execFileSync('ps', ['-o', 'time=,rss=', '-p', String(child.pid)], { encoding: 'utf8' }).trim().split(/\s+/);
  const [m, s] = time.split(':');
  const threads = execFileSync('ps', ['-M', '-p', String(child.pid)], { encoding: 'utf8' }).trim().split('\n').length - 1;
  return [Number(m) * 60 + Number(s), Number(rss) / 1024, threads];
}
const wsLen = (n) => n + (n < 126 ? 2 : n < 65536 ? 4 : 10);
const idle = ps();

const phones = Array.from({ length: PHONES }, (_, i) => {
  const s = io(base, { path: '/ws', addTrailingSlash: false, transports: ['websocket'], reconnection: false, forceNew: true, extraHeaders: { Origin: PAGE } });
  const p = { i, s, game: null, wire: 0, msgs: 0, sent: 0 };
  s.io.on('open', () => s.io.engine.transport.ws.on('message', (d) => { p.wire += wsLen(d.length); ++p.msgs; }));
  s.on('update', (g) => { p.game = g; });
  return p;
});
await Promise.all(phones.map((p) => new Promise((r) => (p.s.connected ? r() : p.s.on('connect', r)))));
const call = (p, ev, model) => new Promise((resolve, reject) => {
  ++p.sent;
  p.s.emit(ev, { model, options: {} }, (e, g) => (e ? reject(new Error(e.error)) : resolve(g)));
});
const players = Array.from({ length: PLAYERS }, (_, i) => ({ name: `P${i}`, guid: `guid${i}`, color: M.COLORS[i % M.COLORS.length],
  state: 'waiting', game_time_used: 0, turn_time_used: 0, date_turn_started: null }));
const made = await call(phones[0], 'create', { public: true, time_per_turn: 5, time_per_game: 900, players });
phones[0].game = made;
for (let i = 1; i < PHONES; i += 10) { // in tens, under the ingest budget
  await Promise.all(phones.slice(i, i + 10).map(async (p) => { p.game = await call(p, 'read', { join_code: made.join_code }); }));
}
const connected = ps();

// The clock starts with player 0; each turn the phone of the player on the clock taps Next.
let turns = 0;
const tap = async () => {
  const g = phones[0].game;
  const k = M.activeIndex(g);
  const p = phones[(k === null ? 0 : k) % PHONES];
  const next = k === null ? M.startClock(M.clone(p.game), 0, Date.now()) : M.nextPlayer(M.clone(p.game), Date.now());
  p.game = await call(p, 'update', next);
  ++turns;
};
const timer = setInterval(() => { tap().catch((e) => console.error('tap:', e.message)); }, EVERY); // allow-fixed-wait: the players' pace
await new Promise((r) => setTimeout(r, WARM * 1000)); // allow-fixed-wait: the warm-up
const mark = phones.map((p) => ({ wire: p.wire, msgs: p.msgs, sent: p.sent }));
const m0 = ps(), t0 = performance.now(), turns0 = turns;
await new Promise((r) => setTimeout(r, SECONDS * 1000)); // allow-fixed-wait: the measurement window
const secs = (performance.now() - t0) / 1000, m1 = ps();
clearInterval(timer);
const metrics = await (await fetch(`${base}/metrics`)).text();
const wire = phones.reduce((n, p, i) => n + p.wire - mark[i].wire, 0);
const sent = phones.reduce((n, p, i) => n + p.sent - mark[i].sent, 0);
const result = {
  mode: 'sockets', server: 'node socket.io', phones: PHONES, players: PLAYERS, everyMs: EVERY, seconds: +secs.toFixed(2),
  turns: turns - turns0, serverCores: +((m1[0] - m0[0]) / secs).toFixed(4),
  cpuMsPerTurn: +(((m1[0] - m0[0]) * 1000) / Math.max(1, turns - turns0)).toFixed(3),
  rssMB: { idle: +idle[1].toFixed(1), connected: +connected[1].toFixed(1), end: +m1[1].toFixed(1) },
  threads: { idle: idle[2], connected: connected[2], end: m1[2] },
  kBps: { mean: +(wire / PHONES / secs / 1000).toFixed(4) }, egressMbit: +((wire * 8) / secs / 1e6).toFixed(4),
  bytesPerTurnPerPhone: Math.round(wire / PHONES / Math.max(1, turns - turns0)),
  msgsPerBotS: +(sent / PHONES / secs).toFixed(4),
  serverBytesOut: Number(/^kitten_bytes_out_total (\d+)/m.exec(metrics)?.[1] ?? NaN),
};
console.log(`[result] ${JSON.stringify(result)}`);
phones.forEach((p) => p.s.close());
stop();
process.exit(0);
