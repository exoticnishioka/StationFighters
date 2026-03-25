export type PlayState =
  | "idle"
  | "created"
  | "prepared"
  | "started"
  | "ended"
  | "reset"
  | "cancelled"
  | "faulted";

export interface ConfirmedHitView {
  target_id: string;
  station_id: string;
  points_awarded: number;
  recorded_at: string;
}

export interface RejectedHitView {
  target_id: string;
  station_id: string | null;
  reason: string;
  recorded_at: string;
}

export interface PlaySnapshot {
  play_id: string;
  player_name: string;
  registration_number: number;
  play_state: PlayState;
  official_score: number;
  confirmed_hits: ConfirmedHitView[];
  rejected_hits: RejectedHitView[];
  last_confirmed_hit: ConfirmedHitView | null;
  started_at: string | null;
  ended_at: string | null;
  config_bundle_id: string;
}

export interface TargetStatusView {
  target_id: string;
  station_id: string;
  points: number;
  enabled: boolean;
}

export interface FaultView {
  fault_id: string;
  severity: string;
  message: string;
  acknowledged_by: string | null;
  status: string;
  raised_at: string;
  updated_at: string;
}

export type NodeHealthStatus = "healthy" | "stale" | "degraded" | "disabled";
export type NodeCriticality = "critical" | "non_critical";

export interface NodeHealthSnapshot {
  node_id: string;
  status: NodeHealthStatus;
  criticality: NodeCriticality;
  last_seen_at: string;
  last_sequence: number | null;
}

export interface LeaderboardEntry {
  play_id: string;
  player_name: string;
  registration_number: number;
  official_score: number;
  ended_at: string;
}

export interface OpsSnapshot {
  schema_version: string;
  config_bundle_id: string;
  revision: number;
  next_registration_number: number;
  queued_player_name: string | null;
  play: PlaySnapshot | null;
  targets: TargetStatusView[];
  faults: FaultView[];
  nodes: NodeHealthSnapshot[];
  leaderboard: LeaderboardEntry[];
  updated_at: string;
}

export interface PublicScoreboardProjection {
  schema_version: string;
  play_id: string | null;
  player_name: string | null;
  play_state: PlayState;
  official_score: number;
  last_confirmed_hit: ConfirmedHitView | null;
  leaderboard: LeaderboardEntry[];
  show_state: string;
  updated_at: string;
}

export interface ReplayReport {
  play_id: string;
  player_name: string | null;
  registration_number: number | null;
  final_state: PlayState | null;
  official_score: number;
  confirmed_hits: ConfirmedHitView[];
  rejected_hits: RejectedHitView[];
  authoritative_events: unknown[];
}

export interface LoginResponse {
  token: string;
  username: string;
  operator_name: string;
  scopes: string[];
}

export interface SessionResponse {
  username: string;
  operator_name: string;
  scopes: string[];
}

export type WsServerMessage =
  | { type: "snapshot_full"; payload: OpsSnapshot }
  | { type: "journal_appended"; payload: unknown }
  | { type: "projection_changed"; payload: PublicScoreboardProjection }
  | { type: "telemetry_appended"; payload: unknown };
