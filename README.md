gentlemans-clock
================

A multiplayer game clock api and client.

See the live version at http://gmclk.com or http://gentlemans-clock.com.

## Layout (2026)

- `server/`: the realtime server (`main.js`: socket.io on `/ws`, `GET /health`, kitten's metrics at `GET /metrics`
  for direct loopback requests, and kitten's smooth restarts; kitten's `server-node/metrics.mjs` and `restart.mjs` come from the submodule at
  `kitten/` (`git submodule update --init`); `store.js`: games in memory with a JSON snapshot in
  `DATA_DIR`, idle games expire after a day; `validate.js`: every socket message is checked).
- `client/`: the page. Plain HTML (`index.html`), CSS (`style.css`) and ES modules (`src/`: `model.js` is the game
  logic, `net.js` the socket, `link.js` its reconnects and restarts, `device.js` wake lock/sound/vibration, `app.js`
  the views). No framework; `pnpm run build` bundles it with esbuild into `dist/` (`REALTIME_ORIGIN` is the socket
  server; empty means the page's own origin). Barlow Condensed (SIL OFL 1.1) is self-hosted in `client/fonts/`. See
  docs/CLIENT.md.
- `deploy/`: kitten's deploy driver config. The page goes to gmclk.com (Cloudflare Pages), the server
  to gentlemans-clock.rt.sterlinghirsh.com (realtime-1, port 7101).

Run it locally: `pnpm install`, `pnpm run dev`, open http://127.0.0.1:3000/. Test: `pnpm test`.

## Limits

- **A clock holds 50 players, and 50 phones follow it** (Sterling, 2026-12-08: every timeline game's room holds 50, well
  above practical use). A 51st phone's `read` or `update` gets `{error: 'Room full.'}`, the page says the game is full,
  and the server counts it in `gentlemans_clock_room_full_total`. `test/room-cap.test.js` runs 50 bots in one clock.
- **kitten's ingest budget** (`kitten/server-node/ingest.mjs`, kitten/README.md "Input"): 60 messages a second per
  connection, a burst of 120. Past it a message is dropped unhandled (`kitten_messages_dropped_total{reason="rate"}`);
  a sustained flood is disconnected (`kitten_closes_total{reason="flood"}`).
- 5,000 clocks held at once; a clock expires after a day without moves.

## Restarts

A deploy or a reboot doesn't interrupt a game (kitten/README.md "Restarts"). On SIGTERM the server tells the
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

    deploy/deploy.sh plan        # kitten's driver is found in the submodule at kitten/
    … deploy/deploy.sh --dry-run | stage | setup | (no argument: deploy)
