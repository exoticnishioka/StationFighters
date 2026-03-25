use anyhow::{anyhow, Context, Result};
use chrono::Utc;
use sf_contracts::{
    AuthoritativeEventEnvelope, AuthoritativeEventPayload, ProducerInfo, ReplayReport,
    TelemetryEventEnvelope, TelemetryEventPayload, TelemetrySource, SCHEMA_VERSION,
};
use sqlx::{
    sqlite::{SqliteConnectOptions, SqlitePoolOptions},
    Row, SqlitePool,
};

#[derive(Clone)]
pub struct JournalStore {
    pool: SqlitePool,
}

#[derive(Clone)]
pub struct AuthoritativeDraft {
    pub stream_id: String,
    pub play_id: Option<String>,
    pub correlation_id: Option<String>,
    pub causation_id: Option<String>,
    pub producer: ProducerInfo,
    pub config_bundle_id: String,
    pub payload: AuthoritativeEventPayload,
}

#[derive(Clone)]
pub struct TelemetryDraft {
    pub source: TelemetrySource,
    pub payload: TelemetryEventPayload,
}

impl JournalStore {
    pub async fn connect(database_path: &str) -> Result<Self> {
        let options = SqliteConnectOptions::new()
            .filename(database_path)
            .create_if_missing(true);
        let pool = SqlitePoolOptions::new()
            .max_connections(5)
            .connect_with(options)
            .await
            .with_context(|| format!("failed to open sqlite database at {database_path}"))?;
        let store = Self { pool };
        store.init().await?;
        Ok(store)
    }

    async fn init(&self) -> Result<()> {
        sqlx::query("PRAGMA journal_mode = WAL;")
            .execute(&self.pool)
            .await?;
        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS journal_events (
                journal_offset INTEGER PRIMARY KEY,
                stream_id TEXT NOT NULL,
                stream_revision INTEGER NOT NULL,
                event_id TEXT NOT NULL,
                event_type TEXT NOT NULL,
                play_id TEXT NULL,
                occurred_at TEXT NOT NULL,
                recorded_at TEXT NOT NULL,
                correlation_id TEXT NULL,
                causation_id TEXT NULL,
                producer_kind TEXT NOT NULL,
                producer_node_id TEXT NOT NULL,
                config_bundle_id TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                payload_checksum TEXT NOT NULL
            );
            "#,
        )
        .execute(&self.pool)
        .await?;
        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS telemetry_events (
                telemetry_seq INTEGER PRIMARY KEY,
                event_type TEXT NOT NULL,
                observed_at TEXT NOT NULL,
                source_kind TEXT NOT NULL,
                source_node_id TEXT NOT NULL,
                payload_json TEXT NOT NULL
            );
            "#,
        )
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub async fn is_empty(&self) -> Result<bool> {
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM journal_events")
            .fetch_one(&self.pool)
            .await?;
        Ok(count == 0)
    }

    pub async fn clear_all(&self) -> Result<()> {
        let mut tx = self.pool.begin().await?;
        sqlx::query("DELETE FROM journal_events")
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM telemetry_events")
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }

    pub async fn append_authoritative(
        &self,
        draft: AuthoritativeDraft,
    ) -> Result<AuthoritativeEventEnvelope> {
        let mut tx = self.pool.begin().await?;
        let next_offset: i64 =
            sqlx::query_scalar("SELECT COALESCE(MAX(journal_offset), 0) + 1 FROM journal_events")
                .fetch_one(&mut *tx)
                .await?;
        let next_revision: i64 = sqlx::query_scalar(
            "SELECT COALESCE(MAX(stream_revision), 0) + 1 FROM journal_events WHERE stream_id = ?",
        )
        .bind(&draft.stream_id)
        .fetch_one(&mut *tx)
        .await?;

        let recorded_at = Utc::now().to_rfc3339();
        let envelope = AuthoritativeEventEnvelope {
            schema_version: SCHEMA_VERSION.to_string(),
            journal_offset: next_offset,
            stream_id: draft.stream_id.clone(),
            stream_revision: next_revision,
            event_id: format!("evt_{next_offset:08}"),
            event_type: draft.payload.event_type().to_string(),
            occurred_at: recorded_at.clone(),
            recorded_at: recorded_at.clone(),
            play_id: draft.play_id.clone(),
            correlation_id: draft.correlation_id.clone(),
            causation_id: draft.causation_id.clone(),
            producer: draft.producer.clone(),
            config_bundle_id: draft.config_bundle_id.clone(),
            payload: draft.payload.clone(),
        };

        let payload_json = serde_json::to_string(&envelope.payload)?;
        let payload_checksum = checksum(&payload_json);
        sqlx::query(
            r#"
            INSERT INTO journal_events (
                journal_offset,
                stream_id,
                stream_revision,
                event_id,
                event_type,
                play_id,
                occurred_at,
                recorded_at,
                correlation_id,
                causation_id,
                producer_kind,
                producer_node_id,
                config_bundle_id,
                payload_json,
                payload_checksum
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            "#,
        )
        .bind(envelope.journal_offset)
        .bind(&envelope.stream_id)
        .bind(envelope.stream_revision)
        .bind(&envelope.event_id)
        .bind(&envelope.event_type)
        .bind(&envelope.play_id)
        .bind(&envelope.occurred_at)
        .bind(&envelope.recorded_at)
        .bind(&envelope.correlation_id)
        .bind(&envelope.causation_id)
        .bind(&envelope.producer.kind)
        .bind(&envelope.producer.node_id)
        .bind(&envelope.config_bundle_id)
        .bind(payload_json)
        .bind(payload_checksum)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(envelope)
    }

    pub async fn append_telemetry(&self, draft: TelemetryDraft) -> Result<TelemetryEventEnvelope> {
        let mut tx = self.pool.begin().await?;
        let next_seq: i64 =
            sqlx::query_scalar("SELECT COALESCE(MAX(telemetry_seq), 0) + 1 FROM telemetry_events")
                .fetch_one(&mut *tx)
                .await?;
        let observed_at = Utc::now().to_rfc3339();
        let envelope = TelemetryEventEnvelope {
            schema_version: SCHEMA_VERSION.to_string(),
            telemetry_seq: next_seq,
            event_type: draft.payload.event_type().to_string(),
            observed_at: observed_at.clone(),
            source: draft.source,
            payload: draft.payload,
        };
        sqlx::query(
            r#"
            INSERT INTO telemetry_events (
                telemetry_seq,
                event_type,
                observed_at,
                source_kind,
                source_node_id,
                payload_json
            ) VALUES (?, ?, ?, ?, ?, ?)
            "#,
        )
        .bind(envelope.telemetry_seq)
        .bind(&envelope.event_type)
        .bind(&envelope.observed_at)
        .bind(&envelope.source.kind)
        .bind(&envelope.source.node_id)
        .bind(serde_json::to_string(&envelope.payload)?)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(envelope)
    }

    pub async fn authoritative_events(&self) -> Result<Vec<AuthoritativeEventEnvelope>> {
        let rows = sqlx::query(
            r#"
            SELECT
                journal_offset,
                stream_id,
                stream_revision,
                event_id,
                event_type,
                play_id,
                occurred_at,
                recorded_at,
                correlation_id,
                causation_id,
                producer_kind,
                producer_node_id,
                config_bundle_id,
                payload_json
            FROM journal_events
            ORDER BY journal_offset ASC
            "#,
        )
        .fetch_all(&self.pool)
        .await?;

        rows.into_iter()
            .map(|row| decode_authoritative_row(&row))
            .collect::<Result<Vec<_>>>()
    }

    pub async fn events_for_play(&self, play_id: &str) -> Result<Vec<AuthoritativeEventEnvelope>> {
        let rows = sqlx::query(
            r#"
            SELECT
                journal_offset,
                stream_id,
                stream_revision,
                event_id,
                event_type,
                play_id,
                occurred_at,
                recorded_at,
                correlation_id,
                causation_id,
                producer_kind,
                producer_node_id,
                config_bundle_id,
                payload_json
            FROM journal_events
            WHERE play_id = ?
            ORDER BY journal_offset ASC
            "#,
        )
        .bind(play_id)
        .fetch_all(&self.pool)
        .await?;

        rows.into_iter()
            .map(|row| decode_authoritative_row(&row))
            .collect::<Result<Vec<_>>>()
    }

    pub async fn recent_telemetry(&self, limit: i64) -> Result<Vec<TelemetryEventEnvelope>> {
        let rows = sqlx::query(
            r#"
            SELECT telemetry_seq, event_type, observed_at, source_kind, source_node_id, payload_json
            FROM telemetry_events
            ORDER BY telemetry_seq DESC
            LIMIT ?
            "#,
        )
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;

        rows.into_iter()
            .map(|row| {
                let payload_json: String = row.try_get("payload_json")?;
                Ok(TelemetryEventEnvelope {
                    schema_version: SCHEMA_VERSION.to_string(),
                    telemetry_seq: row.try_get("telemetry_seq")?,
                    event_type: row.try_get("event_type")?,
                    observed_at: row.try_get("observed_at")?,
                    source: TelemetrySource {
                        kind: row.try_get("source_kind")?,
                        node_id: row.try_get("source_node_id")?,
                    },
                    payload: serde_json::from_str(&payload_json)?,
                })
            })
            .collect::<Result<Vec<_>>>()
    }

    pub async fn replay_play(&self, play_id: &str) -> Result<ReplayReport> {
        let events = self.events_for_play(play_id).await?;
        if events.is_empty() {
            return Err(anyhow!("play {play_id} not found"));
        }

        let mut player_name = None;
        let mut registration_number = None;
        let mut final_state = None;
        let mut official_score = 0;
        let mut confirmed_hits = Vec::new();
        let mut rejected_hits = Vec::new();

        for event in &events {
            match &event.payload {
                AuthoritativeEventPayload::PlayCreated {
                    player_name: next_name,
                    ..
                } => {
                    let journal_offset = event.journal_offset;
                    player_name = Some(next_name.clone());
                    registration_number =
                        Some(self.registration_number_for_offset(journal_offset).await?);
                    final_state = Some(sf_contracts::PlayState::Created);
                }
                AuthoritativeEventPayload::PlayPrepared { .. } => {
                    final_state = Some(sf_contracts::PlayState::Prepared);
                }
                AuthoritativeEventPayload::PlayStarted { .. } => {
                    final_state = Some(sf_contracts::PlayState::Started);
                }
                AuthoritativeEventPayload::PlayEnded { final_score, .. } => {
                    official_score = *final_score;
                    final_state = Some(sf_contracts::PlayState::Ended);
                }
                AuthoritativeEventPayload::PlayScoreOverridden {
                    official_score: next_score,
                    ..
                } => {
                    official_score = *next_score;
                }
                AuthoritativeEventPayload::PlayReset { .. } => {
                    final_state = Some(sf_contracts::PlayState::Reset);
                }
                AuthoritativeEventPayload::PlayCancelled { .. } => {
                    final_state = Some(sf_contracts::PlayState::Cancelled);
                }
                AuthoritativeEventPayload::TargetHitConfirmed {
                    target_id,
                    station_id,
                    points_awarded,
                    ..
                } => {
                    official_score += *points_awarded;
                    confirmed_hits.push(sf_contracts::ConfirmedHitView {
                        target_id: target_id.clone(),
                        station_id: station_id.clone(),
                        points_awarded: *points_awarded,
                        recorded_at: event.recorded_at.clone(),
                    });
                }
                AuthoritativeEventPayload::TargetHitRejected {
                    target_id,
                    station_id,
                    reason,
                    ..
                } => {
                    rejected_hits.push(sf_contracts::RejectedHitView {
                        target_id: target_id.clone(),
                        station_id: station_id.clone(),
                        reason: reason.clone(),
                        recorded_at: event.recorded_at.clone(),
                    });
                }
                _ => {}
            }
        }

        Ok(ReplayReport {
            play_id: play_id.to_string(),
            player_name,
            registration_number,
            final_state,
            official_score,
            confirmed_hits,
            rejected_hits,
            authoritative_events: events,
        })
    }

    async fn registration_number_for_offset(&self, journal_offset: i64) -> Result<u32> {
        let count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM journal_events WHERE event_type = 'play.created.v1' AND journal_offset <= ?",
        )
        .bind(journal_offset)
        .fetch_one(&self.pool)
        .await?;

        u32::try_from(count).context("registration number exceeded u32 range")
    }
}

fn decode_authoritative_row(row: &sqlx::sqlite::SqliteRow) -> Result<AuthoritativeEventEnvelope> {
    let payload_json: String = row.try_get("payload_json")?;
    Ok(AuthoritativeEventEnvelope {
        schema_version: SCHEMA_VERSION.to_string(),
        journal_offset: row.try_get("journal_offset")?,
        stream_id: row.try_get("stream_id")?,
        stream_revision: row.try_get("stream_revision")?,
        event_id: row.try_get("event_id")?,
        event_type: row.try_get("event_type")?,
        play_id: row.try_get("play_id")?,
        occurred_at: row.try_get("occurred_at")?,
        recorded_at: row.try_get("recorded_at")?,
        correlation_id: row.try_get("correlation_id")?,
        causation_id: row.try_get("causation_id")?,
        producer: ProducerInfo {
            kind: row.try_get("producer_kind")?,
            node_id: row.try_get("producer_node_id")?,
        },
        config_bundle_id: row.try_get("config_bundle_id")?,
        payload: serde_json::from_str(&payload_json)?,
    })
}

fn checksum(input: &str) -> String {
    use std::hash::{Hash, Hasher};

    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    input.hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}
