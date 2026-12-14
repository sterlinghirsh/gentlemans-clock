//! The clock server by behavior: kitten's room host over `Clock` rooms with detached peers on a held clock (no sockets,
//! no real time). A phone makes a public clock, others follow it by code, a tap is an Update every phone hears as one
//! Patch, and the clock outlives its phones for a day, a restart and its own 50-phone cap.

use std::sync::mpsc::{sync_channel, Receiver};
use std::time::Duration;

use gc_server::{bytes, config, wire, Clock, Server, SEATS};
use kitten_net::rooms::{HostClock, Rooms};
use kitten_net::{ConnInfo, Game, Handoff, Out, Peer, Wake};
use kitten_wire::detail::merge;
use kitten_wire::json::{parse, Value};

const T0: u64 = 1_800_000_000_000;
const DAY: u64 = 86_400_000;

struct Host { r: Rooms<Clock>, clock: HostClock, rx: Vec<(u64, Receiver<Out>)>, code: String }

/// What a phone got: the messages decoded, and whether its connection was closed.
type Got = (Vec<wire::Msg>, bool);

impl Host {
    fn new() -> Host {
        let clock = HostClock::held(T0);
        let mut r = Rooms::held(config(), clock.clone(), 7);
        r.shared = Server { build: "b1".into() };
        Host { r, clock, rx: vec![], code: String::new() }
    }
    fn hello(&mut self, id: u64, token: &str, room: &str, game: &str) -> Got {
        let (tx, rx) = sync_channel(4096);
        self.r.on_open(Peer::detached(id, tx), &ConnInfo { id, addr: "127.0.0.1".parse().unwrap(), path: "/ws".into(), origin: None, proxied: false });
        self.rx.push((id, rx));
        self.send(id, wire::Msg::Hello(wire::Hello { schema: wire::SCHEMA_HASH, token: token.into(), room: room.into(), game: game.into() }));
        let got = self.got(id);
        if let Some(wire::Msg::Welcome(w)) = got.0.first() { self.code = w.code.to_uppercase(); }
        got
    }
    fn send(&mut self, id: u64, m: wire::Msg) { self.r.on_message(id, &bytes(m)); }
    /// A tap made on the clock's current version (the page sends the version it saw).
    fn update(&mut self, id: u64, game: &Value) { let base = self.version(); self.update_on(id, game, base); }
    fn update_on(&mut self, id: u64, game: &Value, base: u32) { self.send(id, wire::Msg::Update(wire::Update { game: game.to_string(), base })); }
    fn version(&self) -> u32 { self.r.room(&self.code).map_or(0, Clock::version) }
    fn got(&self, id: u64) -> Got {
        let rx = &self.rx.iter().rev().find(|(i, _)| *i == id).unwrap().1;
        let (mut msgs, mut closed) = (vec![], false);
        for o in rx.try_iter() { match o.message() { Some(m) => msgs.push(wire::Msg::decode(m).unwrap()), None => closed = true } }
        (msgs, closed)
    }
}

fn welcome(g: &Got) -> &wire::Welcome {
    match g.0.as_slice() { [wire::Msg::Welcome(w)] => w, other => panic!("expected one Welcome, got {other:?} (closed {})", g.1) }
}
fn patch(g: &Got) -> (u32, Value) { let (v, _, p) = patch_by(g); (v, p) }
/// The patch, with the slot of the phone whose update it was.
fn patch_by(g: &Got) -> (u32, u8, Value) {
    match g.0.as_slice() { [wire::Msg::Patch(p)] => (p.version, p.by, parse(&p.patch).unwrap()), other => panic!("expected one Patch, got {other:?}") }
}

fn player(i: usize) -> String {
    format!(r#"{{"name":"P{i}","guid":"g{i}","color":"red","state":"waiting","game_time_used":0,"turn_time_used":0,"date_turn_started":null}}"#)
}
fn new_game(n: usize) -> String {
    let players: Vec<String> = (0..n).map(player).collect();
    format!(r#"{{"state":"paused","time_per_turn":5,"time_per_game":900,"count_up":false,"public":true,"players":[{}],"join_code":null}}"#, players.join(","))
}

/// The page's tap: `k` takes the clock (the page stamps its own start; the server's stamp wins).
fn start_turn(game: &Value, k: usize, client_ms: f64) -> Value {
    let mut g = game.clone();
    let Value::Obj(o) = &mut g else { panic!() };
    for (key, v) in o.iter_mut() {
        if key == "state" { *v = Value::Str("active".into()); }
        if key == "players" {
            let Value::Arr(ps) = v else { panic!() };
            for (i, p) in ps.iter_mut().enumerate() {
                let Value::Obj(f) = p else { panic!() };
                for (fk, fv) in f.iter_mut() {
                    match fk.as_str() {
                        "state" => *fv = Value::Str(if i == k { "playing" } else { "waiting" }.into()),
                        "date_turn_started" => *fv = if i == k { Value::Num(client_ms) } else { Value::Null },
                        _ => {}
                    }
                }
            }
        }
    }
    g
}

fn field<'a>(v: &'a Value, path: &[&str]) -> &'a Value {
    path.iter().fold(v, |v, k| match k.parse::<usize>() { Ok(i) => &v.as_arr().unwrap()[i], Err(_) => v.get(k).unwrap() })
}

#[test]
fn a_phone_makes_a_clock_others_follow_it_by_code_and_every_phone_hears_a_tap_as_one_patch() {
    let mut h = Host::new();
    let a = h.hello(1, "", "", &new_game(2));
    let w = welcome(&a).clone();
    assert_eq!(w.code.len(), 5);
    assert!(w.code.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit()), "{}", w.code);
    assert_eq!((w.slot, w.version, w.now, w.build.as_str()), (0, 1, T0 as f64, "b1"));
    assert_eq!(w.token.len(), 32);
    let game = parse(&w.game).unwrap();
    assert_eq!(field(&game, &["join_code"]).as_str(), Some(w.code.as_str()));
    assert_eq!((field(&game, &["date_created"]).as_f64(), field(&game, &["date_updated"]).as_f64()), (Some(T0 as f64), Some(T0 as f64)));
    assert_eq!(field(&game, &["players"]).as_arr().unwrap().len(), 2);

    // Bob follows it by its code, in any case.
    let b = h.hello(2, "", &w.code.to_uppercase(), "");
    let wb = welcome(&b);
    assert_eq!((wb.slot, wb.version, wb.game.as_str()), (1, 1, w.game.as_str()));

    // Alice starts her turn 3 s later; her page's stamp is off by a second, and the server stamps it again.
    h.clock.advance(3_000);
    h.update(1, &start_turn(&game, 0, (T0 + 2_000) as f64));
    let (va, by_a, pa) = patch_by(&h.got(1));
    let (vb, by_b, pb) = patch_by(&h.got(2));
    assert_eq!((va, vb), (2, 2));
    assert_eq!((by_a, by_b), (0, 0), "both hear it was Alice's tap (slot 0): her page knows its own, Bob's cues his turn");
    assert_eq!(pa, pb, "one patch for every phone, the tapper's too");
    let mut bobs = game.clone();
    merge(&mut bobs, &pb);
    assert_eq!(field(&bobs, &["state"]).as_str(), Some("active"));
    assert_eq!(field(&bobs, &["players", "0", "state"]).as_str(), Some("playing"));
    assert_eq!(field(&bobs, &["players", "0", "date_turn_started"]).as_f64(), Some((T0 + 3_000) as f64), "the server's stamp");
    assert_eq!(field(&bobs, &["date_updated"]).as_f64(), Some((T0 + 3_000) as f64));
    assert_eq!(bobs.to_string(), h.r.room(&w.code.to_uppercase()).unwrap().game_json(), "the patch takes Bob's copy to the server's");
    assert!(pb.to_string().len() < 200, "a tap's patch is small: {}", pb.to_string());

    // A third phone that comes now gets the game as it is.
    let c = h.hello(3, "", &w.code, "");
    assert_eq!((welcome(&c).version, parse(&welcome(&c).game).unwrap()), (2, bobs));
    let m = h.r.totals();
    assert_eq!((m.created, m.joined, m.updates, m.patches), (1, 3, 1, 2));
}

#[test]
fn the_turn_rules_stamp_a_turn_once_reset_it_at_its_end_and_default_a_new_player() {
    let mut h = Host::new();
    let w = welcome(&h.hello(1, "", "", &new_game(2))).clone();
    let g0 = parse(&w.game).unwrap();
    h.clock.advance(1_000);
    h.update(1, &start_turn(&g0, 0, 0.0));
    let mut g = g0.clone();
    merge(&mut g, &patch(&h.got(1)).1);
    assert_eq!(field(&g, &["players", "0", "date_turn_started"]).as_f64(), Some((T0 + 1_000) as f64));
    // The same turn sent again (a rename while it runs) keeps the server's first stamp.
    h.clock.advance(1_000);
    h.update(1, &g);
    merge(&mut g, &patch(&h.got(1)).1);
    assert_eq!(field(&g, &["players", "0", "date_turn_started"]).as_f64(), Some((T0 + 1_000) as f64));
    // Bob's turn: Alice's ends (her turn time goes back to 0 and her stamp to null), Bob's is stamped now.
    h.clock.advance(1_000);
    let mut next = start_turn(&g, 1, 0.0);
    if let Value::Obj(o) = &mut next { for (k, v) in o.iter_mut() { if k == "players" { if let Value::Arr(ps) = v {
        if let Value::Obj(f) = &mut ps[0] { for (fk, fv) in f.iter_mut() { if fk == "turn_time_used" { *fv = Value::Num(2.5); } } }
    } } } }
    h.update(1, &next);
    merge(&mut g, &patch(&h.got(1)).1);
    assert_eq!(field(&g, &["players", "0", "turn_time_used"]).as_f64(), Some(0.0));
    assert!(field(&g, &["players", "0", "date_turn_started"]).is_null());
    assert_eq!(field(&g, &["players", "1", "date_turn_started"]).as_f64(), Some((T0 + 3_000) as f64));
    // A player added with time already used starts waiting at zero; no players at all pauses the clock.
    let mut more = g.clone();
    if let Value::Obj(o) = &mut more { for (k, v) in o.iter_mut() { if k == "players" { if let Value::Arr(ps) = v {
        ps.push(parse(&player(2).replace("\"game_time_used\":0", "\"game_time_used\":40").replace("\"waiting\"", "\"playing\"")).unwrap());
    } } } }
    h.update(1, &more);
    merge(&mut g, &patch(&h.got(1)).1);
    assert_eq!((field(&g, &["players", "2", "state"]).as_str(), field(&g, &["players", "2", "game_time_used"]).as_f64()), (Some("waiting"), Some(0.0)));
    h.update(1, &parse(r#"{"state":"active","players":[]}"#).unwrap());
    merge(&mut g, &patch(&h.got(1)).1);
    assert_eq!(field(&g, &["state"]).as_str(), Some("paused"));
}

#[test]
fn a_code_nobody_made_is_no_game_and_bad_games_are_refused_with_the_reason_the_page_shows() {
    let mut h = Host::new();
    assert_eq!(h.hello(1, "", "zzzzz", ""), (vec![wire::Msg::NoGame(wire::NoGame {})], true));
    assert!(h.r.rooms.is_empty());
    assert_eq!(h.r.counters.room_unknown, 1);
    // 51 players is one too many; a player with no name isn't one.
    let refused = |r: &str| (vec![wire::Msg::Refused(wire::Refused { reason: r.into() })], true);
    assert_eq!(h.hello(2, "", "", &new_game(SEATS as usize + 1)), refused("Invalid players."));
    assert_eq!(h.hello(3, "", "", &new_game(1).replace("\"P0\"", "\"  \"")), refused("Invalid player."));
    assert_eq!(h.hello(4, "", "", "not json"), refused("Invalid game."));
    assert_eq!(h.hello(5, "", "", ""), (vec![wire::Msg::NoGame(wire::NoGame {})], true), "'' with no game makes nothing to follow");
    // An update the server won't take goes back to its sender only, and the clock stays as it was.
    let w = welcome(&h.hello(6, "", "", &new_game(2))).clone();
    welcome(&h.hello(7, "", &w.code, ""));
    let base = h.version();
    h.send(6, wire::Msg::Update(wire::Update { game: new_game(SEATS as usize + 1), base }));
    assert_eq!(h.got(6), (vec![wire::Msg::Refused(wire::Refused { reason: "Invalid players.".into() })], false));
    assert_eq!(h.got(7), (vec![], false));
    assert_eq!(h.r.room(&w.code.to_uppercase()).unwrap().version(), 1);
    assert_eq!(h.r.totals().refused, 4);
}

#[test]
fn a_clock_holds_50_phones_and_the_51st_is_told_it_is_full() {
    let mut h = Host::new();
    let w = welcome(&h.hello(1, "", "", &new_game(SEATS as usize))).clone();
    for id in 2..=SEATS as u64 { assert_eq!(welcome(&h.hello(id, "", &w.code, "")).slot as u64, id - 1); }
    assert_eq!(h.hello(99, "", &w.code, ""), (vec![wire::Msg::Full(wire::Full { seats: SEATS as u8 })], true));
    assert_eq!(h.r.counters.room_full, 1);
    // A tap reaches all 50, as one shared message.
    let g = parse(&w.game).unwrap();
    h.update(1, &start_turn(&g, 0, 0.0));
    for id in 1..=SEATS as u64 { assert_eq!(patch(&h.got(id)).0, 2, "phone {id}"); }
    assert_eq!(h.r.send_totals().sends, 2 * SEATS as u64, "50 welcomes and 50 patches");
}

#[test]
fn a_clock_outlives_its_phones_for_a_day_after_its_last_move_and_the_server_sleeps_meanwhile() {
    let mut h = Host::new();
    let w = welcome(&h.hello(1, "", "", &new_game(2))).clone();
    let code = w.code.to_uppercase();
    h.r.on_close(1);
    // No tick, no wake: the host parks until the seat's hold lapses, then until the day is up.
    assert!(matches!(h.r.wake(), Wake::After(_)));
    h.clock.advance(3_600_000);
    h.r.tick();
    assert!(h.r.rooms[&code].players.seats.seats().is_empty(), "the phone's seat lapsed");
    assert_eq!(h.r.wake(), Wake::After(Duration::from_millis(DAY - 3_600_000)));
    // An hour on, a phone follows it again (a new seat) and moves: the day starts over.
    let again = h.hello(2, "", &w.code, "");
    assert_eq!(welcome(&again).game, w.game);
    let g = parse(&w.game).unwrap();
    h.update(2, &start_turn(&g, 0, 0.0));
    h.r.on_close(2);
    h.clock.set(T0 + 3_600_000 + DAY - 1);
    h.r.tick();
    assert!(h.r.rooms.contains_key(&code));
    h.clock.set(T0 + 3_600_000 + DAY);
    h.r.tick();
    assert!(!h.r.rooms.contains_key(&code), "a day without a move and nobody on it: gone");
    assert_eq!(h.hello(3, "", &w.code, ""), (vec![wire::Msg::NoGame(wire::NoGame {})], true));
    let (c, t) = (h.r.totals(), &h.r.counters);
    assert_eq!((c.expired, t.room_wakes, t.room_ticks), (1, 1, 0), "one wake, at the expiry; never a tick");
}

#[test]
fn a_clock_with_a_phone_on_it_does_not_expire() {
    let mut h = Host::new();
    let w = welcome(&h.hello(1, "", "", &new_game(2))).clone();
    h.clock.advance(DAY);
    h.r.tick();
    let code = w.code.to_uppercase();
    assert!(h.r.room(&code).unwrap().has_game(), "still followed");
    h.r.on_close(1);
    h.clock.advance(3_600_000);
    h.r.tick();
    assert!(!h.r.rooms.contains_key(&code));
    assert_eq!(h.r.totals().kept_alive, 1);
}

#[test]
fn a_restart_hands_the_clock_over_and_a_running_turn_is_not_charged_the_outage() {
    let mut h = Host::new();
    let w = welcome(&h.hello(1, "", "", &new_game(2))).clone();
    welcome(&h.hello(2, "", &w.code, ""));
    h.clock.advance(1_000);
    h.update(1, &start_turn(&parse(&w.game).unwrap(), 0, 0.0));
    let (_, p) = patch(&h.got(1));
    let mut g = parse(&w.game).unwrap();
    merge(&mut g, &p);
    h.r.restarting();
    assert_eq!(h.got(1).0, vec![wire::Msg::Restarting(wire::Restarting {})]);
    let rooms = h.r.save().unwrap();

    // The next process, 7 s later.
    let mut next = Host::new();
    next.clock.set(T0 + 1_000 + 7_000);
    let handoff = Handoff { game: "gentlemans-clock".into(), build: "b1".into(), wire: wire::SCHEMA_HASH, saved_ms: T0 + 1_000, rooms };
    assert_eq!(next.r.restore(handoff).unwrap(), 1);
    let back = next.hello(1, &w.token, &w.code, "");
    let wb = welcome(&back);
    assert_eq!(wb.slot, 0, "Alice's seat, by her token");
    assert_eq!(wb.version, 2, "the same version as before the restart: a tap a phone queued meanwhile still applies to it");
    let after = parse(&wb.game).unwrap();
    assert_eq!(field(&after, &["players", "0", "date_turn_started"]).as_f64(), Some((T0 + 1_000 + 7_000) as f64),
        "her turn started again at the restore: the 7 s away are not hers");
    assert_eq!(field(&after, &["players", "0", "state"]).as_str(), Some("playing"));
    assert_eq!(next.r.players_resumed(), Some(1));
    assert_eq!(next.r.totals().clocks_resumed, 1);
}

/// The server's wakes and frames on a held clock (kitten's `Rooms::timer_wakes`: the simulation thread's timer wakes as
/// kitten-net runs them; each message is one more). 50 phones on a paused clock, on a running turn nobody taps, taps of
/// Next, and the day's expiry check. kitten/docs/server-scorecard.md, "Wakes".
#[test]
fn fifty_idle_phones_cost_no_wakes_a_running_turn_none_either_and_a_tap_is_one_frame_a_phone() {
    let mut h = Host::new();
    let w = welcome(&h.hello(1, "", "", &new_game(50))).clone();
    for id in 2..=50 { welcome(&h.hello(id, "", &w.code, "")); }
    let frames = |h: &Host| (1..=50).map(|id| h.got(id).0.len()).sum::<usize>();
    frames(&h);
    // Paused, 50 phones following: no wake in a minute, nothing sent.
    assert_eq!(h.r.timer_wakes(60_000), 0, "an idle clock never wakes the server (TICK_HZ is a quantum, not a rate)");
    assert_eq!(frames(&h), 0);
    // A turn running and nobody tapping: still none (each page counts the turn down itself).
    let mut g = parse(&w.game).unwrap();
    h.update(1, &start_turn(&g, 0, 0.0));
    assert_eq!(frames(&h), 50, "the tap: one Patch to each phone");
    assert_eq!(h.r.timer_wakes(10 * 60_000), 0, "a running turn costs no wake");
    // Next every 2 s for 10 turns: only the taps wake it, one Patch a phone each.
    for t in 1..=10 {
        g = start_turn(&g, t % 50, 0.0);
        h.update(1 + (t as u64 % 50), &g);
        assert_eq!(h.r.timer_wakes(2_000), 0);
    }
    assert_eq!(frames(&h), 10 * 50);
    // The day without a move: one wake when it is up (a phone is still on it, so it looks again an hour later).
    assert_eq!(h.r.timer_wakes(DAY), 1);
    assert_eq!(h.r.timer_wakes(3_600_000), 1);
    assert_eq!(frames(&h), 0, "the expiry checks send nothing");
    assert_eq!(h.r.counters.room_ticks, 0, "a clock never ticks");
}

#[test]
fn two_taps_in_one_round_trip_the_second_on_a_stale_version_is_refused_and_the_first_stands() {
    let mut h = Host::new();
    let w = welcome(&h.hello(1, "", "", &new_game(2))).clone();
    welcome(&h.hello(2, "", &w.code, ""));
    let game = parse(&w.game).unwrap();
    // Alice and Bob both tap on version 1, before either hears the other.
    h.update_on(1, &start_turn(&game, 0, T0 as f64), 1);
    h.update_on(2, &start_turn(&game, 1, T0 as f64), 1);
    assert_eq!(patch(&h.got(1)).0, 2);
    let bob = h.got(2);
    assert!(matches!(bob.0.as_slice(), [wire::Msg::Patch(p), wire::Msg::Refused(r)] if p.version == 2 && r.reason.contains("Another phone")), "{:?}", bob.0);
    let c = h.r.room(&h.code).unwrap();
    assert_eq!((c.version(), c.game().unwrap().running()), (2, Some(0)), "Alice's tap stands");
    assert_eq!(h.r.totals().stale, 1);
}
