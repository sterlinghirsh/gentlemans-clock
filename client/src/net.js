// The realtime server: socket.io at /ws, WebSocket only (no long-polling warm-up, one idle connection).
// Messages are the 2013 protocol: create/read/update with {model, options}, server 'update' broadcasts, and
// 'time' for the clock skew; plus kitten's restarts (link.js): the resume token, the server's restarting message
// and its build. A dropped connection comes back on its own (socket.io's reconnection, link.js's timings).
import { io } from 'socket.io-client';
import { createLink, SOCKET_OPTIONS, RESTARTING_EVENT, TOKEN_EVENT, BUILD_EVENT, tokenKey } from './link.js';

let socket = null;
let link = null;
export let skew = 0; // local minus server, ms

const tabStore = () => { try { return sessionStorage; } catch { return null; } };
const readToken = (key) => { try { return tabStore()?.getItem(key) || ''; } catch { return ''; } };
const writeToken = (key, token) => { try { tabStore()?.setItem(key, token); } catch { /* storage refused: no resume */ } };

// onUpdate(game): another phone's update. onReconnect(): back after a drop (read the game again). onLink(): what the
// notice shows changed (view()). onRestarting(): the server is restarting. onBuild(build): the server's build.
export function connect({ onUpdate, onReconnect, onLink, onRestarting, onBuild }) {
  if (socket) { return socket; }
  const server = window.GC_SERVER || undefined;
  const key = tokenKey(server || location.origin);
  const s = socket = io(server, {
    path: '/ws', addTrailingSlash: false, transports: ['websocket'], ...SOCKET_OPTIONS,
    // Read again at every reconnect, so the server sees the token it gave last.
    auth: (cb) => cb({ token: readToken(key) }),
  });
  const l = link = createLink({
    stop: () => s.disconnect(),
    start: () => s.connect(),
    onChange: () => onLink && onLink(),
  });
  s.on('connect', () => {
    const sent = Date.now();
    s.emit('time', (err, serverNow) => {
      if (!err && typeof serverNow === 'number') { skew = Math.round((sent + Date.now()) / 2 - serverNow); }
    });
    const again = l.joins > 0;
    l.connected();
    // A server that knew the token has put this phone back in its clock's room; read the game again either way.
    if (again && onReconnect) { onReconnect(); }
  });
  s.on('disconnect', (reason) => { if (reason !== 'io client disconnect') { l.dropped(); } });
  s.on(RESTARTING_EVENT, () => { l.serverRestarting(); if (onRestarting) { onRestarting(); } });
  s.on(TOKEN_EVENT, (token) => { if (typeof token === 'string') { writeToken(key, token); } });
  s.on(BUILD_EVENT, (build) => { if (typeof build === 'string' && onBuild) { onBuild(build); } });
  s.on('update', (game) => onUpdate && onUpdate(game));
  return s;
}

export function disconnect() {
  if (socket) { link.close(); socket.disconnect(); socket = null; link = null; }
}

/** What the reconnect notice shows now: {text, retry}. */
export function view() { return link ? link.view() : { text: null, retry: false }; }
/** The notice's Retry button. */
export function retry() { if (link) { link.retry(); } }
/** Connects so far on this socket: a server reply counts as after a restart only once this has moved on. */
export function joins() { return link ? link.joins : 0; }

/** The server's answer when a game's room already holds its 50 phones (server/main.js ROOM_FULL). */
export const ROOM_FULL = 'Room full.';

export function send(method, model) {
  return new Promise((resolve, reject) => {
    if (!socket) { reject(new Error('Not connected.')); return; }
    const timer = setTimeout(() => reject(new Error('The server did not answer.')), 8000);
    socket.emit(method, { model, options: {} }, (err, game) => {
      clearTimeout(timer);
      if (err || !game) { reject(new Error((err && err.error) || 'Game not found.')); } else { resolve(game); }
    });
  });
}
