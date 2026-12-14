//! Gentleman's Clock's server: a public clock is a room on kitten's room host (`kitten_net::rooms`;
//! kitten/docs/server-scaffold.md), event-driven, with no tick. A Hello with room '' and a game makes a clock with a fresh
//! five-character code; a Hello with a code follows it (a code nobody made is NoGame); the host seats up to 50 phones a
//! clock (Full past them), keeps resume tokens, answers Pings on the reader thread, and hands every clock to the next
//! process on a restart. The room keeps the game (game.rs) as the JSON the phones keep, at a version: a phone's Update
//! is checked, the server's turn rules applied, and every phone on the clock gets one Patch (the JSON merge patch from
//! the version before, encoded once). A clock outlives its phones for a day after its last move (`Room::keep`), costing
//! nothing meanwhile: the room wakes once, when the day is up. A restart doesn't charge a running turn the outage
//! (`Room::restored` moves its start on by the time the server was away).
//!
//! The messages are wire.rs, generated from wire.schema.json (`pnpm run wire`).

pub mod game;
pub mod wire;

use std::sync::Arc;

use kitten_net::rooms::{Codes, Players, Room, RoomsConfig, Schedule, Session};
use kitten_net::{Joined, Prom};
use kitten_wire::detail::diff;
use kitten_wire::json::{parse as parse_json, Value};

pub use game::Game;

/// Not a wake rate: kitten-net ticks at it only while a room asks for `Schedule::Tick`, and these rooms never do, so the
/// server wakes only for a message or a room's `Schedule::At` (0 timer wakes a second idle; tests/room.rs pins it). It
/// sets the per-connection message budget (`max(2 x 10 + 10, 60)` = 60 a second) and the bots harness's step.
pub const TICK_HZ: u32 = 10;
/// Phones on one clock (Sterling, 2026-12-08: every timeline game's room holds 50, well above practical use).
pub const SEATS: u32 = 50;
/// Clocks held at once (the 2013 server's store held 5,000).
pub const MAX_CLOCKS: usize = 5000;
/// A clock with no move for this long goes once nobody follows it.
pub const IDLE_MS: u64 = 24 * 60 * 60 * 1000;
/// A clock that reached its day with a phone still on it looks again this much later.
pub const RECHECK_MS: u64 = 60 * 60 * 1000;

/// One message as its bytes.
pub fn bytes(m: wire::Msg) -> Vec<u8> { let mut b = Vec::new(); m.encode(&mut b); b }

/// The wall clock in Unix ms (the Pong's time: it is answered on the reader thread, outside the host's clock).
fn wall_ms() -> f64 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64) }

/// The session messages for the room host, in this schema.
pub struct Wire;

impl Session for Wire {
    type Hello = wire::Hello;
    const SCHEMA: u32 = wire::SCHEMA_HASH;
    fn hello(msg: &[u8]) -> Option<wire::Hello> {
        if msg.first() != Some(&1) { return None; }
        match wire::Msg::decode(msg) { Ok(wire::Msg::Hello(h)) => Some(h), _ => None }
    }
    fn schema(h: &wire::Hello) -> u32 { h.schema }
    fn token(h: &wire::Hello) -> &str { &h.token }
    fn room(h: &wire::Hello) -> &str { &h.room }
    fn bad_version() -> Vec<u8> { bytes(wire::Msg::BadVersion(wire::BadVersion { schema: wire::SCHEMA_HASH })) }
    fn full() -> Vec<u8> { bytes(wire::Msg::Full(wire::Full { seats: SEATS as u8 })) }
    fn restarting() -> Vec<u8> { bytes(wire::Msg::Restarting(wire::Restarting {})) }
    fn no_room() -> Vec<u8> { bytes(wire::Msg::NoGame(wire::NoGame {})) }
    /// The page's clock skew comes from this: the Ping's id back with the server's time.
    fn pong(msg: &[u8]) -> Option<Vec<u8>> {
        if msg.first() != Some(&3) { return None; }
        match wire::Msg::decode(msg) { Ok(wire::Msg::Ping(p)) => Some(bytes(wire::Msg::Pong(wire::Pong { id: p.id, now: wall_ms() }))), _ => None }
    }
}

/// The host's settings: up to 5,000 clocks of 50 phones, codes of five letters and digits, `gentlemans_clock_*`.
pub fn config() -> RoomsConfig {
    RoomsConfig { max_rooms: MAX_CLOCKS, seats: SEATS, codes: Codes::Random { len: 5, max_len: 5 }, prefix: "gentlemans_clock".into(), tick_hz: TICK_HZ,
        // A game night shares one Wi-Fi address: no cap on seats per address (kitten-net's per-address connection cap,
        // main.rs's --max-conns-per-ip, bounds sockets).
        seats_per_addr: 0 }
}

/// What every clock reads: the server's build (BUILD_ID), which a page of another build reloads for at its next break.
#[derive(Clone, Debug)]
pub struct Server { pub build: String }
impl Default for Server { fn default() -> Self { Server { build: "dev".into() } } }

kitten_net::counters! {
    /// The clocks' counters, as `gentlemans_clock_<name>_total` (the host keeps Full, NoGame, sends and resumes).
    pub struct ClockCounters {
        /// Clocks made, and phones welcomed onto one (new or back).
        created: u64,
        joined: u64,
        left: u64,
        /// Updates taken; refused (a game or update the server wouldn't take: the reason went back); Hellos with no game
        /// to follow (a clock that expired while a seat was still held).
        updates: u64,
        refused: u64,
        /// Updates refused because they were made on an older version (another phone moved first).
        stale: u64,
        no_game: u64,
        /// Patches sent (one per phone), their bytes, and the welcomes' bytes (the whole game).
        patches: u64,
        patch_bytes: u64,
        welcome_bytes: u64,
        /// Clocks gone after a day without a move and nobody on them; days that ended with a phone still on the clock.
        expired: u64,
        kept_alive: u64,
        /// Running turns moved on by a restart's outage.
        clocks_resumed: u64,
    }
}

/// The reason for an update made on an older version (the page shows it).
pub const STALE: &str = "Another phone moved first. Your tap didn’t go through.";

/// One public clock.
pub struct Clock {
    /// The room's code, lower case, as the page writes it.
    code: String,
    game: Option<Game>,
    /// The game's JSON at `version` (what a Welcome carries) and the same parsed (the next patch's base).
    text: String,
    value: Value,
    version: u32,
    /// When the clock goes if nobody follows it (ms).
    expires: u64,
    pub counters: ClockCounters,
}

impl Clock {
    pub fn has_game(&self) -> bool { self.game.is_some() }
    pub fn game(&self) -> Option<&Game> { self.game.as_ref() }
    pub fn game_json(&self) -> &str { &self.text }
    pub fn version(&self) -> u32 { self.version }

    /// The clock's game is now `g`: its JSON, a new version, and a day from its last move.
    fn set(&mut self, g: Game) {
        self.text = g.to_json();
        self.value = parse_json(&self.text).expect("the game's own JSON parses");
        self.version += 1;
        self.expires = g.date_updated as u64 + IDLE_MS;
        self.game = Some(g);
    }

    fn refuse(&mut self, slot: u32, reason: &str, p: &mut Players) {
        p.send(slot, bytes(wire::Msg::Refused(wire::Refused { reason: reason.into() })));
        self.counters.refused += 1;
    }

    /// A phone's update, made on version `base`: checked, the turn rules applied, and one patch to every phone. An update
    /// on an older version is refused: another phone moved since, and the whole game it carries would undo that move.
    fn update(&mut self, slot: u32, text: &str, base: u32, p: &mut Players) {
        let Some(stored) = &self.game else { return self.refuse(slot, "Game not found.", p) };
        if base != self.version {
            self.counters.stale += 1;
            return self.refuse(slot, STALE, p);
        }
        let mut g = match game::parse(text) { Ok(g) => g, Err(e) => return self.refuse(slot, e, p) };
        let now = p.now_ms() as f64;
        game::turn_rules(stored, &mut g, now);
        g.join_code = self.code.clone();
        g.date_created = stored.date_created;
        g.date_updated = now;
        let before = std::mem::replace(&mut self.value, Value::Null);
        self.set(g);
        let patch = diff(&before, &self.value).map_or_else(|| "{}".to_string(), |v| v.to_string());
        let msg: Arc<[u8]> = Arc::from(bytes(wire::Msg::Patch(wire::Patch { version: self.version, by: slot as u8, patch })));
        p.broadcast(&msg);
        let n = p.connected() as u64;
        self.counters.updates += 1;
        self.counters.patches += n;
        self.counters.patch_bytes += n * msg.len() as u64;
    }
}

impl Room for Clock {
    type Session = Wire;
    type Shared = Server;
    type Counters = ClockCounters;
    /// v1: the game's JSON, its version and its expiry.
    const SAVE_VERSION: u32 = 1;
    /// A code names a clock someone made; only '' makes one.
    const MAKES_ROOMS: bool = false;

    fn create(code: &str, _s: &mut Server) -> Clock {
        Clock { code: code.to_lowercase(), game: None, text: String::new(), value: Value::Null, version: 0, expires: 0, counters: ClockCounters::default() }
    }

    fn join(&mut self, j: &Joined, h: &wire::Hello, p: &mut Players, s: &mut Server) {
        let now = p.now_ms();
        if self.game.is_none() {
            // The Hello that made this room carries its game; any other finds nothing to follow.
            if h.game.is_empty() {
                p.send(j.slot, bytes(wire::Msg::NoGame(wire::NoGame {})));
                p.close(j.slot);
                self.counters.no_game += 1;
                return;
            }
            match game::parse(&h.game) {
                Ok(mut g) => {
                    g.join_code = self.code.clone();
                    g.date_created = now as f64;
                    g.date_updated = now as f64;
                    self.set(g);
                    self.counters.created += 1;
                }
                Err(e) => { self.refuse(j.slot, e, p); p.close(j.slot); return; }
            }
        }
        let w = bytes(wire::Msg::Welcome(wire::Welcome { slot: j.slot as u8, token: j.token.hex(), code: self.code.clone(), now: now as f64,
            build: s.build.clone(), version: self.version, game: self.text.clone() }));
        self.counters.welcome_bytes += w.len() as u64;
        p.send(j.slot, w);
        self.counters.joined += 1;
    }

    fn message(&mut self, slot: u32, msg: &[u8], p: &mut Players, _s: &mut Server) -> bool {
        match wire::Msg::decode(msg) {
            Ok(wire::Msg::Update(u)) => { self.update(slot, &u.game, u.base, p); true }
            _ => false,
        }
    }

    fn left(&mut self, _slot: u32, _p: &mut Players) { self.counters.left += 1; }

    /// Wakes once, when the clock's day without a move is up.
    fn schedule(&self) -> Schedule { if self.game.is_some() { Schedule::At(self.expires) } else { Schedule::Wait } }

    fn wake(&mut self, p: &mut Players, _s: &mut Server) {
        if self.game.is_none() || p.now_ms() < self.expires { return; }
        if p.connected() > 0 {
            // Someone still has it open: it stays, and looks again later.
            self.expires = p.now_ms() + RECHECK_MS;
            self.counters.kept_alive += 1;
        } else {
            self.game = None;
            self.counters.expired += 1;
        }
    }

    /// A clock stays with nobody on it until its day is up.
    fn keep(&self, _p: &Players) -> bool { self.game.is_some() }

    /// The previous process saved this clock at `saved_ms`: a running turn starts again now, so the time the server was
    /// away is not the player's. The version stays: every phone gets the whole game in its Welcome after a restart, and a
    /// tap a phone queued meanwhile (net.js sends it only onto the version it was made on) still goes.
    fn restored(&mut self, saved_ms: u64, p: &mut Players) {
        let away = p.now_ms().saturating_sub(saved_ms) as f64;
        let Some(mut g) = self.game.clone() else { return };
        let Some(k) = g.running() else { return };
        if let Some(d) = g.players[k].date_turn_started.as_mut() { *d += away; }
        let (version, expires) = (self.version, self.expires);
        self.set(g);
        (self.version, self.expires) = (version, expires);
        self.counters.clocks_resumed += 1;
    }

    fn counters(&self) -> &ClockCounters { &self.counters }

    fn save(&mut self) -> Vec<u8> {
        let mut w = kitten_net::save::Writer::new();
        w.u32(self.version).u64(self.expires).str(&self.text);
        w.finish()
    }

    fn restore(code: &str, b: &[u8], s: &mut Server) -> Result<Clock, String> {
        let mut r = kitten_net::save::Reader::new(b);
        let (version, expires, text) = (r.u32()?, r.u64()?, r.str()?);
        let mut c = Clock::create(code, s);
        if !text.is_empty() {
            c.set(game::parse_stored(text)?);
            c.version = version;
            c.expires = expires;
        }
        Ok(c)
    }

    fn gauges<'a>(rooms: impl Iterator<Item = &'a Clock>, prom: &mut Prom) {
        let (mut games, mut players) = (0usize, 0usize);
        for r in rooms { if let Some(g) = &r.game { games += 1; players += g.players.len(); } }
        prom.gauge("gentlemans_clock_games", games);
        prom.gauge("gentlemans_clock_game_players", players);
    }
}
