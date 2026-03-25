use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

use anyhow::{Context, Result};
use serde::Deserialize;
use sf_domain::{GameConfig, ShowConfig, TargetRule};

#[derive(Clone, Debug)]
pub struct LoadedConfig {
    pub game: GameConfig,
    pub operators: Vec<OperatorAccount>,
    pub runtime: RuntimeConfig,
    pub firebase: FirebaseConfig,
}

#[derive(Clone, Debug, Deserialize)]
pub struct RuntimeConfig {
    pub host: String,
    pub port: u16,
    pub data_dir: String,
    pub database_path: String,
    pub bundle_id: String,
    pub node_id: String,
    pub node_health_tick_ms: u64,
    pub node_stale_after_ms: u64,
    pub node_degraded_after_ms: u64,
    pub node_disabled_after_ms: u64,
    #[serde(default)]
    pub non_critical_node_prefixes: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct FirebaseConfig {
    pub enabled: bool,
    pub database_url: String,
    pub auth_token: String,
    pub mirror_path: String,
    pub local_mirror_path: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct OperatorAccount {
    pub username: String,
    pub password_sha256: String,
    pub scopes: Vec<String>,
}

#[derive(Deserialize)]
struct BundleToml {
    bundle_id: String,
    bundle_version: String,
}

#[derive(Deserialize)]
struct FieldTopologyToml {
    targets: Vec<FieldTargetToml>,
}

#[derive(Deserialize)]
struct FieldTargetToml {
    target_id: String,
    station_id: String,
}

#[derive(Deserialize)]
struct ScoringToml {
    targets: Vec<ScoringTargetToml>,
}

#[derive(Deserialize)]
struct ScoringTargetToml {
    target_id: String,
    points: i64,
}

#[derive(Deserialize)]
struct ShowToml {
    play_created_cue: String,
    play_started_cue: String,
    hit_confirmed_cue: String,
    play_ended_cue: String,
}

#[derive(Deserialize)]
struct OperatorsToml {
    operators: Vec<OperatorAccount>,
}

pub fn load_config() -> Result<LoadedConfig> {
    let config_root = find_config_root()?;
    let local_root = config_root.join("local");

    let mut runtime: RuntimeConfig = load_toml(&local_root.join("runtime.toml"))?;
    let mut firebase: FirebaseConfig = load_toml(&local_root.join("firebase.toml"))?;
    let operators: OperatorsToml = load_toml(&local_root.join("operators.toml"))?;
    apply_runtime_env_overrides(&mut runtime)?;
    apply_firebase_env_overrides(&mut firebase)?;
    validate_runtime_config(&runtime)?;

    let bundle_root = config_root.join("bundles").join(&runtime.bundle_id);
    let bundle: BundleToml = load_toml(&bundle_root.join("bundle.toml"))?;
    let field: FieldTopologyToml = load_toml(&bundle_root.join("field-topology.toml"))?;
    let scoring: ScoringToml = load_toml(&bundle_root.join("scoring.toml"))?;
    let show: ShowToml = load_toml(&bundle_root.join("show.toml"))?;

    let points_by_target = scoring
        .targets
        .into_iter()
        .map(|target| (target.target_id, target.points))
        .collect::<BTreeMap<_, _>>();

    let targets = field
        .targets
        .into_iter()
        .map(|target| {
            let points = *points_by_target
                .get(&target.target_id)
                .with_context(|| format!("missing score rule for target {}", target.target_id))?;
            Ok((
                target.target_id.clone(),
                TargetRule {
                    target_id: target.target_id,
                    station_id: target.station_id,
                    points,
                },
            ))
        })
        .collect::<Result<BTreeMap<_, _>>>()?;

    Ok(LoadedConfig {
        game: GameConfig {
            bundle_id: bundle.bundle_id,
            bundle_version: bundle.bundle_version,
            targets,
            show: ShowConfig {
                play_created_cue: show.play_created_cue,
                play_started_cue: show.play_started_cue,
                hit_confirmed_cue: show.hit_confirmed_cue,
                play_ended_cue: show.play_ended_cue,
            },
        },
        operators: operators.operators,
        runtime,
        firebase,
    })
}

fn load_toml<T: for<'de> Deserialize<'de>>(path: &Path) -> Result<T> {
    let content =
        fs::read_to_string(path).with_context(|| format!("failed to read {}", path.display()))?;
    toml::from_str::<T>(&content).with_context(|| format!("failed to parse {}", path.display()))
}

fn find_config_root() -> Result<PathBuf> {
    if let Some(config_root) = std::env::var_os("SF_CONFIG_ROOT") {
        let config_root = PathBuf::from(config_root);
        if config_root.exists() {
            return Ok(config_root);
        }
        return Err(anyhow::anyhow!(
            "SF_CONFIG_ROOT does not exist: {}",
            config_root.display()
        ));
    }

    let current = std::env::current_dir().context("failed to read cwd")?;
    let current_candidate = current.join("control").join("config");
    if current_candidate.exists() {
        return Ok(current_candidate);
    }

    let manifest_candidate = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../config");
    if manifest_candidate.exists() {
        return Ok(manifest_candidate);
    }

    Err(anyhow::anyhow!("control/config not found"))
}

fn apply_runtime_env_overrides(runtime: &mut RuntimeConfig) -> Result<()> {
    apply_string_env("SF_RUNTIME_HOST", &mut runtime.host);
    apply_u16_env("SF_RUNTIME_PORT", &mut runtime.port)?;
    apply_string_env("SF_RUNTIME_DATA_DIR", &mut runtime.data_dir);
    apply_string_env("SF_RUNTIME_DATABASE_PATH", &mut runtime.database_path);
    apply_string_env("SF_RUNTIME_BUNDLE_ID", &mut runtime.bundle_id);
    apply_string_env("SF_RUNTIME_NODE_ID", &mut runtime.node_id);
    apply_u64_env(
        "SF_RUNTIME_NODE_HEALTH_TICK_MS",
        &mut runtime.node_health_tick_ms,
    )?;
    apply_u64_env(
        "SF_RUNTIME_NODE_STALE_AFTER_MS",
        &mut runtime.node_stale_after_ms,
    )?;
    apply_u64_env(
        "SF_RUNTIME_NODE_DEGRADED_AFTER_MS",
        &mut runtime.node_degraded_after_ms,
    )?;
    apply_u64_env(
        "SF_RUNTIME_NODE_DISABLED_AFTER_MS",
        &mut runtime.node_disabled_after_ms,
    )?;
    Ok(())
}

fn apply_firebase_env_overrides(firebase: &mut FirebaseConfig) -> Result<()> {
    apply_bool_env("SF_FIREBASE_ENABLED", &mut firebase.enabled)?;
    apply_string_env("SF_FIREBASE_DATABASE_URL", &mut firebase.database_url);
    apply_string_env("SF_FIREBASE_AUTH_TOKEN", &mut firebase.auth_token);
    apply_string_env("SF_FIREBASE_MIRROR_PATH", &mut firebase.mirror_path);
    apply_string_env(
        "SF_FIREBASE_LOCAL_MIRROR_PATH",
        &mut firebase.local_mirror_path,
    );
    Ok(())
}

fn apply_string_env(key: &str, target: &mut String) {
    if let Ok(value) = std::env::var(key) {
        *target = value;
    }
}

fn apply_u16_env(key: &str, target: &mut u16) -> Result<()> {
    if let Ok(value) = std::env::var(key) {
        *target = value
            .parse::<u16>()
            .with_context(|| format!("failed to parse {key} as u16"))?;
    }
    Ok(())
}

fn apply_u64_env(key: &str, target: &mut u64) -> Result<()> {
    if let Ok(value) = std::env::var(key) {
        *target = value
            .parse::<u64>()
            .with_context(|| format!("failed to parse {key} as u64"))?;
    }
    Ok(())
}

fn apply_bool_env(key: &str, target: &mut bool) -> Result<()> {
    if let Ok(value) = std::env::var(key) {
        *target = match value.trim().to_ascii_lowercase().as_str() {
            "1" | "true" | "yes" | "on" => true,
            "0" | "false" | "no" | "off" => false,
            _ => anyhow::bail!("failed to parse {key} as bool"),
        };
    }
    Ok(())
}

fn validate_runtime_config(runtime: &RuntimeConfig) -> Result<()> {
    if runtime.node_health_tick_ms == 0 {
        anyhow::bail!("node_health_tick_ms must be greater than 0");
    }

    if !(runtime.node_stale_after_ms < runtime.node_degraded_after_ms
        && runtime.node_degraded_after_ms < runtime.node_disabled_after_ms)
    {
        anyhow::bail!("node health thresholds must satisfy stale < degraded < disabled");
    }

    Ok(())
}
