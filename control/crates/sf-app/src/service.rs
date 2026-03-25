use std::{collections::BTreeMap, path::Path, sync::Arc};

use anyhow::{Context, Result};
use chrono::{DateTime, Duration, Utc};
use sf_api::{DevSimEventRequest, WsServerMessage};
use sf_contracts::{
    AuthoritativeEventEnvelope, NodeCriticality, NodeHealthSnapshot, NodeHealthStatus, PlayState,
    ProducerInfo, TelemetryEventEnvelope, TelemetryEventPayload, TelemetrySource,
};
use sf_domain::{ControlDomain, DomainDecision, GameConfig};
use sf_field::{FieldFrame, FieldMessageType};
use sf_replay::{AuthoritativeDraft, JournalStore, TelemetryDraft};
use tokio::sync::{broadcast, Mutex};
use uuid::Uuid;

use crate::{config::LoadedConfig, mirror::MirrorExporter};

#[derive(Clone)]
pub struct AppState {
    pub service: Arc<Mutex<ControlService>>,
    pub sessions: crate::auth::SessionStore,
    pub operators: Vec<crate::config::OperatorAccount>,
}

#[derive(Clone, Debug)]
struct NodeHealthPolicy {
    stale_after: Duration,
    degraded_after: Duration,
    disabled_after: Duration,
}

#[derive(Clone, Debug)]
struct NodeHealthRecord {
    node_id: String,
    status: NodeHealthStatus,
    criticality: NodeCriticality,
    last_seen_at: DateTime<Utc>,
    last_sequence: Option<u64>,
}

impl NodeHealthPolicy {
    fn from_runtime(runtime: &crate::config::RuntimeConfig) -> Self {
        Self {
            stale_after: Duration::milliseconds(runtime.node_stale_after_ms as i64),
            degraded_after: Duration::milliseconds(runtime.node_degraded_after_ms as i64),
            disabled_after: Duration::milliseconds(runtime.node_disabled_after_ms as i64),
        }
    }

    fn classify(&self, age: Duration) -> NodeHealthStatus {
        if age >= self.disabled_after {
            NodeHealthStatus::Disabled
        } else if age >= self.degraded_after {
            NodeHealthStatus::Degraded
        } else if age >= self.stale_after {
            NodeHealthStatus::Stale
        } else {
            NodeHealthStatus::Healthy
        }
    }
}

pub struct ControlService {
    journal: JournalStore,
    domain: ControlDomain,
    game_config: GameConfig,
    mirror: MirrorExporter,
    producer: ProducerInfo,
    config_bundle_id: String,
    node_health_policy: NodeHealthPolicy,
    non_critical_node_prefixes: Vec<String>,
    nodes: BTreeMap<String, NodeHealthRecord>,
    show_state: String,
    revision: i64,
    ws_tx: broadcast::Sender<WsServerMessage>,
}

impl ControlService {
    pub async fn bootstrap(config: &LoadedConfig) -> Result<Self> {
        tokio::fs::create_dir_all(&config.runtime.data_dir)
            .await
            .with_context(|| format!("failed to create {}", config.runtime.data_dir))?;
        ensure_parent_directory(&config.runtime.database_path).await?;
        ensure_parent_directory(&config.firebase.local_mirror_path).await?;

        let journal = JournalStore::connect(&config.runtime.database_path).await?;
        let mut domain = ControlDomain::new(config.game.clone());
        let events = journal.authoritative_events().await?;
        let revision = events.last().map(|event| event.journal_offset).unwrap_or(0);
        for event in &events {
            domain.apply(&event.payload, &event.recorded_at);
        }

        let (ws_tx, _) = broadcast::channel(256);
        let mut service = Self {
            journal,
            domain,
            game_config: config.game.clone(),
            mirror: MirrorExporter::new(config.firebase.clone()),
            producer: ProducerInfo {
                kind: "control-core".to_string(),
                node_id: config.runtime.node_id.clone(),
            },
            config_bundle_id: config.game.bundle_id.clone(),
            node_health_policy: NodeHealthPolicy::from_runtime(&config.runtime),
            non_critical_node_prefixes: config.runtime.non_critical_node_prefixes.clone(),
            nodes: BTreeMap::new(),
            show_state: "idle".to_string(),
            revision,
            ws_tx,
        };

        if service.revision == 0 {
            let decision = service.domain.decide_activate_config();
            service.apply_decision(decision).await?;
        } else {
            service.publish_projection().await?;
        }

        Ok(service)
    }

    pub fn subscribe(&self) -> broadcast::Receiver<WsServerMessage> {
        self.ws_tx.subscribe()
    }

    pub fn revision(&self) -> i64 {
        self.revision
    }

    pub fn ops_snapshot(&self) -> sf_contracts::OpsSnapshot {
        self.domain.build_ops_snapshot(
            self.revision,
            self.node_snapshots(),
            Utc::now().to_rfc3339(),
        )
    }

    pub fn public_projection(&self) -> sf_contracts::PublicScoreboardProjection {
        self.domain
            .build_public_projection(Utc::now().to_rfc3339(), self.show_state.clone())
    }

    pub async fn create_play(&mut self, player_name: String) -> Result<sf_contracts::OpsSnapshot> {
        let play_id = Self::generate_play_id();
        let decision = self.domain.decide_create_play(play_id, player_name)?;
        self.apply_decision(decision).await
    }

    pub async fn queue_next_group(
        &mut self,
        player_name: String,
    ) -> Result<sf_contracts::OpsSnapshot> {
        let decision = self.domain.decide_queue_next_group(player_name)?;
        self.apply_decision(decision).await
    }

    pub async fn clear_next_group(&mut self) -> Result<sf_contracts::OpsSnapshot> {
        let decision = self.domain.decide_clear_next_group()?;
        self.apply_decision(decision).await
    }

    pub async fn create_play_from_queue(&mut self) -> Result<sf_contracts::OpsSnapshot> {
        let queued_player_name = self
            .domain
            .queued_player_name()
            .ok_or_else(|| anyhow::anyhow!(sf_domain::DomainError::NoQueuedPlayer))?
            .to_string();
        let play_id = Self::generate_play_id();
        let decision = self
            .domain
            .decide_create_play(play_id, queued_player_name)?;
        self.apply_decision(decision).await
    }

    pub async fn prepare_play(&mut self) -> Result<sf_contracts::OpsSnapshot> {
        let decision = self.domain.decide_prepare_play()?;
        self.apply_decision(decision).await
    }

    pub async fn start_play(&mut self) -> Result<sf_contracts::OpsSnapshot> {
        let decision = self.domain.decide_start_play()?;
        self.apply_decision(decision).await
    }

    pub async fn end_play(&mut self) -> Result<sf_contracts::OpsSnapshot> {
        let decision = self.domain.decide_end_play()?;
        self.apply_decision(decision).await
    }

    pub async fn cancel_play(&mut self) -> Result<sf_contracts::OpsSnapshot> {
        let decision = self.domain.decide_cancel_play()?;
        self.apply_decision(decision).await
    }

    pub async fn reset_play(&mut self) -> Result<sf_contracts::OpsSnapshot> {
        let play_state = self
            .ops_snapshot()
            .play
            .map(|play| play.play_state)
            .ok_or_else(|| anyhow::anyhow!("no active play"))?;

        if matches!(
            play_state,
            PlayState::Created | PlayState::Prepared | PlayState::Started
        ) {
            let cancel = self.domain.decide_cancel_play()?;
            self.apply_decision(cancel).await?;
        }

        let reset = self.domain.decide_reset_play()?;
        self.apply_decision(reset).await
    }

    pub async fn override_play_score(
        &mut self,
        official_score: i64,
    ) -> Result<sf_contracts::OpsSnapshot> {
        let decision = self.domain.decide_override_play_score(official_score)?;
        self.apply_decision(decision).await
    }

    pub async fn wipe_operational_data(&mut self) -> Result<sf_contracts::OpsSnapshot> {
        self.journal.clear_all().await?;
        self.domain = ControlDomain::new(self.game_config.clone());
        self.nodes.clear();
        self.show_state = "idle".to_string();
        self.revision = 0;

        let snapshot = self.ops_snapshot();
        let projection = self.public_projection();
        self.mirror.publish(&projection).await?;
        self.broadcast_ops_snapshot_from(snapshot.clone());
        self.ws_tx
            .send(WsServerMessage::ProjectionChanged(projection))
            .ok();
        Ok(snapshot)
    }

    pub async fn disable_target(
        &mut self,
        target_id: String,
        reason: Option<String>,
    ) -> Result<sf_contracts::OpsSnapshot> {
        let decision = self.domain.decide_disable_target(target_id, reason)?;
        self.apply_decision(decision).await
    }

    pub async fn enable_target(&mut self, target_id: String) -> Result<sf_contracts::OpsSnapshot> {
        let decision = self.domain.decide_enable_target(target_id)?;
        self.apply_decision(decision).await
    }

    pub async fn acknowledge_fault(
        &mut self,
        fault_id: String,
        operator_id: String,
    ) -> Result<sf_contracts::OpsSnapshot> {
        let decision = self.domain.decide_ack_fault(fault_id, operator_id)?;
        self.apply_decision(decision).await
    }

    pub async fn inject_fault(
        &mut self,
        fault_id: String,
        severity: String,
        message: String,
    ) -> Result<sf_contracts::OpsSnapshot> {
        let decision = self.domain.decide_raise_fault(fault_id, severity, message);
        self.apply_decision(decision).await
    }

    pub async fn process_sim_event(
        &mut self,
        request: DevSimEventRequest,
    ) -> Result<sf_contracts::OpsSnapshot> {
        let next_seq = self
            .nodes
            .get(&request.node_id)
            .and_then(|node| node.last_sequence)
            .unwrap_or_default()
            + 1;

        let now_ms = Utc::now().timestamp_millis() as u64;
        let frame = match request.event_type.as_str() {
            "heartbeat" => FieldFrame::build(
                1,
                request.node_id.clone(),
                next_seq,
                now_ms,
                FieldMessageType::Heartbeat,
                request.payload.unwrap_or_else(|| serde_json::json!({})),
            ),
            "raw_snapshot" => FieldFrame::build(
                1,
                request.node_id.clone(),
                next_seq,
                now_ms,
                FieldMessageType::RawSnapshot,
                request
                    .payload
                    .unwrap_or_else(|| serde_json::json!({ "raw": [] })),
            ),
            "hit_candidate" => FieldFrame::build(
                1,
                request.node_id.clone(),
                next_seq,
                now_ms,
                FieldMessageType::HitCandidate,
                serde_json::json!({
                    "target_id": request.target_id.unwrap_or_else(|| "t01".to_string()),
                    "sensor_value": 1
                }),
            ),
            "fault" => FieldFrame::build(
                1,
                request.node_id.clone(),
                next_seq,
                now_ms,
                FieldMessageType::Fault,
                request
                    .payload
                    .unwrap_or_else(|| serde_json::json!({ "message": "fault" })),
            ),
            other => anyhow::bail!("unsupported sim event type {other}"),
        };
        frame.validate()?;
        self.note_node_seen(frame.node_id.clone(), frame.msg_seq)
            .await?;

        match frame.message_type {
            FieldMessageType::Heartbeat => {
                self.emit_telemetry(
                    TelemetrySource {
                        kind: "target-node".to_string(),
                        node_id: frame.node_id.clone(),
                    },
                    TelemetryEventPayload::FieldHeartbeat {
                        monotonic_ms: frame.monotonic_ms,
                    },
                )
                .await?;
            }
            FieldMessageType::RawSnapshot => {
                self.emit_telemetry(
                    TelemetrySource {
                        kind: "target-node".to_string(),
                        node_id: frame.node_id.clone(),
                    },
                    TelemetryEventPayload::FieldRawSnapshot {
                        payload: frame.payload.clone(),
                    },
                )
                .await?;
            }
            FieldMessageType::HitCandidate => {
                let candidate = frame
                    .hit_candidate()?
                    .context("missing hit candidate payload")?;
                let decision = self.domain.decide_hit_candidate(candidate.target_id)?;
                self.apply_decision(decision).await?;
            }
            FieldMessageType::Fault => {
                let decision = self.domain.decide_raise_fault(
                    format!("fault_{}", frame.node_id),
                    "warning".to_string(),
                    "simulated field fault".to_string(),
                );
                self.apply_decision(decision).await?;
            }
            FieldMessageType::ResetAck => {}
        }

        Ok(self.ops_snapshot())
    }

    pub async fn events_for_play(
        &self,
        play_id: &str,
    ) -> Result<Vec<sf_contracts::AuthoritativeEventEnvelope>> {
        self.journal.events_for_play(play_id).await
    }

    pub async fn replay_play(&self, play_id: &str) -> Result<sf_contracts::ReplayReport> {
        self.journal.replay_play(play_id).await
    }

    pub async fn recent_telemetry(
        &self,
        limit: i64,
    ) -> Result<Vec<sf_contracts::TelemetryEventEnvelope>> {
        self.journal.recent_telemetry(limit).await
    }

    pub fn active_config(&self) -> sf_contracts::ActiveConfigSummary {
        self.domain.config_summary()
    }

    pub async fn refresh_node_health(&mut self) -> Result<bool> {
        self.refresh_node_health_at(Utc::now()).await
    }

    pub(crate) async fn refresh_node_health_at(&mut self, now: DateTime<Utc>) -> Result<bool> {
        let mut transitions = Vec::new();
        for node in self.nodes.values_mut() {
            let next_status = self
                .node_health_policy
                .classify(now.signed_duration_since(node.last_seen_at));
            if node.status != next_status {
                node.status = next_status.clone();
                transitions.push((node.node_id.clone(), next_status));
            }
        }

        for (node_id, status) in &transitions {
            self.emit_node_health_change(node_id.clone(), status.clone())
                .await?;
        }

        if !transitions.is_empty() {
            self.broadcast_ops_snapshot();
        }

        Ok(!transitions.is_empty())
    }

    async fn note_node_seen(&mut self, node_id: String, last_sequence: u64) -> Result<()> {
        let now = Utc::now();
        let mut status_transition = None;
        let criticality = self.node_criticality_for(&node_id);

        match self.nodes.get_mut(&node_id) {
            Some(node) => {
                node.last_seen_at = now;
                node.last_sequence = Some(last_sequence);
                if node.status != NodeHealthStatus::Healthy {
                    node.status = NodeHealthStatus::Healthy;
                    status_transition = Some(NodeHealthStatus::Healthy);
                }
            }
            None => {
                self.nodes.insert(
                    node_id.clone(),
                    NodeHealthRecord {
                        node_id: node_id.clone(),
                        status: NodeHealthStatus::Healthy,
                        criticality,
                        last_seen_at: now,
                        last_sequence: Some(last_sequence),
                    },
                );
                status_transition = Some(NodeHealthStatus::Healthy);
            }
        }

        if let Some(status) = status_transition {
            self.emit_node_health_change(node_id, status).await?;
        }

        self.broadcast_ops_snapshot();
        Ok(())
    }

    async fn apply_decision(
        &mut self,
        decision: DomainDecision,
    ) -> Result<sf_contracts::OpsSnapshot> {
        let previous_score = self.domain.current_score();
        let event = self
            .journal
            .append_authoritative(AuthoritativeDraft {
                stream_id: decision.stream_id,
                play_id: decision.play_id,
                correlation_id: None,
                causation_id: None,
                producer: self.producer.clone(),
                config_bundle_id: self.config_bundle_id.clone(),
                payload: decision.payload.clone(),
            })
            .await?;
        self.revision = event.journal_offset;
        self.domain.apply(&event.payload, &event.recorded_at);

        if let Some(cue) = self.domain.build_show_cue(&event.payload) {
            self.show_state = cue.clone();
            self.emit_telemetry(
                TelemetrySource {
                    kind: "show-engine".to_string(),
                    node_id: self.producer.node_id.clone(),
                },
                TelemetryEventPayload::ShowCueTriggered {
                    cue,
                    play_id: event.play_id.clone(),
                    target_id: extract_target_id(&event),
                },
            )
            .await?;
        }

        if self.domain.current_score() != previous_score {
            if let Some(play_id) = self.domain.current_play_id() {
                self.emit_telemetry(
                    TelemetrySource {
                        kind: "projection".to_string(),
                        node_id: self.producer.node_id.clone(),
                    },
                    TelemetryEventPayload::ProjectionOfficialScoreChanged {
                        play_id: play_id.to_string(),
                        official_score: self.domain.current_score(),
                    },
                )
                .await?;
            }
        }

        let snapshot = self.ops_snapshot();
        self.ws_tx
            .send(WsServerMessage::JournalAppended(event.clone()))
            .ok();
        self.broadcast_ops_snapshot_from(snapshot.clone());
        self.publish_projection().await?;
        Ok(snapshot)
    }

    async fn publish_projection(&mut self) -> Result<()> {
        let projection = self.public_projection();
        let result = self.mirror.publish(&projection).await?;
        self.ws_tx
            .send(WsServerMessage::ProjectionChanged(projection.clone()))
            .ok();

        self.emit_telemetry(
            TelemetrySource {
                kind: "mirror".to_string(),
                node_id: self.producer.node_id.clone(),
            },
            TelemetryEventPayload::MirrorPublishSucceeded {
                destination: result.local_destination,
            },
        )
        .await?;

        if let Some(error) = result.firebase_error {
            self.emit_telemetry(
                TelemetrySource {
                    kind: "mirror".to_string(),
                    node_id: self.producer.node_id.clone(),
                },
                TelemetryEventPayload::MirrorPublishFailed {
                    destination: result.firebase_destination.unwrap_or_default(),
                    error,
                },
            )
            .await?;
        }

        Ok(())
    }

    async fn emit_telemetry(
        &mut self,
        source: TelemetrySource,
        payload: TelemetryEventPayload,
    ) -> Result<TelemetryEventEnvelope> {
        let event = self
            .journal
            .append_telemetry(TelemetryDraft { source, payload })
            .await?;
        self.ws_tx
            .send(WsServerMessage::TelemetryAppended(event.clone()))
            .ok();
        Ok(event)
    }

    async fn emit_node_health_change(
        &mut self,
        node_id: String,
        status: NodeHealthStatus,
    ) -> Result<()> {
        self.emit_telemetry(
            TelemetrySource {
                kind: "health-monitor".to_string(),
                node_id,
            },
            TelemetryEventPayload::NodeHealthChanged { status },
        )
        .await
        .map(|_| ())
    }

    fn node_snapshots(&self) -> Vec<NodeHealthSnapshot> {
        self.nodes
            .values()
            .map(|node| NodeHealthSnapshot {
                node_id: node.node_id.clone(),
                status: node.status.clone(),
                criticality: node.criticality.clone(),
                last_seen_at: node.last_seen_at.to_rfc3339(),
                last_sequence: node.last_sequence,
            })
            .collect()
    }

    fn node_criticality_for(&self, node_id: &str) -> NodeCriticality {
        if self
            .non_critical_node_prefixes
            .iter()
            .any(|prefix| !prefix.is_empty() && node_id.starts_with(prefix))
        {
            NodeCriticality::NonCritical
        } else {
            NodeCriticality::Critical
        }
    }

    fn broadcast_ops_snapshot(&self) {
        self.broadcast_ops_snapshot_from(self.ops_snapshot());
    }

    fn broadcast_ops_snapshot_from(&self, snapshot: sf_contracts::OpsSnapshot) {
        self.ws_tx
            .send(WsServerMessage::SnapshotFull(snapshot))
            .ok();
    }

    fn generate_play_id() -> String {
        format!(
            "play_{}_{}",
            Utc::now().format("%Y%m%d_%H%M%S"),
            &Uuid::new_v4().simple().to_string()[..6]
        )
    }
}

fn extract_target_id(event: &AuthoritativeEventEnvelope) -> Option<String> {
    match &event.payload {
        sf_contracts::AuthoritativeEventPayload::TargetHitConfirmed { target_id, .. } => {
            Some(target_id.clone())
        }
        _ => None,
    }
}

async fn ensure_parent_directory(path: &str) -> Result<()> {
    if let Some(parent) = Path::new(path).parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .with_context(|| format!("failed to create {}", parent.display()))?;
    }
    Ok(())
}
