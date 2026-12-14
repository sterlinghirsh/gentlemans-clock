gentlemans-clock
================

A multiplayer game clock api and client.

See the live version at http://gmclk.com or http://gentlemans-clock.com.

## Layout (2026)

- `crates/gc-server/`: the realtime server, in Rust on kitten's room host (`kitten/crates/kitten-net`, from the
  submodule at `kitten/`: `git submodule update --init`). Each public clock is a room with a five-character code; the
  server checks every update (`game.rs`, the 2013 turn rules), stamps the turn on its clock (a phone's new stamp for a
  running turn is kept within 5 s of it), refuses an update made on an older version than the clock's (another phone
  moved first), and sends every phone the change as a JSON merge patch (`lib.rs`). `GET /health`, kitten's metrics at `GET /metrics` for direct loopback
  requests, and kitten's smooth restarts. Event-driven: it wakes only for a message or a clock's expiry, so an idle
  server uses no CPU. `src/bin/bots.rs` is its capacity run (kitten's bots harness).
- `wire.schema.json`: the messages between page and server (kitten-wire); `pnpm run wire` writes
  `client/src/wire.ts` and `crates/gc-server/src/wire.rs` from it.
- `client/`: the page. Plain HTML (`index.html`), CSS (`style.css`) and ES modules (`src/`: `model.js` is the game
  logic, `net.js` the link to the server over kitten's `ResumeLink`, `patch.js` the server's patches, `link.js` the
  restart freeze and version reload, `device.js` wake lock/sound/vibration, `app.js` the views). No framework;
  `pnpm run build` bundles it with esbuild into `dist/` (`REALTIME_ORIGIN` is the socket server; empty means the page's
  own origin). Barlow Condensed (SIL OFL 1.1) is self-hosted in `client/fonts/`. See docs/CLIENT.md.
- `deploy/`: kitten's deploy driver config. The page goes to gmclk.com (Cloudflare Pages), the server (a static musl
  binary) to gentlemans-clock.rt.sterlinghirsh.com (realtime-1, port 7101).

Run it locally: `pnpm install`, `pnpm run dev` (needs Rust), open http://127.0.0.1:7197/ (the server listens on
127.0.0.1:3002). Test: `pnpm test` (the Rust tests, then the page's, some against the real server binary).
Two phones in headless Chrome (muted, in a broker `gpu-browser@local` lease): `node scripts/check-page.mjs` against a
local build and server, with a restart; `CHECK_URL=https://gmclk.com node scripts/check-page.mjs` against the live
site, without one (it leaves one public test clock there).
Capacity: `pnpm run bots -- stepped` or `pnpm run bots -- sockets --server <target>/release/gc-server --port 7196`.

## Limits

- **A clock holds 50 players, and 50 phones follow it** (Sterling, 2026-12-08: every timeline game's room holds 50, well
  above practical use). A 51st phone gets Full, the page says the game is full, and the server counts it
  (`kitten_room_full_total`). `test/net.test.js` puts 50 phones on one clock and refuses the 51st;
  `bots` runs 50 phones following a 50-player clock.
- kitten-net's limits: 512 connections, 64 from one address (a game night shares one Wi-Fi), messages up to 64 KB, a
  connection quiet for 30 s is closed (the page pings every 15 s).
- 5,000 clocks held at once; a clock expires after a day without moves, unless a phone is still on it.

## Restarts

A deploy or a reboot doesn't interrupt a game (kitten/README.md "Restarts"). On SIGTERM the server tells the
phones (Restarting), writes every clock to `$DATA_DIR/handoff.bin` with the phones' seats, closes every connection
with 1012 and exits 0. The next process restores the clocks and moves each running turn's start on by the time it was
down: **a turn is not charged for the restart** (the handoff is honored for a day, a clock's idle time). The phones
reconnect on their own (kitten's `ResumeLink`), hold the running clock still meanwhile, and take their seats back by
their tokens. Nothing shows for a blip; after a second the bar says "Reconnecting…" or "Server updating, back in a
moment"; after two minutes, a Retry button. A page from an older build reloads itself at the next pause, never
mid-turn. `crates/gc-server/tests/room.rs` steps a restart on a held clock; `test/net.test.js` runs one on the real
binary. A crash (not a stop) loses the clocks: there is no snapshot besides the handoff.

Deploy (from a clean tree):

    deploy/deploy.sh plan        # kitten's driver is found in the submodule at kitten/
    … deploy/deploy.sh --dry-run | stage | setup | (no argument: deploy)
