// Gentleman's Clock realtime server: socket.io on /ws (create, read, update, time), GET /health, kitten's metrics at
// GET /metrics for direct loopback requests (kitten/server-node/metrics.mjs; kitten/README.md "Metrics"), and
// kitten's smooth restarts (kitten/server-node/restart.mjs; its README "Restarts"): on SIGTERM (a deploy, a reboot) the
// phones hear 'kitten:restarting', the games go to games.json and the running clocks to $DATA_DIR/handoff.json, and
// the next process starts each running clock again where it stopped, so no turn is charged for the restart.
// Env: HOST, PORT (0: any free port), DATA_DIR (games.json snapshot, handoff.json), ALLOWED_ORIGINS (comma list; empty
// allows any), BUILD_ID, STATIC_ROOT (local dev only: serve the built client from this folder).
var http = require('http');
var fs = require('fs');
var path = require('path');
var crypto = require('crypto');
var socketio = require('socket.io');
var validate = require('./validate');
var GameStore = require('./store').GameStore;
var kittenMetrics = require('../kitten/server-node/metrics.mjs');
var kittenRestart = require('../kitten/server-node/restart.mjs');
var kittenIngest = require('../kitten/server-node/ingest.mjs');

process.on('uncaughtException', function(err) { console.error('uncaughtException:', err); });
process.on('unhandledRejection', function(err) { console.error('unhandledRejection:', err); });

var GAME = 'gentlemans-clock';
// The wire: the 2013 messages plus kitten's restart events, and the handoff's shape. A handoff from another wire is
// not restored; raise it when either changes (never the build: every deploy has a new one).
var PROTOCOL = 1;
// The server's build, sent to every phone as it connects: a page from another build reloads at its next natural
// break (client/src/link.js). Not a kitten event yet; kitten's Node helper has none for it.
var BUILD_EVENT = 'kitten:build';
var HOST = process.env.HOST || '127.0.0.1';
var PORT = process.env.PORT === undefined || process.env.PORT === '' ? 3000 : Number(process.env.PORT);
var BUILD_ID = process.env.BUILD_ID || 'dev';
var WS_PATH = '/ws';
var ALLOWED = (process.env.ALLOWED_ORIGINS || '').split(',').map(function(s) { return s.trim(); }).filter(Boolean);
var STATIC_ROOT = process.env.STATIC_ROOT || '';
// Phones on one clock: the 51st is refused with ROOM_FULL, which the page shows (Sterling, 2026-12-08: a room holds 50).
var ROOM_CAP = 50;
var ROOM_FULL = 'Room full.';

// No Origin (curl, bots) passes; with a list, a browser Origin must be on it.
function originOk(origin) {
   if (!origin || ALLOWED.length === 0) { return true; }
   return ALLOWED.indexOf(origin) >= 0;
}

var store = new GameStore({ dataDir: process.env.DATA_DIR || null });
console.log('loaded', store.load(), 'games');

// A room is a clock the store holds (until it expires); a player is a connection that has opened one.
var metrics = kittenMetrics.createMetrics({ name: GAME, build: BUILD_ID });
metrics.roomsOpen(function() { return store.games.size; });
metrics.restarts();
setInterval(function() { store.expire(); }, 10 * 60 * 1000).unref();
// kitten's ingest budget (kitten/README.md "Input"): 60 messages a second per connection, a burst of 120, past it a
// message is dropped unhandled (kitten_messages_dropped_total{reason="rate"}), and a sustained flood is disconnected
// (kitten_closes_total{reason="flood"}). The clock has no tick; tickHz 1 gives kitten's floor of 60 a second.
var ingest = kittenIngest.createIngest({ tickHz: 1, metrics: metrics });
// Joins refused because the clock's room held ROOM_CAP phones (the escape hatch's signal: docs/EscapeHatches.md).
var roomFull = metrics.counter('gentlemans_clock_room_full_total');

// Resume tokens: one per phone (per tab), for the clock it last opened. A phone that comes back with its token, after
// a restart or a dropped connection, is put back in its clock's room as it connects, before its own read.
var tokens = kittenRestart.createTokens({ metrics: metrics });

// The clock that runs in a game: its playing player (the last one, as the page's model.activeIndex reads it).
function runningTurn(game) {
   var p = null;
   game.players.forEach(function(x) { if (x.state === 'playing') { p = x; } });
   return game.state === 'active' && p && p.date_turn_started ? p : null;
}

// The previous process's handoff. games.json (store.load above) already holds the games, a day's worth whatever
// happened; the handoff says which clocks were running when that process stopped, and when. Each of those starts again
// now from where it stopped: the restart's pause is not charged to the player whose turn it was (kitten
// README "Restarts"; the coordinator's decision of 2026-12-01). maxAgeMs is the store's idle time, not kitten's 5
// minutes: a turn clock must not charge an outage however long, and an older game has expired anyway.
function restoreHandoff() {
   var h = kittenRestart.loadHandoff({ game: GAME, wire: PROTOCOL, maxAgeMs: store.idleMs, metrics: metrics });
   if (!h) { return; }
   var restored = 0, resumed = 0;
   h.rooms.forEach(function(room) {
      var game = room && typeof room.id === 'string' ? store.get(room.id) : null;
      if (!game) { return; }
      ++restored;
      var saved = room.state || {};
      var p = runningTurn(game);
      if (!p || p.guid !== saved.playing || p.date_turn_started.toISOString() !== saved.dts) { return; }
      p.date_turn_started = new Date(p.date_turn_started.getTime() + h.ageMs);
      ++resumed;
   });
   metrics.roomsRestored(restored);
   tokens.restore(h.tokens, h.savedAt);
   if (resumed) { store.changed(); }
   console.log('restored', restored, 'game(s); resumed', resumed, 'running clock(s) after', (h.ageMs / 1000).toFixed(3),
      's paused;', tokens.size, 'resume token(s)');
}
restoreHandoff();

var TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png',
   '.svg': 'image/svg+xml', '.woff': 'font/woff', '.ttf': 'font/ttf', '.eot': 'application/vnd.ms-fontobject',
   '.otf': 'font/otf', '.txt': 'text/plain', '.woff2': 'font/woff2', '.json': 'application/json' };

function serveStatic(req, res, pathname) {
   var root = path.resolve(STATIC_ROOT);
   var file = path.resolve(root, '.' + decodeURIComponent(pathname));
   if (file !== root && file.indexOf(root + path.sep) !== 0) { res.writeHead(404); return res.end(); }
   if (pathname.endsWith('/')) { file = path.join(file, 'index.html'); }
   fs.readFile(file, function(err, body) {
      if (err) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
      res.end(body);
   });
}

var server = http.createServer(function(req, res) {
   var url = new URL(req.url, 'http://x');
   if (url.pathname === '/health' && (req.method === 'GET' || req.method === 'HEAD')) {
      var headers = { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' };
      var origin = req.headers.origin;
      if (origin && originOk(origin)) { headers['Access-Control-Allow-Origin'] = origin; headers['Vary'] = 'Origin'; }
      res.writeHead(200, headers);
      return res.end(req.method === 'HEAD' ? undefined : 'ok ' + BUILD_ID + '\n');
   }
   if (url.pathname === WS_PATH || url.pathname.indexOf(WS_PATH + '/') === 0) { return; } // socket.io's
   if (STATIC_ROOT && req.method === 'GET') { return serveStatic(req, res, url.pathname); }
   res.writeHead(404, { 'Content-Type': 'text/plain' });
   res.end('not found\n');
});

var io = new socketio.Server(server, {
   path: WS_PATH,
   addTrailingSlash: false,
   serveClient: false,
   maxHttpBufferSize: 64 * 1024,
   cors: { origin: function(origin, cb) { cb(null, originOk(origin)); } },
   allowRequest: function(req, cb) { cb(null, originOk(req.headers.origin)); }
});

// socket.io's connections, refusals (its allowRequest is the Origin check), messages and bytes, and /metrics on server.
kittenMetrics.attachSocketIo(io, metrics, { forbiddenReason: 'origin' });
metrics.players(function() {
   var n = 0;
   io.of('/').sockets.forEach(function(s) { if (s.rooms.size > 1) { ++n; } }); // its own room, and a clock's
   return n;
});

// The deploy's socket check opens /ws?probe=1 as a plain WebSocket: 403 for a foreign Origin, otherwise accept and
// close at once. Every other upgrade goes to socket.io.
var ioUpgrade = server.listeners('upgrade').slice();
server.removeAllListeners('upgrade');
server.on('upgrade', function(req, socket, head) {
   var url = new URL(req.url, 'http://x');
   if (url.pathname === WS_PATH && url.searchParams.get('probe') === '1') {
      if (!originOk(req.headers.origin)) {
         metrics.refused('origin');
         socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
         return;
      }
      var key = req.headers['sec-websocket-key'] || '';
      var accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
         'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n');
      socket.end(Buffer.from([0x88, 0x02, 0x03, 0xe8])); // close, 1000
      return;
   }
   ioUpgrade.forEach(function(fn) { fn.call(server, req, socket, head); });
});

function applyTurnLogic(game, gameData) {
   // Kept from the 2013 server: the server stamps turn starts and resets turn time at a turn's end.
   gameData.players = gameData.players.map(function(player, playerKey) {
      var dbPlayer = game.players[playerKey];
      if (typeof dbPlayer == 'undefined') {
         player.state = 'waiting';
         player.date_turn_started = null;
         player.game_time_used = 0;
         player.turn_time_used = 0;
      } else if (player.game_time_used == 0 && player.turn_time_used == 0 &&
       player.date_turn_started === null && player.state == 'waiting' && gameData.state == 'paused') {
         // Resetting the player: nothing fancy.
      } else if (player.date_turn_started !== null && player.state == 'playing' &&
       dbPlayer.date_turn_started === null && dbPlayer.state == 'waiting') {
         player.date_turn_started = new Date();
      } else if (dbPlayer.date_turn_started !== null && dbPlayer.state == 'playing' && player.state == 'waiting') {
         player.turn_time_used = 0;
         player.date_turn_started = null;
      }
      return player;
   });
   if (gameData.players.length === 0) { gameData.state = 'paused'; }
   return gameData;
}

// A socket opens a clock (create, read, update): it joins the clock's room, and gets a resume token for it unless it
// has one already (kitten:token; the page keeps it in sessionStorage and sends it in every handshake).
// Whether `socket` may be in `code`'s room: it is already, or the room has fewer than ROOM_CAP phones.
function roomHasSpace(socket, code) {
   var room = io.of('/').adapter.rooms.get(code);
   return !room || room.has(socket.id) || room.size < ROOM_CAP;
}

// False when the clock's room is full (the caller answers ROOM_FULL).
function joinClock(socket, code) {
   if (!roomHasSpace(socket, code)) { roomFull.inc(); return false; }
   socket.join(code);
   if (socket.data.code === code) { return true; }
   if (socket.data.token) { tokens.drop(socket.data.token); }
   socket.data.code = code;
   socket.data.token = tokens.issue(code, socket);
   socket.emit(kittenRestart.TOKEN_EVENT, socket.data.token);
   return true;
}

io.on('connection', function(socket) {
   var budget = ingest.connection();
   socket.use(function(packet, next) {
      var a = budget.admit();
      if (a === 'yes') { return next(); }
      if (a === 'flood') { socket.disconnect(true); }
      // 'drop': never handled, and its acknowledgement never comes (the page's send times out).
   });
   socket.emit(BUILD_EVENT, BUILD_ID);
   // A phone back with its token (a dropped connection, or the previous process's handoff): into its clock's room at
   // once, so it hears the others' updates before its own read answers.
   var token = kittenRestart.tokenOf(socket);
   var back = tokens.claim(token, socket);
   if (back !== null && store.get(back) && roomHasSpace(socket, back)) {
      socket.join(back);
      socket.data.code = back;
      socket.data.token = token;
   } else if (back !== null && !store.get(back)) {
      tokens.drop(token); // its clock has expired
   }
   socket.on('disconnect', function() { tokens.leave(socket); });

   // The client's clock skew: it sends nothing and gets the server's Date.now().
   socket.on('time', function(req, respond) {
      if (typeof req === 'function') { respond = req; }
      if (typeof respond === 'function') { respond(null, Date.now()); }
   });

   socket.on('create', validate.safeHandler('create', function(req, respond) {
      var parsed = validate.gameData(req.model);
      if (parsed.error) { return respond({error: parsed.error}); }
      var game = store.create(parsed.data);
      if (game === null) { return respond({error: 'Server is full, try again later.'}); }
      joinClock(socket, game.join_code); // a new clock's room is empty
      respond(null, game);
   }));

   socket.on('read', validate.safeHandler('read', function(req, respond) {
      var code = validate.joinCode(req.model.join_code);
      if (code === null) { return respond({error: 'Invalid join code.'}); }
      var game = store.get(code);
      if (game === null) { return respond({error: 'Game not found.'}, null); }
      if (!joinClock(socket, code)) { return respond({error: ROOM_FULL, full: ROOM_CAP}, null); }
      respond(null, game);
   }));

   socket.on('update', validate.safeHandler('update', function(req, respond) {
      var code = validate.joinCode(req.model.join_code);
      if (code === null) { return respond({error: 'Invalid join code.'}); }
      var parsed = validate.gameData(req.model);
      if (parsed.error) { return respond({error: parsed.error}); }
      var game = store.get(code);
      // An update never creates a game (the client creates first).
      if (game === null) { return respond({error: 'Game not found.'}, null); }
      if (!joinClock(socket, code)) { return respond({error: ROOM_FULL, full: ROOM_CAP}, null); }
      game = store.update(code, applyTurnLogic(game, parsed.data));
      respond(null, game);
      socket.broadcast.to(code).emit('update', game);
   }));
});

// SIGTERM or SIGINT (a deploy, a reboot, Ctrl-C): stop accepting, tell the phones (kitten:restarting: they hold their
// clocks still), save games.json and the running clocks with the resume tokens in $DATA_DIR/handoff.json, then close
// every connection so socket.io's own reconnection brings the phones back to the next process, and exit 0.
kittenRestart.onShutdown(function() {
   store.saveNow();
   var rooms = [];
   store.games.forEach(function(game, code) {
      var p = runningTurn(game);
      rooms.push({ id: code, state: { playing: p ? p.guid : null, dts: p ? p.date_turn_started.toISOString() : null } });
   });
   return { rooms: rooms, tokens: tokens.save() };
}, { game: GAME, wire: PROTOCOL, io: io, server: server });

server.listen(PORT, HOST, function() {
   console.log('gentlemans-clock', BUILD_ID, 'listening on', HOST + ':' + server.address().port,
      ALLOWED.length ? 'origins ' + ALLOWED.join(' ') : 'any origin');
});
