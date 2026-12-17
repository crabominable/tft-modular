//! Plugin pack data types (serde), matching plugin-schema JSON shapes.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::ops::Deref;
use thiserror::Error;

use crate::ids::DefId;

#[derive(Debug, Error)]
pub enum PluginError {
    #[error("json parse error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("plugin validation failed: {0}")]
    Validation(String),
    #[error("plugin canonical hash mismatch: declared '{declared}', computed '{computed}'")]
    HashMismatch { declared: String, computed: String },
    #[error("plugin is missing modHash (bundle must carry its canonical SHA-256 identity)")]
    MissingModHash,
}

const PLUGIN_API_VERSION: &str = "1.0.0";
const MAX_UNITS: usize = 256;
const MAX_TRAITS: usize = 64;
const MAX_ABILITIES: usize = 128;

fn validation_error(path: &str, message: impl Into<String>) -> PluginError {
    PluginError::Validation(format!("{path}: {}", message.into()))
}

fn object<'a>(value: &'a Value, path: &str) -> Result<&'a Map<String, Value>, PluginError> {
    value
        .as_object()
        .ok_or_else(|| validation_error(path, "expected an object"))
}

fn array<'a>(value: &'a Value, path: &str) -> Result<&'a Vec<Value>, PluginError> {
    value
        .as_array()
        .ok_or_else(|| validation_error(path, "expected an array"))
}

fn check_keys(
    value: &Map<String, Value>,
    path: &str,
    allowed: &[&str],
    required: &[&str],
) -> Result<(), PluginError> {
    for key in value.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(validation_error(path, format!("unknown field '{key}'")));
        }
    }
    for key in required {
        if !value.contains_key(*key) {
            return Err(validation_error(
                path,
                format!("missing required field '{key}'"),
            ));
        }
    }
    Ok(())
}

fn string<'a>(
    value: &'a Map<String, Value>,
    key: &str,
    path: &str,
) -> Result<&'a str, PluginError> {
    value
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| validation_error(&format!("{path}.{key}"), "expected a string"))
}

fn optional_string<'a>(
    value: &'a Map<String, Value>,
    key: &str,
    path: &str,
) -> Result<Option<&'a str>, PluginError> {
    match value.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value)),
        Some(_) => Err(validation_error(
            &format!("{path}.{key}"),
            "expected a string or null",
        )),
    }
}

fn integer(value: &Map<String, Value>, key: &str, path: &str) -> Result<i64, PluginError> {
    value
        .get(key)
        .and_then(Value::as_i64)
        .ok_or_else(|| validation_error(&format!("{path}.{key}"), "expected an integer"))
}

fn check_string_range(value: &str, path: &str, min: usize, max: usize) -> Result<(), PluginError> {
    let length = value.encode_utf16().count();
    if length < min || length > max {
        return Err(validation_error(
            path,
            format!("length {length} is outside {min}..={max}"),
        ));
    }
    Ok(())
}

fn check_id(value: &str, path: &str, max: Option<usize>) -> Result<(), PluginError> {
    if value.is_empty()
        || !value.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_' || byte == b'-'
        })
    {
        return Err(validation_error(
            path,
            "must contain only lowercase letters, digits, '_' or '-'",
        ));
    }
    if let Some(max) = max {
        check_string_range(value, path, 1, max)?;
    }
    Ok(())
}

fn enum_value(
    value: &Map<String, Value>,
    key: &str,
    path: &str,
    allowed: &[&str],
) -> Result<(), PluginError> {
    let actual = string(value, key, path)?;
    if !allowed.contains(&actual) {
        return Err(validation_error(
            &format!("{path}.{key}"),
            format!("unsupported value '{actual}'"),
        ));
    }
    Ok(())
}

fn range(value: i64, path: &str, min: i64, max: i64) -> Result<(), PluginError> {
    if value < min || value > max {
        return Err(validation_error(
            path,
            format!("value {value} is outside {min}..={max}"),
        ));
    }
    Ok(())
}

fn validate_manifest(value: &Value) -> Result<(), PluginError> {
    let manifest = object(value, "manifest")?;
    check_keys(
        manifest,
        "manifest",
        &["id", "name", "version", "api_version", "description"],
        &["id", "name", "version", "api_version"],
    )?;
    let id = string(manifest, "id", "manifest")?;
    check_id(id, "manifest.id", Some(64))?;
    check_string_range(
        string(manifest, "name", "manifest")?,
        "manifest.name",
        1,
        80,
    )?;
    let version = string(manifest, "version", "manifest")?;
    let semver: Vec<&str> = version.split('.').collect();
    if semver.len() != 3
        || semver
            .iter()
            .any(|part| part.is_empty() || !part.bytes().all(|byte| byte.is_ascii_digit()))
    {
        return Err(validation_error(
            "manifest.version",
            "must be a numeric x.y.z version",
        ));
    }
    let api_version = string(manifest, "api_version", "manifest")?;
    if api_version != PLUGIN_API_VERSION {
        return Err(validation_error(
            "manifest.api_version",
            format!("incompatible API '{api_version}', supported '{PLUGIN_API_VERSION}'"),
        ));
    }
    if let Some(description) = optional_string(manifest, "description", "manifest")? {
        check_string_range(description, "manifest.description", 0, 500)?;
    }
    Ok(())
}

fn validate_unit(value: &Value, index: usize) -> Result<String, PluginError> {
    let path = format!("units[{index}]");
    let unit = object(value, &path)?;
    check_keys(
        unit,
        &path,
        &[
            "id",
            "name",
            "cost",
            "traits",
            "ability_id",
            "art_url",
            "art",
            "stats",
        ],
        &["id", "name", "cost", "traits", "stats"],
    )?;
    let id = string(unit, "id", &path)?;
    check_id(id, &format!("{path}.id"), Some(64))?;
    check_string_range(string(unit, "name", &path)?, &format!("{path}.name"), 1, 80)?;
    range(integer(unit, "cost", &path)?, &format!("{path}.cost"), 1, 5)?;
    let traits = array(unit.get("traits").unwrap(), &format!("{path}.traits"))?;
    if traits.len() > 4 {
        return Err(validation_error(
            &format!("{path}.traits"),
            "maximum is 4 items",
        ));
    }
    let mut seen = std::collections::HashSet::new();
    for (trait_index, trait_value) in traits.iter().enumerate() {
        let trait_id = trait_value.as_str().ok_or_else(|| {
            validation_error(
                &format!("{path}.traits[{trait_index}]"),
                "expected a string",
            )
        })?;
        if !seen.insert(trait_id) {
            return Err(validation_error(
                &format!("{path}.traits"),
                "items must be unique",
            ));
        }
    }
    optional_string(unit, "ability_id", &path)?;
    if let Some(art_url) = optional_string(unit, "art_url", &path)? {
        check_string_range(art_url, &format!("{path}.art_url"), 1, 2048)?;
    }
    validate_unit_art(unit, &path)?;
    validate_unit_stats(unit.get("stats").unwrap(), &format!("{path}.stats"))?;
    Ok(id.to_string())
}

/// Validate the pinned unit art record shape (`art`) and its binding to
/// `art_url`, mirroring `validateUnitArtReferences` in the loader. The engine
/// never reads asset bytes; this only rejects malformed pins and unpinned
/// remote/local references so loader and engine accept the same declarations.
/// Like the loader, this never affects the semantic identity: `art`/`art_url`
/// are projected out before hashing.
fn validate_unit_art(unit: &Map<String, Value>, path: &str) -> Result<(), PluginError> {
    let art_path = format!("{path}.art");
    let pin = match unit.get("art") {
        None | Some(Value::Null) => {
            if let Some(art_url) = unit.get("art_url").and_then(Value::as_str) {
                let lower = art_url.to_ascii_lowercase();
                if lower.starts_with("http://") || lower.starts_with("https://") {
                    return Err(validation_error(
                        path,
                        format!(
                            "UnpinnedRemoteArt: unit art_url {art_url} has no pinned art record"
                        ),
                    ));
                }
                if art_url.starts_with("assets/") {
                    return Err(validation_error(
                        path,
                        format!("UnpinnedArt: unit art_url {art_url} has no pinned art record"),
                    ));
                }
            }
            return Ok(());
        }
        Some(Value::Object(pin)) => pin,
        Some(_) => {
            return Err(validation_error(&art_path, "art must be an object"));
        }
    };
    let file = pin
        .get("file")
        .and_then(Value::as_str)
        .ok_or_else(|| validation_error(&art_path, "art.file must be an assets/ path"))?;
    if !valid_art_file(file) {
        return Err(validation_error(
            &art_path,
            "art.file must be an assets/ path",
        ));
    }
    let sha256 = pin
        .get("sha256")
        .and_then(Value::as_str)
        .ok_or_else(|| validation_error(&art_path, "art.sha256 must be 64-char hex"))?;
    if sha256.len() != 64 || !sha256.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(validation_error(
            &art_path,
            "art.sha256 must be 64-char hex",
        ));
    }
    let bytes = pin
        .get("bytes")
        .and_then(Value::as_i64)
        .ok_or_else(|| validation_error(&art_path, "art.bytes must be a positive integer"))?;
    if bytes < 1 {
        return Err(validation_error(
            &art_path,
            "art.bytes must be a positive integer",
        ));
    }
    let mime = pin
        .get("mime")
        .and_then(Value::as_str)
        .ok_or_else(|| validation_error(&art_path, "art.mime must be an image MIME"))?;
    if mime != "image/png" && mime != "image/webp" && mime != "image/svg+xml" {
        return Err(validation_error(
            &art_path,
            "art.mime must be image/png, image/webp or image/svg+xml",
        ));
    }
    let width = pin
        .get("width")
        .and_then(Value::as_i64)
        .ok_or_else(|| validation_error(&art_path, "art dimensions must be integers"))?;
    let height = pin
        .get("height")
        .and_then(Value::as_i64)
        .ok_or_else(|| validation_error(&art_path, "art dimensions must be integers"))?;
    if width != height {
        return Err(validation_error(
            &art_path,
            format!("pinned art must be 1:1, got {width}x{height}"),
        ));
    }
    if width < 256 || width > 1024 {
        return Err(validation_error(
            &art_path,
            format!("pinned art is {width}x{height}; expected 256-1024px square"),
        ));
    }
    if let Some(art_url) = unit.get("art_url").and_then(Value::as_str) {
        if art_url.starts_with("assets/") && art_url != file {
            return Err(validation_error(
                &art_path,
                format!("art_url {art_url} does not match pinned art.file {file}"),
            ));
        }
    }
    Ok(())
}

/// `art.file` allowlist without regex: `assets/` prefix, one of the image
/// extensions, and `[a-z0-9_-/]` interior characters.
fn valid_art_file(file: &str) -> bool {
    let rest = match file.strip_prefix("assets/") {
        Some(rest) => rest,
        None => return false,
    };
    let stem = if let Some(stem) = rest.strip_suffix(".png") {
        stem
    } else if let Some(stem) = rest.strip_suffix(".webp") {
        stem
    } else if let Some(stem) = rest.strip_suffix(".svg") {
        stem
    } else {
        return false;
    };
    !stem.is_empty()
        && stem.bytes().all(|byte| {
            byte.is_ascii_lowercase()
                || byte.is_ascii_digit()
                || byte == b'_'
                || byte == b'-'
                || byte == b'/'
        })
}

fn validate_unit_stats(value: &Value, path: &str) -> Result<(), PluginError> {
    let stats = object(value, path)?;
    check_keys(
        stats,
        path,
        &["hp", "atk", "armor", "mr", "range", "attack_speed_milli"],
        &["hp", "atk", "range", "attack_speed_milli"],
    )?;
    range(
        integer(stats, "hp", path)?,
        &format!("{path}.hp"),
        1,
        100_000,
    )?;
    range(
        integer(stats, "atk", path)?,
        &format!("{path}.atk"),
        0,
        100_000,
    )?;
    if stats.contains_key("armor") {
        range(
            integer(stats, "armor", path)?,
            &format!("{path}.armor"),
            0,
            1_000,
        )?;
    }
    if stats.contains_key("mr") {
        range(integer(stats, "mr", path)?, &format!("{path}.mr"), 0, 1_000)?;
    }
    range(
        integer(stats, "range", path)?,
        &format!("{path}.range"),
        1,
        6,
    )?;
    range(
        integer(stats, "attack_speed_milli", path)?,
        &format!("{path}.attack_speed_milli"),
        100,
        5_000,
    )?;
    Ok(())
}

fn validate_trait(value: &Value, index: usize) -> Result<String, PluginError> {
    let path = format!("traits[{index}]");
    let trait_value = object(value, &path)?;
    check_keys(
        trait_value,
        &path,
        &["id", "name", "breakpoints"],
        &["id", "name", "breakpoints"],
    )?;
    let id = string(trait_value, "id", &path)?;
    check_id(id, &format!("{path}.id"), None)?;
    check_string_range(
        string(trait_value, "name", &path)?,
        &format!("{path}.name"),
        1,
        80,
    )?;
    let breakpoints = array(
        trait_value.get("breakpoints").unwrap(),
        &format!("{path}.breakpoints"),
    )?;
    if breakpoints.is_empty() || breakpoints.len() > 6 {
        return Err(validation_error(
            &format!("{path}.breakpoints"),
            "must contain 1..=6 items",
        ));
    }
    let mut previous = 0;
    for (breakpoint_index, breakpoint) in breakpoints.iter().enumerate() {
        let breakpoint_path = format!("{path}.breakpoints[{breakpoint_index}]");
        let breakpoint = object(breakpoint, &breakpoint_path)?;
        check_keys(
            breakpoint,
            &breakpoint_path,
            &["min_units", "modifiers"],
            &["min_units", "modifiers"],
        )?;
        let min_units = integer(breakpoint, "min_units", &breakpoint_path)?;
        range(min_units, &format!("{breakpoint_path}.min_units"), 1, 9)?;
        if min_units <= previous {
            return Err(validation_error(
                &format!("{path}.breakpoints"),
                "min_units must be strictly increasing",
            ));
        }
        previous = min_units;
        let modifiers = array(
            breakpoint.get("modifiers").unwrap(),
            &format!("{breakpoint_path}.modifiers"),
        )?;
        if modifiers.len() > 8 {
            return Err(validation_error(
                &format!("{breakpoint_path}.modifiers"),
                "maximum is 8 items",
            ));
        }
        for (modifier_index, modifier) in modifiers.iter().enumerate() {
            let modifier_path = format!("{breakpoint_path}.modifiers[{modifier_index}]");
            let modifier = object(modifier, &modifier_path)?;
            check_keys(
                modifier,
                &modifier_path,
                &["stat", "amount"],
                &["stat", "amount"],
            )?;
            enum_value(
                modifier,
                "stat",
                &modifier_path,
                &["hp", "atk", "armor", "mr"],
            )?;
            range(
                integer(modifier, "amount", &modifier_path)?,
                &format!("{modifier_path}.amount"),
                -10_000,
                10_000,
            )?;
        }
    }
    Ok(id.to_string())
}

fn validate_ability(value: &Value, index: usize) -> Result<String, PluginError> {
    let path = format!("abilities[{index}]");
    let ability = object(value, &path)?;
    check_keys(
        ability,
        &path,
        &["id", "name", "mana_cost", "trigger", "targeting", "effects"],
        &["id", "name", "trigger", "targeting", "effects"],
    )?;
    let id = string(ability, "id", &path)?;
    check_id(id, &format!("{path}.id"), None)?;
    check_string_range(
        string(ability, "name", &path)?,
        &format!("{path}.name"),
        1,
        80,
    )?;
    if ability.contains_key("mana_cost") {
        range(
            integer(ability, "mana_cost", &path)?,
            &format!("{path}.mana_cost"),
            0,
            200,
        )?;
    }
    enum_value(ability, "trigger", &path, &["ON_CAST"])?;
    validate_targeting(
        ability.get("targeting").unwrap(),
        &format!("{path}.targeting"),
    )?;
    let effects = array(ability.get("effects").unwrap(), &format!("{path}.effects"))?;
    if effects.is_empty() || effects.len() > 8 {
        return Err(validation_error(
            &format!("{path}.effects"),
            "must contain 1..=8 items",
        ));
    }
    for (effect_index, effect) in effects.iter().enumerate() {
        validate_effect(effect, &format!("{path}.effects[{effect_index}]"))?;
    }
    Ok(id.to_string())
}

fn validate_targeting(value: &Value, path: &str) -> Result<(), PluginError> {
    let targeting = object(value, path)?;
    check_keys(targeting, path, &["type", "count"], &["type"])?;
    enum_value(
        targeting,
        "type",
        path,
        &["SELF", "NEAREST_ENEMY", "RANDOM_ENEMY", "ALL_ENEMIES"],
    )?;
    if targeting.contains_key("count") {
        range(
            integer(targeting, "count", path)?,
            &format!("{path}.count"),
            1,
            12,
        )?;
    }
    Ok(())
}

fn validate_effect(value: &Value, path: &str) -> Result<(), PluginError> {
    let effect = object(value, path)?;
    check_keys(
        effect,
        path,
        &["type", "amount", "duration_ms", "stat", "scaling"],
        &["type"],
    )?;
    enum_value(
        effect,
        "type",
        path,
        &["DAMAGE", "HEAL", "SHIELD", "STUN", "STAT_MOD"],
    )?;
    if effect.contains_key("amount") {
        range(
            integer(effect, "amount", path)?,
            &format!("{path}.amount"),
            0,
            100_000,
        )?;
    }
    if effect.contains_key("duration_ms") {
        range(
            integer(effect, "duration_ms", path)?,
            &format!("{path}.duration_ms"),
            50,
            60_000,
        )?;
    }
    if effect.contains_key("stat") {
        enum_value(effect, "stat", path, &["hp", "atk", "armor", "mr"])?;
    }
    if effect.contains_key("scaling") {
        enum_value(effect, "scaling", path, &["NONE", "ATK"])?;
    }
    Ok(())
}

/// Project a bundle to its semantic (gameplay) identity: strip the accepted
/// presentation-only unit metadata (`art`, `art_url`) before canonical hashing.
/// Pinned in-world `sprite` descriptors are excluded by the loader and removed
/// by the client before this Rust schema receives the bundle; the engine
/// validates and hashes the gameplay representation only.
fn project_bundle_for_hash(value: &Value) -> Value {
    let mut projected = value.clone();
    if let Some(units) = projected.get_mut("units").and_then(Value::as_array_mut) {
        for unit in units.iter_mut() {
            if let Some(map) = unit.as_object_mut() {
                map.remove("art");
                map.remove("art_url");
            }
        }
    }
    projected
}

fn canonicalize(value: &Value, root: bool) -> Value {
    match value {
        Value::Array(values) => Value::Array(
            values
                .iter()
                .map(|value| canonicalize(value, false))
                .collect(),
        ),
        Value::Object(values) => {
            let mut entries: Vec<_> = values
                .iter()
                .filter(|(key, _)| !root || key.as_str() != "modHash")
                .collect();
            entries.sort_by(|(left, _), (right, _)| left.cmp(right));
            let mut output = Map::new();
            for (key, child) in entries {
                output.insert(key.clone(), canonicalize(child, false));
            }
            Value::Object(output)
        }
        value => value.clone(),
    }
}

pub(crate) fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut message = data.to_vec();
    let bit_len = (message.len() as u64) * 8;
    message.push(0x80);
    while message.len() % 64 != 56 {
        message.push(0);
    }
    message.extend_from_slice(&bit_len.to_be_bytes());
    let mut state = [
        0x6a09e667u32,
        0xbb67ae85,
        0x3c6ef372,
        0xa54ff53a,
        0x510e527f,
        0x9b05688c,
        0x1f83d9ab,
        0x5be0cd19,
    ];
    for chunk in message.chunks_exact(64) {
        let mut words = [0u32; 64];
        for (index, bytes) in chunk.chunks_exact(4).enumerate().take(16) {
            words[index] = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
        }
        for index in 16..64 {
            let s0 = words[index - 15].rotate_right(7)
                ^ words[index - 15].rotate_right(18)
                ^ (words[index - 15] >> 3);
            let s1 = words[index - 2].rotate_right(17)
                ^ words[index - 2].rotate_right(19)
                ^ (words[index - 2] >> 10);
            words[index] = words[index - 16]
                .wrapping_add(s0)
                .wrapping_add(words[index - 7])
                .wrapping_add(s1);
        }
        let (mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h) = (
            state[0], state[1], state[2], state[3], state[4], state[5], state[6], state[7],
        );
        for index in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let choice = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(choice)
                .wrapping_add(K[index])
                .wrapping_add(words[index]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let majority = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(majority);
            (h, g, f, e, d, c, b, a) = (
                g,
                f,
                e,
                d.wrapping_add(temp1),
                c,
                b,
                a,
                temp1.wrapping_add(temp2),
            );
        }
        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
        state[5] = state[5].wrapping_add(f);
        state[6] = state[6].wrapping_add(g);
        state[7] = state[7].wrapping_add(h);
    }
    state.iter().map(|word| format!("{word:08x}")).collect()
}

fn validate_plugin_bundle(value: &Value, require_hash: bool) -> Result<String, PluginError> {
    let bundle = object(value, "plugin")?;
    check_keys(
        bundle,
        "plugin",
        &["manifest", "units", "traits", "abilities", "modHash"],
        &["manifest", "units", "traits", "abilities"],
    )?;
    validate_manifest(bundle.get("manifest").unwrap())?;

    let units = array(bundle.get("units").unwrap(), "units")?;
    let traits = array(bundle.get("traits").unwrap(), "traits")?;
    let abilities = array(bundle.get("abilities").unwrap(), "abilities")?;
    if units.len() > MAX_UNITS {
        return Err(validation_error(
            "units",
            format!("maximum is {MAX_UNITS} items"),
        ));
    }
    if traits.len() > MAX_TRAITS {
        return Err(validation_error(
            "traits",
            format!("maximum is {MAX_TRAITS} items"),
        ));
    }
    if abilities.len() > MAX_ABILITIES {
        return Err(validation_error(
            "abilities",
            format!("maximum is {MAX_ABILITIES} items"),
        ));
    }

    let mut unit_ids = std::collections::HashSet::new();
    for (index, unit) in units.iter().enumerate() {
        let id = validate_unit(unit, index)?;
        if !unit_ids.insert(id.clone()) {
            return Err(validation_error(
                &format!("units[{index}].id"),
                format!("duplicate unit id '{id}'"),
            ));
        }
    }
    let mut trait_ids = std::collections::HashSet::new();
    for (index, trait_value) in traits.iter().enumerate() {
        let id = validate_trait(trait_value, index)?;
        if !trait_ids.insert(id.clone()) {
            return Err(validation_error(
                &format!("traits[{index}].id"),
                format!("duplicate trait id '{id}'"),
            ));
        }
    }
    let mut ability_ids = std::collections::HashSet::new();
    for (index, ability) in abilities.iter().enumerate() {
        let id = validate_ability(ability, index)?;
        if !ability_ids.insert(id.clone()) {
            return Err(validation_error(
                &format!("abilities[{index}].id"),
                format!("duplicate ability id '{id}'"),
            ));
        }
    }

    for (index, unit) in units.iter().enumerate() {
        let unit = object(unit, &format!("units[{index}]"))?;
        let traits = array(
            unit.get("traits").unwrap(),
            &format!("units[{index}].traits"),
        )?;
        for (trait_index, trait_id) in traits.iter().enumerate() {
            let trait_id = trait_id.as_str().unwrap();
            if !trait_ids.contains(trait_id) {
                return Err(validation_error(
                    &format!("units[{index}].traits[{trait_index}]"),
                    format!("unknown trait '{trait_id}'"),
                ));
            }
        }
        if let Some(ability_id) = optional_string(unit, "ability_id", &format!("units[{index}]"))? {
            if !ability_id.is_empty() && !ability_ids.contains(ability_id) {
                return Err(validation_error(
                    &format!("units[{index}].ability_id"),
                    format!("unknown ability '{ability_id}'"),
                ));
            }
        }
    }

    let projected = project_bundle_for_hash(value);
    let canonical =
        serde_json::to_vec(&canonicalize(&projected, true)).map_err(PluginError::Json)?;
    let computed = sha256_hex(&canonical);
    match bundle.get("modHash") {
        None if require_hash => return Err(PluginError::MissingModHash),
        None => {}
        Some(declared) => {
            let declared = declared.as_str().ok_or_else(|| {
                validation_error("modHash", "expected a 64-character SHA-256 hex string")
            })?;
            if declared.len() != 64 || !declared.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                return Err(validation_error(
                    "modHash",
                    "expected a 64-character SHA-256 hex string",
                ));
            }
            let declared = declared.to_ascii_lowercase();
            if declared != computed {
                return Err(PluginError::HashMismatch {
                    declared,
                    computed: computed.clone(),
                });
            }
        }
    }
    Ok(computed)
}

/// Pack manifest (`manifest.json`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Manifest {
    pub id: String,
    pub name: String,
    pub version: String,
    pub api_version: String,
    #[serde(default)]
    pub description: Option<String>,
}

/// Unit combat stats (`stats` object on unit defs).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnitStats {
    pub hp: i32,
    pub atk: i32,
    #[serde(default)]
    pub armor: i32,
    #[serde(default)]
    pub mr: i32,
    pub range: i32,
    pub attack_speed_milli: i32,
}

/// Unit definition (`units/*.json`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnitDef {
    pub id: DefId,
    pub name: String,
    pub cost: u8,
    pub traits: Vec<DefId>,
    #[serde(default)]
    pub ability_id: Option<DefId>,
    pub stats: UnitStats,
}

/// Stat key used by trait modifiers and ability STAT_MOD effects.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StatKind {
    Hp,
    Atk,
    Armor,
    Mr,
}

/// Single flat modifier on a trait breakpoint.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TraitModifier {
    pub stat: StatKind,
    pub amount: i32,
}

/// Trait breakpoint (stack threshold → modifiers).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TraitBreakpoint {
    pub min_units: u8,
    #[serde(default)]
    pub modifiers: Vec<TraitModifier>,
}

/// Trait definition (`traits/*.json`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TraitDef {
    pub id: DefId,
    pub name: String,
    pub breakpoints: Vec<TraitBreakpoint>,
}

/// Ability trigger kinds (closed allowlist).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum AbilityTrigger {
    OnCast,
    OnHit,
    OnDeath,
    RoundStart,
}

/// Targeting mode kinds (closed allowlist).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum TargetingType {
    #[serde(rename = "SELF")]
    SelfTarget,
    NearestEnemy,
    RandomEnemy,
    AllEnemies,
}

/// Ability targeting block.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Targeting {
    #[serde(rename = "type")]
    pub kind: TargetingType,
    #[serde(default)]
    pub count: Option<u8>,
}

/// Effect kinds (closed allowlist).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum EffectType {
    Damage,
    Heal,
    Shield,
    Stun,
    StatMod,
}

/// Damage/heal scaling mode.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Scaling {
    None,
    Ap,
    Atk,
}

/// Single ability effect entry.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AbilityEffect {
    #[serde(rename = "type")]
    pub kind: EffectType,
    #[serde(default)]
    pub amount: Option<i32>,
    #[serde(default)]
    pub duration_ms: Option<i32>,
    #[serde(default)]
    pub stat: Option<StatKind>,
    #[serde(default)]
    pub scaling: Option<Scaling>,
}

/// Ability definition (`abilities/*.json`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AbilityDef {
    pub id: DefId,
    pub name: String,
    #[serde(default = "default_mana_cost")]
    pub mana_cost: i32,
    pub trigger: AbilityTrigger,
    pub targeting: Targeting,
    pub effects: Vec<AbilityEffect>,
}

fn default_mana_cost() -> i32 {
    100
}

/// In-memory validated pack bundle consumed by the core (no FS I/O).
///
/// WASM path JSON shape:
/// ```json
/// { "manifest": {...}, "units": [...], "traits": [...], "abilities": [...] }
/// ```
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginData {
    pub manifest: Manifest,
    pub units: Vec<UnitDef>,
    pub traits: Vec<TraitDef>,
    pub abilities: Vec<AbilityDef>,
}

impl PluginData {
    /// Parse a complete plugin bundle only after validating its wire contract.
    ///
    /// The bundle must carry `modHash`: the canonical SHA-256 semantic
    /// identity of the pack (gameplay fields only — unit `art`/`art_url`
    /// presentation metadata is projected out before hashing, keys sorted).
    /// Bundles without a hash, or with a hash that does not match the
    /// computed one, are rejected so the engine never runs content it cannot
    /// identify.
    pub fn from_json(json: &str) -> Result<ValidatedPlugin, PluginError> {
        ValidatedPlugin::from_json(json)
    }

    /// Build from JSON text fragments (tests / host loaders). Does not touch the filesystem.
    ///
    /// Unlike raw struct deserialization, the assembled bundle goes through
    /// the same schema, range, and cross-link validation as [`Self::from_json`].
    /// No hash is required here because fragments carry no identity; callers
    /// that need a bound identity must use [`Self::from_json_files_with_hash`]
    /// or serialize the bundle and go through [`Self::from_json`].
    pub fn from_json_files(
        manifest_json: &str,
        unit_jsons: &[&str],
        trait_jsons: &[&str],
        ability_jsons: &[&str],
    ) -> Result<ValidatedPlugin, PluginError> {
        ValidatedPlugin::from_json_files(manifest_json, unit_jsons, trait_jsons, ability_jsons)
    }

    /// Build from JSON text fragments while binding the pack to an expected
    /// canonical hash. The assembled bundle is stamped with `expected_mod_hash`
    /// and then validated exactly like [`Self::from_json`], so a wrong or
    /// missing identity is rejected before any `PluginData` exists.
    pub fn from_json_files_with_hash(
        manifest_json: &str,
        unit_jsons: &[&str],
        trait_jsons: &[&str],
        ability_jsons: &[&str],
        expected_mod_hash: &str,
    ) -> Result<ValidatedPlugin, PluginError> {
        ValidatedPlugin::from_json_files_with_hash(
            manifest_json,
            unit_jsons,
            trait_jsons,
            ability_jsons,
            expected_mod_hash,
        )
    }
}

/// Opaque plugin identity produced only after schema, cross-link, range, and
/// canonical-hash validation. Match constructors consume this type instead of
/// accepting raw [`PluginData`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ValidatedPlugin {
    data: PluginData,
    mod_hash: [u8; 32],
}

impl Deref for ValidatedPlugin {
    type Target = PluginData;

    fn deref(&self) -> &Self::Target {
        &self.data
    }
}

impl ValidatedPlugin {
    /// Validate a complete bundle against the identity supplied by its host.
    /// The expected hash is required even when the JSON declaration is absent.
    pub fn from_bundle_json(json: &str, expected_hash: &str) -> Result<Self, PluginError> {
        let mut value: Value = serde_json::from_str(json)?;
        let expected = expected_hash.to_ascii_lowercase();
        decode_hash(&expected)?;
        let computed = validate_plugin_bundle(&value, false)?;
        if expected != computed {
            return Err(PluginError::HashMismatch {
                declared: expected,
                computed,
            });
        }
        value
            .as_object_mut()
            .ok_or_else(|| validation_error("plugin", "expected an object"))?
            .insert("modHash".to_string(), Value::String(expected));
        Self::from_value(value, true)
    }

    pub fn from_json(json: &str) -> Result<Self, PluginError> {
        let value: Value = serde_json::from_str(json)?;
        Self::from_value(value, true)
    }

    pub fn from_json_files(
        manifest_json: &str,
        unit_jsons: &[&str],
        trait_jsons: &[&str],
        ability_jsons: &[&str],
    ) -> Result<Self, PluginError> {
        let bundle = assemble_bundle(manifest_json, unit_jsons, trait_jsons, ability_jsons)?;
        Self::from_value(bundle, false)
    }

    pub fn from_json_files_with_hash(
        manifest_json: &str,
        unit_jsons: &[&str],
        trait_jsons: &[&str],
        ability_jsons: &[&str],
        expected_mod_hash: &str,
    ) -> Result<Self, PluginError> {
        let mut bundle = assemble_bundle(manifest_json, unit_jsons, trait_jsons, ability_jsons)?;
        bundle
            .as_object_mut()
            .expect("assembled bundle is an object")
            .insert(
                "modHash".to_string(),
                Value::String(expected_mod_hash.to_string()),
            );
        Self::from_value(bundle, true)
    }

    pub fn mod_hash(&self) -> [u8; 32] {
        self.mod_hash
    }

    /// Validate an already-decoded pack before crossing into Match. This is
    /// primarily useful to hosts that assemble typed data, and still routes
    /// through the same schema and cross-link checks as JSON input.
    pub fn from_data(data: PluginData) -> Result<Self, PluginError> {
        let value = serde_json::to_value(&data).map_err(PluginError::Json)?;
        Self::from_value(value, false)
    }

    pub(crate) fn into_data(self) -> PluginData {
        self.data
    }

    fn from_value(value: Value, require_hash: bool) -> Result<Self, PluginError> {
        let computed = validate_plugin_bundle(&value, require_hash)?;
        let data = serde_json::from_value(value).map_err(PluginError::Json)?;
        Ok(Self {
            data,
            mod_hash: decode_hash(&computed)?,
        })
    }
}

fn decode_hash(value: &str) -> Result<[u8; 32], PluginError> {
    if value.len() != 64 || !value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(validation_error(
            "modHash",
            "expected a 64-character SHA-256 hex string",
        ));
    }
    let mut output = [0u8; 32];
    for (index, slot) in output.iter_mut().enumerate() {
        *slot = u8::from_str_radix(&value[index * 2..index * 2 + 2], 16)
            .map_err(|_| validation_error("modHash", "expected hexadecimal bytes"))?;
    }
    Ok(output)
}

/// Assemble fragment JSON into one bundle `Value` without validating it.
fn assemble_bundle(
    manifest_json: &str,
    unit_jsons: &[&str],
    trait_jsons: &[&str],
    ability_jsons: &[&str],
) -> Result<Value, PluginError> {
    let manifest: Value = serde_json::from_str(manifest_json)?;
    let mut units = Vec::with_capacity(unit_jsons.len());
    for s in unit_jsons {
        units.push(serde_json::from_str::<Value>(s)?);
    }
    let mut traits = Vec::with_capacity(trait_jsons.len());
    for s in trait_jsons {
        traits.push(serde_json::from_str::<Value>(s)?);
    }
    let mut abilities = Vec::with_capacity(ability_jsons.len());
    for s in ability_jsons {
        abilities.push(serde_json::from_str::<Value>(s)?);
    }
    let mut bundle = Map::new();
    bundle.insert("manifest".to_string(), manifest);
    bundle.insert("units".to_string(), Value::Array(units));
    bundle.insert("traits".to_string(), Value::Array(traits));
    bundle.insert("abilities".to_string(), Value::Array(abilities));
    Ok(Value::Object(bundle))
}

/// Compute the canonical SHA-256 identity of a bundle `Value` without
/// validating it. Used by tests to stamp a correct `modHash` onto bundles
/// that are intentionally invalid elsewhere. Presentation metadata is
/// projected out first, exactly as in validation.
fn compute_canonical_hash(value: &Value) -> String {
    let projected = project_bundle_for_hash(value);
    let canonical =
        serde_json::to_vec(&canonicalize(&projected, true)).expect("bundle serializes canonically");
    sha256_hex(&canonical)
}

/// Compute the canonical SHA-256 identity of a bundle JSON document.
///
/// The bundle is schema-validated first (without requiring a declared hash);
/// any declared `modHash` is excluded from the computation, and unit
/// presentation metadata (`art`, `art_url`) is projected out so display-only
/// changes never alter the identity. Hosts use this to derive the `mod_hash`
/// they must present at the engine/WASM boundary.
pub fn canonical_bundle_hash(bundle_json_without_hash: &str) -> Result<String, PluginError> {
    let value: Value = serde_json::from_str(bundle_json_without_hash)?;
    validate_plugin_bundle(&value, false)?;
    Ok(compute_canonical_hash(&value))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const MANIFEST: &str = r#"{
        "id": "reference_embers",
        "name": "Ember Frontier",
        "version": "0.1.0",
        "api_version": "1.0.0",
        "description": "sample"
    }"#;

    const UNIT: &str = r#"{
        "id": "ember_scout",
        "name": "Ember Scout",
        "cost": 1,
        "traits": ["emberkin"],
        "ability_id": "spark_cut",
        "stats": {
            "hp": 500,
            "atk": 45,
            "armor": 10,
            "mr": 10,
            "range": 1,
            "attack_speed_milli": 700
        }
    }"#;

    const TRAIT: &str = r#"{
        "id": "emberkin",
        "name": "Emberkin",
        "breakpoints": [
            {
                "min_units": 2,
                "modifiers": [{ "stat": "atk", "amount": 15 }]
            }
        ]
    }"#;

    const ABILITY: &str = r#"{
        "id": "spark_cut",
        "name": "Spark Cut",
        "mana_cost": 60,
        "trigger": "ON_CAST",
        "targeting": { "type": "NEAREST_ENEMY", "count": 1 },
        "effects": [
            { "type": "DAMAGE", "amount": 120, "scaling": "ATK" }
        ]
    }"#;

    #[test]
    fn from_json_files_parses_reference_shapes() {
        let pack = PluginData::from_json_files(MANIFEST, &[UNIT], &[TRAIT], &[ABILITY])
            .expect("parse pack");
        assert_eq!(pack.manifest.id, "reference_embers");
        assert_eq!(pack.units.len(), 1);
        assert_eq!(pack.units[0].id.as_str(), "ember_scout");
        assert_eq!(pack.units[0].stats.hp, 500);
        assert_eq!(pack.traits[0].breakpoints[0].min_units, 2);
        assert_eq!(pack.abilities[0].trigger, AbilityTrigger::OnCast);
        assert_eq!(pack.abilities[0].effects[0].kind, EffectType::Damage);
        assert_eq!(pack.abilities[0].effects[0].scaling, Some(Scaling::Atk));
    }

    #[test]
    fn bundle_roundtrip_matches_wasm_shape() {
        let pack = PluginData::from_json_files(MANIFEST, &[UNIT], &[TRAIT], &[ABILITY]).unwrap();
        let json = serde_json::to_string(&*pack).unwrap();
        let again: PluginData = serde_json::from_str(&json).unwrap();
        assert_eq!(&*pack, &again);
    }

    #[test]
    fn ability_defaults_mana_and_self_target() {
        let json = r#"{
            "id": "mist_balm",
            "name": "Mist Balm",
            "trigger": "ON_CAST",
            "targeting": { "type": "SELF" },
            "effects": [{ "type": "HEAL", "amount": 180, "scaling": "NONE" }]
        }"#;
        let ab: AbilityDef = serde_json::from_str(json).unwrap();
        assert_eq!(ab.mana_cost, 100);
        assert_eq!(ab.targeting.kind, TargetingType::SelfTarget);
    }

    fn valid_bundle_value() -> serde_json::Value {
        json!({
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

    fn validation_error(bundle: serde_json::Value) -> String {
        PluginData::from_json(&bundle_with_valid_hash(bundle))
            .expect_err("invalid plugin should be rejected")
            .to_string()
    }

    /// Stamp a bundle with its correct canonical hash so schema tests exercise
    /// the intended validation failure instead of a missing-hash rejection.
    /// `from_json` requires `modHash`; without this stamp every mutated bundle
    /// below would fail on identity before reaching schema checks.
    fn bundle_with_valid_hash(mut bundle: serde_json::Value) -> String {
        let hash = compute_canonical_hash(&bundle);
        bundle["modHash"] = json!(hash);
        serde_json::to_string(&bundle).unwrap()
    }

    #[test]
    fn checked_json_constructor_accepts_schema_valid_bundle() {
        let mut bundle = valid_bundle_value();
        bundle["modHash"] =
            json!("7e35fcdfffb6dd046f0823d68dcad6832ffbf998e031111d9d7b0260e9fe50a1");
        let json = serde_json::to_string(&bundle).unwrap();
        let pack = PluginData::from_json(&json).expect("validated pack");
        assert_eq!(pack.manifest.api_version, "1.0.0");
    }

    #[test]
    fn checked_json_constructor_rejects_schema_and_api_incompatibility() {
        let mut bundle = valid_bundle_value();
        bundle["units"][0]["cost"] = json!(9);
        let error = validation_error(bundle);
        assert!(error.contains("schema") || error.contains("cost"));

        let mut bundle = valid_bundle_value();
        bundle["manifest"]["api_version"] = json!("2.0.0");
        let error = validation_error(bundle);
        assert!(error.contains("api_version") || error.contains("API"));
    }

    #[test]
    fn checked_json_constructor_rejects_cross_link_and_range_errors() {
        let mut bundle = valid_bundle_value();
        bundle["units"][0]["traits"] = json!(["missing_trait"]);
        let error = validation_error(bundle);
        assert!(error.contains("trait") && error.contains("missing"));

        let mut bundle = valid_bundle_value();
        bundle["traits"][0]["breakpoints"] = json!([
            {"min_units": 2, "modifiers": []},
            {"min_units": 2, "modifiers": []}
        ]);
        let error = validation_error(bundle);
        assert!(error.contains("breakpoints") && error.contains("increasing"));
    }

    #[test]
    fn checked_json_constructor_rejects_declared_canonical_hash_mismatch() {
        let mut bundle = valid_bundle_value();
        bundle["modHash"] = json!("0".repeat(64));
        // Serialize directly: stamping a valid hash here would destroy the
        // mismatch vector this test exercises.
        let error = PluginData::from_json(&serde_json::to_string(&bundle).unwrap())
            .expect_err("mismatched hash should be rejected")
            .to_string();
        assert!(error.contains("hash") && error.contains("mismatch"));
    }

    #[test]
    fn checked_json_constructor_requires_mod_hash_identity() {
        let bundle = valid_bundle_value();
        let error = PluginData::from_json(&serde_json::to_string(&bundle).unwrap())
            .expect_err("bundle without modHash should be rejected")
            .to_string();
        assert!(error.contains("modHash") || error.contains("missing"));

        let mut malformed = valid_bundle_value();
        malformed["modHash"] = json!("not-a-hash");
        let error = PluginData::from_json(&serde_json::to_string(&malformed).unwrap())
            .expect_err("malformed modHash should be rejected")
            .to_string();
        assert!(error.contains("modHash"));
    }

    #[test]
    fn canonical_bundle_hash_is_stable_and_binding() {
        let bundle = serde_json::to_string(&valid_bundle_value()).unwrap();
        let first = canonical_bundle_hash(&bundle).expect("valid bundle hashes");
        let second = canonical_bundle_hash(&bundle).expect("hash is deterministic");
        assert_eq!(first, second);
        assert_eq!(first.len(), 64);

        let mut tampered = valid_bundle_value();
        tampered["units"][0]["cost"] = json!(2);
        let tampered_hash = compute_canonical_hash(&tampered);
        assert_ne!(first, tampered_hash);
    }

    #[test]
    fn from_json_files_validates_fragments_without_requiring_hash() {
        let manifest = serde_json::to_string(&valid_bundle_value()["manifest"]).unwrap();
        let units = [serde_json::to_string(&valid_bundle_value()["units"][0]).unwrap()];
        let traits = [serde_json::to_string(&valid_bundle_value()["traits"][0]).unwrap()];
        let abilities = [serde_json::to_string(&valid_bundle_value()["abilities"][0]).unwrap()];
        let unit_refs: Vec<&str> = units.iter().map(String::as_str).collect();
        let trait_refs: Vec<&str> = traits.iter().map(String::as_str).collect();
        let ability_refs: Vec<&str> = abilities.iter().map(String::as_str).collect();
        PluginData::from_json_files(&manifest, &unit_refs, &trait_refs, &ability_refs)
            .expect("valid fragments assemble");

        let bad_unit = r#"{
            "id": "ember_scout",
            "name": "Ember Scout",
            "cost": 9,
            "traits": ["emberkin"],
            "stats": {"hp": 500, "atk": 45, "range": 1, "attack_speed_milli": 700}
        }"#;
        let error = PluginData::from_json_files(&manifest, &[bad_unit], &trait_refs, &ability_refs)
            .expect_err("out-of-range fragment must not assemble unvalidated")
            .to_string();
        assert!(error.contains("cost"));
    }

    #[test]
    fn from_json_files_with_hash_binds_expected_identity() {
        let bundle = valid_bundle_value();
        let manifest = serde_json::to_string(&bundle["manifest"]).unwrap();
        let units = [serde_json::to_string(&bundle["units"][0]).unwrap()];
        let traits = [serde_json::to_string(&bundle["traits"][0]).unwrap()];
        let abilities = [serde_json::to_string(&bundle["abilities"][0]).unwrap()];
        let unit_refs: Vec<&str> = units.iter().map(String::as_str).collect();
        let trait_refs: Vec<&str> = traits.iter().map(String::as_str).collect();
        let ability_refs: Vec<&str> = abilities.iter().map(String::as_str).collect();
        let expected = compute_canonical_hash(&bundle);

        PluginData::from_json_files_with_hash(
            &manifest,
            &unit_refs,
            &trait_refs,
            &ability_refs,
            &expected,
        )
        .expect("correct identity binds");

        let error = PluginData::from_json_files_with_hash(
            &manifest,
            &unit_refs,
            &trait_refs,
            &ability_refs,
            &"0".repeat(64),
        )
        .expect_err("wrong identity must not bind")
        .to_string();
        assert!(error.contains("hash") && error.contains("mismatch"));
    }
}
