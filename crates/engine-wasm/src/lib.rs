// crates/engine-wasm/src/lib.rs
//! Browser glue: JSON string bridge over `engine_core::Match`.

use wasm_bindgen::prelude::*;

fn plugin_for_replay(
    plugin_json: &str,
    expected_mod_hash: &str,
) -> Result<engine_core::ValidatedPlugin, JsValue> {
    let expected = normalize_expected_hash(expected_mod_hash)?;
    let (plugin, declared) = plugin_for_new_match(plugin_json)?;
    if declared != expected {
        return Err(JsValue::from_str(&format!(
            "PluginValidation: mod_hash mismatch: expected {expected}, got {declared}"
        )));
    }
    Ok(plugin)
}

fn plugin_for_new_match(
    plugin_json: &str,
) -> Result<(engine_core::ValidatedPlugin, String), JsValue> {
    let mut value: serde_json::Value = serde_json::from_str(plugin_json)
        .map_err(|e| JsValue::from_str(&format!("PluginValidation: {e}")))?;
    let declared = bridge_mod_hash(&value)?;
    let object = value
        .as_object_mut()
        .ok_or_else(|| JsValue::from_str("PluginValidation: plugin must be an object"))?;
    object.remove("mod_hash");
    object.insert(
        "modHash".to_string(),
        serde_json::Value::String(declared.clone()),
    );
    let plugin = engine_core::PluginData::from_json(&value.to_string())
        .map_err(|e| JsValue::from_str(&format!("PluginValidation: {e}")))?;
    Ok((plugin, declared))
}

/// Read the bridge `mod_hash` identity and normalize it to lowercase hex.
/// Every creation/replay path requires this field: the engine must always
/// know which canonical pack it is running.
fn bridge_mod_hash(value: &serde_json::Value) -> Result<String, JsValue> {
    let declared = value
        .get("mod_hash")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| {
            JsValue::from_str(
                "PluginValidation: plugin_json must contain mod_hash (canonical SHA-256 pack identity)",
            )
        })?;
    if declared.len() != 64 || !declared.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(JsValue::from_str(
            "PluginValidation: mod_hash must be a 64-character SHA-256 hex string",
        ));
    }
    Ok(declared.to_ascii_lowercase())
}

/// Validate the host-provided expected hash once, so every replay path
/// compares canonical lowercase identities instead of raw strings.
fn normalize_expected_hash(expected_mod_hash: &str) -> Result<String, JsValue> {
    if expected_mod_hash.len() != 64
        || !expected_mod_hash
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit())
    {
        return Err(JsValue::from_str(
            "ReplayValidation: expected_mod_hash must be a 64-character SHA-256 hex string",
        ));
    }
    Ok(expected_mod_hash.to_ascii_lowercase())
}

#[wasm_bindgen]
pub fn wasm_engine_version() -> String {
    engine_core::engine_version().to_string()
}

/// WASM-facing match handle. Plugin and commands cross the boundary as JSON strings.
#[wasm_bindgen]
pub struct WasmMatch {
    inner: engine_core::Match,
    seed: u64,
    mod_hash: Option<String>,
    match_mode: engine_core::ReplayMatchMode,
    commands: Vec<engine_core::ReplayInput>,
}

#[wasm_bindgen]
impl WasmMatch {
    /// Create a match from a plugin bundle JSON and seed.
    ///
    /// Expected plugin shape:
    /// `{ "manifest": {...}, "units": [...], "traits": [...], "abilities": [...],
    ///    "mod_hash": "<canonical SHA-256>" }`
    ///
    /// `mod_hash` is required: the bundle is validated by the checked engine
    /// constructor (which verifies the canonical hash) before any match
    /// exists, and the identity is bound to this handle for replay export.
    #[wasm_bindgen(constructor)]
    pub fn new(plugin_json: &str, seed: u64) -> Result<WasmMatch, JsValue> {
        let (plugin, declared) = plugin_for_new_match(plugin_json)?;
        Ok(Self {
            inner: engine_core::Match::new(plugin, seed),
            seed,
            mod_hash: Some(declared),
            match_mode: engine_core::ReplayMatchMode::Local,
            commands: Vec::new(),
        })
    }

    /// Create a local eight-player match with the caller on seat 0 and seven AIs.
    pub fn new_eight_player(plugin_json: &str, seed: u64) -> Result<WasmMatch, JsValue> {
        let (plugin, declared) = plugin_for_new_match(plugin_json)?;
        Ok(Self {
            inner: engine_core::Match::new_eight_player(plugin, seed),
            seed,
            mod_hash: Some(declared),
            match_mode: engine_core::ReplayMatchMode::EightPlayerLocal,
            commands: Vec::new(),
        })
    }

    /// Apply a player command (JSON). Returns serialized `Vec<Event>`.
    pub fn apply(&mut self, player_id: u8, command_json: &str) -> Result<String, JsValue> {
        if self.commands.len() >= engine_core::MAX_REPLAY_COMMANDS {
            return Err(JsValue::from_str(
                "ReplayValidation: command log exceeds 4096 commands",
            ));
        }
        if command_json.as_bytes().len() > engine_core::MAX_REPLAY_COMMAND_BYTES {
            return Err(JsValue::from_str(
                "ReplayValidation: command exceeds 16384 bytes",
            ));
        }
        let cmd: engine_core::Command =
            serde_json::from_str(command_json).map_err(|e| JsValue::from_str(&e.to_string()))?;
        let events = self
            .inner
            .apply(player_id, cmd.clone())
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        self.commands.push(engine_core::ReplayInput {
            player_id,
            command: cmd,
        });
        serde_json::to_string(&events).map_err(|e| JsValue::from_str(&e.to_string()))
    }

    /// Full match snapshot as JSON (`MatchSnapshot`).
    pub fn snapshot_json(&self) -> Result<String, JsValue> {
        serde_json::to_string(&self.inner.snapshot()).map_err(|e| JsValue::from_str(&e.to_string()))
    }

    /// True when this handle uses the eight-seat battle royale ruleset.
    pub fn is_eight_player(&self) -> bool {
        matches!(
            self.match_mode,
            engine_core::ReplayMatchMode::EightPlayerLocal
                | engine_core::ReplayMatchMode::EightPlayerPublic
        )
    }

    /// Deterministic state hash as an unsigned decimal string, matching
    /// `MatchSnapshot.state_hash`.
    pub fn state_hash(&self) -> String {
        self.inner.state_hash().to_string()
    }

    /// Original deterministic match seed as a JavaScript BigInt.
    pub fn seed(&self) -> u64 {
        self.seed
    }

    /// Export the exact applied command log through the engine replay contract.
    pub fn export_replay_json(&self, mod_hash: &str) -> Result<String, JsValue> {
        let requested = normalize_expected_hash(mod_hash)?;
        if self.mod_hash.as_deref() != Some(requested.as_str()) {
            return Err(JsValue::from_str(
                "ReplayValidation: mod_hash is not bound to this match",
            ));
        }
        let mut replay = engine_core::Replay::new_with_metadata(
            self.seed,
            requested.as_str(),
            engine_core::engine_version(),
            engine_core::REPLAY_API_VERSION,
        )
        .with_match_mode(self.match_mode);
        for input in &self.commands {
            replay.push(input.player_id, input.command.clone());
        }
        replay = replay.with_final_state_hash(self.inner.state_hash().to_string());
        replay
            .to_json()
            .map_err(|e| JsValue::from_str(&e.to_string()))
    }

    /// Construct a match only after the engine validates and executes the
    /// envelope once. The host must pre-validate the canonical SHA-256 pack
    /// hash and include it as `plugin_json.mod_hash`; this boundary requires
    /// equality with `expected_mod_hash`.
    pub fn from_replay_json(
        plugin_json: &str,
        replay_json: &str,
        expected_mod_hash: &str,
    ) -> Result<WasmMatch, JsValue> {
        let expected = normalize_expected_hash(expected_mod_hash)?;
        let plugin = plugin_for_replay(plugin_json, expected_mod_hash)?;
        let replay = engine_core::Replay::from_json(replay_json)
            .map_err(|e| JsValue::from_str(&format!("ReplayValidation: {e}")))?;
        let commands = replay.commands.clone();
        let inner = engine_core::replay_match_with_mod_hash(plugin, &replay, &expected)
            .map_err(|e| JsValue::from_str(&format!("ReplayValidation: {e}")))?;
        let result = WasmMatch {
            inner,
            seed: replay.seed,
            mod_hash: Some(expected),
            match_mode: replay.match_mode,
            commands,
        };
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::WasmMatch;

    fn bundle_without_hash() -> serde_json::Value {
        serde_json::json!({
            "manifest": {
                "id": "reference_embers",
                "name": "Ember Frontier",
                "version": "0.1.0",
                "api_version": "1.0.0"
            },
            "units": [{
                "id": "ember_scout",
                "name": "Ember Scout",
                "cost": 1,
                "traits": ["emberkin"],
                "ability_id": "spark_cut",
                "stats": {
                    "hp": 500,
                    "atk": 45,
                    "range": 1,
                    "attack_speed_milli": 700
                }
            }],
            "traits": [{
                "id": "emberkin",
                "name": "Emberkin",
                "breakpoints": [{
                    "min_units": 2,
                    "modifiers": [{"stat": "atk", "amount": 15}]
                }]
            }],
            "abilities": [{
                "id": "spark_cut",
                "name": "Spark Cut",
                "trigger": "ON_CAST",
                "targeting": {"type": "NEAREST_ENEMY", "count": 1},
                "effects": [{"type": "DAMAGE", "amount": 120, "scaling": "ATK"}]
            }]
        })
    }

    /// Valid bridge pack: bridge `mod_hash` stamped with the canonical hash
    /// the checked engine constructor verifies.
    fn valid_pack_json() -> (String, String) {
        let bundle = serde_json::to_string(&bundle_without_hash()).unwrap();
        let hash = engine_core::canonical_bundle_hash(&bundle).expect("valid bundle hashes");
        let mut bridge = bundle_without_hash();
        bridge["mod_hash"] = serde_json::Value::String(hash.clone());
        (serde_json::to_string(&bridge).unwrap(), hash)
    }

    #[cfg(target_arch = "wasm32")]
    #[test]
    fn wasm_constructor_rejects_invalid_plugin_before_match_creation() {
        // Stamped with a well-formed (but wrong) hash so the failure exercises
        // schema validation, not the missing-identity gate covered below.
        let invalid = r#"{
            "manifest": {
                "id": "invalid_pack",
                "name": "Invalid Pack",
                "version": "0.1.0",
                "api_version": "1.0.0"
            },
            "mod_hash": "0000000000000000000000000000000000000000000000000000000000000000",
            "units": [{
                "id": "unit",
                "name": "Unit",
                "cost": 9,
                "traits": [],
                "stats": {"hp": 1, "atk": 1, "range": 1, "attack_speed_milli": 100}
            }],
            "traits": [],
            "abilities": []
        }"#;
        assert!(WasmMatch::new(invalid, 42).is_err());
    }

    /// Error-path vectors: missing/tampered identity and unbound replay
    /// hashes. These construct `JsValue` errors, which only exist on
    /// wasm32 targets — run them under a wasm runner
    /// (`wasm-pack test --node`), not natively.
    #[cfg(target_arch = "wasm32")]
    #[test]
    fn wasm_constructor_requires_mod_hash_identity() {
        let missing = serde_json::to_string(&bundle_without_hash()).unwrap();
        let error = format!(
            "{:?}",
            WasmMatch::new(&missing, 42)
                .err()
                .expect("missing hash is rejected")
        );
        assert!(error.contains("mod_hash"));

        let (mut pack, _) = valid_pack_json();
        let mut tampered: serde_json::Value = serde_json::from_str(&pack).unwrap();
        tampered["units"][0]["cost"] = serde_json::json!(2);
        pack = serde_json::to_string(&tampered).unwrap();
        let error = format!(
            "{:?}",
            WasmMatch::new(&pack, 42)
                .err()
                .expect("tampered pack is rejected")
        );
        assert!(error.contains("mismatch") || error.contains("hash"));
    }

    /// Success-path vectors only (no `JsValue` is ever constructed), so this
    /// also runs natively: `cargo test -p engine-wasm --lib success`.
    #[test]
    fn wasm_creation_and_replay_round_trip_with_valid_hash_success() {
        let (pack, hash) = valid_pack_json();
        let handle = WasmMatch::new(&pack, 7).expect("valid hashed pack creates a match");
        let replay = handle
            .export_replay_json(&hash)
            .expect("bound hash exports a replay");
        assert!(replay.contains(&hash));
        WasmMatch::from_replay_json(&pack, &replay, &hash)
            .expect("replay re-executes against the bound pack");

        // Identities are canonical lowercase hex: an uppercase-presented hash
        // binds to the same pack without ever constructing a `JsValue`.
        let mut upper: serde_json::Value = serde_json::from_str(&pack).unwrap();
        upper["mod_hash"] = serde_json::Value::String(hash.to_ascii_uppercase());
        let upper_pack = serde_json::to_string(&upper).unwrap();
        let upper_handle =
            WasmMatch::new(&upper_pack, 7).expect("uppercase hash normalizes and binds");
        let upper_replay = upper_handle
            .export_replay_json(&hash.to_ascii_uppercase())
            .expect("binding comparison is case-insensitive");
        WasmMatch::from_replay_json(&upper_pack, &upper_replay, &hash.to_ascii_uppercase())
            .expect("replay re-executes with normalized identity");
    }

    /// Error-path vectors for replay binding (wasm runner only, see above).
    #[cfg(target_arch = "wasm32")]
    #[test]
    fn wasm_replay_rejects_unbound_hash() {
        let (pack, hash) = valid_pack_json();
        let handle = WasmMatch::new(&pack, 7).expect("valid hashed pack creates a match");
        let replay = handle
            .export_replay_json(&hash)
            .expect("bound hash exports a replay");

        let wrong = "1".repeat(64);
        assert!(handle.export_replay_json(&wrong).is_err());
        assert!(WasmMatch::from_replay_json(&pack, &replay, &wrong).is_err());
        assert!(WasmMatch::from_replay_json(&pack, &replay, "").is_err());
    }

    #[test]
    fn wasm_entrypoint_is_wired_to_checked_plugin_constructor() {
        let source = include_str!("lib.rs");
        assert!(source.contains("plugin_for_replay(plugin_json, expected_mod_hash)"));
        assert!(source.contains("PluginData::from_json(&value.to_string())"));
        assert!(source.contains("self.commands.len() >= engine_core::MAX_REPLAY_COMMANDS"));
        assert!(source
            .contains("command_json.as_bytes().len() > engine_core::MAX_REPLAY_COMMAND_BYTES"));
    }
}
