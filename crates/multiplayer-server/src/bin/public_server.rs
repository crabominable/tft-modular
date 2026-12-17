use std::{error::Error, time::Duration};

use engine_core::PluginData;
use multiplayer_server::public_server::{
    public_router, staging_router, PublicServerConfig, PublicServerConfigError, PublicServerState,
};
use tokio::net::TcpListener;

const STAGING_BIND_ADDR: &str = "127.0.0.1:8788";

fn reference_plugin() -> Result<engine_core::ValidatedPlugin, Box<dyn Error>> {
    let manifest = include_str!("../../../../mods/reference-mod/manifest.json");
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

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error>> {
    let plugin = reference_plugin()?;
    let (router, bind_addr, staged) = match PublicServerConfig::from_env() {
        Ok(config) => match PublicServerState::connect(config, plugin).await {
            Ok(state) => {
                let bind_addr = state.bind_addr();
                eprintln!("abu_public_result_key_id={}", state.result_key_id());
                eprintln!(
                    "abu_public_result_public_key={}",
                    state.result_public_key_hex()
                );
                let timer_state = state.clone();
                tokio::spawn(async move {
                    let mut interval = tokio::time::interval(Duration::from_secs(1));
                    loop {
                        interval.tick().await;
                        match timer_state.expire_due_matches().await {
                            Ok(count) if count > 0 => {
                                eprintln!("abu_public_deadline_commands_applied={count}");
                            }
                            Ok(_) => {}
                            Err(error) => {
                                eprintln!("abu_public_deadline_worker_error={error}");
                            }
                        }
                    }
                });
                let cleanup_state = state.clone();
                tokio::spawn(async move {
                    let mut interval = tokio::time::interval(Duration::from_secs(15 * 60));
                    loop {
                        interval.tick().await;
                        match cleanup_state.cleanup_public_ephemera().await {
                            Ok(count) if count > 0 => {
                                eprintln!("abu_public_ephemera_rows_removed={count}");
                            }
                            Ok(_) => {}
                            Err(error) => {
                                eprintln!("abu_public_cleanup_error={error}");
                            }
                        }
                    }
                });
                (public_router(state), bind_addr, false)
            }
            Err(error) => {
                eprintln!("abu_public_startup_staged={error}");
                (
                    staging_router(vec!["OIDC or PostgreSQL startup validation"]),
                    STAGING_BIND_ADDR.parse()?,
                    true,
                )
            }
        },
        Err(PublicServerConfigError::Missing(settings)) => {
            eprintln!(
                "abu_public_startup_staged=missing settings: {}",
                settings.join(", ")
            );
            (staging_router(settings), STAGING_BIND_ADDR.parse()?, true)
        }
        Err(PublicServerConfigError::Invalid(setting)) => {
            eprintln!("abu_public_startup_staged=invalid setting: {setting}");
            (
                staging_router(vec![setting]),
                STAGING_BIND_ADDR.parse()?,
                true,
            )
        }
    };
    let listener = TcpListener::bind(bind_addr).await?;
    if staged {
        println!(
            "ABU public server staging on http://{}; public matchmaking and websocket routes are disabled",
            listener.local_addr()?
        );
    } else {
        println!(
            "ABU public server ready behind the trusted TLS proxy at {}",
            listener.local_addr()?
        );
    }
    axum::serve(listener, router).await?;
    Ok(())
}
