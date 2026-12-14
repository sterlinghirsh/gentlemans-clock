# The client (2026 rebuild)

The 2013 Backbone/jQuery/Bootstrap 2/RequireJS client was replaced in November 2026 by plain HTML, CSS and ES
modules (`client/`), bundled by esbuild into one 55 KB `app.js` and a 17 KB stylesheet (59 KB with socket.io-client,
until December 2026). In December 2026 the server moved to Rust on kitten's room host and the wire to kitten-wire
(`wire.schema.json`; see "Dropped connections and server restarts").

## What it is for

A phone lying on a table between players. The screen is built for reading across the table and for tapping
without looking: the current player's name and clock fill the top of the screen in their color, the whole clock
panel is the "turn done" button, and Back / Pause / Next sit at the bottom for one thumb. The player list is below
the clock; tap a player to rename, recolour, reorder, adjust time or remove them. Everything else (sharing, adding
players, this phone's settings, reset, leave) is in the menu sheet. A public game's menu shows its join code, a QR
code of its link and Share link. The QR code (client/src/qr.js) holds the link with its scheme and host in upper case
(`HTTPS://GMCLK.COM/#game/abcde`), which QR's alphanumeric mode packs tighter, at error correction L: version 2,
25x25 modules, where the plain link at the usual level M needs version 3. qrcode builds it into app.js (about 21 KB).

## Features kept

Any number of players (the server caps a game at 12), time per turn and per game, counting up or down, public
games by a five-letter code (`#game/<code>` links from 2013 still work), private games saved on the phone. Saved
private games use the 2013 `localStorage.localGame` format unchanged; `model.normalizeGame` checks and cleans one
when it loads.

## Motion

Transitions on `transform` and `opacity` only, ease-out, 160-420 ms: the turn handoff (the old player's panel fades
and drops away as the next slides up in its color), sheets, toggles, presses. `prefers-reduced-motion` cuts them to
1 ms. Nothing animates while the clock sits idle, and there are no infinite animations.

## Battery

- OLED black ground; the clock panel is a 14% wash of the player's color.
- The clock redraws only when a visible digit changes: `model.msToNextChange` returns the time to the next
  boundary and the page sleeps that long in one `setTimeout`. Whole seconds normally; tenths only on a game-time
  countdown under 10 s. No `requestAnimationFrame`, no `setInterval`, nothing scheduled while paused or hidden.
- One WebSocket; while a public game is open the page pings every 15 s (the server closes a socket quiet for 30 s),
  and nothing else is sent unless someone taps.
- The Web Audio context for the turn chime is suspended again 0.6 s after each chime.
- Screen Wake Lock is held while a game runs (menu: Keep screen on, default on), released when paused, and asked
  for again when the page comes back into view (the browser drops it whenever the page hides).

## Dropped connections and server restarts

`net.js` follows a public clock over kitten's `ResumeLink` (kitten/README.md "Restarts", `kitten/web/reconnect.ts`:
its timings and words), and `link.js` keeps the page's own rules around it:
- Messages are kitten-wire (`wire.schema.json`). The Welcome carries the whole game; each change after it is a JSON
  merge patch (`patch.js`), with the version, so a missed one means a fresh Welcome, and the slot of the phone that
  tapped, so the turn cue knows its own taps.
- Retries after 0.5 s, doubling to 4 s, with jitter. Nothing shows for the first second; then the bar says
  "Reconnecting…", or "Server updating, back in a moment" once the server said Restarting. After two minutes it stops
  trying and says "Lost the connection to the server." (or "The server is taking a while to come back.") with a Retry
  button. A tap while it is down goes at the next Welcome, if the clock is still at the version the tap was made on (a
  restart keeps the version). If another phone moved meanwhile, the tap would undo that move: it is dropped, the page
  shows the server's game and a toast says the tap didn't go through.
- The Welcome gives each tab a resume token for the clock (sessionStorage): back after a drop or a restart, the phone
  takes its seat again and gets the whole game.
- A restart pauses a running turn on the server from its save to its restore. The page holds its clock still from the
  Restarting message until the server answers after the reconnect (a tap meanwhile settles the turn at the moment the
  server stopped), then shows the server's clock again.
- The Welcome names the server's build (the page's is `window.GC_BUILD`); a server speaking another wire answers
  BadVersion. A page of another build reloads at the next natural break (paused, finished, not in a game, or the page
  hidden), never mid-turn, at most once per tab for a pair of builds; "A new version is out: reloading…" shows
  meanwhile.
- Codes are five letters or digits, any case. A code nobody made (or whose clock expired) is "not found"; the 51st
  phone on a clock is told the game is full.

## The turn cue

A web page can't switch on a phone screen that's off. The wake lock keeps the screen on through the game, and the
cue makes the change unmistakable when it's on:
- every turn change slides the clock panel to the new player's color;
- a phone set to "This phone plays as <player>" flashes full screen in that player's color with YOUR TURN, keeps a
  stronger wash while it's their turn, chimes and vibrates (each toggled in the menu, default on);
- a shared phone (nobody picked) chimes and vibrates when another phone passes the turn to it, not on its own taps.
Vibration works on Android Chrome; iOS Safari has no Vibration API. Browsers allow sound only after the first tap
on the page, which every player makes anyway.

## Home screen

`manifest.json` (standalone, black, any orientation) with SVG, 192/512 PNG and maskable icons, plus an Apple touch
icon. There is deliberately no service worker: with none, a new deploy reaches every player on their next load
(`?v=<build>` busts the cache of the JS and CSS), and nobody gets stuck on an old build.

## Web Push (not built)

What turning on a screen that's off would take: Web Push.
- A service worker (push-only: no `fetch` handler, so it caches nothing and can't pin an old build) and
  `PushManager.subscribe` with the server's VAPID public key, after a permission prompt from a tap.
- On the server: VAPID keys (the private key is a secret in the unit's environment, never in the repo), a
  subscription per game seat, and on a turn change an encrypted push to the next player's subscription (the
  `web-push` package, or about 150 lines of ECDH + aes128gcm). Subscriptions live and die with the game.
- iOS delivers web push only to a web app added to the home screen (iOS 16.4+), and only after the user allows it
  there; Android Chrome works from the browser.
- Delivery goes through Google's or Apple's push service: usually well under a few seconds with `Urgency: high`,
  with no guarantee, versus ~3 ms for the open socket. A notification lights the screen on most phones.
Roughly a day's work plus a device test on both platforms. Worth it only if players really leave screens off.
