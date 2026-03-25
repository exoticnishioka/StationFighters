import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  acknowledgeFault,
  cancelPlay,
  connectOpsSocket,
  createPlay,
  fetchReplay,
  fetchTelemetry,
  getSession,
  login,
  postPlayAction,
  setTargetEnabled,
  simulateHit
} from "@station-fighters/control-core-client";
import type {
  FaultView,
  NodeHealthSnapshot,
  NodeHealthStatus,
  OpsSnapshot,
  PlayState,
  ReplayReport,
  TargetStatusView,
  WsServerMessage
} from "@station-fighters/event-contracts";
import StaffConsole from "./StaffConsole";

const baseUrl = import.meta.env.VITE_CONTROL_CORE_BASE_URL ?? "http://127.0.0.1:8080";
const wsBaseUrl = baseUrl.replace("http://", "ws://").replace("https://", "wss://");
const targetGridSize = 16;
const fallbackTargetIds = Array.from({ length: targetGridSize }, (_, index) => `t${String(index + 1).padStart(2, "0")}`);
const logLimit = 40;

type RouteMode = "ops" | "maintenance" | "staff";
type Tone = "safe" | "warning" | "danger" | "info" | "neutral";
type ConnectionStatus = "offline" | "connecting" | "connected" | "auth-error";
type Severity = "INFO" | "WARN" | "ERROR" | "CRITICAL";

type LogEntry = {
  id: string;
  severity: Severity;
  tone: Tone;
  time: string;
  source: string;
  title: string;
  detail: string;
};

type AggregateState = {
  code: "SAFE / READY" | "DEGRADED" | "FAULT / STOP";
  tone: Tone;
  headline: string;
  detail: string;
};

type TargetGridSlot = {
  slot: number;
  targetId: string;
  label: string;
  target: TargetStatusView | null;
};

function emptySnapshot(): OpsSnapshot {
  return {
    schema_version: "1.0.0",
    config_bundle_id: "festival_v1",
    revision: 0,
    play: null,
    targets: [],
    faults: [],
    nodes: [],
    leaderboard: [],
    updated_at: new Date().toISOString()
  };
}

function routeFromPath(pathname: string): RouteMode {
  if (pathname.startsWith("/maintenance")) {
    return "maintenance";
  }
  if (pathname.startsWith("/staff")) {
    return "staff";
  }
  return "ops";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function readString(record: Record<string, unknown> | null, key: string): string | null {
  const value = record?.[key];
  return typeof value === "string" ? value : null;
}

function readNumber(record: Record<string, unknown> | null, key: string): number | null {
  const value = record?.[key];
  return typeof value === "number" ? value : null;
}

function formatClock(value: string | null | undefined): string {
  if (!value) {
    return "--:--:--";
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "--:--:--";
  }

  return new Intl.DateTimeFormat("ja-JP", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  }).format(date);
}

function formatStamp(value: string | null | undefined): string {
  if (!value) {
    return "--";
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "--";
  }

  return new Intl.DateTimeFormat("ja-JP", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  }).format(date);
}

function numericSuffix(value: string): number | null {
  const match = value.match(/(\d+)/);
  return match ? Number(match[1]) : null;
}

function sortTargets(snapshotTargets: TargetStatusView[]): TargetStatusView[] {
  return [...snapshotTargets].sort((left, right) => {
    const leftOrder = numericSuffix(left.target_id) ?? Number.MAX_SAFE_INTEGER;
    const rightOrder = numericSuffix(right.target_id) ?? Number.MAX_SAFE_INTEGER;
    return leftOrder - rightOrder || left.target_id.localeCompare(right.target_id);
  });
}

function fallbackTargets(snapshotTargets: TargetStatusView[]): TargetStatusView[] {
  if (snapshotTargets.length > 0) {
    return sortTargets(snapshotTargets);
  }

  return fallbackTargetIds.map((targetId, index) => ({
    target_id: targetId,
    station_id: index < 8 ? "station-a" : "station-b",
    points: 0,
    enabled: false
  }));
}

function buildTargetSlots(targets: TargetStatusView[]): TargetGridSlot[] {
  const slots = Array.from({ length: targetGridSize }, (_, index) => ({
    slot: index + 1,
    targetId: fallbackTargetIds[index],
    label: `列${(index % 4) + 1} / 段${Math.floor(index / 4) + 1}`,
    target: null
  }));
  const usedSlots = new Set<number>();

  for (const target of targets) {
    const suffix = numericSuffix(target.target_id);
    let index = suffix && suffix >= 1 && suffix <= targetGridSize ? suffix - 1 : -1;

    if (index >= 0 && usedSlots.has(index)) {
      index = -1;
    }

    if (index < 0) {
      index = slots.findIndex((slot, slotIndex) => !usedSlots.has(slotIndex) && slot.target === null);
    }

    if (index < 0) {
      continue;
    }

    usedSlots.add(index);
    slots[index] = {
      ...slots[index],
      targetId: target.target_id,
      target
    };
  }

  return slots;
}

function toneForConnection(status: ConnectionStatus): Tone {
  switch (status) {
    case "connected":
      return "safe";
    case "connecting":
      return "info";
    case "auth-error":
      return "danger";
    default:
      return "warning";
  }
}

function labelForConnection(status: ConnectionStatus): string {
  switch (status) {
    case "connected":
      return "接続正常";
    case "connecting":
      return "接続中";
    case "auth-error":
      return "認証異常";
    default:
      return "未接続";
  }
}

function toneForPlayState(state: PlayState | null | undefined): Tone {
  switch (state) {
    case "prepared":
    case "started":
      return "safe";
    case "created":
    case "idle":
      return "warning";
    case "ended":
    case "reset":
      return "info";
    case "faulted":
    case "cancelled":
      return "danger";
    default:
      return "neutral";
  }
}

function labelForPlayState(state: PlayState | null | undefined): string {
  switch (state) {
    case "created":
      return "登録済み";
    case "prepared":
      return "準備完了";
    case "started":
      return "プレイ中";
    case "ended":
      return "終了";
    case "reset":
      return "リセット";
    case "cancelled":
      return "無効試合";
    case "faulted":
      return "障害停止";
    default:
      return "待機";
  }
}

function labelForNodeStatus(status: NodeHealthStatus | "unknown"): string {
  switch (status) {
    case "healthy":
      return "正常";
    case "stale":
      return "警戒";
    case "degraded":
      return "劣化";
    case "disabled":
      return "停止";
    default:
      return "不明";
  }
}

function toneForNodeStatus(status: NodeHealthStatus | "unknown"): Tone {
  switch (status) {
    case "healthy":
      return "safe";
    case "stale":
    case "degraded":
      return "warning";
    case "disabled":
      return "danger";
    default:
      return "neutral";
  }
}

function labelForFaultStatus(status: string): string {
  switch (status) {
    case "acknowledged":
      return "確認済み";
    case "raised":
      return "未確認";
    default:
      return status;
  }
}

function severityTone(severity: Severity): Tone {
  switch (severity) {
    case "WARN":
      return "warning";
    case "ERROR":
    case "CRITICAL":
      return "danger";
    default:
      return "info";
  }
}

function severityFromFaultLevel(level: string | null | undefined): Severity {
  switch ((level ?? "").toLowerCase()) {
    case "critical":
      return "CRITICAL";
    case "error":
      return "ERROR";
    case "warning":
      return "WARN";
    default:
      return "INFO";
  }
}

function worstNodeStatus(nodes: NodeHealthSnapshot[]): NodeHealthStatus | "unknown" {
  if (nodes.length === 0) {
    return "unknown";
  }

  const rank: Record<NodeHealthStatus, number> = {
    healthy: 0,
    stale: 1,
    degraded: 2,
    disabled: 3
  };

  return nodes.reduce((worst, node) => (rank[node.status] > rank[worst] ? node.status : worst), "healthy");
}

function toneForFaults(faults: FaultView[]): Tone {
  if (faults.some((fault) => fault.status !== "acknowledged")) {
    return "danger";
  }
  return faults.length > 0 ? "warning" : "safe";
}

function humanizeRejectReason(reason: string | null): string {
  switch (reason) {
    case "play_not_started":
      return "プレイ未開始";
    case "target_disabled":
      return "停止中ターゲット";
    case "already_scored":
      return "既に加点済み";
    case "no_active_play":
      return "有効プレイなし";
    case "operator_cancelled":
      return "運営側で無効化";
    default:
      return reason ?? "棄却";
  }
}

function buildAggregateState(params: {
  connection: ConnectionStatus;
  playState: PlayState | "idle";
  unacknowledgedFaults: number;
  acknowledgedFaults: number;
  worstNode: NodeHealthStatus | "unknown";
  disabledTargets: number;
}): AggregateState {
  const { connection, playState, unacknowledgedFaults, acknowledgedFaults, worstNode, disabledTargets } = params;

  if (connection === "auth-error" || connection === "offline") {
    return {
      code: "FAULT / STOP",
      tone: "danger",
      headline: "Control Core と通信できません",
      detail: "認証または接続が失敗しています。運営操作は停止扱いです。"
    };
  }

  if (playState === "faulted") {
    return {
      code: "FAULT / STOP",
      tone: "danger",
      headline: "プレイは障害停止中です",
      detail: "障害確認と復旧手順を優先してください。"
    };
  }

  if (playState === "cancelled") {
    return {
      code: "FAULT / STOP",
      tone: "danger",
      headline: "無効試合として処理済みです",
      detail: "このプレイは記録対象外です。必要ならリセットして次プレイへ進みます。"
    };
  }

  if (unacknowledgedFaults > 0) {
    return {
      code: "FAULT / STOP",
      tone: "danger",
      headline: `未確認障害 ${unacknowledgedFaults} 件`,
      detail: "総合状態は停止扱いです。右ログと障害一覧を確認してください。"
    };
  }

  if (worstNode !== "healthy" && worstNode !== "unknown") {
    return {
      code: "DEGRADED",
      tone: "warning",
      headline: `周辺系ノードが ${labelForNodeStatus(worstNode)} 状態です`,
      detail: "本線系が継続可能でも、監視系または試験系に劣化があります。"
    };
  }

  if (disabledTargets > 0) {
    return {
      code: "DEGRADED",
      tone: "warning",
      headline: `停止中ターゲット ${disabledTargets} 面`,
      detail: "一部面が運用対象外です。盤面と選択ターゲット詳細を確認してください。"
    };
  }

  if (acknowledgedFaults > 0 || connection === "connecting") {
    return {
      code: "DEGRADED",
      tone: "warning",
      headline: "注意状態で継続中です",
      detail: "確認済み障害または再接続処理があります。"
    };
  }

  return {
    code: "SAFE / READY",
    tone: "safe",
    headline: playState === "started" ? "本番運営中です" : "運営可能です",
    detail: playState === "started" ? "主系統は正常です。プレイ進行を継続できます。" : "主要系統は安定しています。次操作を実行できます。"
  };
}

function buildInfoLog(title: string, detail: string, severity: Severity = "INFO"): LogEntry {
  return {
    id: `log_${Date.now()}_${Math.random().toString(16).slice(2)}`,
    severity,
    tone: severityTone(severity),
    time: formatClock(new Date().toISOString()),
    source: "console",
    title,
    detail
  };
}

function buildJournalLogEntry(payload: unknown): LogEntry {
  const envelope = asRecord(payload);
  const eventType = readString(envelope, "event_type") ?? "journal";
  const recordedAt = readString(envelope, "recorded_at") ?? new Date().toISOString();
  const source = readString(asRecord(envelope?.producer), "node_id") ?? "control-core";
  const data = asRecord(asRecord(envelope?.payload)?.data);

  const base = {
    id: readString(envelope, "event_id") ?? `journal_${recordedAt}`,
    time: formatClock(recordedAt),
    source
  };

  switch (eventType) {
    case "play.created.v1":
      return {
        ...base,
        severity: "INFO",
        tone: "info",
        title: "プレイ登録",
        detail: `${readString(data, "player_name") ?? "プレイヤー未設定"} / ${readString(data, "play_id") ?? "--"}`
      };
    case "play.prepared.v1":
      return { ...base, severity: "INFO", tone: "safe", title: "準備完了", detail: readString(data, "play_id") ?? "次プレイ準備" };
    case "play.started.v1":
      return { ...base, severity: "INFO", tone: "safe", title: "プレイ開始", detail: readString(data, "play_id") ?? "本番開始" };
    case "play.ended.v1":
      return {
        ...base,
        severity: "INFO",
        tone: "info",
        title: "プレイ終了",
        detail: `最終スコア ${readNumber(data, "final_score") ?? 0}`
      };
    case "play.reset.v1":
      return { ...base, severity: "WARN", tone: "warning", title: "プレイリセット", detail: readString(data, "play_id") ?? "運営卓からリセット" };
    case "play.cancelled.v1":
      return {
        ...base,
        severity: "CRITICAL",
        tone: "danger",
        title: "無効試合",
        detail: humanizeRejectReason(readString(data, "reason"))
      };
    case "target.hit_confirmed.v1":
      return {
        ...base,
        severity: "INFO",
        tone: "safe",
        title: "命中確定",
        detail: `${readString(data, "target_id") ?? "--"} / +${readNumber(data, "points_awarded") ?? 0}`
      };
    case "target.hit_rejected.v1":
      return {
        ...base,
        severity: "WARN",
        tone: "warning",
        title: "命中棄却",
        detail: `${readString(data, "target_id") ?? "--"} / ${humanizeRejectReason(readString(data, "reason"))}`
      };
    case "target.disabled.v1":
      return {
        ...base,
        severity: "ERROR",
        tone: "danger",
        title: "ターゲット停止",
        detail: readString(data, "target_id") ?? "ターゲット停止"
      };
    case "target.enabled.v1":
      return {
        ...base,
        severity: "INFO",
        tone: "safe",
        title: "ターゲット復帰",
        detail: readString(data, "target_id") ?? "ターゲット復帰"
      };
    case "fault.raised.v1": {
      const severity = severityFromFaultLevel(readString(data, "severity"));
      return {
        ...base,
        severity,
        tone: severityTone(severity),
        title: "障害発生",
        detail: `${readString(data, "fault_id") ?? "--"} / ${readString(data, "message") ?? "障害"}`
      };
    }
    case "fault.acknowledged.v1":
      return {
        ...base,
        severity: "WARN",
        tone: "warning",
        title: "障害確認",
        detail: `${readString(data, "fault_id") ?? "--"} / ${readString(data, "acknowledged_by") ?? "operator"}`
      };
    default:
      return {
        ...base,
        severity: "INFO",
        tone: "info",
        title: eventType,
        detail: readString(envelope, "stream_id") ?? "イベント記録"
      };
  }
}

function buildTelemetryLogEntry(payload: unknown): LogEntry {
  const envelope = asRecord(payload);
  const eventType = readString(envelope, "event_type") ?? "telemetry";
  const observedAt = readString(envelope, "observed_at") ?? new Date().toISOString();
  const sourceRecord = asRecord(envelope?.source);
  const source = readString(sourceRecord, "node_id") ?? readString(sourceRecord, "kind") ?? "telemetry";
  const data = asRecord(asRecord(envelope?.payload)?.data);

  const base = {
    id: `telemetry_${readNumber(envelope, "telemetry_seq") ?? observedAt}`,
    time: formatClock(observedAt),
    source
  };

  switch (eventType) {
    case "field.heartbeat.v1":
      return { ...base, severity: "INFO", tone: "info", title: "心拍更新", detail: "フィールドノードを確認" };
    case "field.raw_snapshot.v1":
      return { ...base, severity: "INFO", tone: "info", title: "生データ受信", detail: "監視用 raw snapshot" };
    case "projection.official_score_changed.v1":
      return {
        ...base,
        severity: "INFO",
        tone: "safe",
        title: "公式スコア更新",
        detail: String(readNumber(data, "official_score") ?? 0)
      };
    case "mirror.publish_succeeded.v1":
      return { ...base, severity: "INFO", tone: "info", title: "公開表示更新", detail: "public mirror を更新" };
    case "mirror.publish_failed.v1":
      return {
        ...base,
        severity: "ERROR",
        tone: "danger",
        title: "公開表示更新失敗",
        detail: readString(data, "error") ?? "mirror publish failed"
      };
    case "show.cue_triggered.v1":
      return { ...base, severity: "INFO", tone: "info", title: "表示切替", detail: "公開表示の演出状態を更新" };
    case "show.cue_completed.v1":
      return { ...base, severity: "INFO", tone: "info", title: "表示完了", detail: "演出処理が完了" };
    case "node.health_changed.v1": {
      const status = readString(data, "status") as NodeHealthStatus | null;
      const severity = status === "disabled" ? "ERROR" : status === "healthy" ? "INFO" : "WARN";
      return {
        ...base,
        severity,
        tone: severityTone(severity),
        title: "ノード状態変化",
        detail: labelForNodeStatus(status ?? "unknown")
      };
    }
    default:
      return { ...base, severity: "INFO", tone: "info", title: eventType, detail: "テレメトリ更新" };
  }
}

function pushLog(current: LogEntry[], next: LogEntry): LogEntry[] {
  return [next, ...current.filter((entry) => entry.id !== next.id)].slice(0, logLimit);
}

function StatusChip(props: { label: string; value: string | number; tone?: Tone }) {
  return (
    <div className={`status-chip tone-${props.tone ?? "neutral"}`}>
      <span className="status-chip-label">{props.label}</span>
      <strong className="status-chip-value">{props.value}</strong>
    </div>
  );
}

function ConsolePanel(props: {
  title: string;
  subtitle?: string;
  tone?: Tone;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section className={`console-panel tone-${props.tone ?? "neutral"} ${props.className ?? ""}`.trim()}>
      <header className="console-panel-header">
        <div>
          <p className="panel-title">{props.title}</p>
          {props.subtitle ? <p className="panel-subtitle">{props.subtitle}</p> : null}
        </div>
      </header>
      <div className="console-panel-body">{props.children}</div>
    </section>
  );
}

function EventLog(props: { entries: LogEntry[]; emptyLabel: string }) {
  return (
    <div className="event-log">
      {props.entries.length > 0 ? (
        props.entries.map((entry, index) => (
          <article key={entry.id} className={`log-entry tone-${entry.tone} ${index === 0 ? "is-fresh" : ""}`.trim()}>
            <div className="log-entry-head">
              <span className="log-entry-time">{entry.time}</span>
              <div className="log-entry-tags">
                <span className={`severity-pill severity-${entry.severity.toLowerCase()}`}>{entry.severity}</span>
                <span className="log-entry-source">{entry.source}</span>
              </div>
            </div>
            <strong className="log-entry-title">{entry.title}</strong>
            <p className="log-entry-detail">{entry.detail}</p>
          </article>
        ))
      ) : (
        <div className="empty-state">{props.emptyLabel}</div>
      )}
    </div>
  );
}

export default function App() {
  const [route, setRoute] = useState<RouteMode>(() => routeFromPath(window.location.pathname));
  const [username, setUsername] = useState("admin");
  const [password, setPassword] = useState("");
  const [token, setToken] = useState<string | null>(() => localStorage.getItem("sf_token"));
  const [sessionName, setSessionName] = useState<string>("");
  const [sessionScopes, setSessionScopes] = useState<string[]>([]);
  const [snapshot, setSnapshot] = useState<OpsSnapshot>(emptySnapshot());
  const [status, setStatus] = useState<ConnectionStatus>("offline");
  const [playerName, setPlayerName] = useState("プレイヤー1");
  const [telemetry, setTelemetry] = useState<unknown[]>([]);
  const [replay, setReplay] = useState<ReplayReport | null>(null);
  const [eventLog, setEventLog] = useState<LogEntry[]>([]);
  const [scoreFlash, setScoreFlash] = useState(false);
  const [selectedTargetId, setSelectedTargetId] = useState<string | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const previousScoreRef = useRef<number | null>(null);

  const activePlay = snapshot.play;
  const activePlayId = activePlay?.play_id ?? null;
  const playState = activePlay?.play_state ?? "idle";
  const targets = useMemo(() => fallbackTargets(snapshot.targets), [snapshot.targets]);
  const targetSlots = useMemo(() => buildTargetSlots(targets), [targets]);
  const enabledTargets = targets.filter((target) => target.enabled).length;
  const disabledTargets = targets.filter((target) => !target.enabled).length;
  const worstNode = worstNodeStatus(snapshot.nodes);
  const latestHitTarget = activePlay?.last_confirmed_hit?.target_id ?? null;
  const unacknowledgedFaults = snapshot.faults.filter((fault) => fault.status !== "acknowledged");
  const recentTelemetry = useMemo(() => telemetry.slice(0, 5).map(buildTelemetryLogEntry), [telemetry]);
  const aggregateState = useMemo(
    () =>
      buildAggregateState({
        connection: status,
        playState,
        unacknowledgedFaults: unacknowledgedFaults.length,
        acknowledgedFaults: snapshot.faults.length - unacknowledgedFaults.length,
        worstNode,
        disabledTargets
      }),
    [status, playState, snapshot.faults.length, unacknowledgedFaults.length, worstNode, disabledTargets]
  );

  const selectedTarget =
    targets.find((target) => target.target_id === selectedTargetId) ??
    targetSlots.find((slot) => slot.target)?.target ??
    null;

  const selectedSlot =
    targetSlots.find((slot) => slot.target?.target_id === selectedTarget?.target_id) ?? targetSlots[0] ?? null;
  const selectedTargetTone: Tone = selectedTarget ? (selectedTarget.enabled ? "safe" : "danger") : "neutral";
  const selectedTargetIsLive = Boolean(selectedTarget && latestHitTarget === selectedTarget.target_id);

  const canCreate = !activePlayId;
  const canPrepare = playState === "created";
  const canStart = playState === "prepared";
  const canEnd = playState === "started";
  const canCancel = Boolean(activePlayId) && !["ended", "cancelled", "reset"].includes(playState);
  const canReset = playState === "ended" || playState === "faulted" || playState === "cancelled";
  const canDisableTarget = Boolean(selectedTarget?.enabled);
  const canEnableTarget = Boolean(selectedTarget && !selectedTarget.enabled);
  const canAcknowledgeFaults = unacknowledgedFaults.length > 0;
  const canSimulateSelected = Boolean(activePlayId) && playState === "started" && Boolean(selectedTarget?.target_id);

  useEffect(() => {
    const onPopState = () => {
      setRoute(routeFromPath(window.location.pathname));
    };

    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  useEffect(() => {
    if (!selectedTargetId && targets.length > 0) {
      setSelectedTargetId(targets[0].target_id);
      return;
    }

    if (selectedTargetId && !targets.some((target) => target.target_id === selectedTargetId) && targets.length > 0) {
      setSelectedTargetId(targets[0].target_id);
    }
  }, [selectedTargetId, targets]);

  useEffect(() => {
    if (!token) {
      return;
    }

    let disposed = false;
    setStatus("connecting");
    setReplay(null);

    getSession(baseUrl, token)
      .then((session) => {
        if (disposed) {
          return;
        }

        setStatus("connected");
        setSessionName(session.username);
        setSessionScopes(session.scopes);
        setEventLog((current) =>
          pushLog(current, buildInfoLog("セッション接続", `${session.username} / 権限 ${session.scopes.join(", ")}`))
        );

        socketRef.current?.close();
        socketRef.current = connectOpsSocket(wsBaseUrl, token, (message: WsServerMessage) => {
          if (message.type === "snapshot_full") {
            setSnapshot(message.payload);
            return;
          }

          if (message.type === "journal_appended") {
            setEventLog((current) => pushLog(current, buildJournalLogEntry(message.payload)));
            return;
          }

          if (message.type === "telemetry_appended") {
            setTelemetry((current) => [message.payload, ...current].slice(0, logLimit));
            setEventLog((current) => pushLog(current, buildTelemetryLogEntry(message.payload)));
            return;
          }

          if (message.type === "projection_changed") {
            setEventLog((current) => pushLog(current, buildInfoLog("公開表示更新", "public mirror の最新状態を反映")));
          }
        });
      })
      .catch(() => {
        localStorage.removeItem("sf_token");
        setToken(null);
        setStatus("auth-error");
      });

    fetchTelemetry(baseUrl, token)
      .then((payload) => {
        if (disposed) {
          return;
        }

        setTelemetry(payload.events);
        setEventLog((current) =>
          current.length > 0 ? current : payload.events.map(buildTelemetryLogEntry).slice(0, logLimit)
        );
      })
      .catch(() => undefined);

    return () => {
      disposed = true;
      socketRef.current?.close();
    };
  }, [token]);

  useEffect(() => {
    const currentScore = activePlay?.official_score ?? 0;
    const previousScore = previousScoreRef.current;
    previousScoreRef.current = currentScore;

    if (previousScore === null || previousScore === currentScore) {
      return;
    }

    setScoreFlash(true);
    const timeout = window.setTimeout(() => setScoreFlash(false), 420);
    return () => window.clearTimeout(timeout);
  }, [activePlay?.official_score, activePlay?.play_id]);

  const navigate = (nextRoute: RouteMode) => {
    const nextPath =
      nextRoute === "maintenance" ? "/maintenance" : nextRoute === "staff" ? "/staff" : "/ops";
    window.history.pushState({}, "", nextPath);
    setRoute(nextRoute);
  };

  const updateSnapshot = async (task: Promise<OpsSnapshot>) => {
    const nextSnapshot = await task;
    setSnapshot(nextSnapshot);
  };

  const doLogin = async () => {
    const response = await login(baseUrl, username, password);
    localStorage.setItem("sf_token", response.token);
    setToken(response.token);
  };

  const createNewPlay = async () => {
    if (!token) {
      return;
    }

    const nextName = playerName.trim() || "プレイヤー";
    await updateSnapshot(createPlay(baseUrl, token, nextName));
  };

  const runPlayAction = async (action: "prepare" | "start" | "end" | "reset") => {
    if (!token || !activePlayId) {
      return;
    }

    await updateSnapshot(postPlayAction(baseUrl, token, activePlayId, action));
  };

  const invalidatePlay = async () => {
    if (!token || !activePlayId) {
      return;
    }

    await updateSnapshot(cancelPlay(baseUrl, token, activePlayId));
  };

  const toggleSelectedTarget = async (enabled: boolean) => {
    if (!token || !selectedTarget) {
      return;
    }

    await updateSnapshot(setTargetEnabled(baseUrl, token, selectedTarget.target_id, enabled));
  };

  const acknowledgeOpenFaults = async () => {
    if (!token || unacknowledgedFaults.length === 0) {
      return;
    }

    let nextSnapshot: OpsSnapshot | null = null;
    for (const fault of unacknowledgedFaults) {
      nextSnapshot = await acknowledgeFault(baseUrl, token, fault.fault_id);
    }

    if (nextSnapshot) {
      setSnapshot(nextSnapshot);
    }
  };

  const simulateSelectedTargetHit = async () => {
    if (!token || !selectedTarget) {
      return;
    }

    await updateSnapshot(simulateHit(baseUrl, token, "sim-node-01", selectedTarget.target_id));
  };

  const loadReplay = async () => {
    if (!token || !activePlayId) {
      return;
    }

    const report = await fetchReplay(baseUrl, token, activePlayId);
    setReplay(report);
    setEventLog((current) =>
      pushLog(
        current,
        buildInfoLog(
          "リプレイ読込",
          `${report.play_id} / 確定 ${report.confirmed_hits.length} / 棄却 ${report.rejected_hits.length}`
        )
      )
    );
  };

  const refreshTelemetryFeed = async () => {
    if (!token) {
      return;
    }

    const payload = await fetchTelemetry(baseUrl, token);
    setTelemetry(payload.events);
    setEventLog((current) => pushLog(current, buildInfoLog("フィード更新", "最新テレメトリを再取得しました")));
  };

  if (!token) {
    return (
      <main className="console-shell auth-shell">
        <section className="login-panel">
          <div className="login-copy">
            <span className="brand-kicker">Station Fighters</span>
            <h1>運営卓ログイン</h1>
            <p>運営・保守・公開表示の authority は Control Core にあります。</p>
          </div>

          <div className="login-form">
            <label className="field">
              <span className="field-label">オペレータ ID</span>
              <input value={username} onChange={(event) => setUsername(event.target.value)} />
            </label>
            <label className="field">
              <span className="field-label">パスワード</span>
              <input
                type="password"
                value={password}
                placeholder="ローカル運営パスワード"
                onChange={(event) => setPassword(event.target.value)}
              />
            </label>
            <button className="action-button tone-safe" type="button" onClick={() => void doLogin()}>
              接続
            </button>
          </div>
        </section>
      </main>
    );
  }

  if (route === "staff") {
    return (
      <StaffConsole
        activePlay={activePlay}
        connectionReady={status === "connected"}
        hasBlockingFault={unacknowledgedFaults.length > 0}
        nextGroupName={playerName}
        onNextGroupNameChange={setPlayerName}
        onCreatePlay={createNewPlay}
        onPreparePlay={() => runPlayAction("prepare")}
        onStartPlay={() => runPlayAction("start")}
        onResetPlay={() => runPlayAction("reset")}
      />
    );
  }

  return (
    <main className={`console-shell route-${route}`}>
      <header className="status-bar">
        <div className="status-bar-main">
          <div className="brand-block">
            <span className="brand-kicker">Station Fighters</span>
            <div className="brand-row">
              <h1>運営指令コンソール</h1>
              <span className={`signal-tag tone-${aggregateState.tone}`}>{aggregateState.code}</span>
            </div>
            <p className="brand-note">
              {route === "ops" ? "即時運営操作と盤面監視" : "保守・障害確認・リプレイ監査"}
            </p>
          </div>

          <div className="route-switch">
            <button type="button" className={route === "ops" ? "is-active" : ""} onClick={() => navigate("ops")}>
              運営
            </button>
            <button
              type="button"
              className={route === "maintenance" ? "is-active" : ""}
              onClick={() => navigate("maintenance")}
            >
              保守
            </button>
            <button type="button" className={route === "staff" ? "is-active" : ""} onClick={() => navigate("staff")}>
              係員
            </button>
          </div>
        </div>

        <div className="status-strip">
          <StatusChip label="総合状態" value={aggregateState.code} tone={aggregateState.tone} />
          <StatusChip label="接続" value={labelForConnection(status)} tone={toneForConnection(status)} />
          <StatusChip label="プレイ" value={labelForPlayState(playState)} tone={toneForPlayState(playState)} />
          <StatusChip label="障害" value={`${snapshot.faults.length} 件`} tone={toneForFaults(snapshot.faults)} />
          <StatusChip label="ノード" value={labelForNodeStatus(worstNode)} tone={toneForNodeStatus(worstNode)} />
          <StatusChip
            label="ターゲット"
            value={`${enabledTargets}/${targets.length}`}
            tone={disabledTargets > 0 ? "warning" : "safe"}
          />
          <StatusChip label="更新" value={formatClock(snapshot.updated_at)} tone="neutral" />
        </div>
      </header>

      <section className="console-grid">
        <aside className="support-column">
          <ConsolePanel title="運用概要" subtitle="総合状態と当該プレイの要点" tone={aggregateState.tone}>
            <div className={`summary-banner tone-${aggregateState.tone}`}>
              <span className="summary-code">{aggregateState.code}</span>
              <strong>{aggregateState.headline}</strong>
              <p>{aggregateState.detail}</p>
            </div>

            <div className="metric-grid">
              <div className="metric-card">
                <span className="metric-label">プレイヤー</span>
                <strong>{activePlay?.player_name ?? "未登録"}</strong>
              </div>
              <div className={`metric-card ${scoreFlash ? "is-flashing" : ""}`.trim()}>
                <span className="metric-label">公式スコア</span>
                <strong>{activePlay?.official_score ?? 0}</strong>
              </div>
              <div className="metric-card">
                <span className="metric-label">確定命中</span>
                <strong>{activePlay?.confirmed_hits.length ?? 0}</strong>
              </div>
              <div className="metric-card">
                <span className="metric-label">棄却命中</span>
                <strong>{activePlay?.rejected_hits.length ?? 0}</strong>
              </div>
            </div>

            <div className="readout-row">
              <div className="readout">
                <span className="readout-label">プレイ ID</span>
                <strong>{activePlayId ?? "待機中"}</strong>
              </div>
              <div className="readout">
                <span className="readout-label">最終命中</span>
                <strong>{activePlay?.last_confirmed_hit?.target_id ?? "--"}</strong>
              </div>
            </div>
          </ConsolePanel>

          <ConsolePanel title="系統状態" subtitle="上段 summary と詳細の関係" tone={aggregateState.tone}>
            <div className="system-note">
              <span className="metric-label">総合判定</span>
              <strong>{aggregateState.headline}</strong>
              <p>{aggregateState.detail}</p>
            </div>

            <div className="fault-list">
              {snapshot.faults.length > 0 ? (
                snapshot.faults.map((fault) => (
                  <article
                    key={fault.fault_id}
                    className={`fault-card tone-${fault.status === "acknowledged" ? "warning" : "danger"}`}
                  >
                    <div className="fault-head">
                      <strong>{fault.fault_id}</strong>
                      <span>{labelForFaultStatus(fault.status)}</span>
                    </div>
                    <p>{fault.message}</p>
                  </article>
                ))
              ) : (
                <div className="empty-state">未確認の障害はありません。</div>
              )}
            </div>

            <div className="node-list">
              {snapshot.nodes.length > 0 ? (
                snapshot.nodes.map((node) => (
                  <article key={node.node_id} className={`node-card tone-${toneForNodeStatus(node.status)}`}>
                    <div className="fault-head">
                      <strong>{node.node_id}</strong>
                      <span>{labelForNodeStatus(node.status)}</span>
                    </div>
                    <p>最終検知 {formatStamp(node.last_seen_at)} / seq {node.last_sequence ?? "--"}</p>
                  </article>
                ))
              ) : (
                <div className="empty-state">まだノード検知はありません。</div>
              )}
            </div>
          </ConsolePanel>

          <ConsolePanel
            title="選択ターゲット"
            subtitle="盤面選択の詳細"
            tone={selectedTarget ? (selectedTarget.enabled ? "safe" : "danger") : "neutral"}
          >
            {selectedTarget && selectedSlot ? (
              <div className={`target-detail-card tone-${selectedTarget.enabled ? "safe" : "danger"}`}>
                <div className="target-detail-head">
                  <strong>{selectedTarget.target_id}</strong>
                  <span>{selectedTarget.enabled ? "運用中" : "停止中"}</span>
                </div>
                <div className="target-detail-grid">
                  <span>物理位置</span>
                  <strong>{selectedSlot.label}</strong>
                  <span>配点</span>
                  <strong>{selectedTarget.points || "--"}</strong>
                  <span>ステーション</span>
                  <strong>{selectedTarget.station_id}</strong>
                  <span>最終命中</span>
                  <strong>{latestHitTarget === selectedTarget.target_id ? "直近命中" : "未選出"}</strong>
                </div>
              </div>
            ) : (
              <div className="empty-state">盤面からターゲットを選択してください。</div>
            )}
          </ConsolePanel>
        </aside>

        <section className="main-column">
          <ConsolePanel title="プレイ盤面" subtitle="中央状態と 4x4 物理配置" tone={aggregateState.tone}>
            <div className="play-stage">
              <div className="play-stage-top">
                <div className="play-board">
                  <div className={`score-block tone-${toneForPlayState(playState)} ${scoreFlash ? "is-flashing" : ""}`.trim()}>
                    <span className="score-block-label">公式スコア</span>
                    <strong className="score-block-value">{activePlay?.official_score ?? 0}</strong>
                    <span className="score-block-meta">
                      {activePlay ? `${labelForPlayState(playState)} / ${activePlay.player_name}` : "次プレイ待機"}
                    </span>
                  </div>

                  <div className="play-lane">
                    <div className="lane-segment">
                      <span className="metric-label">開始</span>
                      <strong>{formatStamp(activePlay?.started_at)}</strong>
                    </div>
                    <div className="lane-segment">
                      <span className="metric-label">終了</span>
                      <strong>{formatStamp(activePlay?.ended_at)}</strong>
                    </div>
                    <div className="lane-segment">
                      <span className="metric-label">最終命中</span>
                      <strong>{activePlay?.last_confirmed_hit?.target_id ?? "--"}</strong>
                    </div>
                    <div className="lane-segment">
                      <span className="metric-label">運用者</span>
                      <strong>{sessionName ? `${sessionName} / ${sessionScopes.join(", ")}` : "session"}</strong>
                    </div>
                  </div>
                </div>

                <div className="target-stage">
                  <div className="target-stage-head">
                    <div>
                      <span className="metric-label">ターゲット盤</span>
                      <strong>{disabledTargets > 0 ? "一部停止あり" : "全面運用可能"}</strong>
                    </div>
                    <div className="target-stage-summary">
                      <span>運用中 {enabledTargets}</span>
                      <span>停止 {disabledTargets}</span>
                      <span>直近命中 {latestHitTarget ?? "--"}</span>
                    </div>
                  </div>

                  <div className="target-stage-overview">
                    {selectedTarget && selectedSlot ? (
                      <div
                        className={`target-spotlight tone-${selectedTargetTone} ${selectedTargetIsLive ? "is-live" : ""}`.trim()}
                      >
                        <div className="target-spotlight-head">
                          <div className="target-spotlight-title">
                            <span className="metric-label">選択ターゲット</span>
                            <strong>{selectedTarget.target_id}</strong>
                            <p>{selectedSlot.label}</p>
                          </div>
                          <div className="target-spotlight-tags">
                            <span className={`target-flag tone-${selectedTargetTone}`}>
                              {selectedTarget.enabled ? "運用中" : "停止中"}
                            </span>
                            {selectedTargetIsLive ? <span className="target-flag tone-info">直近命中</span> : null}
                          </div>
                        </div>

                        <div className="target-spotlight-metrics">
                          <div className="target-spotlight-metric">
                            <span>位置</span>
                            <strong>{selectedSlot.label}</strong>
                          </div>
                          <div className="target-spotlight-metric">
                            <span>配点</span>
                            <strong>{selectedTarget.points}</strong>
                          </div>
                          <div className="target-spotlight-metric">
                            <span>所属</span>
                            <strong>{selectedTarget.station_id}</strong>
                          </div>
                          <div className="target-spotlight-metric">
                            <span>命中状態</span>
                            <strong>{selectedTargetIsLive ? "直近命中" : "監視中"}</strong>
                          </div>
                        </div>
                      </div>
                    ) : (
                      <div className="empty-state">盤面からターゲットを選択して詳細を表示します。</div>
                    )}

                    <div className="target-board-summary">
                      <div className="target-summary-card">
                        <span className="metric-label">盤面要約</span>
                        <strong>{disabledTargets > 0 ? "停止面あり" : "全面運用可能"}</strong>
                      </div>
                      <div className="target-summary-card">
                        <span className="metric-label">選択中</span>
                        <strong>{selectedTarget?.target_id ?? "--"}</strong>
                      </div>
                      <div className="target-summary-card">
                        <span className="metric-label">直近命中</span>
                        <strong>{latestHitTarget ?? "--"}</strong>
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              <div className="target-grid-4x4">
                {targetSlots.map((slot) => {
                  const target = slot.target;
                  const tone: Tone = target ? (target.enabled ? "safe" : "danger") : "neutral";
                  const isSelected = selectedTarget?.target_id === target?.target_id;
                  const isLive = latestHitTarget !== null && latestHitTarget === target?.target_id;
                  const isStandby = target === null;

                  return (
                    <button
                      key={`${slot.slot}_${slot.targetId}`}
                      type="button"
                      className={`target-cell tone-${tone} ${isSelected ? "is-selected" : ""} ${isLive ? "is-live" : ""} ${isStandby ? "is-standby" : ""}`.trim()}
                      onClick={() => setSelectedTargetId(target?.target_id ?? slot.targetId)}
                    >
                      <div className="target-cell-head">
                        <span className="target-cell-slot">{String(slot.slot).padStart(2, "0")}</span>
                        <span className="target-cell-marker">
                          {isLive ? "命中" : isSelected ? "選択" : isStandby ? "待機" : "稼働"}
                        </span>
                      </div>
                      <strong className="target-cell-id">{target?.target_id ?? slot.targetId}</strong>
                      <span className="target-cell-status">
                        {target ? (target.enabled ? "運用中" : "停止中") : "未割当"}
                      </span>
                      <div className="target-cell-foot">
                        <span className="target-cell-points">{target ? `+${target.points}` : "standby"}</span>
                        <span className="target-cell-location">{slot.label}</span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          </ConsolePanel>

          {route === "maintenance" ? (
            <ConsolePanel title="リプレイ詳細" subtitle="現在プレイの forensic summary" tone="info">
              {replay ? (
                <div className="metric-grid compact">
                  <div className="metric-card">
                    <span className="metric-label">対象プレイ</span>
                    <strong>{replay.play_id}</strong>
                  </div>
                  <div className="metric-card">
                    <span className="metric-label">プレイヤー</span>
                    <strong>{replay.player_name ?? "--"}</strong>
                  </div>
                  <div className="metric-card">
                    <span className="metric-label">最終状態</span>
                    <strong>{replay.final_state ? labelForPlayState(replay.final_state) : "--"}</strong>
                  </div>
                  <div className="metric-card">
                    <span className="metric-label">イベント数</span>
                    <strong>{replay.authoritative_events.length}</strong>
                  </div>
                </div>
              ) : (
                <div className="empty-state">保守操作から現在プレイのリプレイを読み込んでください。</div>
              )}
            </ConsolePanel>
          ) : (
            <ConsolePanel title="上位結果" subtitle="終了済みプレイの上位一覧" tone="info">
              <div className="leaderboard-table">
                {snapshot.leaderboard.length > 0 ? (
                  snapshot.leaderboard.map((entry, index) => (
                    <div key={entry.play_id} className="leaderboard-row">
                      <span>{String(index + 1).padStart(2, "0")}</span>
                      <strong>{entry.player_name}</strong>
                      <span>{entry.official_score}</span>
                    </div>
                  ))
                ) : (
                  <div className="empty-state">まだ上位結果はありません。</div>
                )}
              </div>
            </ConsolePanel>
          )}

          <div className="compact-drawers">
            <details className="compact-drawer">
              <summary>系統詳細</summary>
              <div className="compact-drawer-body">
                <div className="metric-grid compact">
                  <div className="metric-card">
                    <span className="metric-label">総合状態</span>
                    <strong>{aggregateState.code}</strong>
                  </div>
                  <div className="metric-card">
                    <span className="metric-label">最悪ノード</span>
                    <strong>{labelForNodeStatus(worstNode)}</strong>
                  </div>
                </div>
              </div>
            </details>

            <details className="compact-drawer">
              <summary>イベントログ</summary>
              <div className="compact-drawer-body">
                <EventLog entries={eventLog} emptyLabel="まだイベントはありません。" />
              </div>
            </details>
          </div>
        </section>

        <aside className="log-column">
          <ConsolePanel title="イベントログ" subtitle="INFO / WARN / ERROR / CRITICAL" tone="info" className="log-panel">
            <EventLog entries={eventLog} emptyLabel="まだイベントはありません。" />
          </ConsolePanel>
        </aside>
      </section>

      <footer className="action-dock">
        <div className="dock-head">
          <div>
            <span className="brand-kicker">操作卓</span>
            <strong>{route === "ops" ? "通常運営モード" : "保守モード"}</strong>
          </div>
          <span className={`signal-tag tone-${aggregateState.tone}`}>{aggregateState.code}</span>
        </div>

        <div className="dock-input-row">
          <label className="field large">
            <span className="field-label">次プレイヤー名</span>
            <input value={playerName} onChange={(event) => setPlayerName(event.target.value)} />
          </label>
          <div className="field read-only">
            <span className="field-label">選択ターゲット</span>
            <strong>{selectedTarget?.target_id ?? "未選択"}</strong>
          </div>
          <div className="field read-only">
            <span className="field-label">運用者</span>
            <strong>{sessionName || "operator"}</strong>
          </div>
        </div>

        <div className="action-clusters">
          <section className="action-cluster tone-safe">
            <header className="action-cluster-head">
              <div>
                <p className="panel-title">通常運営</p>
                <p className="panel-subtitle">受付、準備、開始、終了</p>
              </div>
            </header>
            <div className="action-grid">
              <button className="action-button tone-info" type="button" disabled={!canCreate} onClick={() => void createNewPlay()}>
                新規登録
              </button>
              <button className="action-button tone-warning" type="button" disabled={!canPrepare} onClick={() => void runPlayAction("prepare")}>
                次プレイ準備
              </button>
              <button className="action-button tone-safe" type="button" disabled={!canStart} onClick={() => void runPlayAction("start")}>
                プレイ開始
              </button>
              <button className="action-button tone-danger" type="button" disabled={!canEnd} onClick={() => void runPlayAction("end")}>
                プレイ終了
              </button>
            </div>
          </section>

          <section className="action-cluster tone-warning">
            <header className="action-cluster-head">
              <div>
                <p className="panel-title">注意操作</p>
                <p className="panel-subtitle">復旧、確認、保守遷移</p>
              </div>
            </header>
            <div className="action-grid">
              <button className="action-button tone-warning" type="button" disabled={!canReset} onClick={() => void runPlayAction("reset")}>
                リセット
              </button>
              <button className="action-button tone-info" type="button" disabled={!canAcknowledgeFaults} onClick={() => void acknowledgeOpenFaults()}>
                障害確認
              </button>
              <button className="action-button tone-info" type="button" disabled={!activePlayId} onClick={() => void loadReplay()}>
                リプレイ読込
              </button>
              <button className="action-button tone-info" type="button" onClick={() => void refreshTelemetryFeed()}>
                フィード更新
              </button>
              <button className="action-button tone-safe" type="button" disabled={!canEnableTarget} onClick={() => void toggleSelectedTarget(true)}>
                的を復帰
              </button>
              <button className="action-button tone-neutral" type="button" onClick={() => navigate(route === "ops" ? "maintenance" : "ops")}>
                {route === "ops" ? "保守へ切替" : "運営へ戻る"}
              </button>
              {route === "maintenance" ? (
                <button
                  className="action-button tone-neutral"
                  type="button"
                  disabled={!canSimulateSelected}
                  onClick={() => void simulateSelectedTargetHit()}
                >
                  選択的を試験命中
                </button>
              ) : null}
            </div>
          </section>

          <section className="action-cluster tone-danger">
            <header className="action-cluster-head">
              <div>
                <p className="panel-title">危険操作</p>
                <p className="panel-subtitle">運営停止や対象外処理</p>
              </div>
            </header>
            <div className="action-grid">
              <button className="action-button tone-danger" type="button" disabled={!canCancel} onClick={() => void invalidatePlay()}>
                無効試合
              </button>
              <button className="action-button tone-danger" type="button" disabled={!canDisableTarget} onClick={() => void toggleSelectedTarget(false)}>
                的を停止
              </button>
            </div>
          </section>
        </div>

        <div className="feed-list dock-feed">
          {recentTelemetry.length > 0 ? (
            recentTelemetry.map((entry) => (
              <article key={entry.id} className={`feed-row tone-${entry.tone}`}>
                <span>{entry.time}</span>
                <strong>{entry.title}</strong>
                <span>{entry.detail}</span>
              </article>
            ))
          ) : (
            <div className="empty-state">テレメトリ待機中です。</div>
          )}
        </div>
      </footer>
    </main>
  );
}
