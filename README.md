gentlemans-clock
================

A multiplayer game clock api and client.

See the live version at http://gmclk.com or http://gentlemans-clock.com.

## Layout (2026)

- `server/`: the realtime server (`main.js`: socket.io on `/ws`, `GET /health`, kitten's metrics at `GET /metrics`
  for direct loopback requests, and kitten's smooth restarts; `kitten-metrics.mjs` and `kitten-restart.mjs`: copies of
  hornet-web's `kitten/server-node/metrics.mjs` and `restart.mjs`; `store.js`: games in memory with a JSON snapshot in
  `DATA_DIR`, idle games expire after a day; `validate.js`: every socket message is checked).
- `client/`: the page. Plain HTML (`index.html`), CSS (`style.css`) and ES modules (`src/`: `model.js` is the game
  logic, `net.js` the socket, `link.js` its reconnects and restarts, `device.js` wake lock/sound/vibration, `app.js`
  the views). No framework; `npm run build` bundles it with esbuild into `dist/` (`REALTIME_ORIGIN` is the socket
  server; empty means the page's own origin). Barlow Condensed (SIL OFL 1.1) is self-hosted in `client/fonts/`. See
  docs/CLIENT.md.
- `deploy/`: kitten's deploy driver config. The page goes to sterlinghirsh.com/gentlemans-clock/ (cPanel), the server
  to gentlemans-clock.rt.sterlinghirsh.com (realtime-1, port 7101).

Run it locally: `npm install`, `npm run dev`, open http://127.0.0.1:3000/. Test: `npm test`.

## Restarts

A deploy or a reboot doesn't interrupt a game (hornet-web kitten/README.md "Restarts"). On SIGTERM the server tells the
phones (`kitten:restarting`), saves `games.json` as before and writes `$DATA_DIR/handoff.json` (which clocks were
running, and the phones' resume tokens), closes every connection and exits 0. The next process reads the handoff once
(`handoff.json.old` after) and starts each running clock again from where it stopped: **a turn is not charged for the
restart**, however long it took (the handoff is honoured for a day, the store's idle time, not kitten's 5 minutes).
The phones reconnect on their own (0.5 s, doubling to 4 s, with jitter), hold the running clock still meanwhile, and
are put back in their game's room by their token (`kitten_players_resumed_total`). Nothing shows for a blip; after a
second the bar says "Reconnecting…" or "Server updating, back in a moment"; after two minutes, a Retry button. A page
from an older build reloads itself at the next pause, never mid-turn. `test/restart.test.js` runs the real server
through it (`GC_SERVER_ENTRY=.tmp/server/main.cjs` runs it against the deploy's bundle).

Deploy (from a clean tree):

    GAME_DEPLOY=~/Documents/Sterling-Documents-Sync/hornet-web/kitten/deploy/game-deploy.sh deploy/deploy.sh plan
    … deploy/deploy.sh --dry-run | stage | setup | (no argument: deploy)
