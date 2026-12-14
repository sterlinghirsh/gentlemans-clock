//! Gentleman's Clock's capacity numbers through kitten's bots harness (kitten/crates/kitten-net/src/bots.rs), the same
//! scenario as the Node server's baseline (scripts/bots-socketio.mjs, in git history): --phones phones follow one clock
//! of --players players, and every --every-ms the phone whose player is on the clock taps Next (an Update: its turn ends,
//! the next player's starts), so every phone gets each turn's Patch. Bots decode every message as the page does: the
//! Welcome's game, then each Patch merged into it (kitten-wire's detail::merge, the page's client/src/patch.js), and
//! count its bytes as welcome, patch or control (K10).
//!
//!   node scripts/cargo.mjs build --release -p gc-server
//!   bots stepped [--phones 50] [--players 50] [--every-ms 2000] [--seconds 20] [--warm 2]
//!   bots sockets --server <gc-server binary> --port 7196 [same options]
//!
//! stepped: in-process on a held clock (kitten-net's `Rooms::held`): ms per tick and µs per message are the room's own
//! work. sockets: the real binary on its own port (projman's registry: gentlemans-clock capacity), its CPU and memory from
//! ps, bytes as each bot got them.

use kitten_net::bots::{Bot, Drive, Probes, Sockets, Stepped, Upgrade, Window};
use kitten_net::rooms::{HostClock, Rooms};
use kitten_wire::detail::merge;
use kitten_wire::json::{parse, Value};

use gc_server::{bytes, config, wire, Clock, Server, TICK_HZ};

struct Phone { player: usize, every: u32, seated: bool, code: String, game: Value, version: u32, bad: u64 }

impl Phone {
    fn new(player: usize, every: u32) -> Phone { Phone { player, every, seated: false, code: String::new(), game: Value::Null, version: 0, bad: 0 } }

    /// The player on the clock (the last one playing), as the page's model.activeIndex reads it.
    fn active(&self) -> Option<usize> {
        self.game.get("players")?.as_arr()?.iter().rposition(|p| p.get("state").and_then(Value::as_str) == Some("playing"))
    }

    /// Next: the turn on the clock ends and the next player's starts (the page stamps it; the server stamps it again).
    fn next(&self) -> Value {
        let mut g = self.game.clone();
        let n = g.get("players").and_then(Value::as_arr).map_or(0, <[Value]>::len);
        let k = self.active();
        let to = k.map_or(0, |k| (k + 1) % n);
        if let Value::Obj(o) = &mut g {
            for (key, v) in o.iter_mut() {
                match (key.as_str(), v) {
                    ("state", v) => *v = Value::Str("active".into()),
                    ("players", Value::Arr(ps)) => for (i, p) in ps.iter_mut().enumerate() {
                        let Value::Obj(f) = p else { continue };
                        for (fk, fv) in f.iter_mut() {
                            match fk.as_str() {
                                "state" if i == to => *fv = Value::Str("playing".into()),
                                "state" if Some(i) == k => *fv = Value::Str("waiting".into()),
                                "date_turn_started" if i == to => *fv = Value::Num(1.0),
                                "date_turn_started" if Some(i) == k => *fv = Value::Null,
                                "game_time_used" if Some(i) == k => *fv = Value::Num(fv.as_f64().unwrap_or(0.0) + 1.5),
                                _ => {}
                            }
                        }
                    },
                    _ => {}
                }
            }
        }
        g
    }
}

impl Bot for Phone {
    fn step(&mut self, tick: u32, out: &mut Vec<Vec<u8>>) {
        if !self.seated || tick % self.every != 0 { return; }
        let n = self.game.get("players").and_then(Value::as_arr).map_or(0, <[Value]>::len);
        // The phone whose player is on the clock taps (phone 0 starts it); the others watch.
        let mine = match self.active() { Some(k) => n > 0 && k == self.player, None => self.player == 0 };
        if !mine { return; }
        out.push(bytes(wire::Msg::Update(wire::Update { game: self.next().to_string(), base: self.version })));
    }
    fn receive(&mut self, m: &[u8], probes: &mut Probes) {
        match wire::Msg::decode(m) {
            Ok(wire::Msg::Welcome(w)) => {
                self.seated = true;
                self.code = w.code;
                self.version = w.version;
                match parse(&w.game) { Ok(g) => self.game = g, Err(_) => self.bad += 1 }
                probes.add("welcome", m.len());
            }
            Ok(wire::Msg::Patch(p)) => {
                if p.version != self.version + 1 { self.bad += 1; }
                self.version = p.version;
                match parse(&p.patch) { Ok(v) => merge(&mut self.game, &v), Err(_) => self.bad += 1 }
                probes.add("patch", m.len());
            }
            Ok(wire::Msg::Refused(_) | wire::Msg::NoGame(_) | wire::Msg::Full(_)) => { self.bad += 1; probes.add("control", m.len()); }
            Ok(_) => probes.add("control", m.len()),
            Err(_) => self.bad += 1,
        }
    }
    fn bad_frames(&self) -> u64 { self.bad }
}

fn new_game(players: usize) -> String {
    let colors = gc_server::game::COLORS;
    let ps: Vec<String> = (0..players).map(|i| format!(
        r#"{{"name":"Player {}","guid":"{:0>40}","color":"{}","state":"waiting","game_time_used":0,"turn_time_used":0,"date_turn_started":null}}"#,
        i + 1, i, colors[i % colors.len()])).collect();
    format!(r#"{{"state":"paused","time_per_turn":5,"time_per_game":900,"count_up":false,"public":true,"players":[{}],"join_code":null}}"#, ps.join(","))
}

/// Phone 0 makes the clock; the rest follow it by its code.
fn setup<D: Drive<Phone>>(d: &mut D, players: usize) {
    let hello = |room: &str, game: &str| bytes(wire::Msg::Hello(wire::Hello { schema: wire::SCHEMA_HASH, token: String::new(), room: room.into(), game: game.into() }));
    d.send(0, &hello("", &new_game(players)));
    d.settle("the clock made", 0..1, |b| b.seated);
    let code = d.with(0, |b| b.code.clone());
    for i in 1..d.len() { d.send(i, &hello(&code, "")); }
    let n = d.len();
    d.settle("every phone following", 0..n, |b| b.seated);
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let opt = |name: &str| args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned();
    let num = |name: &str, d: f64| opt(name).and_then(|s| s.parse().ok()).unwrap_or(d);
    let (phones, players) = (num("--phones", 50.0) as usize, num("--players", 50.0) as usize);
    let every = ((num("--every-ms", 2000.0) / 1000.0 * TICK_HZ as f64).round() as u32).max(1);
    let (seconds, warm) = (num("--seconds", 20.0), num("--warm", 2.0));
    let bots: Vec<Phone> = (0..phones).map(|i| Phone::new(i % players.max(1), every)).collect();
    // Turns in the window: every message a bot sent there was a tap.
    let extra = |run: &kitten_net::bots::Run| {
        let taps = (run.msgs_per_bot_s * run.players as f64 * run.seconds).round();
        format!("\"phones\":{phones},\"gamePlayers\":{players},\"everyMs\":{},\"turns\":{taps},\"turnsPerS\":{:.3}", every * 1000 / TICK_HZ, taps / run.seconds.max(1e-9))
    };
    match args.get(1).map(String::as_str) {
        Some("stepped") => {
            let mut r = Rooms::<Clock>::held(config(), HostClock::held(1_800_000_000_000), 7);
            r.shared = Server { build: "capacity".into() };
            let mut d = Stepped::new(r, bots, TICK_HZ);
            setup(&mut d, players);
            let run = d.run((warm * TICK_HZ as f64) as u32, (seconds * TICK_HZ as f64) as u32);
            println!("{}", run.json(&extra(&run)));
        }
        Some("sockets") => {
            let server = opt("--server").expect("--server <gc-server binary>");
            let port: u16 = opt("--port").and_then(|s| s.parse().ok()).expect("--port <claimed port>");
            let up = Upgrade { host: format!("127.0.0.1:{port}"), origin: "https://gmclk.com".into(), path: "/ws".into() };
            let sargs = vec!["--bind".to_string(), format!("127.0.0.1:{port}")];
            let mut d = Sockets::spawn(&server, &sargs, port, &up, bots).expect("the server");
            setup(&mut d, players);
            let run = d.run(std::time::Duration::from_secs_f64(warm), Window::Seconds(seconds), TICK_HZ);
            println!("{}", run.json(&extra(&run)));
        }
        _ => { eprintln!("bots stepped|sockets [--phones 50] [--players 50] [--every-ms 2000] [--seconds 20] [--warm 2] [--server <bin> --port <port>]"); std::process::exit(2); }
    }
}
