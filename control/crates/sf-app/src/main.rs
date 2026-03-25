mod auth;
mod config;
mod mirror;
mod service;

use std::{net::SocketAddr, sync::Arc, time::Duration};

use anyhow::Result;
use axum::{
    extract::{
        ws::{Message, WebSocket},
        Path, Query, State, WebSocketUpgrade,
    },
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use sf_api::{
    ConfigResponse, CreatePlayRequest, DevSimEventRequest, EventsResponse, FaultInjectionRequest,
    HealthResponse, LoginRequest, LoginResponse, QueueNextGroupRequest, ReplayResponse,
    ScoreOverrideRequest, SessionResponse, TelemetryResponse, VersionResponse, WsServerMessage,
};
use tower_http::{cors::CorsLayer, trace::TraceLayer};
use tracing::{info, warn};

use crate::{
    auth::{has_scope, SessionRecord, SessionStore},
    config::load_config,
    service::{AppState, ControlService},
};

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt().with_env_filter("info").init();

    let loaded = load_config()?;
    let address: SocketAddr = format!("{}:{}", loaded.runtime.host, loaded.runtime.port).parse()?;
    let node_health_tick_ms = loaded.runtime.node_health_tick_ms;
    let service = ControlService::bootstrap(&loaded).await?;
    let app_state = AppState {
        service: Arc::new(tokio::sync::Mutex::new(service)),
        sessions: SessionStore::default(),
        operators: loaded.operators,
    };
    spawn_node_health_monitor(app_state.service.clone(), node_health_tick_ms);

    let app = build_router(app_state);

    info!("station fighters control core listening on {}", address);
    let listener = tokio::net::TcpListener::bind(address).await?;
    axum::serve(listener, app).await?;
    Ok(())
}

fn spawn_node_health_monitor(service: Arc<tokio::sync::Mutex<ControlService>>, tick_ms: u64) {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_millis(tick_ms));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        loop {
            interval.tick().await;
            let mut service = service.lock().await;
            if let Err(error) = service.refresh_node_health().await {
                warn!(error = %error, "node health refresh failed");
            }
        }
    });
}

fn build_router(app_state: AppState) -> Router {
    Router::new()
        .route("/api/v1/health", get(health))
        .route("/api/v1/version", get(version))
        .route("/api/v1/auth/login", post(login))
        .route("/api/v1/session", get(session))
        .route("/api/v1/plays", post(create_play))
        .route(
            "/api/v1/queue/next-group",
            post(queue_next_group).delete(clear_next_group),
        )
        .route("/api/v1/queue/next-group/promote", post(promote_next_group))
        .route("/api/v1/plays/current", get(current_play))
        .route("/api/v1/plays/{play_id}", get(play_report))
        .route("/api/v1/plays/{play_id}/events", get(play_events))
        .route("/api/v1/plays/{play_id}/replay", get(play_replay))
        .route("/api/v1/plays/{play_id}/prepare", post(prepare_play))
        .route("/api/v1/plays/{play_id}/start", post(start_play))
        .route("/api/v1/plays/{play_id}/end", post(end_play))
        .route("/api/v1/plays/{play_id}/cancel", post(cancel_play))
        .route("/api/v1/plays/{play_id}/reset", post(reset_play))
        .route("/api/v1/plays/{play_id}/score", post(override_play_score))
        .route(
            "/api/v1/maintenance/wipe-operational-data",
            post(wipe_operational_data),
        )
        .route("/api/v1/targets/{target_id}/disable", post(disable_target))
        .route("/api/v1/targets/{target_id}/enable", post(enable_target))
        .route("/api/v1/faults", get(faults))
        .route("/api/v1/faults/{fault_id}/acknowledge", post(ack_fault))
        .route("/api/v1/nodes", get(nodes))
        .route("/api/v1/config/active", get(active_config))
        .route("/api/v1/telemetry/recent", get(recent_telemetry))
        .route("/api/v1/dev/sim/events", post(sim_event))
        .route("/api/v1/dev/fault-injection", post(fault_injection))
        .route("/mirror/public-scoreboard.json", get(public_scoreboard))
        .route("/ws", get(websocket))
        .with_state(app_state)
        .layer(CorsLayer::permissive())
        .layer(TraceLayer::new_for_http())
}

async fn health(State(state): State<AppState>) -> Json<HealthResponse> {
    let service = state.service.lock().await;
    Json(HealthResponse {
        status: "ok".to_string(),
        revision: service.revision(),
    })
}

async fn version() -> Json<VersionResponse> {
    Json(VersionResponse {
        service: "station-fighters-control-core".to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
    })
}

async fn login(
    State(state): State<AppState>,
    Json(request): Json<LoginRequest>,
) -> Result<Json<LoginResponse>, AppError> {
    let operator_name = request.operator_name.trim();
    if operator_name.is_empty() {
        return Err(AppError::new(
            StatusCode::BAD_REQUEST,
            "operator name required",
        ));
    }

    let Some((token, session)) = state
        .sessions
        .login(
            &state.operators,
            &request.username,
            &request.password,
            operator_name,
        )
        .await
    else {
        return Err(AppError::new(
            StatusCode::UNAUTHORIZED,
            "invalid credentials",
        ));
    };

    Ok(Json(LoginResponse {
        token,
        username: session.username,
        operator_name: session.operator_name,
        scopes: session.scopes,
    }))
}

async fn session(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<SessionResponse>, AppError> {
    let session = require_scope(&state, &headers, None).await?;
    Ok(Json(SessionResponse {
        username: session.username,
        operator_name: session.operator_name,
        scopes: session.scopes,
    }))
}

async fn create_play(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(request): Json<CreatePlayRequest>,
) -> Result<Json<sf_contracts::OpsSnapshot>, AppError> {
    require_scope(&state, &headers, Some("ops")).await?;
    let mut service = state.service.lock().await;
    Ok(Json(
        service
            .create_play(request.player_name)
            .await
            .map_err(AppError::from_service_error)?,
    ))
}

async fn queue_next_group(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(request): Json<QueueNextGroupRequest>,
) -> Result<Json<sf_contracts::OpsSnapshot>, AppError> {
    require_scope(&state, &headers, Some("ops")).await?;
    let mut service = state.service.lock().await;
    Ok(Json(
        service
            .queue_next_group(request.player_name)
            .await
            .map_err(AppError::from_service_error)?,
    ))
}

async fn clear_next_group(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<sf_contracts::OpsSnapshot>, AppError> {
    require_scope(&state, &headers, Some("ops")).await?;
    let mut service = state.service.lock().await;
    Ok(Json(
        service
            .clear_next_group()
            .await
            .map_err(AppError::from_service_error)?,
    ))
}

async fn promote_next_group(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<sf_contracts::OpsSnapshot>, AppError> {
    require_scope(&state, &headers, Some("ops")).await?;
    let mut service = state.service.lock().await;
    Ok(Json(
        service
            .create_play_from_queue()
            .await
            .map_err(AppError::from_service_error)?,
    ))
}

async fn current_play(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Option<sf_contracts::PlaySnapshot>>, AppError> {
    require_any_scope(&state, &headers, &["ops", "maintenance"]).await?;
    let service = state.service.lock().await;
    Ok(Json(service.ops_snapshot().play))
}

async fn play_report(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(play_id): Path<String>,
) -> Result<Json<ReplayResponse>, AppError> {
    require_scope(&state, &headers, Some("maintenance")).await?;
    let service = state.service.lock().await;
    let report = service
        .replay_play(&play_id)
        .await
        .map_err(AppError::from_service_error)?;
    Ok(Json(ReplayResponse { report }))
}

async fn play_events(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(play_id): Path<String>,
) -> Result<Json<EventsResponse>, AppError> {
    require_scope(&state, &headers, Some("maintenance")).await?;
    let service = state.service.lock().await;
    let events = service
        .events_for_play(&play_id)
        .await
        .map_err(AppError::from_service_error)?;
    Ok(Json(EventsResponse { events }))
}

async fn play_replay(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(play_id): Path<String>,
) -> Result<Json<ReplayResponse>, AppError> {
    play_report(State(state), headers, Path(play_id)).await
}

async fn prepare_play(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(_play_id): Path<String>,
) -> Result<Json<sf_contracts::OpsSnapshot>, AppError> {
    require_scope(&state, &headers, Some("ops")).await?;
    let mut service = state.service.lock().await;
    Ok(Json(
        service
            .prepare_play()
            .await
            .map_err(AppError::from_service_error)?,
    ))
}

async fn start_play(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(_play_id): Path<String>,
) -> Result<Json<sf_contracts::OpsSnapshot>, AppError> {
    require_scope(&state, &headers, Some("ops")).await?;
    let mut service = state.service.lock().await;
    Ok(Json(
        service
            .start_play()
            .await
            .map_err(AppError::from_service_error)?,
    ))
}

async fn end_play(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(_play_id): Path<String>,
) -> Result<Json<sf_contracts::OpsSnapshot>, AppError> {
    require_scope(&state, &headers, Some("ops")).await?;
    let mut service = state.service.lock().await;
    Ok(Json(
        service
            .end_play()
            .await
            .map_err(AppError::from_service_error)?,
    ))
}

async fn cancel_play(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(_play_id): Path<String>,
) -> Result<Json<sf_contracts::OpsSnapshot>, AppError> {
    require_scope(&state, &headers, Some("ops")).await?;
    let mut service = state.service.lock().await;
    Ok(Json(
        service
            .cancel_play()
            .await
            .map_err(AppError::from_service_error)?,
    ))
}

async fn reset_play(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(_play_id): Path<String>,
) -> Result<Json<sf_contracts::OpsSnapshot>, AppError> {
    require_scope(&state, &headers, Some("ops")).await?;
    let mut service = state.service.lock().await;
    Ok(Json(
        service
            .reset_play()
            .await
            .map_err(AppError::from_service_error)?,
    ))
}

async fn override_play_score(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(_play_id): Path<String>,
    Json(request): Json<ScoreOverrideRequest>,
) -> Result<Json<sf_contracts::OpsSnapshot>, AppError> {
    require_scope(&state, &headers, Some("maintenance")).await?;
    let mut service = state.service.lock().await;
    Ok(Json(
        service
            .override_play_score(request.official_score)
            .await
            .map_err(AppError::from_service_error)?,
    ))
}

async fn wipe_operational_data(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<sf_contracts::OpsSnapshot>, AppError> {
    require_scope(&state, &headers, Some("maintenance")).await?;
    let mut service = state.service.lock().await;
    Ok(Json(
        service
            .wipe_operational_data()
            .await
            .map_err(AppError::from_service_error)?,
    ))
}

async fn disable_target(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(target_id): Path<String>,
) -> Result<Json<sf_contracts::OpsSnapshot>, AppError> {
    require_scope(&state, &headers, Some("maintenance")).await?;
    let mut service = state.service.lock().await;
    Ok(Json(
        service
            .disable_target(target_id, Some("operator request".to_string()))
            .await
            .map_err(AppError::from_service_error)?,
    ))
}

async fn enable_target(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(target_id): Path<String>,
) -> Result<Json<sf_contracts::OpsSnapshot>, AppError> {
    require_scope(&state, &headers, Some("maintenance")).await?;
    let mut service = state.service.lock().await;
    Ok(Json(
        service
            .enable_target(target_id)
            .await
            .map_err(AppError::from_service_error)?,
    ))
}

async fn faults(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<sf_contracts::FaultView>>, AppError> {
    require_scope(&state, &headers, Some("maintenance")).await?;
    let service = state.service.lock().await;
    Ok(Json(service.ops_snapshot().faults))
}

async fn ack_fault(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(fault_id): Path<String>,
) -> Result<Json<sf_contracts::OpsSnapshot>, AppError> {
    let session = require_scope(&state, &headers, Some("maintenance")).await?;
    let mut service = state.service.lock().await;
    Ok(Json(
        service
            .acknowledge_fault(fault_id, session.operator_name)
            .await
            .map_err(AppError::from_service_error)?,
    ))
}

async fn nodes(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<sf_contracts::NodeHealthSnapshot>>, AppError> {
    require_scope(&state, &headers, Some("maintenance")).await?;
    let service = state.service.lock().await;
    Ok(Json(service.ops_snapshot().nodes))
}

async fn active_config(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<ConfigResponse>, AppError> {
    require_scope(&state, &headers, Some("maintenance")).await?;
    let service = state.service.lock().await;
    Ok(Json(ConfigResponse {
        config: service.active_config(),
    }))
}

async fn recent_telemetry(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<TelemetryResponse>, AppError> {
    require_scope(&state, &headers, Some("maintenance")).await?;
    let service = state.service.lock().await;
    let events = service
        .recent_telemetry(64)
        .await
        .map_err(AppError::from_service_error)?;
    Ok(Json(TelemetryResponse { events }))
}

async fn sim_event(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(request): Json<DevSimEventRequest>,
) -> Result<Json<sf_contracts::OpsSnapshot>, AppError> {
    require_scope(&state, &headers, Some("maintenance")).await?;
    let mut service = state.service.lock().await;
    Ok(Json(
        service
            .process_sim_event(request)
            .await
            .map_err(AppError::from_service_error)?,
    ))
}

async fn fault_injection(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(request): Json<FaultInjectionRequest>,
) -> Result<Json<sf_contracts::OpsSnapshot>, AppError> {
    require_scope(&state, &headers, Some("maintenance")).await?;
    let mut service = state.service.lock().await;
    Ok(Json(
        service
            .inject_fault(request.fault_id, request.severity, request.message)
            .await
            .map_err(AppError::from_service_error)?,
    ))
}

async fn public_scoreboard(
    State(state): State<AppState>,
) -> Result<Json<sf_contracts::PublicScoreboardProjection>, AppError> {
    let service = state.service.lock().await;
    Ok(Json(service.public_projection()))
}

#[derive(serde::Deserialize)]
struct WsQuery {
    token: String,
}

async fn websocket(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
    Query(query): Query<WsQuery>,
) -> Result<Response, AppError> {
    let headers = {
        let mut headers = HeaderMap::new();
        headers.insert(
            axum::http::header::AUTHORIZATION,
            format!("Bearer {}", query.token)
                .parse()
                .map_err(AppError::internal)?,
        );
        headers
    };
    require_any_scope(&state, &headers, &["ops", "maintenance"]).await?;
    Ok(ws.on_upgrade(move |socket| handle_socket(socket, state)))
}

async fn handle_socket(mut socket: WebSocket, state: AppState) {
    let mut receiver = {
        let service = state.service.lock().await;
        let snapshot = service.ops_snapshot();
        if let Ok(text) = serde_json::to_string(&WsServerMessage::SnapshotFull(snapshot)) {
            let _ = socket.send(Message::Text(text.into())).await;
        }
        service.subscribe()
    };

    while let Ok(message) = receiver.recv().await {
        let Ok(payload) = serde_json::to_string(&message) else {
            continue;
        };
        if socket.send(Message::Text(payload.into())).await.is_err() {
            break;
        }
    }
}

async fn require_scope(
    state: &AppState,
    headers: &HeaderMap,
    required: Option<&str>,
) -> Result<SessionRecord, AppError> {
    let session = state
        .sessions
        .lookup_from_headers(headers)
        .await
        .ok_or_else(|| AppError::new(StatusCode::UNAUTHORIZED, "missing or invalid token"))?;
    if let Some(required) = required {
        if !has_scope(&session, required) {
            return Err(AppError::new(StatusCode::FORBIDDEN, "insufficient scope"));
        }
    }
    Ok(session)
}

async fn require_any_scope(
    state: &AppState,
    headers: &HeaderMap,
    required: &[&str],
) -> Result<SessionRecord, AppError> {
    let session = require_scope(state, headers, None).await?;
    if required.iter().any(|scope| has_scope(&session, scope)) {
        return Ok(session);
    }
    Err(AppError::new(StatusCode::FORBIDDEN, "insufficient scope"))
}

struct AppError {
    status: StatusCode,
    message: String,
}

impl AppError {
    fn new(status: StatusCode, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
        }
    }

    fn from_service_error(error: anyhow::Error) -> Self {
        if let Some(domain_error) = error.downcast_ref::<sf_domain::DomainError>() {
            return match domain_error {
                sf_domain::DomainError::PlayAlreadyExists => {
                    Self::new(StatusCode::CONFLICT, domain_error.to_string())
                }
                sf_domain::DomainError::NoActivePlay
                | sf_domain::DomainError::InvalidPlayState
                | sf_domain::DomainError::NegativeScore
                | sf_domain::DomainError::EmptyPlayerName
                | sf_domain::DomainError::NoQueuedPlayer => {
                    Self::new(StatusCode::BAD_REQUEST, domain_error.to_string())
                }
                sf_domain::DomainError::UnknownTarget(_)
                | sf_domain::DomainError::FaultNotFound(_) => {
                    Self::new(StatusCode::NOT_FOUND, domain_error.to_string())
                }
            };
        }

        Self::internal(error)
    }

    fn internal(error: impl std::fmt::Display) -> Self {
        Self::new(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
    }
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        (
            self.status,
            Json(serde_json::json!({ "error": self.message })),
        )
            .into_response()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn end_to_end_http_flow() {
        let mut loaded = load_config().expect("config");
        let temp_dir =
            std::env::temp_dir().join(format!("station_fighters_test_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&temp_dir).expect("temp dir");
        loaded.runtime.data_dir = temp_dir.to_string_lossy().to_string();
        loaded.runtime.database_path = temp_dir
            .join("station_fighters.db")
            .to_string_lossy()
            .to_string();
        loaded.firebase.local_mirror_path = temp_dir
            .join("public-scoreboard.json")
            .to_string_lossy()
            .to_string();
        loaded.firebase.enabled = false;
        loaded.runtime.node_health_tick_ms = 10;
        loaded.runtime.node_stale_after_ms = 20;
        loaded.runtime.node_degraded_after_ms = 40;
        loaded.runtime.node_disabled_after_ms = 60;

        let service = ControlService::bootstrap(&loaded).await.expect("bootstrap");
        let state = AppState {
            service: std::sync::Arc::new(tokio::sync::Mutex::new(service)),
            sessions: SessionStore::default(),
            operators: loaded.operators,
        };
        let app = build_router(state.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let address = listener.local_addr().expect("local addr");
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve");
        });

        let client = reqwest::Client::new();
        let base = format!("http://{address}");

        let health: HealthResponse = client
            .get(format!("{base}/api/v1/health"))
            .send()
            .await
            .expect("health")
            .json()
            .await
            .expect("health json");
        assert_eq!(health.status, "ok");

        let login: LoginResponse = client
            .post(format!("{base}/api/v1/auth/login"))
            .json(&serde_json::json!({
                "username": "admin",
                "password": "test",
                "operator_name": "Admin Test"
            }))
            .send()
            .await
            .expect("login")
            .json()
            .await
            .expect("login json");
        assert_eq!(login.operator_name, "Admin Test");

        let play: sf_contracts::OpsSnapshot = client
            .post(format!("{base}/api/v1/plays"))
            .bearer_auth(&login.token)
            .json(&serde_json::json!({ "player_name": "NightRun" }))
            .send()
            .await
            .expect("create play")
            .json()
            .await
            .expect("create play json");
        assert_eq!(play.next_registration_number, 2);
        let created_play = play.play.expect("play");
        assert_eq!(created_play.player_name, "NightRun");
        assert_eq!(created_play.registration_number, 1);
        let play_id = created_play.play_id;

        client
            .post(format!("{base}/api/v1/plays/{play_id}/prepare"))
            .bearer_auth(&login.token)
            .send()
            .await
            .expect("prepare");
        client
            .post(format!("{base}/api/v1/plays/{play_id}/start"))
            .bearer_auth(&login.token)
            .send()
            .await
            .expect("start");

        let first_hit: sf_contracts::OpsSnapshot = client
            .post(format!("{base}/api/v1/dev/sim/events"))
            .bearer_auth(&login.token)
            .json(&serde_json::json!({
                "event_type": "hit_candidate",
                "node_id": "sim-node-01",
                "target_id": "t01"
            }))
            .send()
            .await
            .expect("hit1")
            .json()
            .await
            .expect("hit1 json");
        assert_eq!(first_hit.play.expect("play after hit").official_score, 100);

        let repeat_hit: sf_contracts::OpsSnapshot = client
            .post(format!("{base}/api/v1/dev/sim/events"))
            .bearer_auth(&login.token)
            .json(&serde_json::json!({
                "event_type": "hit_candidate",
                "node_id": "sim-node-01",
                "target_id": "t01"
            }))
            .send()
            .await
            .expect("hit2")
            .json()
            .await
            .expect("hit2 json");
        assert_eq!(
            repeat_hit.play.expect("play after repeat").official_score,
            100
        );

        let second_target: sf_contracts::OpsSnapshot = client
            .post(format!("{base}/api/v1/dev/sim/events"))
            .bearer_auth(&login.token)
            .json(&serde_json::json!({
                "event_type": "hit_candidate",
                "node_id": "sim-node-01",
                "target_id": "t02"
            }))
            .send()
            .await
            .expect("hit3")
            .json()
            .await
            .expect("hit3 json");
        assert_eq!(
            second_target
                .play
                .expect("play after second target")
                .official_score,
            250
        );

        let ended: sf_contracts::OpsSnapshot = client
            .post(format!("{base}/api/v1/plays/{play_id}/end"))
            .bearer_auth(&login.token)
            .send()
            .await
            .expect("end")
            .json()
            .await
            .expect("end json");
        assert_eq!(ended.play.expect("ended play").official_score, 250);

        let overridden: sf_contracts::OpsSnapshot = client
            .post(format!("{base}/api/v1/plays/{play_id}/score"))
            .bearer_auth(&login.token)
            .json(&serde_json::json!({ "official_score": 300 }))
            .send()
            .await
            .expect("score override")
            .json()
            .await
            .expect("score override json");
        assert_eq!(
            overridden
                .play
                .expect("play after score override")
                .official_score,
            300
        );

        let replay: ReplayResponse = client
            .get(format!("{base}/api/v1/plays/{play_id}/replay"))
            .bearer_auth(&login.token)
            .send()
            .await
            .expect("replay")
            .json()
            .await
            .expect("replay json");
        assert_eq!(replay.report.registration_number, Some(1));
        assert_eq!(replay.report.official_score, 300);
        assert_eq!(replay.report.confirmed_hits.len(), 2);
        assert_eq!(replay.report.rejected_hits.len(), 1);

        let public_projection: sf_contracts::PublicScoreboardProjection = client
            .get(format!("{base}/mirror/public-scoreboard.json"))
            .send()
            .await
            .expect("public")
            .json()
            .await
            .expect("public json");
        assert_eq!(public_projection.official_score, 300);
        assert_eq!(public_projection.player_name.as_deref(), Some("NightRun"));

        let heartbeat: sf_contracts::OpsSnapshot = client
            .post(format!("{base}/api/v1/dev/sim/events"))
            .bearer_auth(&login.token)
            .json(&serde_json::json!({
                "event_type": "heartbeat",
                "node_id": "sim-node-health"
            }))
            .send()
            .await
            .expect("heartbeat")
            .json()
            .await
            .expect("heartbeat json");
        let healthy_node = heartbeat
            .nodes
            .into_iter()
            .find(|node| node.node_id == "sim-node-health")
            .expect("healthy node");
        assert_eq!(healthy_node.status, sf_contracts::NodeHealthStatus::Healthy);
        assert_eq!(
            healthy_node.criticality,
            sf_contracts::NodeCriticality::NonCritical
        );

        let last_seen = {
            let service = state.service.lock().await;
            service
                .ops_snapshot()
                .nodes
                .into_iter()
                .find(|node| node.node_id == "sim-node-health")
                .expect("health node in snapshot")
                .last_seen_at
        };
        let last_seen = chrono::DateTime::parse_from_rfc3339(&last_seen)
            .expect("parse last seen")
            .with_timezone(&chrono::Utc);

        {
            let mut service = state.service.lock().await;
            service
                .refresh_node_health_at(last_seen + chrono::Duration::milliseconds(25))
                .await
                .expect("stale refresh");
            let stale_node = service
                .ops_snapshot()
                .nodes
                .into_iter()
                .find(|node| node.node_id == "sim-node-health")
                .expect("stale node");
            assert_eq!(stale_node.status, sf_contracts::NodeHealthStatus::Stale);

            service
                .refresh_node_health_at(last_seen + chrono::Duration::milliseconds(45))
                .await
                .expect("degraded refresh");
            let degraded_node = service
                .ops_snapshot()
                .nodes
                .into_iter()
                .find(|node| node.node_id == "sim-node-health")
                .expect("degraded node");
            assert_eq!(
                degraded_node.status,
                sf_contracts::NodeHealthStatus::Degraded
            );

            service
                .refresh_node_health_at(last_seen + chrono::Duration::milliseconds(70))
                .await
                .expect("disabled refresh");
            let disabled_node = service
                .ops_snapshot()
                .nodes
                .into_iter()
                .find(|node| node.node_id == "sim-node-health")
                .expect("disabled node");
            assert_eq!(
                disabled_node.status,
                sf_contracts::NodeHealthStatus::Disabled
            );
        }

        server.abort();
    }

    #[tokio::test]
    async fn rejects_blank_player_name_over_http() {
        let mut loaded = load_config().expect("config");
        let temp_dir = std::env::temp_dir().join(format!(
            "station_fighters_blank_name_test_{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&temp_dir).expect("temp dir");
        loaded.runtime.data_dir = temp_dir.to_string_lossy().to_string();
        loaded.runtime.database_path = temp_dir
            .join("station_fighters.db")
            .to_string_lossy()
            .to_string();
        loaded.firebase.local_mirror_path = temp_dir
            .join("public-scoreboard.json")
            .to_string_lossy()
            .to_string();
        loaded.firebase.enabled = false;

        let service = ControlService::bootstrap(&loaded).await.expect("bootstrap");
        let state = AppState {
            service: std::sync::Arc::new(tokio::sync::Mutex::new(service)),
            sessions: SessionStore::default(),
            operators: loaded.operators,
        };
        let app = build_router(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let address = listener.local_addr().expect("local addr");
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve");
        });

        let client = reqwest::Client::new();
        let base = format!("http://{address}");
        let login: LoginResponse = client
            .post(format!("{base}/api/v1/auth/login"))
            .json(&serde_json::json!({
                "username": "ops",
                "password": "test",
                "operator_name": "Ops Test"
            }))
            .send()
            .await
            .expect("login")
            .json()
            .await
            .expect("login json");

        let response = client
            .post(format!("{base}/api/v1/plays"))
            .bearer_auth(&login.token)
            .json(&serde_json::json!({ "player_name": "   " }))
            .send()
            .await
            .expect("create blank play");
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);

        let body: serde_json::Value = response.json().await.expect("error json");
        assert_eq!(body["error"], "player name must not be empty");

        server.abort();
    }

    #[tokio::test]
    async fn rejects_blank_operator_name_over_http() {
        let mut loaded = load_config().expect("config");
        let temp_dir = std::env::temp_dir().join(format!(
            "station_fighters_blank_operator_name_test_{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&temp_dir).expect("temp dir");
        loaded.runtime.data_dir = temp_dir.to_string_lossy().to_string();
        loaded.runtime.database_path = temp_dir
            .join("station_fighters.db")
            .to_string_lossy()
            .to_string();
        loaded.firebase.local_mirror_path = temp_dir
            .join("public-scoreboard.json")
            .to_string_lossy()
            .to_string();
        loaded.firebase.enabled = false;

        let service = ControlService::bootstrap(&loaded).await.expect("bootstrap");
        let state = AppState {
            service: std::sync::Arc::new(tokio::sync::Mutex::new(service)),
            sessions: SessionStore::default(),
            operators: loaded.operators,
        };
        let app = build_router(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let address = listener.local_addr().expect("local addr");
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve");
        });

        let client = reqwest::Client::new();
        let base = format!("http://{address}");
        let response = client
            .post(format!("{base}/api/v1/auth/login"))
            .json(&serde_json::json!({
                "username": "ops",
                "password": "test",
                "operator_name": "   "
            }))
            .send()
            .await
            .expect("login");
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);

        let body: serde_json::Value = response.json().await.expect("error json");
        assert_eq!(body["error"], "operator name required");

        server.abort();
    }

    #[tokio::test]
    async fn cancel_route_marks_play_cancelled() {
        let mut loaded = load_config().expect("config");
        let temp_dir = std::env::temp_dir().join(format!(
            "station_fighters_cancel_test_{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&temp_dir).expect("temp dir");
        loaded.runtime.data_dir = temp_dir.to_string_lossy().to_string();
        loaded.runtime.database_path = temp_dir
            .join("station_fighters.db")
            .to_string_lossy()
            .to_string();
        loaded.firebase.local_mirror_path = temp_dir
            .join("public-scoreboard.json")
            .to_string_lossy()
            .to_string();
        loaded.firebase.enabled = false;

        let service = ControlService::bootstrap(&loaded).await.expect("bootstrap");
        let state = AppState {
            service: std::sync::Arc::new(tokio::sync::Mutex::new(service)),
            sessions: SessionStore::default(),
            operators: loaded.operators,
        };
        let app = build_router(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let address = listener.local_addr().expect("local addr");
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve");
        });

        let client = reqwest::Client::new();
        let base = format!("http://{address}");
        let login: LoginResponse = client
            .post(format!("{base}/api/v1/auth/login"))
            .json(&serde_json::json!({
                "username": "admin",
                "password": "test",
                "operator_name": "Admin Test"
            }))
            .send()
            .await
            .expect("login")
            .json()
            .await
            .expect("login json");

        let created: sf_contracts::OpsSnapshot = client
            .post(format!("{base}/api/v1/plays"))
            .bearer_auth(&login.token)
            .json(&serde_json::json!({ "player_name": "CancelRun" }))
            .send()
            .await
            .expect("create")
            .json()
            .await
            .expect("create json");
        let play_id = created.play.expect("created play").play_id;

        let cancelled: sf_contracts::OpsSnapshot = client
            .post(format!("{base}/api/v1/plays/{play_id}/cancel"))
            .bearer_auth(&login.token)
            .send()
            .await
            .expect("cancel")
            .json()
            .await
            .expect("cancel json");
        assert_eq!(
            cancelled.play.expect("cancelled play").play_state,
            sf_contracts::PlayState::Cancelled
        );

        server.abort();
    }

    #[tokio::test]
    async fn queued_next_group_round_trips_through_snapshot_and_promote() {
        let mut loaded = load_config().expect("config");
        let temp_dir = std::env::temp_dir().join(format!(
            "station_fighters_next_group_test_{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&temp_dir).expect("temp dir");
        loaded.runtime.data_dir = temp_dir.to_string_lossy().to_string();
        loaded.runtime.database_path = temp_dir
            .join("station_fighters.db")
            .to_string_lossy()
            .to_string();
        loaded.firebase.local_mirror_path = temp_dir
            .join("public-scoreboard.json")
            .to_string_lossy()
            .to_string();
        loaded.firebase.enabled = false;

        let service = ControlService::bootstrap(&loaded).await.expect("bootstrap");
        let state = AppState {
            service: std::sync::Arc::new(tokio::sync::Mutex::new(service)),
            sessions: SessionStore::default(),
            operators: loaded.operators,
        };
        let app = build_router(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let address = listener.local_addr().expect("local addr");
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve");
        });

        let client = reqwest::Client::new();
        let base = format!("http://{address}");
        let login: LoginResponse = client
            .post(format!("{base}/api/v1/auth/login"))
            .json(&serde_json::json!({
                "username": "admin",
                "password": "test",
                "operator_name": "Admin Test"
            }))
            .send()
            .await
            .expect("login")
            .json()
            .await
            .expect("login json");

        let queued: sf_contracts::OpsSnapshot = client
            .post(format!("{base}/api/v1/queue/next-group"))
            .bearer_auth(&login.token)
            .json(&serde_json::json!({ "player_name": "  Tanaka Group  " }))
            .send()
            .await
            .expect("queue next group")
            .json()
            .await
            .expect("queue next group json");
        assert_eq!(queued.queued_player_name.as_deref(), Some("Tanaka Group"));
        assert_eq!(queued.next_registration_number, 1);

        let promoted: sf_contracts::OpsSnapshot = client
            .post(format!("{base}/api/v1/queue/next-group/promote"))
            .bearer_auth(&login.token)
            .send()
            .await
            .expect("promote next group")
            .json()
            .await
            .expect("promote next group json");

        let play = promoted.play.expect("promoted play");
        assert_eq!(play.player_name, "Tanaka Group");
        assert_eq!(play.registration_number, 1);
        assert!(promoted.queued_player_name.is_none());
        assert_eq!(promoted.next_registration_number, 2);

        let cleared_status = client
            .delete(format!("{base}/api/v1/queue/next-group"))
            .bearer_auth(&login.token)
            .send()
            .await
            .expect("clear empty queue")
            .status();
        assert_eq!(cleared_status, StatusCode::BAD_REQUEST);

        let blank_status = client
            .post(format!("{base}/api/v1/queue/next-group"))
            .bearer_auth(&login.token)
            .json(&serde_json::json!({ "player_name": "   " }))
            .send()
            .await
            .expect("queue blank next group")
            .status();
        assert_eq!(blank_status, StatusCode::BAD_REQUEST);

        server.abort();
    }

    #[tokio::test]
    async fn reset_route_clears_started_play_and_keeps_cancel_audit() {
        let mut loaded = load_config().expect("config");
        let temp_dir = std::env::temp_dir().join(format!(
            "station_fighters_reset_test_{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&temp_dir).expect("temp dir");
        loaded.runtime.data_dir = temp_dir.to_string_lossy().to_string();
        loaded.runtime.database_path = temp_dir
            .join("station_fighters.db")
            .to_string_lossy()
            .to_string();
        loaded.firebase.local_mirror_path = temp_dir
            .join("public-scoreboard.json")
            .to_string_lossy()
            .to_string();
        loaded.firebase.enabled = false;

        let service = ControlService::bootstrap(&loaded).await.expect("bootstrap");
        let state = AppState {
            service: std::sync::Arc::new(tokio::sync::Mutex::new(service)),
            sessions: SessionStore::default(),
            operators: loaded.operators,
        };
        let app = build_router(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let address = listener.local_addr().expect("local addr");
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve");
        });

        let client = reqwest::Client::new();
        let base = format!("http://{address}");
        let login: LoginResponse = client
            .post(format!("{base}/api/v1/auth/login"))
            .json(&serde_json::json!({
                "username": "admin",
                "password": "test",
                "operator_name": "Admin Test"
            }))
            .send()
            .await
            .expect("login")
            .json()
            .await
            .expect("login json");

        let created: sf_contracts::OpsSnapshot = client
            .post(format!("{base}/api/v1/plays"))
            .bearer_auth(&login.token)
            .json(&serde_json::json!({ "player_name": "ResetRun" }))
            .send()
            .await
            .expect("create")
            .json()
            .await
            .expect("create json");
        let play_id = created.play.expect("created play").play_id;

        client
            .post(format!("{base}/api/v1/plays/{play_id}/prepare"))
            .bearer_auth(&login.token)
            .send()
            .await
            .expect("prepare");
        client
            .post(format!("{base}/api/v1/plays/{play_id}/start"))
            .bearer_auth(&login.token)
            .send()
            .await
            .expect("start");

        let reset: sf_contracts::OpsSnapshot = client
            .post(format!("{base}/api/v1/plays/{play_id}/reset"))
            .bearer_auth(&login.token)
            .send()
            .await
            .expect("reset")
            .json()
            .await
            .expect("reset json");
        assert!(reset.play.is_none());

        let replay: ReplayResponse = client
            .get(format!("{base}/api/v1/plays/{play_id}/replay"))
            .bearer_auth(&login.token)
            .send()
            .await
            .expect("replay")
            .json()
            .await
            .expect("replay json");
        assert_eq!(
            replay.report.final_state,
            Some(sf_contracts::PlayState::Reset)
        );
        let event_types: Vec<&str> = replay
            .report
            .authoritative_events
            .iter()
            .map(|event| event.event_type.as_str())
            .collect();
        assert!(event_types
            .windows(2)
            .any(|pair| pair == ["play.cancelled.v1", "play.reset.v1"]));

        server.abort();
    }

    #[tokio::test]
    async fn scoped_accounts_split_ops_and_maintenance_access() {
        let mut loaded = load_config().expect("config");
        let temp_dir = std::env::temp_dir().join(format!(
            "station_fighters_scope_test_{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&temp_dir).expect("temp dir");
        loaded.runtime.data_dir = temp_dir.to_string_lossy().to_string();
        loaded.runtime.database_path = temp_dir
            .join("station_fighters.db")
            .to_string_lossy()
            .to_string();
        loaded.firebase.local_mirror_path = temp_dir
            .join("public-scoreboard.json")
            .to_string_lossy()
            .to_string();
        loaded.firebase.enabled = false;

        let service = ControlService::bootstrap(&loaded).await.expect("bootstrap");
        let state = AppState {
            service: std::sync::Arc::new(tokio::sync::Mutex::new(service)),
            sessions: SessionStore::default(),
            operators: loaded.operators,
        };
        let app = build_router(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let address = listener.local_addr().expect("local addr");
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve");
        });

        let client = reqwest::Client::new();
        let base = format!("http://{address}");

        let ops_login: LoginResponse = client
            .post(format!("{base}/api/v1/auth/login"))
            .json(&serde_json::json!({
                "username": "ops",
                "password": "test",
                "operator_name": "Ops Test"
            }))
            .send()
            .await
            .expect("ops login")
            .json()
            .await
            .expect("ops login json");
        assert_eq!(ops_login.scopes, vec!["ops".to_string()]);

        let maintenance_login: LoginResponse = client
            .post(format!("{base}/api/v1/auth/login"))
            .json(&serde_json::json!({
                "username": "maintenance",
                "password": "test",
                "operator_name": "Maintenance Test"
            }))
            .send()
            .await
            .expect("maintenance login")
            .json()
            .await
            .expect("maintenance login json");
        assert_eq!(maintenance_login.scopes, vec!["maintenance".to_string()]);

        let queued_snapshot: sf_contracts::OpsSnapshot = client
            .post(format!("{base}/api/v1/queue/next-group"))
            .bearer_auth(&ops_login.token)
            .json(&serde_json::json!({ "player_name": "QueuedScopedRun" }))
            .send()
            .await
            .expect("queue with ops")
            .json()
            .await
            .expect("queue with ops json");
        assert_eq!(
            queued_snapshot.queued_player_name.as_deref(),
            Some("QueuedScopedRun")
        );

        let forbidden_queue_status = client
            .post(format!("{base}/api/v1/queue/next-group"))
            .bearer_auth(&maintenance_login.token)
            .json(&serde_json::json!({ "player_name": "ForbiddenQueue" }))
            .send()
            .await
            .expect("maintenance queue status")
            .status();
        assert_eq!(forbidden_queue_status, StatusCode::FORBIDDEN);

        let cleared_queue: sf_contracts::OpsSnapshot = client
            .delete(format!("{base}/api/v1/queue/next-group"))
            .bearer_auth(&ops_login.token)
            .send()
            .await
            .expect("ops clear queue")
            .json()
            .await
            .expect("ops clear queue json");
        assert!(cleared_queue.queued_player_name.is_none());

        let created: sf_contracts::OpsSnapshot = client
            .post(format!("{base}/api/v1/plays"))
            .bearer_auth(&ops_login.token)
            .json(&serde_json::json!({ "player_name": "ScopedRun" }))
            .send()
            .await
            .expect("create with ops")
            .json()
            .await
            .expect("create json");
        let play_id = created.play.expect("created play").play_id;

        let forbidden_create = client
            .post(format!("{base}/api/v1/plays"))
            .bearer_auth(&maintenance_login.token)
            .json(&serde_json::json!({ "player_name": "ForbiddenRun" }))
            .send()
            .await
            .expect("maintenance create status");
        assert_eq!(forbidden_create.status(), StatusCode::FORBIDDEN);

        let current_play_for_maintenance: Option<sf_contracts::PlaySnapshot> = client
            .get(format!("{base}/api/v1/plays/current"))
            .bearer_auth(&maintenance_login.token)
            .send()
            .await
            .expect("maintenance current play")
            .json()
            .await
            .expect("maintenance current play json");
        assert_eq!(
            current_play_for_maintenance
                .expect("maintenance current play payload")
                .play_id,
            play_id
        );

        let ops_telemetry_status = client
            .get(format!("{base}/api/v1/telemetry/recent"))
            .bearer_auth(&ops_login.token)
            .send()
            .await
            .expect("ops telemetry status")
            .status();
        assert_eq!(ops_telemetry_status, StatusCode::FORBIDDEN);

        let ops_disable_target_status = client
            .post(format!("{base}/api/v1/targets/t01/disable"))
            .bearer_auth(&ops_login.token)
            .send()
            .await
            .expect("ops disable target status")
            .status();
        assert_eq!(ops_disable_target_status, StatusCode::FORBIDDEN);

        let disabled_snapshot: sf_contracts::OpsSnapshot = client
            .post(format!("{base}/api/v1/targets/t01/disable"))
            .bearer_auth(&maintenance_login.token)
            .send()
            .await
            .expect("maintenance disable target")
            .json()
            .await
            .expect("maintenance disable target json");
        assert!(
            !disabled_snapshot
                .targets
                .iter()
                .find(|target| target.target_id == "t01")
                .expect("disabled target view")
                .enabled
        );

        let enabled_snapshot: sf_contracts::OpsSnapshot = client
            .post(format!("{base}/api/v1/targets/t01/enable"))
            .bearer_auth(&maintenance_login.token)
            .send()
            .await
            .expect("maintenance enable target")
            .json()
            .await
            .expect("maintenance enable target json");
        assert!(
            enabled_snapshot
                .targets
                .iter()
                .find(|target| target.target_id == "t01")
                .expect("enabled target view")
                .enabled
        );

        client
            .post(format!("{base}/api/v1/plays/{play_id}/prepare"))
            .bearer_auth(&ops_login.token)
            .send()
            .await
            .expect("prepare");
        client
            .post(format!("{base}/api/v1/plays/{play_id}/start"))
            .bearer_auth(&ops_login.token)
            .send()
            .await
            .expect("start");
        client
            .post(format!("{base}/api/v1/plays/{play_id}/end"))
            .bearer_auth(&ops_login.token)
            .send()
            .await
            .expect("end");

        let ops_score_override_status = client
            .post(format!("{base}/api/v1/plays/{play_id}/score"))
            .bearer_auth(&ops_login.token)
            .json(&serde_json::json!({ "official_score": 450 }))
            .send()
            .await
            .expect("ops score override status")
            .status();
        assert_eq!(ops_score_override_status, StatusCode::FORBIDDEN);

        let maintenance_override: sf_contracts::OpsSnapshot = client
            .post(format!("{base}/api/v1/plays/{play_id}/score"))
            .bearer_auth(&maintenance_login.token)
            .json(&serde_json::json!({ "official_score": 450 }))
            .send()
            .await
            .expect("maintenance score override")
            .json()
            .await
            .expect("maintenance score override json");
        assert_eq!(
            maintenance_override
                .play
                .expect("play after maintenance override")
                .official_score,
            450
        );

        let replay: ReplayResponse = client
            .get(format!("{base}/api/v1/plays/{play_id}/replay"))
            .bearer_auth(&maintenance_login.token)
            .send()
            .await
            .expect("maintenance replay")
            .json()
            .await
            .expect("maintenance replay json");
        assert_eq!(replay.report.official_score, 450);

        server.abort();
    }

    #[tokio::test]
    async fn wipe_operational_data_clears_history_and_projection() {
        let mut loaded = load_config().expect("config");
        let temp_dir = std::env::temp_dir().join(format!(
            "station_fighters_wipe_test_{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&temp_dir).expect("temp dir");
        loaded.runtime.data_dir = temp_dir.to_string_lossy().to_string();
        loaded.runtime.database_path = temp_dir
            .join("station_fighters.db")
            .to_string_lossy()
            .to_string();
        loaded.firebase.local_mirror_path = temp_dir
            .join("public-scoreboard.json")
            .to_string_lossy()
            .to_string();
        loaded.firebase.enabled = false;

        let service = ControlService::bootstrap(&loaded).await.expect("bootstrap");
        let state = AppState {
            service: std::sync::Arc::new(tokio::sync::Mutex::new(service)),
            sessions: SessionStore::default(),
            operators: loaded.operators,
        };
        let app = build_router(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let address = listener.local_addr().expect("local addr");
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve");
        });

        let client = reqwest::Client::new();
        let base = format!("http://{address}");
        let login: LoginResponse = client
            .post(format!("{base}/api/v1/auth/login"))
            .json(&serde_json::json!({
                "username": "admin",
                "password": "test",
                "operator_name": "Admin Test"
            }))
            .send()
            .await
            .expect("login")
            .json()
            .await
            .expect("login json");

        let created: sf_contracts::OpsSnapshot = client
            .post(format!("{base}/api/v1/plays"))
            .bearer_auth(&login.token)
            .json(&serde_json::json!({ "player_name": "WipeRun" }))
            .send()
            .await
            .expect("create")
            .json()
            .await
            .expect("create json");
        let play_id = created.play.expect("created play").play_id;

        client
            .post(format!("{base}/api/v1/plays/{play_id}/prepare"))
            .bearer_auth(&login.token)
            .send()
            .await
            .expect("prepare");
        client
            .post(format!("{base}/api/v1/plays/{play_id}/start"))
            .bearer_auth(&login.token)
            .send()
            .await
            .expect("start");
        client
            .post(format!("{base}/api/v1/plays/{play_id}/end"))
            .bearer_auth(&login.token)
            .send()
            .await
            .expect("end");
        client
            .post(format!("{base}/api/v1/dev/sim/events"))
            .bearer_auth(&login.token)
            .json(&serde_json::json!({
                "event_type": "heartbeat",
                "node_id": "sim-node-health"
            }))
            .send()
            .await
            .expect("heartbeat");

        let wiped: sf_contracts::OpsSnapshot = client
            .post(format!("{base}/api/v1/maintenance/wipe-operational-data"))
            .bearer_auth(&login.token)
            .send()
            .await
            .expect("wipe")
            .json()
            .await
            .expect("wipe json");
        assert_eq!(wiped.revision, 0);
        assert!(wiped.play.is_none());
        assert!(wiped.leaderboard.is_empty());
        assert!(wiped.faults.is_empty());
        assert!(wiped.nodes.is_empty());

        let replay_status = client
            .get(format!("{base}/api/v1/plays/{play_id}/replay"))
            .bearer_auth(&login.token)
            .send()
            .await
            .expect("replay after wipe")
            .status();
        assert_eq!(replay_status, StatusCode::INTERNAL_SERVER_ERROR);

        let telemetry: TelemetryResponse = client
            .get(format!("{base}/api/v1/telemetry/recent"))
            .bearer_auth(&login.token)
            .send()
            .await
            .expect("telemetry after wipe")
            .json()
            .await
            .expect("telemetry after wipe json");
        assert!(telemetry.events.is_empty());

        let public_projection: sf_contracts::PublicScoreboardProjection = client
            .get(format!("{base}/mirror/public-scoreboard.json"))
            .send()
            .await
            .expect("public")
            .json()
            .await
            .expect("public json");
        assert_eq!(public_projection.play_state, sf_contracts::PlayState::Idle);
        assert_eq!(public_projection.official_score, 0);
        assert!(public_projection.leaderboard.is_empty());

        server.abort();
    }
}
