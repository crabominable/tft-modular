use std::{env, error::Error, net::SocketAddr, process, time::Duration};

use engine_core::PluginData;
use multiplayer_server::local::{
    local_router, LocalServerConfig, LocalServerError, LocalServerState,
};
use tokio::net::TcpListener;

fn reference_plugin() -> Result<engine_core::ValidatedPlugin, Box<dyn Error>> {
    let manifest = include_str!("../../../../mods/reference-mod/manifest.json");
    // The local server's built-in reference fixture carries presentation-only
    // sprite descriptors. The Rust engine validates gameplay data only, so
    // project those descriptors out before loading its default plugin.
    let units = [
        gameplay_unit(include_str!(
            "../../../../mods/reference-mod/units/ember_scout.json"
        ))?,
        gameplay_unit(include_str!(
            "../../../../mods/reference-mod/units/mist_healer.json"
        ))?,
        gameplay_unit(include_str!(
            "../../../../mods/reference-mod/units/stone_warden.json"
        ))?,
    ];
    let unit_jsons: Vec<&str> = units.iter().map(String::as_str).collect();
    let traits = [
        include_str!("../../../../mods/reference-mod/traits/bulwark.json"),
        include_str!("../../../../mods/reference-mod/traits/emberkin.json"),
    ];
    let abilities = [
        include_str!("../../../../mods/reference-mod/abilities/guard_pulse.json"),
        include_str!("../../../../mods/reference-mod/abilities/mist_balm.json"),
        include_str!("../../../../mods/reference-mod/abilities/spark_cut.json"),
    ];
    Ok(PluginData::from_json_files(
        manifest,
        &unit_jsons,
        &traits,
        &abilities,
    )?)
}

fn gameplay_unit(json: &str) -> Result<String, Box<dyn Error>> {
    let mut value: serde_json::Value = serde_json::from_str(json)?;
    if let Some(unit) = value.as_object_mut() {
        unit.remove("sprite");
    }
    Ok(serde_json::to_string(&value)?)
}

fn parse_args() -> Result<LocalServerConfig, Box<dyn Error>> {
    let mut config = LocalServerConfig::default();
    let mut args = env::args().skip(1);
    while let Some(argument) = args.next() {
        match argument.as_str() {
            "--bind" => {
                config.bind_addr = args
                    .next()
                    .ok_or("--bind requires an address")?
                    .parse::<SocketAddr>()?;
            }
            "--max-rooms" => {
                config.max_rooms = args
                    .next()
                    .ok_or("--max-rooms requires a positive integer")?
                    .parse::<usize>()?;
            }
            "--room-idle-seconds" => {
                config.room_idle_timeout = parse_room_idle_seconds(
                    &args
                        .next()
                        .ok_or("--room-idle-seconds requires a positive integer")?,
                )?;
            }
            "--help" | "-h" => {
                println!("local-server [--bind 127.0.0.1:8787] [--max-rooms 64] [--room-idle-seconds 1800]");
                process::exit(0);
            }
            unknown => return Err(format!("unknown argument: {unknown}").into()),
        }
    }
    config.validate()?;
    Ok(config)
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error>> {
    let config = parse_args()?;
    let state = LocalServerState::new(reference_plugin()?, config.clone())?;
    let listener = TcpListener::bind(config.bind_addr).await?;
    let cleanup_state = state.clone();
    let cleanup_interval = config.room_idle_timeout.min(Duration::from_secs(60));
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(cleanup_interval);
        loop {
            interval.tick().await;
            let removed = cleanup_state.cleanup_expired_rooms();
            if removed > 0 {
                eprintln!("removed {removed} expired local multiplayer room(s)");
            }
        }
    });
    println!(
        "local multiplayer server listening on http://{}; identity: X-TFT-Test-Player only",
        listener.local_addr()?
    );
    axum::serve(listener, local_router(state)).await?;
    Ok(())
}

fn parse_room_idle_seconds(value: &str) -> Result<Duration, Box<dyn Error>> {
    let seconds = value.parse::<u64>()?;
    if seconds == 0 {
        return Err(LocalServerError::InvalidRoomIdleTimeout.into());
    }
    Ok(Duration::from_secs(seconds))
}

#[cfg(test)]
mod tests {
    use super::parse_room_idle_seconds;
    use std::time::Duration;

    #[test]
    fn room_idle_seconds_parser_accepts_positive_values_only() {
        assert_eq!(
            parse_room_idle_seconds("5").unwrap(),
            Duration::from_secs(5)
        );
        assert!(parse_room_idle_seconds("0").is_err());
        assert!(parse_room_idle_seconds("not-a-number").is_err());
    }
}
