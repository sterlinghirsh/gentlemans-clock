//! A clock's game as the server keeps it: the page's shape (client/src/model.js), whitelisted from what a phone sends
//! (the 2013 server's validate.js rules: a field out of range takes its default, a player without a name or a guid makes
//! the game invalid), the turn rules the server applies to an update (it stamps a turn's start with its own clock and
//! resets a turn at its end), and the JSON the phones get. Times are seconds; dates are the server's Unix ms.

use std::fmt::Write as _;

use kitten_wire::json::{parse as parse_json, write_num, write_str, Value};

/// Players on one clock (Sterling, 2026-12-08: every timeline game's room holds 50).
pub const MAX_PLAYERS: usize = 50;
pub const MAX_NAME: usize = 12;
pub const COLORS: [&str; 9] = ["red", "green", "blue", "black", "white", "yellow", "pink", "tan", "gray"];
const PLAYER_STATES: [&str; 5] = ["waiting", "playing", "won", "lost", "drew"];
const GAME_STATES: [&str; 4] = ["paused", "active", "finished", "canceled"];

#[derive(Clone, Debug, PartialEq)]
pub struct Player {
    pub name: String,
    pub guid: String,
    pub game_time_used: f64,
    pub turn_time_used: f64,
    /// When the running turn started (server ms), or None.
    pub date_turn_started: Option<f64>,
    pub state: &'static str,
    pub color: &'static str,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Game {
    pub time_per_game: f64,
    pub time_per_turn: f64,
    pub state: &'static str,
    pub count_up: bool,
    pub public: bool,
    pub players: Vec<Player>,
    /// The room's code, lower case ('' until the server sets it).
    pub join_code: String,
    pub date_created: f64,
    pub date_updated: f64,
}

fn num(v: Option<&Value>, min: f64, max: f64, default: f64) -> f64 {
    match v.and_then(Value::as_f64) { Some(n) if n.is_finite() && n >= min && n <= max => n, _ => default }
}
fn pick(v: Option<&Value>, from: &[&'static str], default: &'static str) -> &'static str {
    v.and_then(Value::as_str).and_then(|s| from.iter().find(|x| **x == s).copied()).unwrap_or(default)
}
/// A date as Unix ms (a number a Date accepts), else None.
fn date(v: Option<&Value>) -> Option<f64> { v.and_then(Value::as_f64).filter(|n| n.is_finite() && n.abs() <= 8.64e15) }

fn player(v: &Value) -> Option<Player> {
    let Value::Obj(_) = v else { return None };
    let (name, guid) = (v.get("name")?.as_str()?, v.get("guid")?.as_str()?);
    // Trimmed after the cut as well, so a stored name reads back the same.
    let name: String = name.trim().chars().take(MAX_NAME).collect::<String>().trim_end().to_string();
    let guid = guid.trim();
    if name.is_empty() || guid.is_empty() || guid.len() > 64 || !guid.bytes().all(|b| b.is_ascii_alphanumeric()) { return None; }
    Some(Player {
        name, guid: guid.to_string(),
        game_time_used: num(v.get("game_time_used"), 0.0, 1e9, 0.0),
        turn_time_used: num(v.get("turn_time_used"), 0.0, 1e9, 0.0),
        date_turn_started: date(v.get("date_turn_started")),
        state: pick(v.get("state"), &PLAYER_STATES, "waiting"),
        color: pick(v.get("color"), &COLORS, "red"),
    })
}

/// The fields a phone may set, from its JSON (the code and dates are the server's: '' and 0 here). Err is the reason the
/// page shows.
pub fn parse(text: &str) -> Result<Game, &'static str> {
    let v = parse_json(text).map_err(|_| "Invalid game.")?;
    let Value::Obj(_) = v else { return Err("Invalid game.") };
    let mut players = vec![];
    if let Some(p) = v.get("players") {
        let list = p.as_arr().filter(|l| l.len() <= MAX_PLAYERS).ok_or("Invalid players.")?;
        for p in list { players.push(player(p).ok_or("Invalid player.")?); }
    }
    Ok(Game {
        time_per_game: num(v.get("time_per_game"), 0.0, 1e7, 300.0),
        time_per_turn: num(v.get("time_per_turn"), -1.0, 1e7, 2.0),
        state: pick(v.get("state"), &GAME_STATES, "paused"),
        count_up: v.get("count_up").and_then(Value::as_bool) == Some(true),
        public: v.get("public").and_then(Value::as_bool) == Some(true),
        players, join_code: String::new(), date_created: 0.0, date_updated: 0.0,
    })
}

/// A game the server wrote (a restart's save): the phone's fields plus the code and dates.
pub fn parse_stored(text: &str) -> Result<Game, String> {
    let mut g = parse(text).map_err(str::to_string)?;
    let v = parse_json(text)?;
    g.join_code = v.get("join_code").and_then(Value::as_str).ok_or("no join_code")?.to_string();
    g.date_created = date(v.get("date_created")).ok_or("no date_created")?;
    g.date_updated = date(v.get("date_updated")).ok_or("no date_updated")?;
    Ok(g)
}

/// How far a running turn's new start from a phone may sit before the server's clock (ms): the phone stamps with its
/// skew estimate when it edits a running player's time, and the update takes a round trip to arrive.
pub const STAMP_SLACK_MS: f64 = 5_000.0;

/// The 2013 server's turn rules on an update (`new`, checked) against the clock as it was (`stored`), at `now` (ms):
/// matched by guid (the 2013 server matched by position, so moving or removing a player restarted a running turn), a
/// new player starts waiting at zero; a turn that starts or resumes is stamped with the server's clock; a turn that ends
/// is reset; a running turn's start that a phone changed is kept within `STAMP_SLACK_MS` before the server's clock (an
/// old or future stamp would hand the player time or take it); no players pauses the clock.
pub fn turn_rules(stored: &Game, new: &mut Game, now: f64) {
    let paused = new.state == "paused";
    for p in new.players.iter_mut() {
        let Some(db) = stored.players.iter().find(|s| s.guid == p.guid) else {
            p.state = "waiting";
            p.date_turn_started = None;
            p.game_time_used = 0.0;
            p.turn_time_used = 0.0;
            continue;
        };
        if p.game_time_used == 0.0 && p.turn_time_used == 0.0 && p.date_turn_started.is_none() && p.state == "waiting" && paused {
            // A reset player: nothing to do.
        } else if p.date_turn_started.is_some() && p.state == "playing" && db.date_turn_started.is_none() {
            p.date_turn_started = Some(now);
        } else if db.date_turn_started.is_some() && db.state == "playing" && p.state == "waiting" {
            p.turn_time_used = 0.0;
            p.date_turn_started = None;
        } else if let (Some(d), "playing", "playing") = (p.date_turn_started, p.state, db.state) {
            if db.date_turn_started.is_some() && p.date_turn_started != db.date_turn_started {
                p.date_turn_started = Some(d.clamp(now - STAMP_SLACK_MS, now));
            }
        }
    }
    if new.players.is_empty() { new.state = "paused"; }
}

impl Game {
    /// The player whose turn is running (the last one playing, as the page's model.activeIndex reads it), if it runs.
    pub fn running(&self) -> Option<usize> {
        if self.state != "active" { return None; }
        let k = self.players.iter().rposition(|p| p.state == "playing")?;
        self.players[k].date_turn_started.is_some().then_some(k)
    }

    /// The JSON the phones keep (client/src/model.js's shape).
    pub fn to_json(&self) -> String {
        let mut o = String::with_capacity(160 + 150 * self.players.len());
        o.push_str("{\"time_per_game\":");
        write_num(&mut o, self.time_per_game);
        o.push_str(",\"time_per_turn\":");
        write_num(&mut o, self.time_per_turn);
        let _ = write!(o, ",\"state\":\"{}\",\"count_up\":{},\"public\":{},\"players\":[", self.state, self.count_up, self.public);
        for (i, p) in self.players.iter().enumerate() {
            if i > 0 { o.push(','); }
            o.push_str("{\"name\":");
            write_str(&mut o, &p.name);
            o.push_str(",\"guid\":");
            write_str(&mut o, &p.guid);
            o.push_str(",\"game_time_used\":");
            write_num(&mut o, p.game_time_used);
            o.push_str(",\"turn_time_used\":");
            write_num(&mut o, p.turn_time_used);
            o.push_str(",\"date_turn_started\":");
            match p.date_turn_started { Some(d) => write_num(&mut o, d), None => o.push_str("null") }
            let _ = write!(o, ",\"state\":\"{}\",\"color\":\"{}\"}}", p.state, p.color);
        }
        o.push_str("],\"join_code\":");
        write_str(&mut o, &self.join_code);
        o.push_str(",\"date_created\":");
        write_num(&mut o, self.date_created);
        o.push_str(",\"date_updated\":");
        write_num(&mut o, self.date_updated);
        o.push('}');
        o
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fields_out_of_range_take_their_defaults_and_the_json_reads_back_the_same() {
        let g = parse(r#"{"time_per_game":-5,"time_per_turn":1e8,"state":"nope","count_up":1,"public":true,
            "players":[{"name":"  A very long name indeed ","guid":" abc ","color":"mauve","state":"won","game_time_used":"x",
            "turn_time_used":2.5,"date_turn_started":1796783839483.5}],"join_code":"hack","date_created":5}"#).unwrap();
        assert_eq!((g.time_per_game, g.time_per_turn, g.state, g.count_up, g.public), (300.0, 2.0, "paused", false, true));
        let p = &g.players[0];
        assert_eq!((p.name.as_str(), p.guid.as_str(), p.color, p.state), ("A very long", "abc", "red", "won"));
        assert_eq!((p.game_time_used, p.turn_time_used, p.date_turn_started), (0.0, 2.5, Some(1796783839483.5)));
        assert_eq!((g.join_code.as_str(), g.date_created), ("", 0.0), "the code and dates are the server's");
        let stored = Game { join_code: "abcde".into(), date_created: 1.0, date_updated: 2.0, ..g };
        assert_eq!(parse_stored(&stored.to_json()).unwrap(), stored);
    }

    #[test]
    fn what_makes_a_game_invalid() {
        assert_eq!(parse("[]"), Err("Invalid game."));
        assert_eq!(parse(r#"{"players":"x"}"#), Err("Invalid players."));
        assert_eq!(parse(r#"{"players":[{"name":"a","guid":"b-c"}]}"#), Err("Invalid player."));
        assert_eq!(parse(r#"{"players":[{"name":"a"}]}"#), Err("Invalid player."));
        assert!(parse(r#"{}"#).unwrap().players.is_empty());
    }

    fn two(state: &str, p0: &str, p1: &str) -> Game {
        parse(&format!(r#"{{"state":"{state}","players":[{{"name":"a","guid":"a",{p0}}},{{"name":"b","guid":"b",{p1}}}]}}"#)).unwrap()
    }

    #[test]
    fn a_running_turn_keeps_its_start_when_the_players_are_reordered_or_one_is_removed() {
        // Bob's turn runs from 1000; Alice is waiting with 30 s of game time used.
        let stored = two("active", r#""state":"waiting","game_time_used":30"#, r#""state":"playing","date_turn_started":1000"#);
        // Bob moved above Alice: still Bob's turn from 1000, and Alice keeps her time.
        let mut moved = Game { players: vec![stored.players[1].clone(), stored.players[0].clone()], ..stored.clone() };
        turn_rules(&stored, &mut moved, 5000.0);
        assert_eq!(moved.players[0].date_turn_started, Some(1000.0), "Bob's turn isn't restarted by a move");
        assert_eq!(moved.players[1].game_time_used, 30.0);
        // Alice removed: Bob, now first, keeps his start too.
        let mut removed = Game { players: vec![stored.players[1].clone()], ..stored.clone() };
        turn_rules(&stored, &mut removed, 5000.0);
        assert_eq!(removed.players[0].date_turn_started, Some(1000.0));
    }

    #[test]
    fn a_turn_resumed_from_a_pause_is_stamped_with_the_servers_clock() {
        // Paused mid-turn: Bob is still playing, with no start. The phone resumes it with its own stamp (made before a
        // restart's outage, say); the server's clock decides when it starts again.
        let stored = two("paused", r#""state":"waiting""#, r#""state":"playing","turn_time_used":1.5"#);
        let mut resumed = two("active", r#""state":"waiting""#, r#""state":"playing","turn_time_used":1.5,"date_turn_started":1000"#);
        turn_rules(&stored, &mut resumed, 9000.0);
        assert_eq!((resumed.players[1].date_turn_started, resumed.players[1].turn_time_used), (Some(9000.0), 1.5));
    }

    #[test]
    fn a_running_turns_start_from_a_phone_is_kept_near_the_servers_clock() {
        // Bob's turn runs from 1000. A phone that edits his time stamps the turn again with its own clock.
        let stored = two("active", r#""state":"waiting""#, r#""state":"playing","date_turn_started":1000"#);
        let at = |d: f64| {
            let mut g = two("active", r#""state":"waiting""#, &format!(r#""state":"playing","date_turn_started":{d}"#));
            turn_rules(&stored, &mut g, 60_000.0);
            g.players[1].date_turn_started
        };
        assert_eq!(at(1000.0), Some(1000.0), "an unchanged start is the server's own");
        assert_eq!(at(58_500.0), Some(58_500.0), "a fresh stamp within the slack stands");
        assert_eq!(at(2.0), Some(60_000.0 - STAMP_SLACK_MS), "a stamp from long ago can't hand the player back time");
        assert_eq!(at(9e14), Some(60_000.0), "nor can one from the future");
    }

    #[test]
    fn the_running_turn_is_the_last_player_playing_with_a_start() {
        let mut g = parse(r#"{"state":"active","players":[{"name":"a","guid":"a","state":"playing","date_turn_started":5},
            {"name":"b","guid":"b","state":"playing"}]}"#).unwrap();
        assert_eq!(g.running(), None, "the last playing player has no start");
        g.players[1].date_turn_started = Some(9.0);
        assert_eq!(g.running(), Some(1));
        g.state = "paused";
        assert_eq!(g.running(), None);
    }
}
