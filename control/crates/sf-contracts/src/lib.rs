use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

pub const SCHEMA_VERSION: &str = "1.0.0";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PlayState {
    Idle,
    Created,
    Prepared,
    Started,
    Ended,
    Reset,
    Cancelled,
    Faulted,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct CommandActor {
    pub operator_id: String,
    pub session_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct CommandEnvelope {
    pub schema_version: String,
    pub command_id: String,
    pub command_type: String,
    pub issued_at: String,
    pub issued_by: CommandActor,
    pub expected_revision: Option<i64>,
    pub play_id: Option<String>,
    pub payload: serde_json::Value,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProducerInfo {
    pub kind: String,
    pub node_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct AuthoritativeEventEnvelope {
    pub schema_version: String,
    pub journal_offset: i64,
    pub stream_id: String,
    pub stream_revision: i64,
    pub event_id: String,
    pub event_type: String,
    pub occurred_at: String,
    pub recorded_at: String,
    pub play_id: Option<String>,
    pub correlation_id: Option<String>,
    pub causation_id: Option<String>,
    pub producer: ProducerInfo,
    pub config_bundle_id: String,
    pub payload: AuthoritativeEventPayload,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", content = "data", rename_all = "snake_case")]
pub enum AuthoritativeEventPayload {
    ConfigBundleActivated {
        bundle_id: String,
        bundle_version: String,
    },
    NextGroupQueued {
        player_name: String,
    },
    NextGroupCleared {},
    PlayCreated {
        play_id: String,
        player_name: String,
    },
    PlayPrepared {
        play_id: String,
    },
    PlayStarted {
        play_id: String,
    },
    PlayEnded {
        play_id: String,
        final_score: i64,
    },
    PlayReset {
        play_id: String,
    },
    PlayScoreOverridden {
        play_id: String,
        previous_score: i64,
        official_score: i64,
    },
    PlayCancelled {
        play_id: String,
        reason: String,
    },
    TargetHitConfirmed {
        play_id: String,
        target_id: String,
        station_id: String,
        points_awarded: i64,
        policy: String,
    },
    TargetHitRejected {
        play_id: Option<String>,
        target_id: String,
        station_id: Option<String>,
        reason: String,
    },
    TargetEnabled {
        target_id: String,
    },
    TargetDisabled {
        target_id: String,
        reason: Option<String>,
    },
    FaultRaised {
        fault_id: String,
        severity: String,
        message: String,
    },
    FaultAcknowledged {
        fault_id: String,
        acknowledged_by: String,
    },
    FaultCleared {
        fault_id: String,
    },
}

impl AuthoritativeEventPayload {
    pub fn event_type(&self) -> &'static str {
        match self {
            Self::ConfigBundleActivated { .. } => "config.bundle_activated.v1",
            Self::NextGroupQueued { .. } => "ops.next_group_queued.v1",
            Self::NextGroupCleared { .. } => "ops.next_group_cleared.v1",
            Self::PlayCreated { .. } => "play.created.v1",
            Self::PlayPrepared { .. } => "play.prepared.v1",
            Self::PlayStarted { .. } => "play.started.v1",
            Self::PlayEnded { .. } => "play.ended.v1",
            Self::PlayReset { .. } => "play.reset.v1",
            Self::PlayScoreOverridden { .. } => "play.score_overridden.v1",
            Self::PlayCancelled { .. } => "play.cancelled.v1",
            Self::TargetHitConfirmed { .. } => "target.hit_confirmed.v1",
            Self::TargetHitRejected { .. } => "target.hit_rejected.v1",
            Self::TargetEnabled { .. } => "target.enabled.v1",
            Self::TargetDisabled { .. } => "target.disabled.v1",
            Self::FaultRaised { .. } => "fault.raised.v1",
            Self::FaultAcknowledged { .. } => "fault.acknowledged.v1",
            Self::FaultCleared { .. } => "fault.cleared.v1",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct TelemetrySource {
    pub kind: String,
    pub node_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct TelemetryEventEnvelope {
    pub schema_version: String,
    pub telemetry_seq: i64,
    pub event_type: String,
    pub observed_at: String,
    pub source: TelemetrySource,
    pub payload: TelemetryEventPayload,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", content = "data", rename_all = "snake_case")]
pub enum TelemetryEventPayload {
    FieldHeartbeat {
        monotonic_ms: u64,
    },
    FieldRawSnapshot {
        payload: serde_json::Value,
    },
    ProjectionOfficialScoreChanged {
        play_id: String,
        official_score: i64,
    },
    MirrorPublishSucceeded {
        destination: String,
    },
    MirrorPublishFailed {
        destination: String,
        error: String,
    },
    ShowCueTriggered {
        cue: String,
        play_id: Option<String>,
        target_id: Option<String>,
    },
    ShowCueCompleted {
        cue: String,
        play_id: Option<String>,
    },
    NodeHealthChanged {
        status: NodeHealthStatus,
    },
}

impl TelemetryEventPayload {
    pub fn event_type(&self) -> &'static str {
        match self {
            Self::FieldHeartbeat { .. } => "field.heartbeat.v1",
            Self::FieldRawSnapshot { .. } => "field.raw_snapshot.v1",
            Self::ProjectionOfficialScoreChanged { .. } => "projection.official_score_changed.v1",
            Self::MirrorPublishSucceeded { .. } => "mirror.publish_succeeded.v1",
            Self::MirrorPublishFailed { .. } => "mirror.publish_failed.v1",
            Self::ShowCueTriggered { .. } => "show.cue_triggered.v1",
            Self::ShowCueCompleted { .. } => "show.cue_completed.v1",
            Self::NodeHealthChanged { .. } => "node.health_changed.v1",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct ConfirmedHitView {
    pub target_id: String,
    pub station_id: String,
    pub points_awarded: i64,
    pub recorded_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct RejectedHitView {
    pub target_id: String,
    pub station_id: Option<String>,
    pub reason: String,
    pub recorded_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct PlaySnapshot {
    pub play_id: String,
    pub player_name: String,
    pub registration_number: u32,
    pub play_state: PlayState,
    pub official_score: i64,
    pub confirmed_hits: Vec<ConfirmedHitView>,
    pub rejected_hits: Vec<RejectedHitView>,
    pub last_confirmed_hit: Option<ConfirmedHitView>,
    pub started_at: Option<String>,
    pub ended_at: Option<String>,
    pub config_bundle_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct TargetStatusView {
    pub target_id: String,
    pub station_id: String,
    pub points: i64,
    pub enabled: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct FaultView {
    pub fault_id: String,
    pub severity: String,
    pub message: String,
    pub acknowledged_by: Option<String>,
    pub status: String,
    pub raised_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub enum NodeHealthStatus {
    Healthy,
    Stale,
    Degraded,
    Disabled,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum NodeCriticality {
    Critical,
    NonCritical,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct NodeHealthSnapshot {
    pub node_id: String,
    pub status: NodeHealthStatus,
    pub criticality: NodeCriticality,
    pub last_seen_at: String,
    pub last_sequence: Option<u64>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct LeaderboardEntry {
    pub play_id: String,
    pub player_name: String,
    pub registration_number: u32,
    pub official_score: i64,
    pub ended_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct PublicScoreboardProjection {
    pub schema_version: String,
    pub play_id: Option<String>,
    pub player_name: Option<String>,
    pub play_state: PlayState,
    pub official_score: i64,
    pub last_confirmed_hit: Option<ConfirmedHitView>,
    pub leaderboard: Vec<LeaderboardEntry>,
    pub show_state: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct OpsSnapshot {
    pub schema_version: String,
    pub config_bundle_id: String,
    pub revision: i64,
    pub next_registration_number: u32,
    pub queued_player_name: Option<String>,
    pub play: Option<PlaySnapshot>,
    pub targets: Vec<TargetStatusView>,
    pub faults: Vec<FaultView>,
    pub nodes: Vec<NodeHealthSnapshot>,
    pub leaderboard: Vec<LeaderboardEntry>,
    pub updated_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct ReplayReport {
    pub play_id: String,
    pub player_name: Option<String>,
    pub registration_number: Option<u32>,
    pub final_state: Option<PlayState>,
    pub official_score: i64,
    pub confirmed_hits: Vec<ConfirmedHitView>,
    pub rejected_hits: Vec<RejectedHitView>,
    pub authoritative_events: Vec<AuthoritativeEventEnvelope>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct ActiveConfigSummary {
    pub bundle_id: String,
    pub bundle_version: String,
    pub targets: BTreeMap<String, TargetStatusView>,
}
