use serde::{Deserialize, Serialize};
use sf_contracts::{
    ActiveConfigSummary, AuthoritativeEventEnvelope, OpsSnapshot, PublicScoreboardProjection,
    ReplayReport, TelemetryEventEnvelope,
};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct HealthResponse {
    pub status: String,
    pub revision: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct VersionResponse {
    pub service: String,
    pub version: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct LoginRequest {
    pub username: String,
    pub password: String,
    pub operator_name: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct LoginResponse {
    pub token: String,
    pub username: String,
    pub operator_name: String,
    pub scopes: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct SessionResponse {
    pub username: String,
    pub operator_name: String,
    pub scopes: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct CreatePlayRequest {
    pub player_name: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct QueueNextGroupRequest {
    pub player_name: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct ScoreOverrideRequest {
    pub official_score: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct DevSimEventRequest {
    pub event_type: String,
    pub node_id: String,
    pub target_id: Option<String>,
    pub payload: Option<serde_json::Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct FaultInjectionRequest {
    pub fault_id: String,
    pub severity: String,
    pub message: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", content = "payload", rename_all = "snake_case")]
pub enum WsServerMessage {
    SnapshotFull(OpsSnapshot),
    JournalAppended(AuthoritativeEventEnvelope),
    ProjectionChanged(PublicScoreboardProjection),
    TelemetryAppended(TelemetryEventEnvelope),
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct ReplayResponse {
    pub report: ReplayReport,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct EventsResponse {
    pub events: Vec<AuthoritativeEventEnvelope>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct TelemetryResponse {
    pub events: Vec<TelemetryEventEnvelope>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct ConfigResponse {
    pub config: ActiveConfigSummary,
}
