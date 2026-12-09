//! Gentleman's Clock's server binary: `gc-server [--bind 127.0.0.1:3002] [--max-conns 512] [--max-conns-per-ip 64]`.
//! TLS is the proxy's job (Caddy on realtime-1); ALLOWED_ORIGINS lists the pages that may connect (empty: any); BUILD_ID
//! is the build the phones compare with theirs. It exits 1 when the simulation thread panics or stalls, so systemd
//! restarts it (kitten-net's supervision). SIGTERM or SIGINT (a deploy, a reboot, Ctrl-C) hands every clock to the next
//! process through `$DATA_DIR/handoff.bin` and exits 0; the phones come back to their seats by their tokens, and a
//! running turn is not charged for the restart (kitten/README.md "Restarts").

use gc_server::{config, wire, Clock, Server, IDLE_MS, TICK_HZ};
use kitten_net::rooms::{fast_path, Rooms};
use kitten_net::{Config, Restarts};

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let opt = |name: &str| args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned();
    let num = |name: &str, d: usize| opt(name).and_then(|s| s.parse().ok()).unwrap_or(d);
    let bind = opt("--bind").unwrap_or_else(|| "127.0.0.1:3002".into());
    let build = std::env::var("BUILD_ID").unwrap_or_else(|_| "dev".into());
    let cfg = Config {
        tick_hz: TICK_HZ,
        name: "gentlemans-clock".into(),
        build: build.clone(),
        // 50 phones a clock, and a game night shares one Wi-Fi address.
        max_conns: num("--max-conns", 512),
        max_conns_per_ip: num("--max-conns-per-ip", 64),
        allowed_origins: kitten_net::http::parse_list(&std::env::var("ALLOWED_ORIGINS").unwrap_or_default()),
        // The handoff goes to $DATA_DIR (the unit sets it); one from another wire schema is not restored. It is honored
        // for a day, a clock's idle time (as the Node server's games.json was), not kitten's 5 minutes: a clock left
        // overnight is still there after a slow reboot.
        restarts: Some(Restarts { max_age: std::time::Duration::from_millis(IDLE_MS), ..Restarts::from_env(wire::SCHEMA_HASH) }),
        ..Config::default()
    };
    let handoff = cfg.restarts.as_ref().and_then(|r| r.dir.as_ref()).map_or("none (no DATA_DIR)".into(), |d| d.join("handoff.bin").display().to_string());
    let server = match kitten_net::Server::bind(bind.as_str(), cfg) {
        Ok(s) => s,
        Err(e) => { eprintln!("gc-server: cannot bind {bind}: {e}"); std::process::exit(2); }
    };
    eprintln!("gc-server {build} on ws://{} (/health, /metrics; handoff {handoff})", server.local_addr());
    let mut rooms = Rooms::<Clock>::new(config());
    rooms.shared = Server { build };
    let exit = server.run(rooms, Some(fast_path::<gc_server::Wire>()));
    eprintln!("gc-server: {exit:?}");
    std::process::exit(exit.code());
}
