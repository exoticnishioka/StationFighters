use std::collections::{BTreeMap, BTreeSet};

use sf_contracts::{
    ActiveConfigSummary, AuthoritativeEventPayload, ConfirmedHitView, FaultView, LeaderboardEntry,
    NodeHealthSnapshot, OpsSnapshot, PlaySnapshot, PlayState, PublicScoreboardProjection,
    RejectedHitView, TargetStatusView,
};
use thiserror::Error;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TargetRule {
    pub target_id: String,
    pub station_id: String,
    pub points: i64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ShowConfig {
    pub play_created_cue: String,
    pub play_started_cue: String,
    pub hit_confirmed_cue: String,
    pub play_ended_cue: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GameConfig {
    pub bundle_id: String,
    pub bundle_version: String,
    pub targets: BTreeMap<String, TargetRule>,
    pub show: ShowConfig,
}

#[derive(Clone, Debug, PartialEq)]
pub struct DomainDecision {
    pub stream_id: String,
    pub play_id: Option<String>,
    pub payload: AuthoritativeEventPayload,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct FaultState {
    fault_id: String,
    severity: String,
    message: String,
    acknowledged_by: Option<String>,
    status: String,
    raised_at: String,
    updated_at: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct PlayAggregate {
    play_id: String,
    player_name: String,
    registration_number: u32,
    play_state: PlayState,
    official_score: i64,
    confirmed_hits: Vec<ConfirmedHitView>,
    rejected_hits: Vec<RejectedHitView>,
    confirmed_targets: BTreeSet<String>,
    started_at: Option<String>,
    ended_at: Option<String>,
    config_bundle_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ControlDomain {
    config: GameConfig,
    current_play: Option<PlayAggregate>,
    queued_player_name: Option<String>,
    disabled_targets: BTreeSet<String>,
    faults: BTreeMap<String, FaultState>,
    leaderboard: Vec<LeaderboardEntry>,
    next_registration_number: u32,
}

#[derive(Debug, Error)]
pub enum DomainError {
    #[error("a play is already active")]
    PlayAlreadyExists,
    #[error("no active play")]
    NoActivePlay,
    #[error("play is not in the expected state")]
    InvalidPlayState,
    #[error("unknown target {0}")]
    UnknownTarget(String),
    #[error("fault {0} not found")]
    FaultNotFound(String),
    #[error("score must be non-negative")]
    NegativeScore,
    #[error("player name must not be empty")]
    EmptyPlayerName,
    #[error("no queued next group")]
    NoQueuedPlayer,
}

impl ControlDomain {
    pub fn new(config: GameConfig) -> Self {
        Self {
            config,
            current_play: None,
            queued_player_name: None,
            disabled_targets: BTreeSet::new(),
            faults: BTreeMap::new(),
            leaderboard: Vec::new(),
            next_registration_number: 1,
        }
    }

    pub fn config_summary(&self) -> ActiveConfigSummary {
        let targets = self
            .config
            .targets
            .values()
            .map(|rule| {
                let enabled = !self.disabled_targets.contains(&rule.target_id);
                (
                    rule.target_id.clone(),
                    TargetStatusView {
                        target_id: rule.target_id.clone(),
                        station_id: rule.station_id.clone(),
                        points: rule.points,
                        enabled,
                    },
                )
            })
            .collect();

        ActiveConfigSummary {
            bundle_id: self.config.bundle_id.clone(),
            bundle_version: self.config.bundle_version.clone(),
            targets,
        }
    }

    pub fn current_play_id(&self) -> Option<&str> {
        self.current_play.as_ref().map(|play| play.play_id.as_str())
    }

    pub fn current_score(&self) -> i64 {
        self.current_play
            .as_ref()
            .map(|play| play.official_score)
            .unwrap_or_default()
    }

    pub fn next_registration_number(&self) -> u32 {
        self.next_registration_number
    }

    pub fn queued_player_name(&self) -> Option<&str> {
        self.queued_player_name.as_deref()
    }

    pub fn decide_activate_config(&self) -> DomainDecision {
        DomainDecision {
            stream_id: "config/active".to_string(),
            play_id: None,
            payload: AuthoritativeEventPayload::ConfigBundleActivated {
                bundle_id: self.config.bundle_id.clone(),
                bundle_version: self.config.bundle_version.clone(),
            },
        }
    }

    pub fn decide_create_play(
        &self,
        play_id: String,
        player_name: String,
    ) -> Result<DomainDecision, DomainError> {
        if self.current_play.is_some() {
            return Err(DomainError::PlayAlreadyExists);
        }

        let normalized_player_name = player_name.trim().to_string();
        if normalized_player_name.is_empty() {
            return Err(DomainError::EmptyPlayerName);
        }

        Ok(DomainDecision {
            stream_id: format!("play/{play_id}"),
            play_id: Some(play_id.clone()),
            payload: AuthoritativeEventPayload::PlayCreated {
                play_id,
                player_name: normalized_player_name,
            },
        })
    }

    pub fn decide_queue_next_group(
        &self,
        player_name: String,
    ) -> Result<DomainDecision, DomainError> {
        let normalized_player_name = player_name.trim().to_string();
        if normalized_player_name.is_empty() {
            return Err(DomainError::EmptyPlayerName);
        }

        Ok(DomainDecision {
            stream_id: "ops/next-group".to_string(),
            play_id: None,
            payload: AuthoritativeEventPayload::NextGroupQueued {
                player_name: normalized_player_name,
            },
        })
    }

    pub fn decide_clear_next_group(&self) -> Result<DomainDecision, DomainError> {
        if self.queued_player_name.is_none() {
            return Err(DomainError::NoQueuedPlayer);
        }

        Ok(DomainDecision {
            stream_id: "ops/next-group".to_string(),
            play_id: None,
            payload: AuthoritativeEventPayload::NextGroupCleared {},
        })
    }

    pub fn decide_prepare_play(&self) -> Result<DomainDecision, DomainError> {
        let play = self
            .current_play
            .as_ref()
            .ok_or(DomainError::NoActivePlay)?;
        if play.play_state != PlayState::Created {
            return Err(DomainError::InvalidPlayState);
        }
        Ok(DomainDecision {
            stream_id: format!("play/{}", play.play_id),
            play_id: Some(play.play_id.clone()),
            payload: AuthoritativeEventPayload::PlayPrepared {
                play_id: play.play_id.clone(),
            },
        })
    }

    pub fn decide_start_play(&self) -> Result<DomainDecision, DomainError> {
        let play = self
            .current_play
            .as_ref()
            .ok_or(DomainError::NoActivePlay)?;
        if play.play_state != PlayState::Prepared {
            return Err(DomainError::InvalidPlayState);
        }
        Ok(DomainDecision {
            stream_id: format!("play/{}", play.play_id),
            play_id: Some(play.play_id.clone()),
            payload: AuthoritativeEventPayload::PlayStarted {
                play_id: play.play_id.clone(),
            },
        })
    }

    pub fn decide_end_play(&self) -> Result<DomainDecision, DomainError> {
        let play = self
            .current_play
            .as_ref()
            .ok_or(DomainError::NoActivePlay)?;
        if play.play_state != PlayState::Started {
            return Err(DomainError::InvalidPlayState);
        }
        Ok(DomainDecision {
            stream_id: format!("play/{}", play.play_id),
            play_id: Some(play.play_id.clone()),
            payload: AuthoritativeEventPayload::PlayEnded {
                play_id: play.play_id.clone(),
                final_score: play.official_score,
            },
        })
    }

    pub fn decide_cancel_play(&self) -> Result<DomainDecision, DomainError> {
        let play = self
            .current_play
            .as_ref()
            .ok_or(DomainError::NoActivePlay)?;
        if matches!(play.play_state, PlayState::Ended | PlayState::Cancelled) {
            return Err(DomainError::InvalidPlayState);
        }
        Ok(DomainDecision {
            stream_id: format!("play/{}", play.play_id),
            play_id: Some(play.play_id.clone()),
            payload: AuthoritativeEventPayload::PlayCancelled {
                play_id: play.play_id.clone(),
                reason: "operator_cancelled".to_string(),
            },
        })
    }

    pub fn decide_reset_play(&self) -> Result<DomainDecision, DomainError> {
        let play = self
            .current_play
            .as_ref()
            .ok_or(DomainError::NoActivePlay)?;
        if !matches!(
            play.play_state,
            PlayState::Ended | PlayState::Faulted | PlayState::Cancelled
        ) {
            return Err(DomainError::InvalidPlayState);
        }
        Ok(DomainDecision {
            stream_id: format!("play/{}", play.play_id),
            play_id: Some(play.play_id.clone()),
            payload: AuthoritativeEventPayload::PlayReset {
                play_id: play.play_id.clone(),
            },
        })
    }

    pub fn decide_override_play_score(
        &self,
        official_score: i64,
    ) -> Result<DomainDecision, DomainError> {
        if official_score < 0 {
            return Err(DomainError::NegativeScore);
        }

        let play = self
            .current_play
            .as_ref()
            .ok_or(DomainError::NoActivePlay)?;
        if play.play_state == PlayState::Cancelled {
            return Err(DomainError::InvalidPlayState);
        }

        Ok(DomainDecision {
            stream_id: format!("play/{}", play.play_id),
            play_id: Some(play.play_id.clone()),
            payload: AuthoritativeEventPayload::PlayScoreOverridden {
                play_id: play.play_id.clone(),
                previous_score: play.official_score,
                official_score,
            },
        })
    }

    pub fn decide_disable_target(
        &self,
        target_id: String,
        reason: Option<String>,
    ) -> Result<DomainDecision, DomainError> {
        if !self.config.targets.contains_key(&target_id) {
            return Err(DomainError::UnknownTarget(target_id));
        }
        Ok(DomainDecision {
            stream_id: format!("target/{target_id}"),
            play_id: self.current_play.as_ref().map(|play| play.play_id.clone()),
            payload: AuthoritativeEventPayload::TargetDisabled { target_id, reason },
        })
    }

    pub fn decide_enable_target(&self, target_id: String) -> Result<DomainDecision, DomainError> {
        if !self.config.targets.contains_key(&target_id) {
            return Err(DomainError::UnknownTarget(target_id));
        }
        Ok(DomainDecision {
            stream_id: format!("target/{target_id}"),
            play_id: self.current_play.as_ref().map(|play| play.play_id.clone()),
            payload: AuthoritativeEventPayload::TargetEnabled { target_id },
        })
    }

    pub fn decide_ack_fault(
        &self,
        fault_id: String,
        acknowledged_by: String,
    ) -> Result<DomainDecision, DomainError> {
        if !self.faults.contains_key(&fault_id) {
            return Err(DomainError::FaultNotFound(fault_id));
        }
        Ok(DomainDecision {
            stream_id: format!("fault/{fault_id}"),
            play_id: self.current_play.as_ref().map(|play| play.play_id.clone()),
            payload: AuthoritativeEventPayload::FaultAcknowledged {
                fault_id,
                acknowledged_by,
            },
        })
    }

    pub fn decide_raise_fault(
        &self,
        fault_id: String,
        severity: String,
        message: String,
    ) -> DomainDecision {
        DomainDecision {
            stream_id: format!("fault/{fault_id}"),
            play_id: self.current_play.as_ref().map(|play| play.play_id.clone()),
            payload: AuthoritativeEventPayload::FaultRaised {
                fault_id,
                severity,
                message,
            },
        }
    }

    pub fn decide_hit_candidate(&self, target_id: String) -> Result<DomainDecision, DomainError> {
        let target = self
            .config
            .targets
            .get(&target_id)
            .ok_or_else(|| DomainError::UnknownTarget(target_id.clone()))?;

        let active_play = self.current_play.as_ref();
        let play_id = active_play.map(|play| play.play_id.clone());

        let payload = if let Some(play) = active_play {
            if play.play_state != PlayState::Started {
                AuthoritativeEventPayload::TargetHitRejected {
                    play_id,
                    target_id,
                    station_id: Some(target.station_id.clone()),
                    reason: "play_not_started".to_string(),
                }
            } else if self.disabled_targets.contains(&target.target_id) {
                AuthoritativeEventPayload::TargetHitRejected {
                    play_id,
                    target_id,
                    station_id: Some(target.station_id.clone()),
                    reason: "target_disabled".to_string(),
                }
            } else if play.confirmed_targets.contains(&target.target_id) {
                AuthoritativeEventPayload::TargetHitRejected {
                    play_id,
                    target_id,
                    station_id: Some(target.station_id.clone()),
                    reason: "already_scored".to_string(),
                }
            } else {
                AuthoritativeEventPayload::TargetHitConfirmed {
                    play_id: play.play_id.clone(),
                    target_id,
                    station_id: target.station_id.clone(),
                    points_awarded: target.points,
                    policy: "once_per_play".to_string(),
                }
            }
        } else {
            AuthoritativeEventPayload::TargetHitRejected {
                play_id: None,
                target_id,
                station_id: Some(target.station_id.clone()),
                reason: "no_active_play".to_string(),
            }
        };

        let stream_id = if let Some(play_id) = self.current_play_id() {
            format!("play/{play_id}")
        } else {
            "play/unassigned".to_string()
        };

        Ok(DomainDecision {
            stream_id,
            play_id: self.current_play.as_ref().map(|play| play.play_id.clone()),
            payload,
        })
    }

    pub fn apply(&mut self, payload: &AuthoritativeEventPayload, recorded_at: &str) {
        match payload {
            AuthoritativeEventPayload::ConfigBundleActivated { .. } => {}
            AuthoritativeEventPayload::NextGroupQueued { player_name } => {
                self.queued_player_name = Some(player_name.trim().to_string());
            }
            AuthoritativeEventPayload::NextGroupCleared {} => {
                self.queued_player_name = None;
            }
            AuthoritativeEventPayload::PlayCreated {
                play_id,
                player_name,
            } => {
                let registration_number = self.next_registration_number;
                self.next_registration_number = self.next_registration_number.saturating_add(1);
                self.queued_player_name = None;
                self.current_play = Some(PlayAggregate {
                    play_id: play_id.clone(),
                    player_name: player_name.clone(),
                    registration_number,
                    play_state: PlayState::Created,
                    official_score: 0,
                    confirmed_hits: Vec::new(),
                    rejected_hits: Vec::new(),
                    confirmed_targets: BTreeSet::new(),
                    started_at: None,
                    ended_at: None,
                    config_bundle_id: self.config.bundle_id.clone(),
                });
            }
            AuthoritativeEventPayload::PlayPrepared { .. } => {
                if let Some(play) = self.current_play.as_mut() {
                    play.play_state = PlayState::Prepared;
                }
            }
            AuthoritativeEventPayload::PlayStarted { .. } => {
                if let Some(play) = self.current_play.as_mut() {
                    play.play_state = PlayState::Started;
                    play.started_at = Some(recorded_at.to_string());
                }
            }
            AuthoritativeEventPayload::PlayEnded { final_score, .. } => {
                if let Some(play) = self.current_play.as_mut() {
                    play.play_state = PlayState::Ended;
                    play.official_score = *final_score;
                    play.ended_at = Some(recorded_at.to_string());
                    self.leaderboard.push(LeaderboardEntry {
                        play_id: play.play_id.clone(),
                        player_name: play.player_name.clone(),
                        registration_number: play.registration_number,
                        official_score: play.official_score,
                        ended_at: recorded_at.to_string(),
                    });
                    self.leaderboard
                        .sort_by(|left, right| right.official_score.cmp(&left.official_score));
                    self.leaderboard.truncate(10);
                }
            }
            AuthoritativeEventPayload::PlayReset { .. } => {
                self.current_play = None;
            }
            AuthoritativeEventPayload::PlayScoreOverridden { official_score, .. } => {
                let mut ended_leaderboard_update: Option<(String, String, u32, String)> = None;
                if let Some(play) = self.current_play.as_mut() {
                    play.official_score = *official_score;

                    if play.play_state == PlayState::Ended {
                        ended_leaderboard_update = Some((
                            play.play_id.clone(),
                            play.player_name.clone(),
                            play.registration_number,
                            play.ended_at
                                .clone()
                                .unwrap_or_else(|| recorded_at.to_string()),
                        ));
                    }
                }

                if let Some((play_id, player_name, registration_number, ended_at)) =
                    ended_leaderboard_update
                {
                    if let Some(entry) = self
                        .leaderboard
                        .iter_mut()
                        .find(|entry| entry.play_id == play_id)
                    {
                        entry.official_score = *official_score;
                        entry.registration_number = registration_number;
                        entry.ended_at = ended_at.clone();
                    } else {
                        self.leaderboard.push(LeaderboardEntry {
                            play_id,
                            player_name,
                            registration_number,
                            official_score: *official_score,
                            ended_at,
                        });
                    }
                    self.leaderboard
                        .sort_by(|left, right| right.official_score.cmp(&left.official_score));
                    self.leaderboard.truncate(10);
                }
            }
            AuthoritativeEventPayload::PlayCancelled { .. } => {
                if let Some(play) = self.current_play.as_mut() {
                    play.play_state = PlayState::Cancelled;
                }
            }
            AuthoritativeEventPayload::TargetHitConfirmed {
                target_id,
                station_id,
                points_awarded,
                ..
            } => {
                if let Some(play) = self.current_play.as_mut() {
                    play.official_score += *points_awarded;
                    play.confirmed_targets.insert(target_id.clone());
                    play.confirmed_hits.push(ConfirmedHitView {
                        target_id: target_id.clone(),
                        station_id: station_id.clone(),
                        points_awarded: *points_awarded,
                        recorded_at: recorded_at.to_string(),
                    });
                }
            }
            AuthoritativeEventPayload::TargetHitRejected {
                target_id,
                station_id,
                reason,
                ..
            } => {
                if let Some(play) = self.current_play.as_mut() {
                    play.rejected_hits.push(RejectedHitView {
                        target_id: target_id.clone(),
                        station_id: station_id.clone(),
                        reason: reason.clone(),
                        recorded_at: recorded_at.to_string(),
                    });
                }
            }
            AuthoritativeEventPayload::TargetEnabled { target_id } => {
                self.disabled_targets.remove(target_id);
            }
            AuthoritativeEventPayload::TargetDisabled { target_id, .. } => {
                self.disabled_targets.insert(target_id.clone());
            }
            AuthoritativeEventPayload::FaultRaised {
                fault_id,
                severity,
                message,
            } => {
                self.faults.insert(
                    fault_id.clone(),
                    FaultState {
                        fault_id: fault_id.clone(),
                        severity: severity.clone(),
                        message: message.clone(),
                        acknowledged_by: None,
                        status: "raised".to_string(),
                        raised_at: recorded_at.to_string(),
                        updated_at: recorded_at.to_string(),
                    },
                );
                if let Some(play) = self.current_play.as_mut() {
                    play.play_state = PlayState::Faulted;
                }
            }
            AuthoritativeEventPayload::FaultAcknowledged {
                fault_id,
                acknowledged_by,
            } => {
                if let Some(fault) = self.faults.get_mut(fault_id) {
                    fault.acknowledged_by = Some(acknowledged_by.clone());
                    fault.status = "acknowledged".to_string();
                    fault.updated_at = recorded_at.to_string();
                }
            }
            AuthoritativeEventPayload::FaultCleared { fault_id } => {
                self.faults.remove(fault_id);
            }
        }
    }

    pub fn build_ops_snapshot(
        &self,
        revision: i64,
        nodes: Vec<NodeHealthSnapshot>,
        updated_at: String,
    ) -> OpsSnapshot {
        let play = self.current_play.as_ref().map(|play| PlaySnapshot {
            play_id: play.play_id.clone(),
            player_name: play.player_name.clone(),
            registration_number: play.registration_number,
            play_state: play.play_state.clone(),
            official_score: play.official_score,
            confirmed_hits: play.confirmed_hits.clone(),
            rejected_hits: play.rejected_hits.clone(),
            last_confirmed_hit: play.confirmed_hits.last().cloned(),
            started_at: play.started_at.clone(),
            ended_at: play.ended_at.clone(),
            config_bundle_id: play.config_bundle_id.clone(),
        });

        let targets = self
            .config
            .targets
            .values()
            .map(|target| TargetStatusView {
                target_id: target.target_id.clone(),
                station_id: target.station_id.clone(),
                points: target.points,
                enabled: !self.disabled_targets.contains(&target.target_id),
            })
            .collect();

        let faults = self
            .faults
            .values()
            .map(|fault| FaultView {
                fault_id: fault.fault_id.clone(),
                severity: fault.severity.clone(),
                message: fault.message.clone(),
                acknowledged_by: fault.acknowledged_by.clone(),
                status: fault.status.clone(),
                raised_at: fault.raised_at.clone(),
                updated_at: fault.updated_at.clone(),
            })
            .collect();

        OpsSnapshot {
            schema_version: sf_contracts::SCHEMA_VERSION.to_string(),
            config_bundle_id: self.config.bundle_id.clone(),
            revision,
            next_registration_number: self.next_registration_number,
            queued_player_name: self.queued_player_name.clone(),
            play,
            targets,
            faults,
            nodes,
            leaderboard: self.leaderboard.clone(),
            updated_at,
        }
    }

    pub fn build_public_projection(
        &self,
        updated_at: String,
        show_state: String,
    ) -> PublicScoreboardProjection {
        let (play_id, player_name, play_state, official_score, last_confirmed_hit) =
            if let Some(play) = self.current_play.as_ref() {
                (
                    Some(play.play_id.clone()),
                    Some(play.player_name.clone()),
                    play.play_state.clone(),
                    play.official_score,
                    play.confirmed_hits.last().cloned(),
                )
            } else {
                (None, None, PlayState::Idle, 0, None)
            };

        PublicScoreboardProjection {
            schema_version: sf_contracts::SCHEMA_VERSION.to_string(),
            play_id,
            player_name,
            play_state,
            official_score,
            last_confirmed_hit,
            leaderboard: self.leaderboard.clone(),
            show_state,
            updated_at,
        }
    }

    pub fn build_show_cue(&self, payload: &AuthoritativeEventPayload) -> Option<String> {
        match payload {
            AuthoritativeEventPayload::PlayCreated { .. } => {
                Some(self.config.show.play_created_cue.clone())
            }
            AuthoritativeEventPayload::PlayStarted { .. } => {
                Some(self.config.show.play_started_cue.clone())
            }
            AuthoritativeEventPayload::TargetHitConfirmed { .. } => {
                Some(self.config.show.hit_confirmed_cue.clone())
            }
            AuthoritativeEventPayload::PlayEnded { .. } => {
                Some(self.config.show.play_ended_cue.clone())
            }
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_config() -> GameConfig {
        let mut targets = BTreeMap::new();
        targets.insert(
            "t01".to_string(),
            TargetRule {
                target_id: "t01".to_string(),
                station_id: "station-a".to_string(),
                points: 100,
            },
        );
        GameConfig {
            bundle_id: "festival_v1".to_string(),
            bundle_version: "1.0.0".to_string(),
            targets,
            show: ShowConfig {
                play_created_cue: "play-created".to_string(),
                play_started_cue: "play-started".to_string(),
                hit_confirmed_cue: "hit-confirmed".to_string(),
                play_ended_cue: "play-ended".to_string(),
            },
        }
    }

    #[test]
    fn scores_only_once_per_play() {
        let mut domain = ControlDomain::new(test_config());
        let created = domain
            .decide_create_play("play-1".to_string(), "Alice".to_string())
            .expect("create");
        domain.apply(&created.payload, "2026-01-01T00:00:00Z");
        let prepared = domain.decide_prepare_play().expect("prepare");
        domain.apply(&prepared.payload, "2026-01-01T00:00:01Z");
        let started = domain.decide_start_play().expect("start");
        domain.apply(&started.payload, "2026-01-01T00:00:02Z");

        let first = domain
            .decide_hit_candidate("t01".to_string())
            .expect("candidate");
        assert!(matches!(
            first.payload,
            AuthoritativeEventPayload::TargetHitConfirmed { .. }
        ));
        domain.apply(&first.payload, "2026-01-01T00:00:03Z");

        let second = domain
            .decide_hit_candidate("t01".to_string())
            .expect("candidate");
        assert!(matches!(
            second.payload,
            AuthoritativeEventPayload::TargetHitRejected { .. }
        ));
    }

    #[test]
    fn cancels_active_play_before_end() {
        let mut domain = ControlDomain::new(test_config());
        let created = domain
            .decide_create_play("play-1".to_string(), "Alice".to_string())
            .expect("create");
        domain.apply(&created.payload, "2026-01-01T00:00:00Z");
        let prepared = domain.decide_prepare_play().expect("prepare");
        domain.apply(&prepared.payload, "2026-01-01T00:00:01Z");

        let cancelled = domain.decide_cancel_play().expect("cancel");
        assert!(matches!(
            cancelled.payload,
            AuthoritativeEventPayload::PlayCancelled { .. }
        ));
        domain.apply(&cancelled.payload, "2026-01-01T00:00:02Z");

        let projection =
            domain.build_public_projection("2026-01-01T00:00:02Z".to_string(), "idle".to_string());
        assert_eq!(projection.player_name.as_deref(), Some("Alice"));
        assert_eq!(projection.play_state, PlayState::Cancelled);
    }

    #[test]
    fn overrides_score_and_updates_leaderboard_after_end() {
        let mut domain = ControlDomain::new(test_config());
        let created = domain
            .decide_create_play("play-1".to_string(), "Alice".to_string())
            .expect("create");
        domain.apply(&created.payload, "2026-01-01T00:00:00Z");
        let prepared = domain.decide_prepare_play().expect("prepare");
        domain.apply(&prepared.payload, "2026-01-01T00:00:01Z");
        let started = domain.decide_start_play().expect("start");
        domain.apply(&started.payload, "2026-01-01T00:00:02Z");
        let first = domain
            .decide_hit_candidate("t01".to_string())
            .expect("candidate");
        domain.apply(&first.payload, "2026-01-01T00:00:03Z");

        let ended = domain.decide_end_play().expect("end");
        domain.apply(&ended.payload, "2026-01-01T00:00:04Z");

        let overridden = domain
            .decide_override_play_score(300)
            .expect("override score");
        assert!(matches!(
            overridden.payload,
            AuthoritativeEventPayload::PlayScoreOverridden { .. }
        ));
        domain.apply(&overridden.payload, "2026-01-01T00:00:05Z");

        let projection =
            domain.build_public_projection("2026-01-01T00:00:05Z".to_string(), "idle".to_string());
        assert_eq!(projection.official_score, 300);
        assert_eq!(projection.leaderboard[0].official_score, 300);
    }

    #[test]
    fn assigns_registration_numbers_from_play_creation_order() {
        let mut domain = ControlDomain::new(test_config());

        let created = domain
            .decide_create_play("play-1".to_string(), " Alice ".to_string())
            .expect("create");
        domain.apply(&created.payload, "2026-01-01T00:00:00Z");

        let snapshot = domain.build_ops_snapshot(1, Vec::new(), "2026-01-01T00:00:00Z".to_string());
        assert_eq!(
            snapshot.play.as_ref().expect("active play").player_name,
            "Alice"
        );
        assert_eq!(
            snapshot
                .play
                .as_ref()
                .expect("active play")
                .registration_number,
            1
        );
        assert_eq!(snapshot.next_registration_number, 2);

        let cancelled = domain.decide_cancel_play().expect("cancel");
        domain.apply(&cancelled.payload, "2026-01-01T00:00:01Z");
        let reset = domain.decide_reset_play().expect("reset");
        domain.apply(&reset.payload, "2026-01-01T00:00:02Z");

        let created_again = domain
            .decide_create_play("play-2".to_string(), "Bob".to_string())
            .expect("create again");
        domain.apply(&created_again.payload, "2026-01-01T00:00:03Z");

        let second_snapshot =
            domain.build_ops_snapshot(2, Vec::new(), "2026-01-01T00:00:03Z".to_string());
        assert_eq!(
            second_snapshot
                .play
                .as_ref()
                .expect("second active play")
                .registration_number,
            2
        );
        assert_eq!(second_snapshot.next_registration_number, 3);
    }

    #[test]
    fn queues_next_group_without_consuming_registration_number() {
        let mut domain = ControlDomain::new(test_config());

        let queued = domain
            .decide_queue_next_group("  Tanaka Group  ".to_string())
            .expect("queue next group");
        domain.apply(&queued.payload, "2026-01-01T00:00:00Z");

        let snapshot = domain.build_ops_snapshot(1, Vec::new(), "2026-01-01T00:00:00Z".to_string());
        assert_eq!(snapshot.next_registration_number, 1);
        assert_eq!(snapshot.queued_player_name.as_deref(), Some("Tanaka Group"));

        let created = domain
            .decide_create_play("play-1".to_string(), "Tanaka Group".to_string())
            .expect("create queued group");
        domain.apply(&created.payload, "2026-01-01T00:00:01Z");

        let created_snapshot =
            domain.build_ops_snapshot(2, Vec::new(), "2026-01-01T00:00:01Z".to_string());
        assert_eq!(
            created_snapshot
                .play
                .as_ref()
                .expect("active play")
                .registration_number,
            1
        );
        assert_eq!(created_snapshot.next_registration_number, 2);
        assert!(created_snapshot.queued_player_name.is_none());
    }

    #[test]
    fn clears_queued_next_group() {
        let mut domain = ControlDomain::new(test_config());

        let queued = domain
            .decide_queue_next_group("Queue Target".to_string())
            .expect("queue");
        domain.apply(&queued.payload, "2026-01-01T00:00:00Z");

        let cleared = domain.decide_clear_next_group().expect("clear queue");
        domain.apply(&cleared.payload, "2026-01-01T00:00:01Z");

        let snapshot = domain.build_ops_snapshot(2, Vec::new(), "2026-01-01T00:00:01Z".to_string());
        assert!(snapshot.queued_player_name.is_none());
    }

    #[test]
    fn rejects_blank_player_names() {
        let domain = ControlDomain::new(test_config());

        let error = domain
            .decide_create_play("play-1".to_string(), "   ".to_string())
            .expect_err("blank player name should fail");

        assert!(matches!(error, DomainError::EmptyPlayerName));
    }

    #[test]
    fn rejects_blank_queued_player_names() {
        let domain = ControlDomain::new(test_config());

        let error = domain
            .decide_queue_next_group("   ".to_string())
            .expect_err("blank queued player name should fail");

        assert!(matches!(error, DomainError::EmptyPlayerName));
    }
}
