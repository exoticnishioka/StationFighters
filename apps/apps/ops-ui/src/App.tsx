import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  acknowledgeFault,
  cancelPlay,
  clearNextGroup,
  connectOpsSocket,
  createPlay,
  createPlayFromQueue,
  fetchReplay,
  fetchTelemetry,
  getSession,
  login,
  overridePlayScore,
  postPlayAction,
  queueNextGroup,
  setTargetEnabled,
  simulateHit,
  wipeOperationalData
} from "@station-fighters/control-core-client";
import type {
  FaultView,
  LeaderboardEntry,
  NodeCriticality,
  NodeHealthSnapshot,
  NodeHealthStatus,
  OpsSnapshot,
  PlaySnapshot,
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
type MaintenanceTab = "audit" | "targets" | "replay" | "control";
type MaintenanceControlMode = "score" | "wipe";
type OpsWorkspaceTab = "overview" | "board" | "actions" | "activity";
type Tone = "safe" | "warning" | "danger" | "info" | "neutral";
type ConnectionStatus = "offline" | "connecting" | "connected" | "auth-error";
type Severity = "INFO" | "WARN" | "ERROR" | "CRITICAL";
type OpsGuideActionKey = "registration" | "prepare" | "start" | "end" | "reset" | "maintenance" | "none";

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

type OpsGuideAction = {
  key: OpsGuideActionKey;
  label: string;
  tone: Tone;
  disabled: boolean;
  detail: string;
};

type OpsGuide = {
  title: string;
  detail: string;
  primary: OpsGuideAction;
  support: Array<{ label: string; detail: string }>;
  caution?: string;
};

type MaintenanceGuide = {
  title: string;
  detail: string;
  helper: string;
  caution?: string;
};

type WorkflowStep = {
  title: string;
  detail: string;
  tone: Tone;
  hint?: string;
};

type OperationFeedback = {
  tone: Tone;
  title: string;
  detail: string;
  issuedAt: number;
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
    next_registration_number: 1,
    queued_player_name: null,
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

function pathForRoute(route: RouteMode): string {
  return route === "maintenance" ? "/maintenance" : route === "staff" ? "/staff" : "/ops";
}

function canAccessRoute(route: RouteMode, scopes: string[]): boolean {
  if (route === "maintenance") {
    return scopes.includes("maintenance");
  }
  return scopes.includes("ops");
}

function defaultRouteForScopes(scopes: string[]): RouteMode {
  if (scopes.includes("ops")) {
    return "ops";
  }
  if (scopes.includes("maintenance")) {
    return "maintenance";
  }
  return "ops";
}

function resolveAccessibleRoute(route: RouteMode, scopes: string[]): RouteMode {
  return canAccessRoute(route, scopes) ? route : defaultRouteForScopes(scopes);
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

function summarizeError(error: unknown): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }

  return "通信または認証に失敗しました。画面を再読込して再試行してください。";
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

function initialsForLabel(value: string | null | undefined): string {
  const trimmed = value?.trim();
  if (!trimmed) {
    return "--";
  }

  const compact = trimmed.replace(/\s+/g, " ").trim();
  if (/^[A-Za-z0-9]/.test(compact)) {
    return compact
      .split(" ")
      .slice(0, 2)
      .map((token) => token[0]?.toUpperCase() ?? "")
      .join("")
      .slice(0, 2);
  }

  return compact.slice(0, 2);
}

function buildQueuedPlayerName(rawValue: string, sequence: number): string {
  const trimmed = rawValue.trim();
  if (!trimmed) {
    return `${sequence} / 未入力`;
  }

  return `${sequence} / ${trimmed}`;
}

function normalizePlayerName(rawValue: string): string {
  return rawValue.trim();
}

function formatPlayLabel(
  registrationNumber: number | null | undefined,
  playerName: string | null | undefined,
  emptyLabel = "待機中"
): string {
  const normalizedName = playerName?.trim() ?? "";
  if (!normalizedName) {
    return emptyLabel;
  }

  if (!registrationNumber || registrationNumber < 1) {
    return normalizedName;
  }

  return `${registrationNumber} / ${normalizedName}`;
}

function formatActivePlayLabel(play: PlaySnapshot | null | undefined): string {
  if (!play) {
    return "待機中";
  }

  return formatPlayLabel(play.registration_number, play.player_name, "待機中");
}

function formatLeaderboardLabel(entry: LeaderboardEntry): string {
  return formatPlayLabel(entry.registration_number, entry.player_name, entry.player_name);
}

function formatReplayLabel(report: ReplayReport | null): string {
  if (!report) {
    return "--";
  }

  return formatPlayLabel(report.registration_number, report.player_name, report.player_name ?? "--");
}

function labelForScope(scope: string): string {
  if (scope === "ops") {
    return "運営";
  }
  if (scope === "maintenance") {
    return "保守";
  }
  return scope;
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

function labelForNodeCriticality(criticality: NodeCriticality): string {
  return criticality === "critical" ? "重要系" : "補助系";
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
      detail: "このプレイは記録対象外です。必要なら現プレイを破棄して次プレイへ進みます。"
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

function buildOpsGuide(params: {
  playState: PlayState | "idle";
  activePlayLabel: string;
  hasQueue: boolean;
  queuedGroupLabel: string;
  hasBlockingFault: boolean;
  canRunRegistrationPrimary: boolean;
  canPrepare: boolean;
  canStart: boolean;
  canEnd: boolean;
  canReset: boolean;
  canAccessMaintenance: boolean;
  canQueueNextGroup: boolean;
}): OpsGuide {
  const {
    playState,
    activePlayLabel,
    hasQueue,
    queuedGroupLabel,
    hasBlockingFault,
    canRunRegistrationPrimary,
    canPrepare,
    canStart,
    canEnd,
    canReset,
    canAccessMaintenance,
    canQueueNextGroup
  } = params;

  if (hasBlockingFault) {
    return {
      title: "まず障害内容を確認してください",
      detail: "この状態では運営を進めず、保守画面で原因確認を優先します。",
      primary: {
        key: canAccessMaintenance ? "maintenance" : "none",
        label: canAccessMaintenance ? "保守画面を開く" : "責任者へ連絡",
        tone: "danger",
        disabled: !canAccessMaintenance,
        detail: canAccessMaintenance ? "障害の確認と復旧判断へ移動します。" : "保守権限のある端末で確認が必要です。"
      },
      support: [
        { label: "現プレイ", detail: activePlayLabel },
        { label: "補足", detail: "無理に進行を続けず、原因確認を優先します。" }
      ],
      caution: "異常時の復旧操作は保守画面で行います。"
    };
  }

  if (playState === "created" && canPrepare) {
    return {
      title: "お客さまの準備が終わったら次へ進めてください",
      detail: "乗車確認と安全確認が済んだら「準備完了」に進みます。",
      primary: {
        key: "prepare",
        label: "準備完了へ進む",
        tone: "warning",
        disabled: false,
        detail: "この組を発車前チェック完了にします。"
      },
      support: [
        { label: "現在の組", detail: activePlayLabel },
        { label: "次に来る操作", detail: "準備完了のあとでプレイ開始します。" }
      ]
    };
  }

  if (playState === "prepared" && canStart) {
    return {
      title: "準備が整っています",
      detail: "案内が済んでいれば、このままプレイ開始できます。",
      primary: {
        key: "start",
        label: "プレイ開始",
        tone: "safe",
        disabled: false,
        detail: "現在の組を本番開始します。"
      },
      support: [
        { label: "現在の組", detail: activePlayLabel },
        { label: "補足", detail: "開始後は終了までこの組を進行します。" }
      ]
    };
  }

  if (playState === "started" && canEnd) {
    return {
      title: "走行が終わったら終了してください",
      detail: "走行中は余計な操作をせず、終わったら終了だけを押します。",
      primary: {
        key: "end",
        label: "プレイ終了",
        tone: "danger",
        disabled: false,
        detail: "この組の走行を終了して結果確定へ進めます。"
      },
      support: [
        { label: "現在の組", detail: activePlayLabel },
        { label: "並行作業", detail: canQueueNextGroup ? "次の組名は先に入力して保存できます。" : "次の組を先に入力しておくと引き継ぎが速くなります。" }
      ]
    };
  }

  if ((playState === "ended" || playState === "cancelled" || playState === "faulted") && canReset) {
    return {
      title: "この組の片付けをしてください",
      detail: "次の組へ進む前に、現プレイを卓から外して待機に戻します。",
      primary: {
        key: "reset",
        label: "待機に戻す",
        tone: "warning",
        disabled: false,
        detail: "現プレイを片付けて次の受付へ戻します。"
      },
      support: [
        { label: "現在の組", detail: activePlayLabel },
        { label: "次の組", detail: hasQueue ? `${queuedGroupLabel} を待機中です。` : "次の組はまだ入っていません。" }
      ]
    };
  }

  if (hasQueue) {
    return {
      title: "次の組はもう登録できます",
      detail: "共有キューに入っている組をそのまま受付開始できます。",
      primary: {
        key: "registration",
        label: "キューから登録",
        tone: "safe",
        disabled: !canRunRegistrationPrimary,
        detail: `${queuedGroupLabel} を現在の組として登録します。`
      },
      support: [
        { label: "待機中の次組", detail: queuedGroupLabel },
        { label: "補足", detail: "別端末で保存した組もここから始められます。" }
      ]
    };
  }

  return {
    title: "次の組名を入れてください",
    detail: "ここではまず組名を入れて登録します。登録後に準備と開始へ進みます。",
    primary: {
      key: "registration",
      label: "この内容で登録",
      tone: "info",
      disabled: !canRunRegistrationPrimary,
      detail: "組名が入ると登録できます。"
    },
    support: [
      { label: "番号", detail: "次の受付番号が自動で付きます。" },
      { label: "補足", detail: "走行中なら次の組として先に保存できます。" }
    ]
  };
}

function buildMaintenanceGuide(tab: MaintenanceTab): MaintenanceGuide {
  switch (tab) {
    case "audit":
      return {
        title: "止まった理由を順番に確認する画面です",
        detail: "障害、機器状態、直近の受信を上から読んで、どこで止まっているかを切り分けます。",
        helper: "まずこのタブで、進行を止めるべき異常かどうかを確認します。"
      };
    case "targets":
      return {
        title: "問題のある的だけを個別に扱う画面です",
        detail: "盤面から対象を選び、その的だけを止める・戻す・反応確認します。",
        helper: "1面だけ問題があるときは、このタブで個別に処置します。"
      };
    case "replay":
      return {
        title: "直前の記録を順に見返す画面です",
        detail: "リプレイと受信記録を読み、確定命中や棄却の理由を追います。",
        helper: "スコアや判定理由を確認したいときに使います。"
      };
    default:
      return {
        title: "点数や過去データを責任者判断で直す画面です",
        detail: "スコア補正や記録全消去など、元に戻せない可能性がある操作をまとめています。",
        helper: "必要性がはっきりしたときだけ使い、通常運営では触りません。",
        caution: "元に戻せない操作を含みます。何が変わるかを確認してから実行してください。"
      };
  }
}

function buildMaintenanceSteps(params: {
  tab: MaintenanceTab;
  selectedTarget: TargetStatusView | null;
  hasBlockingFault: boolean;
  unacknowledgedFaults: number;
  replayLoaded: boolean;
  telemetryCount: number;
  canEnableTarget: boolean;
  canDisableTarget: boolean;
  canSimulateSelected: boolean;
  activePlayLabel: string;
}): WorkflowStep[] {
  const {
    tab,
    selectedTarget,
    hasBlockingFault,
    unacknowledgedFaults,
    replayLoaded,
    telemetryCount,
    canEnableTarget,
    canDisableTarget,
    canSimulateSelected,
    activePlayLabel
  } = params;

  switch (tab) {
    case "audit":
      return [
        {
          title: "上の状態カードを見る",
          detail: hasBlockingFault
            ? `未確認の異常が ${unacknowledgedFaults} 件あります。まず進行停止が必要かを判断します。`
            : "進行を止めるほどの異常は見えていません。軽微な注意点だけを確認します。",
          tone: hasBlockingFault ? "danger" : "warning",
          hint: "最初の確認"
        },
        {
          title: "受信と機器のどちらが原因か切り分ける",
          detail: `受信記録 ${telemetryCount} 件と系統状態を見比べて、盤面側か機器側かを絞ります。`,
          tone: "info",
          hint: "原因を絞る"
        },
        {
          title: "確認済みにするか、別タブへ進む",
          detail:
            unacknowledgedFaults > 0
              ? "内容を把握できたら「この異常を確認済みにする」を押します。盤面側なら「的の操作」へ進みます。"
              : "追加対応が必要なら「的の操作」または「記録確認」へ進みます。",
          tone: unacknowledgedFaults > 0 ? "warning" : "safe",
          hint: "次の判断"
        }
      ];
    case "targets":
      return [
        {
          title: "盤面で対象の的を選ぶ",
          detail: selectedTarget ? `${selectedTarget.target_id} を選択中です。` : "まず盤面から対象の的を選択します。",
          tone: selectedTarget ? "info" : "warning",
          hint: "1"
        },
        {
          title: "止める・戻す・反応確認を選ぶ",
          detail:
            canDisableTarget || canEnableTarget || canSimulateSelected
              ? "下の保守操作から、必要な1つだけを実行します。"
              : "選択中の的に対して今すぐ実行できる個別操作はありません。",
          tone: canDisableTarget || canEnableTarget || canSimulateSelected ? "info" : "neutral",
          hint: "2"
        },
        {
          title: "終わったら通常運営へ戻る",
          detail: "個別対応が終わったら、通常運営へ戻って進行を再開します。",
          tone: "safe",
          hint: "3"
        }
      ];
    case "replay":
      return [
        {
          title: "この組の記録を読む",
          detail: replayLoaded ? `${activePlayLabel} の記録を読込済みです。` : "「この組の記録を見る」で直前の記録を読み込みます。",
          tone: replayLoaded ? "safe" : "info",
          hint: "1"
        },
        {
          title: "確定命中と棄却を見比べる",
          detail: "スコア、確定命中、棄却命中を見て、判定の流れが妥当か確認します。",
          tone: "info",
          hint: "2"
        },
        {
          title: "必要なら手動調整へ進む",
          detail: "点数修正や履歴初期化が必要だと判断したときだけ「手動調整」を使います。",
          tone: "warning",
          hint: "3"
        }
      ];
    default:
      return [
        {
          title: "何を直すかを先に決める",
          detail: "点数だけ直すのか、過去データを全部消すのかを先に決めます。",
          tone: "warning",
          hint: "1"
        },
        {
          title: "必要な操作だけ実行する",
          detail: "点数修正は現在の組だけに効きます。全消去は上位結果と履歴まで消えます。",
          tone: "danger",
          hint: "2"
        },
        {
          title: "実行後は結果を見直す",
          detail: "反映後は記録確認または通常運営へ戻り、意図どおり変わったかを確認します。",
          tone: "info",
          hint: "3"
        }
      ];
  }
}

function readWorkflowLabel(hint: string | undefined): string | null {
  if (!hint) {
    return null;
  }

  const trimmed = hint.trim();
  return /^\d+$/.test(trimmed) ? null : trimmed;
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
    case "ops.next_group_queued.v1":
      return {
        ...base,
        severity: "INFO",
        tone: "info",
        title: "次組キュー更新",
        detail: `${readString(data, "player_name") ?? "未設定"} を待機キューへ保存`
      };
    case "ops.next_group_cleared.v1":
      return {
        ...base,
        severity: "WARN",
        tone: "warning",
        title: "次組キュー消去",
        detail: "共有キューをクリア"
      };
    case "play.created.v1":
      return {
        ...base,
        severity: "INFO",
        tone: "info",
        title: "プレイ登録",
        detail: readString(data, "player_name") ?? "組名未設定"
      };
    case "play.prepared.v1":
      return { ...base, severity: "INFO", tone: "safe", title: "準備完了", detail: "発車前の確認が完了" };
    case "play.started.v1":
      return { ...base, severity: "INFO", tone: "safe", title: "プレイ開始", detail: "走行を開始" };
    case "play.ended.v1":
      return {
        ...base,
        severity: "INFO",
        tone: "info",
        title: "プレイ終了",
        detail: `最終スコア ${readNumber(data, "final_score") ?? 0}`
      };
    case "play.reset.v1":
      return { ...base, severity: "WARN", tone: "warning", title: "現プレイ破棄", detail: "現在の組を待機に戻した" };
    case "play.score_overridden.v1":
      return {
        ...base,
        severity: "WARN",
        tone: "warning",
        title: "公式スコア上書き",
        detail: `${readNumber(data, "previous_score") ?? 0} -> ${readNumber(data, "official_score") ?? 0}`
      };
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
  const [operatorName, setOperatorName] = useState("");
  const [token, setToken] = useState<string | null>(() => localStorage.getItem("sf_token"));
  const [sessionUsername, setSessionUsername] = useState<string>("");
  const [sessionOperatorName, setSessionOperatorName] = useState<string>("");
  const [sessionScopes, setSessionScopes] = useState<string[]>([]);
  const [snapshot, setSnapshot] = useState<OpsSnapshot>(emptySnapshot());
  const [status, setStatus] = useState<ConnectionStatus>("offline");
  const [playerName, setPlayerName] = useState("");
  const [telemetry, setTelemetry] = useState<unknown[]>([]);
  const [replay, setReplay] = useState<ReplayReport | null>(null);
  const [eventLog, setEventLog] = useState<LogEntry[]>([]);
  const [operationFeedback, setOperationFeedback] = useState<OperationFeedback | null>(null);
  const [scoreFlash, setScoreFlash] = useState(false);
  const [scoreOverrideInput, setScoreOverrideInput] = useState("0");
  const [selectedTargetId, setSelectedTargetId] = useState<string | null>(null);
  const [maintenanceTab, setMaintenanceTab] = useState<MaintenanceTab>("audit");
  const [maintenanceControlMode, setMaintenanceControlMode] = useState<MaintenanceControlMode>("score");
  const [opsWorkspaceTab, setOpsWorkspaceTab] = useState<OpsWorkspaceTab>("overview");
  const socketRef = useRef<WebSocket | null>(null);
  const previousScoreRef = useRef<number | null>(null);
  const snapshotRevisionRef = useRef(0);

  const isOps = route === "ops";
  const isMaintenance = route === "maintenance";
  const canAccessOps = sessionScopes.includes("ops");
  const canAccessMaintenance = sessionScopes.includes("maintenance");
  const canAccessStaff = canAccessOps;
  const sessionReady = status === "connected" && sessionScopes.length > 0;
  const isOpsOverviewTab = isOps && opsWorkspaceTab === "overview";
  const isOpsBoardTab = isOps && opsWorkspaceTab === "board";
  const isOpsActionsTab = isOps && opsWorkspaceTab === "actions";
  const isOpsActivityTab = isOps && opsWorkspaceTab === "activity";
  const isMaintenanceAuditTab = isMaintenance && maintenanceTab === "audit";
  const isMaintenanceTargetsTab = isMaintenance && maintenanceTab === "targets";
  const isMaintenanceReplayTab = isMaintenance && maintenanceTab === "replay";
  const isMaintenanceControlTab = isMaintenance && maintenanceTab === "control";
  const isMaintenanceScoreMode = isMaintenanceControlTab && maintenanceControlMode === "score";
  const isMaintenanceWipeMode = isMaintenanceControlTab && maintenanceControlMode === "wipe";
  const activePlay = snapshot.play;
  const activePlayId = activePlay?.play_id ?? null;
  const playState = activePlay?.play_state ?? "idle";
  const targets = useMemo(() => fallbackTargets(snapshot.targets), [snapshot.targets]);
  const targetSlots = useMemo(() => buildTargetSlots(targets), [targets]);
  const enabledTargets = targets.filter((target) => target.enabled).length;
  const disabledTargets = targets.filter((target) => !target.enabled).length;
  const criticalNodes = useMemo(
    () => snapshot.nodes.filter((node) => node.criticality === "critical"),
    [snapshot.nodes]
  );
  const supportNodes = useMemo(
    () => snapshot.nodes.filter((node) => node.criticality === "non_critical"),
    [snapshot.nodes]
  );
  const degradedSupportNodes = useMemo(
    () => supportNodes.filter((node) => node.status !== "healthy"),
    [supportNodes]
  );
  const worstCriticalNode = worstNodeStatus(criticalNodes);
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
        worstNode: worstCriticalNode,
        disabledTargets
      }),
    [status, playState, snapshot.faults.length, unacknowledgedFaults.length, worstCriticalNode, disabledTargets]
  );

  const selectedTarget =
    targets.find((target) => target.target_id === selectedTargetId) ??
    targetSlots.find((slot) => slot.target)?.target ??
    null;

  const selectedSlot =
    targetSlots.find((slot) => slot.target?.target_id === selectedTarget?.target_id) ?? targetSlots[0] ?? null;
  const selectedTargetTone: Tone = selectedTarget ? (selectedTarget.enabled ? "safe" : "danger") : "neutral";
  const selectedTargetIsLive = Boolean(selectedTarget && latestHitTarget === selectedTarget.target_id);

  const queuedPlayerName = normalizePlayerName(snapshot.queued_player_name ?? "");
  const normalizedPlayerName = normalizePlayerName(playerName);
  const canSubmitLogin = operatorName.trim().length > 0 && username.trim().length > 0 && password.length > 0;
  const nextGroupSequence = snapshot.next_registration_number > 0 ? snapshot.next_registration_number : 1;
  const queuedPlayerPreview = buildQueuedPlayerName(normalizedPlayerName, nextGroupSequence);
  const queuedGroupLabel = queuedPlayerName ? buildQueuedPlayerName(queuedPlayerName, nextGroupSequence) : "未登録";
  const activePlayLabel = formatActivePlayLabel(activePlay);
  const hasQueuedGroup = queuedPlayerName.length > 0;
  const inputMatchesQueue = normalizedPlayerName.length > 0 && normalizedPlayerName === queuedPlayerName;
  const canCreate = !activePlayId && normalizedPlayerName.length > 0;
  const canQueueNextGroup = normalizedPlayerName.length > 0 && normalizedPlayerName !== queuedPlayerName;
  const canPromoteQueuedGroup = !activePlayId && hasQueuedGroup;
  const canClearRegistrationDraft = playerName.length > 0;
  const canClearQueuedGroup = hasQueuedGroup;
  const registrationSupportTone: Tone = activePlayId
    ? canQueueNextGroup ? "warning" : "neutral"
    : canPromoteQueuedGroup && (!normalizedPlayerName || inputMatchesQueue)
      ? "safe"
      : canCreate
        ? "safe"
        : "neutral";
  const registrationStatusDetail =
    normalizedPlayerName.length === 0
      ? activePlayId
        ? hasQueuedGroup
          ? `${activePlayLabel} の進行中です。${queuedGroupLabel} を次の組として待機させています。`
          : "現在の組を進行しながら、次の組名を先に入力して共有キューへ保存できます。"
        : hasQueuedGroup
          ? `${queuedGroupLabel} を待機中です。キューから登録するか、入力内容でそのまま登録できます。`
          : "組名を入れると、そのまま登録できます。"
      : activePlayId
        ? `${activePlayLabel} の進行中です。${queuedPlayerPreview} を共有キューへ保存できます。`
        : `${queuedPlayerPreview} として登録します。共有キューへの保存もできます。`;
  const registrationCurrentPlayMeta = activePlay
    ? `${labelForPlayState(playState)} / ${activePlay.registration_number} 組目`
    : "現在は待機中です";
  const registrationNextSlotMeta = hasQueuedGroup
    ? `${queuedGroupLabel} をこの番号で待機させています`
    : activePlayId
      ? "現プレイが終わり次第、この番号で登録できます"
      : "この番号で今すぐ登録できます";
  const registrationInputState = normalizedPlayerName || (hasQueuedGroup ? "キューを表示中" : "未入力");
  const canRunRegistrationPrimary = activePlayId
    ? canQueueNextGroup
    : canPromoteQueuedGroup && (!normalizedPlayerName || inputMatchesQueue)
      ? canPromoteQueuedGroup
      : canCreate;
  const showQueueSaveButton = canQueueNextGroup;
  const showQueueClearButton = canClearQueuedGroup;
  const canPrepare = playState === "created";
  const canStart = playState === "prepared";
  const canEnd = playState === "started";
  const canCancel = Boolean(activePlayId) && !["ended", "cancelled", "reset"].includes(playState);
  const canReset = Boolean(activePlayId);
  const canDisableTarget = Boolean(selectedTarget?.enabled);
  const canEnableTarget = Boolean(selectedTarget && !selectedTarget.enabled);
  const canAcknowledgeFaults = unacknowledgedFaults.length > 0;
  const canSimulateSelected = Boolean(activePlayId) && playState === "started" && Boolean(selectedTarget?.target_id);
  const nodeStatusChipValue =
    degradedSupportNodes.length > 0 && (worstCriticalNode === "healthy" || worstCriticalNode === "unknown")
      ? "重要系正常"
      : labelForNodeStatus(worstCriticalNode);
  const nodeStatusChipTone =
    degradedSupportNodes.length > 0 && (worstCriticalNode === "healthy" || worstCriticalNode === "unknown")
      ? "safe"
      : toneForNodeStatus(worstCriticalNode);
  const replayLoaded = Boolean(replay);
  const parsedScoreOverride =
    scoreOverrideInput.trim() === "" ? null : Number.parseInt(scoreOverrideInput.trim(), 10);
  const canOverrideScore =
    Boolean(activePlayId) && Number.isInteger(parsedScoreOverride) && parsedScoreOverride !== null && parsedScoreOverride >= 0;
  const maintenanceAuditTone: Tone =
    unacknowledgedFaults.length > 0
      ? "danger"
      : worstCriticalNode !== "healthy" && worstCriticalNode !== "unknown"
        ? "warning"
        : "info";
  const maintenanceTelemetryPreview = recentTelemetry.slice(0, 3);
  const maintenanceTabItems: Array<{ key: MaintenanceTab; label: string; detail: string }> = [
    { key: "audit", label: "止まった理由", detail: "異常の原因を順番に確認" },
    { key: "targets", label: "的を止める / 戻す", detail: "問題の的だけを個別に操作" },
    { key: "replay", label: "記録を見返す", detail: "直前の流れと判定を追う" },
    { key: "control", label: "点数 / 履歴を直す", detail: "責任者だけが使う補正操作" }
  ];
  const maintenanceOverviewSubtitle =
    maintenanceTab === "audit"
      ? "異常の原因と現在の受信状態"
      : maintenanceTab === "targets"
        ? "盤面から対象の的を個別に扱う"
        : maintenanceTab === "replay"
          ? "記録を見返して判定理由を確認"
          : "点数補正と履歴初期化の責任者操作";
  const maintenanceToolbarTitle =
    maintenanceTab === "audit"
      ? "止まった理由を確認"
      : maintenanceTab === "targets"
        ? "的を個別に処置"
        : maintenanceTab === "replay"
          ? "記録を見返す"
          : "点数と履歴を直す";
  const maintenanceToolbarSubtitle =
    maintenanceTab === "audit"
      ? "異常が起きた理由を上から順に確認します"
      : maintenanceTab === "targets"
        ? "盤面から対象を選んで、その的だけを触ります"
        : maintenanceTab === "replay"
          ? "プレイ記録と判定理由を順に振り返ります"
          : "点数補正や履歴初期化を責任者判断で行います";
  const maintenanceGuide = buildMaintenanceGuide(maintenanceTab);
  const maintenanceSteps = buildMaintenanceSteps({
    tab: maintenanceTab,
    selectedTarget,
    hasBlockingFault: unacknowledgedFaults.length > 0,
    unacknowledgedFaults: unacknowledgedFaults.length,
    replayLoaded,
    telemetryCount: telemetry.length,
    canEnableTarget,
    canDisableTarget,
    canSimulateSelected,
    activePlayLabel
  });
  const maintenanceIntentCards: Array<{ key: MaintenanceTab; label: string; detail: string; tone: Tone }> = [
    { key: "audit", label: "止まった理由を見る", detail: "異常の原因を順に確認", tone: "warning" },
    { key: "targets", label: "的だけ個別に触る", detail: "止める・戻す・反応確認", tone: "info" },
    { key: "replay", label: "記録を見返す", detail: "直前の流れと判定理由を確認", tone: "safe" },
    { key: "control", label: "点数や履歴を直す", detail: "責任者だけが触る補正操作", tone: "danger" }
  ];
  const workspaceTitle = isOps ? "通常運営" : "保守対応";
  const workspaceNote = isOps ? "受付、進行、終了を迷わず進めるための画面" : "異常確認、個別対応、記録確認を目的別に行う画面";
  const workspaceBreadcrumb = isOps ? "Station Fighters / 運営 / 通常運営" : "Station Fighters / 保守 / 保守対応";
  const sidebarActivityCards: Array<{ label: string; value: string; tone: Tone }> = [
    { label: "未確認障害", value: String(unacknowledgedFaults.length), tone: unacknowledgedFaults.length > 0 ? "danger" : "info" },
    { label: "イベント", value: String(eventLog.length), tone: eventLog.length > 0 ? "info" : "neutral" }
  ];
  const sessionOperatorLabel = sessionOperatorName || "未設定";
  const sessionAccountLabel = sessionUsername || "session";
  const workspacePeople = [
    sessionOperatorLabel,
    activePlayLabel,
    ...snapshot.leaderboard.slice(0, 3).map((entry) => formatLeaderboardLabel(entry))
  ]
    .filter((value, index, array) => Boolean(value) && array.indexOf(value) === index)
    .slice(0, 5);
  const sidebarRecentEntries = [
    activePlay ? { label: activePlayLabel, meta: labelForPlayState(playState) } : null,
    ...snapshot.leaderboard.slice(0, 3).map((entry) => ({
      label: formatLeaderboardLabel(entry),
      meta: `${entry.official_score} pts`
    }))
  ].filter((entry): entry is { label: string; meta: string } => Boolean(entry));
  const opsWorkspaceTabs: Array<{ key: OpsWorkspaceTab; label: string; detail: string }> = [
    { key: "overview", label: "進行", detail: "現在と次の組を確認する" },
    { key: "board", label: "盤面", detail: "運用状態を見る" },
    { key: "actions", label: "やり直し", detail: "困ったときだけ使う" },
    { key: "activity", label: "結果", detail: "結果とログを見る" }
  ];
  const opsEventLog = useMemo(
    () =>
      eventLog
        .filter(
          (entry) =>
            entry.severity !== "INFO" ||
            entry.title.includes("プレイ") ||
            entry.title.includes("次組") ||
            entry.title.includes("命中") ||
            entry.title.includes("スコア")
        )
        .slice(0, 12),
    [eventLog]
  );
  const visibleEventLog = isOps ? opsEventLog : eventLog;
  const opsAttentionTone: Tone =
    unacknowledgedFaults.length > 0
      ? "danger"
      : disabledTargets > 0 || degradedSupportNodes.length > 0
        ? "warning"
        : "safe";
  const opsAttentionHeadline =
    unacknowledgedFaults.length > 0
      ? `未確認の障害が ${unacknowledgedFaults.length} 件あります`
      : disabledTargets > 0
        ? `停止中ターゲットが ${disabledTargets} 面あります`
        : playState === "started"
          ? "本番運営中です"
          : activePlayId
            ? "次の進行操作を待っています"
            : hasQueuedGroup
              ? "共有キューに次の組が待機しています"
              : "組名を入力して次の組を登録してください";
  const opsAttentionDetail =
    unacknowledgedFaults.length > 0
      ? "保守卓へ切り替えて障害内容を確認してください。"
      : degradedSupportNodes.length > 0
        ? `${degradedSupportNodes.length} 台の補助ノードに劣化があります。監視は保守卓で確認します。`
        : disabledTargets > 0
          ? "停止中ターゲットがあるため、盤面の運用状態を確認してください。"
          : activePlayId
            ? "進行卓では開始・終了・現プレイ破棄だけに絞って操作します。"
            : hasQueuedGroup
              ? `${queuedGroupLabel} をキューから登録するか、別名で上書き登録できます。`
              : "番号付きの組名を確認してから、その場で登録できます。";
  const opsPrimaryLogEmptyLabel = "進行卓で共有する重要ログはありません。";
  const opsGuide = buildOpsGuide({
    playState,
    activePlayLabel,
    hasQueue: hasQueuedGroup,
    queuedGroupLabel,
    hasBlockingFault: unacknowledgedFaults.length > 0,
    canRunRegistrationPrimary,
    canPrepare,
    canStart,
    canEnd,
    canReset,
    canAccessMaintenance,
    canQueueNextGroup
  });
  const statusChipItems = isOps
    ? [
        { label: "総合状態", value: aggregateState.code, tone: aggregateState.tone },
        { label: "進行", value: labelForPlayState(playState), tone: toneForPlayState(playState) },
        { label: "障害", value: `${snapshot.faults.length} 件`, tone: toneForFaults(snapshot.faults) },
        {
          label: "盤面",
          value: disabledTargets > 0 ? `${enabledTargets}/${targets.length} 面` : "全面運用可能",
          tone: disabledTargets > 0 ? "warning" : "safe"
        },
        { label: "更新", value: formatClock(snapshot.updated_at), tone: "neutral" }
      ]
    : [
        { label: "総合状態", value: aggregateState.code, tone: aggregateState.tone },
        { label: "接続", value: labelForConnection(status), tone: toneForConnection(status) },
        { label: "プレイ", value: labelForPlayState(playState), tone: toneForPlayState(playState) },
        { label: "障害", value: `${snapshot.faults.length} 件`, tone: toneForFaults(snapshot.faults) },
        { label: "ノード", value: nodeStatusChipValue, tone: nodeStatusChipTone },
        {
          label: "ターゲット",
          value: `${enabledTargets}/${targets.length}`,
          tone: disabledTargets > 0 ? "warning" : "safe"
        },
        { label: "更新", value: formatClock(snapshot.updated_at), tone: "neutral" }
      ];
  const opsOverviewSteps: WorkflowStep[] = [
    {
      title: activePlayId ? "今の組を最後まで進める" : hasQueuedGroup ? "共有キューから次の組を呼び出す" : "組名を入力して登録する",
      detail: activePlayId
        ? `${activePlayLabel} を進行中です。終わるまで主操作だけを使います。`
        : hasQueuedGroup
          ? `${queuedGroupLabel} を待機中です。主操作からそのまま進められます。`
          : "主操作の左側に組名を入れると、この場で登録できます。",
      tone: opsAttentionTone,
      hint: "1"
    },
    {
      title: `次は「${opsGuide.primary.label}」を押す`,
      detail: opsGuide.primary.detail,
      tone: opsGuide.primary.tone === "neutral" ? "info" : opsGuide.primary.tone,
      hint: "2"
    },
    {
      title: "困ったときだけ別タブへ移る",
      detail: canAccessMaintenance
        ? "通常進行はこの画面で完結します。原因確認が必要なときだけ「やり直し」や保守へ進みます。"
        : "通常進行はこの画面だけで行い、特別な対応が必要なときだけ別タブを開きます。",
      tone: "neutral",
      hint: "3"
    }
  ];
  const opsCommandAccentTone: Tone = opsGuide.primary.tone === "neutral" ? "info" : opsGuide.primary.tone;
  const showSupportColumn = isMaintenanceAuditTab || isMaintenanceTargetsTab;
  const showLogColumn = isOpsActivityTab || isMaintenanceAuditTab || isMaintenanceReplayTab;
  const showConsoleGrid = !(isOpsActionsTab || isOpsOverviewTab);
  const opsPrimaryActionDisabled = opsGuide.primary.disabled || opsGuide.primary.key === "none";
  const showRegistrationSupportAction = showQueueSaveButton || showQueueClearButton || canClearRegistrationDraft;
  const registrationSupportActionLabel = showQueueSaveButton
    ? hasQueuedGroup
      ? "キューを更新"
      : "次の組として保存"
    : showQueueClearButton
      ? "キューをクリア"
      : "入力をクリア";
  const showOpsSecondaryResetAction = canReset;
  const showOpsSecondaryMaintenanceAction = canAccessMaintenance;
  const showOpsAcknowledgeAction = canAcknowledgeFaults;
  const showOpsDangerAction = canCancel;
  const staffFeedback = operationFeedback
    ? {
        title: operationFeedback.title,
        detail: operationFeedback.detail,
        tone: operationFeedback.tone === "neutral" ? "info" : operationFeedback.tone
      }
    : null;
  const consoleGridClassName = [
    "console-grid",
    showSupportColumn && showLogColumn
      ? "layout-three-column"
      : showSupportColumn
        ? "layout-two-column"
        : showLogColumn
          ? "layout-main-log"
          : "layout-single-column"
  ].join(" ");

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
    if (!token || !sessionReady) {
      return;
    }

    const nextRoute = resolveAccessibleRoute(route, sessionScopes);
    if (nextRoute === route) {
      return;
    }

    window.history.replaceState({}, "", pathForRoute(nextRoute));
    setRoute(nextRoute);
  }, [route, sessionReady, sessionScopes, token]);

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
        setSessionUsername(session.username);
        setSessionOperatorName(session.operator_name || session.username);
        setSessionScopes(session.scopes);
        setEventLog((current) =>
          pushLog(
            current,
            buildInfoLog(
              "セッション接続",
              `${session.operator_name || session.username} / ${session.username} / 権限 ${session.scopes.join(", ")}`
            )
          )
        );

        socketRef.current?.close();
        socketRef.current = connectOpsSocket(wsBaseUrl, token, (message: WsServerMessage) => {
          if (message.type === "snapshot_full") {
            adoptSnapshot(message.payload);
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
        setSessionUsername("");
        setSessionOperatorName("");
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

  useEffect(() => {
    setScoreOverrideInput(String(activePlay?.official_score ?? 0));
  }, [activePlay?.play_id, activePlay?.official_score]);

  useEffect(() => {
    setPlayerName(queuedPlayerName);
  }, [queuedPlayerName]);

  useEffect(() => {
    if (!operationFeedback) {
      return;
    }

    const timeout = window.setTimeout(() => setOperationFeedback(null), 3200);
    return () => window.clearTimeout(timeout);
  }, [operationFeedback]);

  const navigate = (nextRoute: RouteMode) => {
    const resolvedRoute = sessionReady ? resolveAccessibleRoute(nextRoute, sessionScopes) : nextRoute;
    if (resolvedRoute === "maintenance") {
      setMaintenanceTab("audit");
      setMaintenanceControlMode("score");
    }
    if (resolvedRoute === "ops") {
      setOpsWorkspaceTab("overview");
    }
    window.history.pushState({}, "", pathForRoute(resolvedRoute));
    setRoute(resolvedRoute);
  };

  const focusOpsWorkspaceTab = (tab: OpsWorkspaceTab) => {
    setOpsWorkspaceTab(tab);
  };

  const pushOperationFeedback = (tone: Tone, title: string, detail: string) => {
    setOperationFeedback({
      tone,
      title,
      detail,
      issuedAt: Date.now()
    });
  };

  const adoptSnapshot = (
    nextSnapshot: OpsSnapshot,
    options?: { resetLocalState?: boolean; logTitle?: string; logDetail?: string; severity?: Severity }
  ) => {
    const didResetAll = nextSnapshot.revision < snapshotRevisionRef.current || options?.resetLocalState;
    snapshotRevisionRef.current = nextSnapshot.revision;
    setSnapshot(nextSnapshot);

    if (didResetAll) {
      setTelemetry([]);
      setReplay(null);
      setEventLog([
        buildInfoLog(
          options?.logTitle ?? "運営データ全消去",
          options?.logDetail ?? "プレイ履歴・テレメトリ・上位結果を初期化しました。",
          options?.severity ?? "CRITICAL"
        )
      ]);
    }
  };

  const updateSnapshot = async (
    task: Promise<OpsSnapshot>,
    options?: {
      resetLocalState?: boolean;
      logTitle?: string;
      logDetail?: string;
      severity?: Severity;
      feedbackTitle?: string;
      feedbackDetail?: string;
      feedbackTone?: Tone;
    }
  ) => {
    try {
      const nextSnapshot = await task;
      adoptSnapshot(nextSnapshot, options);
      if (options?.feedbackTitle) {
        pushOperationFeedback(options.feedbackTone ?? "safe", options.feedbackTitle, options.feedbackDetail ?? "状態を更新しました。");
      }
      return nextSnapshot;
    } catch (error) {
      pushOperationFeedback("danger", "操作に失敗しました", summarizeError(error));
      return null;
    }
  };

  const doLogin = async () => {
    try {
      const normalizedOperatorName = operatorName.trim();
      if (!normalizedOperatorName) {
        pushOperationFeedback("warning", "担当者名を入力してください", "この画面を使う人の名前を入れてから接続してください。");
        return;
      }

      const response = await login(baseUrl, username, password, normalizedOperatorName);
      localStorage.setItem("sf_token", response.token);
      setSessionUsername(response.username);
      setSessionOperatorName(response.operator_name || response.username);
      setSessionScopes(response.scopes);
      const nextRoute = resolveAccessibleRoute(route, response.scopes);
      window.history.replaceState({}, "", pathForRoute(nextRoute));
      setRoute(nextRoute);
      setToken(response.token);
      setOperatorName("");
      setPassword("");
      pushOperationFeedback(
        "safe",
        "接続しました",
        `${response.operator_name || response.username} として ${response.username} 卓へ接続しました。`
      );
    } catch (error) {
      pushOperationFeedback("danger", "接続できませんでした", summarizeError(error));
    }
  };

  const submitLogin = (event: { preventDefault: () => void }) => {
    event.preventDefault();
    void doLogin();
  };

  const reloginAsDifferentOperator = () => {
    socketRef.current?.close();
    localStorage.removeItem("sf_token");
    setToken(null);
    setStatus("offline");
    setSessionUsername("");
    setSessionOperatorName("");
    setSessionScopes([]);
    setOperatorName("");
    setPassword("");
    setPlayerName("");
    setReplay(null);
    setTelemetry([]);
    setSnapshot(emptySnapshot());
    setEventLog([]);
    setOperationFeedback(null);
    window.history.replaceState({}, "", pathForRoute("ops"));
    setRoute("ops");
  };

  const updateRegistrationDraft = (value: string) => {
    setPlayerName(value);
  };

  const clearRegistrationDraft = () => {
    setPlayerName("");
  };

  const saveQueuedNextGroup = async () => {
    if (!token || !canQueueNextGroup) {
      return;
    }

    await updateSnapshot(queueNextGroup(baseUrl, token, normalizedPlayerName), {
      feedbackTitle: "次の組を保存しました",
      feedbackDetail: `${queuedPlayerPreview} を共有キューへ保存しました。`,
      feedbackTone: "warning"
    });
  };

  const clearQueuedNextGroup = async () => {
    if (!token || !canClearQueuedGroup) {
      return;
    }

    const clearedLabel = queuedGroupLabel;
    const nextSnapshot = await updateSnapshot(clearNextGroup(baseUrl, token), {
      feedbackTitle: "次の組をクリアしました",
      feedbackDetail: `${clearedLabel} を共有キューから外しました。`,
      feedbackTone: "neutral"
    });
    if (nextSnapshot) {
      setPlayerName("");
    }
  };

  const promoteQueuedNextGroup = async () => {
    if (!token || !canPromoteQueuedGroup) {
      return;
    }

    const promotedLabel = queuedGroupLabel;
    const nextSnapshot = await updateSnapshot(createPlayFromQueue(baseUrl, token), {
      feedbackTitle: "この組を登録しました",
      feedbackDetail: `${promotedLabel} を現在の組として登録しました。`,
      feedbackTone: "safe"
    });
    if (nextSnapshot) {
      setPlayerName("");
    }
  };

  const handleRegistrationInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter") {
      return;
    }

    event.preventDefault();
    if (activePlayId) {
      if (canQueueNextGroup) {
        void saveQueuedNextGroup();
      }
      return;
    }

    if (canPromoteQueuedGroup && (!normalizedPlayerName || inputMatchesQueue)) {
      void promoteQueuedNextGroup();
      return;
    }

    if (canCreate) {
      void createNewPlay();
    }
  };

  const createNewPlay = async () => {
    if (!token || !canCreate) {
      return;
    }

    const createdLabel = queuedPlayerPreview;
    const nextSnapshot = await updateSnapshot(createPlay(baseUrl, token, normalizedPlayerName), {
      feedbackTitle: "この組を登録しました",
      feedbackDetail: `${createdLabel} を現在の組として登録しました。`,
      feedbackTone: "safe"
    });
    if (nextSnapshot) {
      setPlayerName("");
    }
  };

  const runRegistrationPrimaryAction = async () => {
    if (activePlayId) {
      await saveQueuedNextGroup();
      return;
    }

    if (canPromoteQueuedGroup && (!normalizedPlayerName || inputMatchesQueue)) {
      await promoteQueuedNextGroup();
      return;
    }

    await createNewPlay();
  };

  const runOpsGuideAction = async (action: OpsGuideActionKey) => {
    switch (action) {
      case "registration":
        await runRegistrationPrimaryAction();
        return;
      case "prepare":
        await runPlayAction("prepare");
        return;
      case "start":
        await runPlayAction("start");
        return;
      case "end":
        await runPlayAction("end");
        return;
      case "reset":
        await runPlayAction("reset");
        return;
      case "maintenance":
        navigate("maintenance");
        return;
      default:
        return;
    }
  };

  const runPlayAction = async (action: "prepare" | "start" | "end" | "reset") => {
    if (!token || !activePlayId) {
      return;
    }

    const feedbackByAction: Record<typeof action, { title: string; detail: string; tone: Tone }> = {
      prepare: {
        title: "準備完了にしました",
        detail: `${activePlayLabel} を発車前チェック完了にしました。`,
        tone: "warning"
      },
      start: {
        title: "プレイを開始しました",
        detail: `${activePlayLabel} を走行中へ進めました。`,
        tone: "safe"
      },
      end: {
        title: "プレイを終了しました",
        detail: `${activePlayLabel} の走行を終了し、結果確定へ進めました。`,
        tone: "danger"
      },
      reset: {
        title: "待機に戻しました",
        detail: `${activePlayLabel} を片付けて次の受付へ戻しました。`,
        tone: "warning"
      }
    };

    const feedback = feedbackByAction[action];
    await updateSnapshot(postPlayAction(baseUrl, token, activePlayId, action), {
      feedbackTitle: feedback.title,
      feedbackDetail: feedback.detail,
      feedbackTone: feedback.tone
    });
  };

  const invalidatePlay = async () => {
    if (!token || !activePlayId) {
      return;
    }

    await updateSnapshot(cancelPlay(baseUrl, token, activePlayId), {
      feedbackTitle: "試合を無効にしました",
      feedbackDetail: `${activePlayLabel} を無効試合として取り消しました。`,
      feedbackTone: "danger"
    });
  };

  const toggleSelectedTarget = async (enabled: boolean) => {
    if (!token || !selectedTarget) {
      return;
    }

    await updateSnapshot(setTargetEnabled(baseUrl, token, selectedTarget.target_id, enabled), {
      feedbackTitle: enabled ? "的を戻しました" : "的を停止しました",
      feedbackDetail: `${selectedTarget.target_id} を ${enabled ? "運用へ戻し" : "運用対象から外し"}ました。`,
      feedbackTone: enabled ? "safe" : "warning"
    });
  };

  const acknowledgeOpenFaults = async () => {
    if (!token || unacknowledgedFaults.length === 0) {
      return;
    }

    let nextSnapshot: OpsSnapshot | null = null;
    for (const fault of unacknowledgedFaults) {
      try {
        nextSnapshot = await acknowledgeFault(baseUrl, token, fault.fault_id);
      } catch (error) {
        pushOperationFeedback("danger", "異常確認に失敗しました", summarizeError(error));
        return;
      }
    }

    if (nextSnapshot) {
      adoptSnapshot(nextSnapshot);
      pushOperationFeedback("info", "異常を確認済みにしました", `${unacknowledgedFaults.length} 件の未確認障害を確認済みにしました。`);
    }
  };

  const simulateSelectedTargetHit = async () => {
    if (!token || !selectedTarget) {
      return;
    }

    await updateSnapshot(simulateHit(baseUrl, token, "sim-node-01", selectedTarget.target_id), {
      feedbackTitle: "試験命中を送信しました",
      feedbackDetail: `${selectedTarget.target_id} に試験命中を送信しました。`,
      feedbackTone: "info"
    });
  };

  const loadReplay = async () => {
    if (!token || !activePlayId) {
      return;
    }

    try {
      const report = await fetchReplay(baseUrl, token, activePlayId);
      setReplay(report);
      setEventLog((current) =>
        pushLog(
          current,
          buildInfoLog(
            "リプレイ読込",
            `${formatReplayLabel(report)} / 確定 ${report.confirmed_hits.length} / 棄却 ${report.rejected_hits.length}`
          )
        )
      );
      pushOperationFeedback(
        "info",
        "記録を読み込みました",
        `${formatActivePlayLabel(activePlay)} の確定 ${report.confirmed_hits.length} 件 / 棄却 ${report.rejected_hits.length} 件を表示しています。`
      );
    } catch (error) {
      pushOperationFeedback("danger", "記録を読み込めませんでした", summarizeError(error));
    }
  };

  const refreshTelemetryFeed = async () => {
    if (!token) {
      return;
    }

    try {
      const payload = await fetchTelemetry(baseUrl, token);
      setTelemetry(payload.events);
      setEventLog((current) => pushLog(current, buildInfoLog("フィード更新", "最新テレメトリを再取得しました")));
      pushOperationFeedback("info", "受信状態を更新しました", `最新のテレメトリ ${payload.events.length} 件を再取得しました。`);
    } catch (error) {
      pushOperationFeedback("danger", "受信状態を更新できませんでした", summarizeError(error));
    }
  };

  const applyScoreOverride = async (officialScore: number) => {
    if (!token || !activePlayId) {
      return;
    }

    const nextSnapshot = await updateSnapshot(overridePlayScore(baseUrl, token, activePlayId, officialScore), {
      feedbackTitle: "公式スコアを上書きしました",
      feedbackDetail: `${activePlayLabel} の公式スコアを ${officialScore} に更新しました。`,
      feedbackTone: "warning"
    });
    if (nextSnapshot) {
      setScoreOverrideInput(String(nextSnapshot.play?.official_score ?? officialScore));
    }
  };

  const wipeAllOperationalData = async () => {
    if (!token) {
      return;
    }

    const accepted = window.confirm(
      "プレイ履歴、上位結果、リプレイ、テレメトリを全消去します。この操作は元に戻せません。続行しますか。"
    );
    if (!accepted) {
      return;
    }

    await updateSnapshot(wipeOperationalData(baseUrl, token), {
      resetLocalState: true,
      logTitle: "運営データ全消去",
      logDetail: "プレイ履歴・リプレイ・テレメトリ・上位結果を初期化しました。",
      severity: "CRITICAL",
      feedbackTitle: "過去データを全消去しました",
      feedbackDetail: "上位結果、プレイ履歴、リプレイ、テレメトリを初期化しました。",
      feedbackTone: "danger"
    });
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

          <form className="login-form" onSubmit={submitLogin}>
            <label className="field">
              <span className="field-label">担当者名</span>
              <input
                value={operatorName}
                placeholder="例: 田中"
                onChange={(event) => setOperatorName(event.target.value)}
              />
              <span className="field-support">操作担当を変えるときは、いったんログインし直します。</span>
            </label>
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
            <button className="action-button tone-safe" type="submit" disabled={!canSubmitLogin}>
              接続
            </button>
          </form>
        </section>
      </main>
    );
  }

  if (sessionReady && !canAccessRoute(route, sessionScopes)) {
    return null;
  }

  if (route === "staff") {
    if (!canAccessStaff) {
      return null;
    }

    return (
      <StaffConsole
        operatorName={sessionOperatorLabel}
        activePlay={activePlay}
        connectionReady={status === "connected"}
        hasBlockingFault={unacknowledgedFaults.length > 0}
        feedback={staffFeedback}
        currentGroupLabel={activePlay ? activePlayLabel : "受付待ち"}
        hasQueuedGroup={hasQueuedGroup}
        queuedGroupLabel={queuedGroupLabel}
        nextGroupName={playerName}
        nextGroupSequence={nextGroupSequence}
        nextGroupPreview={queuedPlayerPreview}
        canQueueNextGroup={canQueueNextGroup}
        canClearQueuedGroup={canClearQueuedGroup}
        onNextGroupNameChange={setPlayerName}
        onCreatePlay={createNewPlay}
        onCreateQueuedPlay={promoteQueuedNextGroup}
        onQueueNextGroup={saveQueuedNextGroup}
        onClearQueuedGroup={clearQueuedNextGroup}
        onPreparePlay={() => runPlayAction("prepare")}
        onStartPlay={() => runPlayAction("start")}
        onResetPlay={() => runPlayAction("reset")}
        onRelogin={reloginAsDifferentOperator}
      />
    );
  }

  return (
    <main className={`console-shell workspace-shell route-${route}`}>
      <aside className="workspace-sidebar">
        <div className="workspace-sidebar-brand">
          <div className="workspace-brand-mark">SF</div>
          <div className="workspace-brand-copy">
            <strong>Station Fighters</strong>
            <span>{isOps ? "通常運営" : "保守対応"}</span>
          </div>
        </div>

        <div className="workspace-sidebar-stack">
          <div className="workspace-activity-cards">
            {sidebarActivityCards.map((item) => (
              <article key={item.label} className={`workspace-activity-card tone-${item.tone}`}>
                <span>{item.label}</span>
                <strong>{item.value}</strong>
              </article>
            ))}
          </div>

          <section className="workspace-sidebar-group">
            <span className="workspace-sidebar-label">メニュー</span>
            {canAccessOps ? (
              <button
                type="button"
                className={`workspace-nav-button ${route === "ops" ? "is-active" : ""}`.trim()}
                onClick={() => navigate("ops")}
              >
                <span>運営</span>
                <small>ライブ進行</small>
              </button>
            ) : null}
            {canAccessMaintenance ? (
              <button
                type="button"
                className={`workspace-nav-button ${route === "maintenance" ? "is-active" : ""}`.trim()}
                onClick={() => navigate("maintenance")}
              >
                <span>保守</span>
                <small>診断と補正</small>
              </button>
            ) : null}
            {canAccessStaff ? (
              <button
                type="button"
                className={`workspace-nav-button ${route === "staff" ? "is-active" : ""}`.trim()}
                onClick={() => navigate("staff")}
              >
                <span>係員</span>
                <small>簡易運用</small>
              </button>
            ) : null}
          </section>

          <section className="workspace-sidebar-group">
            <span className="workspace-sidebar-label">状態</span>
            <div className="workspace-sidebar-metrics">
              <div className="workspace-sidebar-metric">
                <span>接続</span>
                <strong>{labelForConnection(status)}</strong>
              </div>
              <div className="workspace-sidebar-metric">
                <span>プレイ</span>
                <strong>{labelForPlayState(playState)}</strong>
              </div>
              <div className="workspace-sidebar-metric">
                <span>ターゲット</span>
                <strong>{enabledTargets}/{targets.length}</strong>
              </div>
              <div className="workspace-sidebar-metric">
                <span>運用者</span>
                <strong>{sessionOperatorLabel}</strong>
              </div>
            </div>
          </section>

          <section className="workspace-sidebar-group">
            <span className="workspace-sidebar-label">最近</span>
            <div className="workspace-recent-list">
              {sidebarRecentEntries.length > 0 ? (
                sidebarRecentEntries.map((entry) => (
                  <article key={`${entry.label}-${entry.meta}`} className="workspace-recent-item">
                    <strong>{entry.label}</strong>
                    <span>{entry.meta}</span>
                  </article>
                ))
              ) : (
                <div className="workspace-empty-note">対象の組はありません。</div>
              )}
            </div>
          </section>
        </div>
      </aside>

      <section className="workspace-main">
        <header className="workspace-topbar">
          <div className="workspace-context-shell" aria-live="polite">
            <span className="brand-kicker">{isOps ? "今やること" : "このタブでできること"}</span>
            <strong>{isOps ? opsGuide.title : maintenanceGuide.title}</strong>
            <p>{isOps ? opsGuide.detail : maintenanceGuide.detail}</p>
          </div>

          <div className="workspace-topbar-actions">
            <div className="workspace-operator-chip">
              <span>担当者</span>
              <strong>{sessionOperatorLabel}</strong>
              <small>{sessionAccountLabel}</small>
            </div>
            <div className="workspace-scope-pills">
              {sessionScopes.map((scope) => (
                <span key={scope} className="workspace-scope-pill">
                  {labelForScope(scope)}
                </span>
              ))}
            </div>
            <button type="button" className="workspace-session-reset" onClick={reloginAsDifferentOperator}>
              担当者を変える
            </button>
            <span className={`signal-tag tone-${aggregateState.tone}`}>{aggregateState.code}</span>
          </div>
        </header>

        <section className="workspace-header-card">
          <div className="workspace-breadcrumb">{workspaceBreadcrumb}</div>
          <div className="workspace-header-main">
            <div className="workspace-header-copy">
              <h1>{workspaceTitle}</h1>
              <p>{workspaceNote}</p>
            </div>

            <div className="workspace-presence-strip" aria-label="active participants">
              {workspacePeople.map((person, index) => (
                <span key={`${person}-${index}`} className={`workspace-avatar tone-${index % 3 === 0 ? "info" : index % 3 === 1 ? "safe" : "warning"}`}>
                  {initialsForLabel(person)}
                </span>
              ))}
            </div>
          </div>

          <div className="workspace-tab-rail">
            {isMaintenance
              ? maintenanceTabItems.map((tab) => (
                  <button
                  key={tab.key}
                  type="button"
                  className={`workspace-tab-button ${maintenanceTab === tab.key ? "is-active" : ""}`.trim()}
                  onClick={() => {
                    setMaintenanceTab(tab.key);
                    if (tab.key === "control") {
                      setMaintenanceControlMode("score");
                    }
                  }}
                >
                    {tab.label}
                  </button>
                ))
              : opsWorkspaceTabs.map((tab) => (
                  <button
                    key={tab.key}
                    type="button"
                    className={`workspace-tab-button ${opsWorkspaceTab === tab.key ? "is-active" : ""}`.trim()}
                    onClick={() => focusOpsWorkspaceTab(tab.key)}
                  >
                    {tab.label}
                  </button>
                ))}
          </div>
        </section>

        <section id="workspace-overview" className="status-bar">
          <div className={`status-strip workspace-status-strip ${isOps ? "ops-status-strip" : "maintenance-status-strip"}`.trim()}>
            {statusChipItems.map((item) => (
              <StatusChip key={`${item.label}-${item.value}`} label={item.label} value={item.value} tone={item.tone} />
            ))}
          </div>
        </section>

        {operationFeedback ? (
          <section className={`operation-feedback-banner tone-${operationFeedback.tone}`}>
            <div>
              <span className="brand-kicker">操作結果</span>
              <strong>{operationFeedback.title}</strong>
            </div>
            <p>{operationFeedback.detail}</p>
          </section>
        ) : null}

        {isOps ? (
          <section className="ops-command-deck">
            <section className={`ops-command-card tone-${opsCommandAccentTone}`}>
              <div className="ops-command-head">
                <div>
                  <span className="brand-kicker">主操作</span>
                  <strong>{opsGuide.title}</strong>
                  <p>{opsGuide.detail}</p>
                </div>
                <span className={`signal-tag tone-${opsCommandAccentTone}`}>{opsGuide.primary.label}</span>
              </div>

              <div className="ops-command-summary-grid">
                <article className="field read-only ops-command-summary-card">
                  <span className="field-label">現在の状態</span>
                  <strong>{labelForPlayState(playState)}</strong>
                  <span className="field-support">{opsAttentionHeadline}</span>
                </article>
                <article className="field read-only ops-command-summary-card">
                  <span className="field-label">現在の組</span>
                  <strong>{activePlayLabel}</strong>
                  <span className="field-support">{registrationCurrentPlayMeta}</span>
                </article>
                <article className="field read-only ops-command-summary-card">
                  <span className="field-label">次の組</span>
                  <strong>{queuedGroupLabel}</strong>
                  <span className="field-support">{registrationNextSlotMeta}</span>
                </article>
              </div>

              <div className="ops-command-workbench">
                <label className="registration-input-shell ops-command-input">
                  <span className="field-label">次の組名</span>
                  <div className="registration-input-frame">
                    <span className="registration-prefix">{nextGroupSequence} /</span>
                    <input
                      value={playerName}
                      placeholder="例: 田中様"
                      onChange={(event) => updateRegistrationDraft(event.target.value)}
                      onKeyDown={handleRegistrationInputKeyDown}
                    />
                  </div>
                  <span className={`field-support tone-${registrationSupportTone}`.trim()}>{registrationStatusDetail}</span>
                </label>

                <div className="ops-command-actions">
                  <button
                    className={`action-button tone-${opsCommandAccentTone}`.trim()}
                    type="button"
                    disabled={opsPrimaryActionDisabled}
                    onClick={() => void runOpsGuideAction(opsGuide.primary.key)}
                  >
                    {opsGuide.primary.label}
                  </button>
                  {showRegistrationSupportAction ? (
                    <button
                      className={`action-button ${showQueueSaveButton ? "tone-warning" : "tone-neutral"}`.trim()}
                      type="button"
                      disabled={showQueueSaveButton ? !canQueueNextGroup : showQueueClearButton ? !canClearQueuedGroup : !canClearRegistrationDraft}
                      onClick={() => {
                        if (showQueueSaveButton) {
                          void saveQueuedNextGroup();
                          return;
                        }

                        if (showQueueClearButton) {
                          void clearQueuedNextGroup();
                          return;
                        }

                        clearRegistrationDraft();
                      }}
                    >
                      {registrationSupportActionLabel}
                    </button>
                  ) : null}
                  <p className="ops-command-note">{opsGuide.primary.detail}</p>
                  {opsGuide.caution ? <p className="ops-command-caution">{opsGuide.caution}</p> : null}
                </div>
              </div>
            </section>
          </section>
        ) : null}

        {isOpsOverviewTab ? (
          <section className="ops-overview-stack">
            <ConsolePanel title="進行の要点" subtitle="この画面だけで通常進行します" tone={opsAttentionTone}>
              <div className={`summary-banner tone-${opsAttentionTone}`}>
                <span className="summary-code">{aggregateState.code}</span>
                <strong>{opsAttentionHeadline}</strong>
                <p>{opsAttentionDetail}</p>
              </div>

              <div className="ops-overview-summary-grid">
                <article className="metric-card">
                  <span className="metric-label">次の主操作</span>
                  <strong>{opsGuide.primary.label}</strong>
                </article>
                <article className="metric-card">
                  <span className="metric-label">入力プレビュー</span>
                  <strong>{queuedPlayerPreview}</strong>
                </article>
                <article className="metric-card">
                  <span className="metric-label">共有キュー</span>
                  <strong>{queuedGroupLabel}</strong>
                </article>
              </div>

              <div className="workflow-step-grid ops-workflow-grid">
                {opsOverviewSteps.map((step, index) => (
                  <article key={`${step.title}-${index}`} className={`workflow-step-card tone-${step.tone}`}>
                    <div className="workflow-step-head">
                      <span className="workflow-step-order">{String(index + 1).padStart(2, "0")}</span>
                      {readWorkflowLabel(step.hint) ? <span className="workflow-step-label">{readWorkflowLabel(step.hint)}</span> : null}
                    </div>
                    <strong>{step.title}</strong>
                    <p>{step.detail}</p>
                  </article>
                ))}
              </div>

              {canAccessMaintenance ? (
                <button className="action-button tone-neutral ops-overview-maintenance-button" type="button" onClick={() => navigate("maintenance")}>
                  原因確認が必要なときだけ保守へ進む
                </button>
              ) : null}
            </ConsolePanel>
          </section>
        ) : null}

        {isMaintenance ? (
          <section className="maintenance-toolbar">
            <div className="maintenance-toolbar-head">
              <div>
                <span className="brand-kicker">保守対応</span>
                <strong>{maintenanceToolbarTitle}</strong>
                <p>{maintenanceToolbarSubtitle}</p>
              </div>
              <span className={`signal-tag tone-${aggregateState.tone}`}>{aggregateState.code}</span>
            </div>

            <div className="maintenance-toolbar-meta">
              <div className="field read-only">
                <span className="field-label">現在の組</span>
                <strong>{activePlayLabel}</strong>
              </div>
              <div className="field read-only">
                <span className="field-label">選択ターゲット</span>
                <strong>{selectedTarget?.target_id ?? "未選択"}</strong>
              </div>
              <div className="field read-only">
                <span className="field-label">保守状態</span>
                <strong>{replayLoaded ? "リプレイ読込済み" : "リプレイ未読込"}</strong>
              </div>
            </div>

            <div className="workflow-step-grid maintenance-workflow-grid">
              {maintenanceSteps.map((step, index) => (
                <article key={`${maintenanceTab}-${index}`} className={`workflow-step-card tone-${step.tone}`}>
                  <div className="workflow-step-head">
                    <span className="workflow-step-order">{String(index + 1).padStart(2, "0")}</span>
                    {readWorkflowLabel(step.hint) ? <span className="workflow-step-label">{readWorkflowLabel(step.hint)}</span> : null}
                  </div>
                  <strong>{step.title}</strong>
                  <p>{step.detail}</p>
                </article>
              ))}
            </div>

            <div className="maintenance-intent-rail">
              {maintenanceIntentCards.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  className={`maintenance-intent-card tone-${item.tone} ${maintenanceTab === item.key ? "is-active" : ""}`.trim()}
                  onClick={() => setMaintenanceTab(item.key)}
                >
                  <span>{item.label}</span>
                  <strong>{item.detail}</strong>
                </button>
              ))}
            </div>

            <section className={`maintenance-guide-card tone-${maintenanceTab === "control" ? "danger" : maintenanceTab === "audit" ? "warning" : "info"}`}>
              <div>
                <span className="brand-kicker">この画面でやること</span>
                <strong>{maintenanceGuide.title}</strong>
                <p>{maintenanceGuide.detail}</p>
              </div>
              <div className="maintenance-guide-meta">
                <strong>{maintenanceGuide.helper}</strong>
                {maintenanceGuide.caution ? <p>{maintenanceGuide.caution}</p> : null}
              </div>
            </section>

            <div className="maintenance-toolbar-actions">
              {isMaintenanceAuditTab ? (
                <button className="action-button tone-info" type="button" disabled={!canAcknowledgeFaults} onClick={() => void acknowledgeOpenFaults()}>
                  この異常を確認済みにする
                </button>
              ) : null}
              {isMaintenanceAuditTab || isMaintenanceReplayTab ? (
                <button className="action-button tone-info" type="button" onClick={() => void refreshTelemetryFeed()}>
                  最新状態を読み直す
                </button>
              ) : null}
              {isMaintenanceReplayTab ? (
                <button className="action-button tone-info" type="button" disabled={!activePlayId} onClick={() => void loadReplay()}>
                  この組の記録を見る
                </button>
              ) : null}
              {isMaintenanceTargetsTab ? (
                <button className="action-button tone-safe" type="button" disabled={!canEnableTarget} onClick={() => void toggleSelectedTarget(true)}>
                  この的を運用に戻す
                </button>
              ) : null}
              {isMaintenanceTargetsTab ? (
                <button
                  className="action-button tone-neutral"
                  type="button"
                  disabled={!canSimulateSelected}
                  onClick={() => void simulateSelectedTargetHit()}
                >
                  この的の反応を試す
                </button>
              ) : null}
              {isMaintenanceTargetsTab ? (
                <button className="action-button tone-danger" type="button" disabled={!canDisableTarget} onClick={() => void toggleSelectedTarget(false)}>
                  この的を使用停止
                </button>
              ) : null}
              {canAccessOps ? (
                <button className="action-button tone-neutral" type="button" onClick={() => navigate("ops")}>
                  通常運営へ戻る
                </button>
              ) : null}
            </div>
          </section>
        ) : null}

        {showConsoleGrid ? <section className={consoleGridClassName}>
        {showSupportColumn ? <aside className="support-column">
          {isOpsOverviewTab || isMaintenanceAuditTab ? (
          <ConsolePanel
            title={isOpsOverviewTab ? "運用概要" : "保守概要"}
            subtitle={isOpsOverviewTab ? "総合状態と当該プレイの要点" : maintenanceOverviewSubtitle}
            tone={aggregateState.tone}
          >
            <div className={`summary-banner tone-${aggregateState.tone}`}>
              <span className="summary-code">{aggregateState.code}</span>
              <strong>{aggregateState.headline}</strong>
              <p>{aggregateState.detail}</p>
            </div>

            <div className="metric-grid">
              {isOps ? (
                <>
                  <div className="metric-card">
                    <span className="metric-label">組名</span>
                    <strong>{activePlayLabel === "待機中" ? "未登録" : activePlayLabel}</strong>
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
                </>
              ) : (
                <>
                  <div className="metric-card">
                    <span className="metric-label">対象の組</span>
                    <strong>{activePlayLabel}</strong>
                  </div>
                  <div className="metric-card">
                    <span className="metric-label">記録読込</span>
                    <strong>{replayLoaded ? "読込済み" : "未読込"}</strong>
                  </div>
                  <div className="metric-card">
                    <span className="metric-label">受信記録</span>
                    <strong>{telemetry.length} 件</strong>
                  </div>
                  <div className="metric-card">
                    <span className="metric-label">未確認障害</span>
                    <strong>{unacknowledgedFaults.length} 件</strong>
                  </div>
                </>
              )}
            </div>

            <div className="readout-row">
              {isOps ? (
                <>
                  <div className="readout">
                    <span className="readout-label">受付番号</span>
                    <strong>{activePlay?.registration_number ? `${activePlay.registration_number} 組目` : "未登録"}</strong>
                  </div>
                  <div className="readout">
                    <span className="readout-label">最終命中</span>
                    <strong>{activePlay?.last_confirmed_hit?.target_id ?? "--"}</strong>
                  </div>
                </>
              ) : (
                <>
                  <div className="readout">
                    <span className="readout-label">選択ターゲット</span>
                    <strong>{selectedTarget?.target_id ?? "未選択"}</strong>
                  </div>
                  <div className="readout">
                    <span className="readout-label">補助系の注意</span>
                    <strong>{degradedSupportNodes.length} 台</strong>
                  </div>
                </>
              )}
            </div>
          </ConsolePanel>
          ) : null}

          {isMaintenanceAuditTab ? (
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
                        <span>{`${labelForNodeCriticality(node.criticality)} / ${labelForNodeStatus(node.status)}`}</span>
                      </div>
                      <p>最終検知 {formatStamp(node.last_seen_at)} / seq {node.last_sequence ?? "--"}</p>
                    </article>
                  ))
                ) : (
                  <div className="empty-state">まだノード検知はありません。</div>
                )}
              </div>
            </ConsolePanel>
          ) : null}

          {isMaintenanceTargetsTab ? (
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
          ) : null}
        </aside> : null}

        <section className="main-column">
          {isOpsOverviewTab ? (
            <ConsolePanel title="今の判断" subtitle="次へ進めるかをここで確認します" tone={opsAttentionTone}>
              <div className={`summary-banner tone-${opsAttentionTone}`}>
                <span className="summary-code">{aggregateState.code}</span>
                <strong>{opsAttentionHeadline}</strong>
                <p>{opsAttentionDetail}</p>
              </div>

              <div className="metric-grid compact">
                <div className="metric-card">
                  <span className="metric-label">次の主操作</span>
                  <strong>{opsGuide.primary.label}</strong>
                </div>
                <div className="metric-card">
                  <span className="metric-label">未確認障害</span>
                  <strong>{unacknowledgedFaults.length} 件</strong>
                </div>
                <div className="metric-card">
                  <span className="metric-label">停止ターゲット</span>
                  <strong>{disabledTargets} 面</strong>
                </div>
                <div className="metric-card">
                  <span className="metric-label">補助ノード劣化</span>
                  <strong>{degradedSupportNodes.length} 台</strong>
                </div>
              </div>
            </ConsolePanel>
          ) : null}

          {isMaintenanceAuditTab ? (
            <ConsolePanel title="現在の保守状況" subtitle="異常、受信記録、機器状態の要点" tone={maintenanceAuditTone}>
              <div className="metric-grid compact maintenance-overview-grid">
                <div className="metric-card">
                  <span className="metric-label">記録読込</span>
                  <strong>{replayLoaded ? "読込済み" : "未読込"}</strong>
                </div>
                <div className="metric-card">
                  <span className="metric-label">受信記録</span>
                  <strong>{telemetry.length} 件</strong>
                </div>
                <div className="metric-card">
                  <span className="metric-label">重要系機器</span>
                  <strong>{criticalNodes.length} 台</strong>
                </div>
                <div className="metric-card">
                  <span className="metric-label">補助系の注意</span>
                  <strong>{degradedSupportNodes.length} 台</strong>
                </div>
                <div className="metric-card">
                  <span className="metric-label">未確認障害</span>
                  <strong>{unacknowledgedFaults.length} 件</strong>
                </div>
                <div className="metric-card">
                  <span className="metric-label">既確認障害</span>
                  <strong>{snapshot.faults.length - unacknowledgedFaults.length} 件</strong>
                </div>
              </div>

              <div className="feed-list maintenance-stream">
                {maintenanceTelemetryPreview.length > 0 ? (
                  maintenanceTelemetryPreview.map((entry) => (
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
            </ConsolePanel>
          ) : null}

          {isOpsBoardTab || isMaintenanceTargetsTab ? (
            <div id={isOpsBoardTab ? "workspace-board" : undefined}>
              <ConsolePanel
                title={isOpsBoardTab ? "運営盤面" : "保守盤面"}
                subtitle={isOpsBoardTab ? "中央状態と 4x4 物理配置" : "試験対象と 4x4 盤面診断"}
                tone={aggregateState.tone}
              >
              <div className="play-stage">
              <div className="play-stage-top">
                <div className="play-board">
                  <div className={`score-block tone-${toneForPlayState(playState)} ${scoreFlash ? "is-flashing" : ""}`.trim()}>
                    <span className="score-block-label">公式スコア</span>
                    <strong className="score-block-value">{activePlay?.official_score ?? 0}</strong>
                    <span className="score-block-meta">
                      {activePlay ? `${labelForPlayState(playState)} / ${activePlayLabel}` : "次プレイ待機"}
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
                      <strong>{`${sessionOperatorLabel} / ${sessionAccountLabel}`}</strong>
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

                  <div className={`target-stage-overview ${isOpsBoardTab ? "is-ops-compact" : ""}`.trim()}>
                    {isMaintenanceTargetsTab ? (
                      selectedTarget && selectedSlot ? (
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
                      )
                    ) : null}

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
                      {isOpsBoardTab ? (
                        <div className="target-summary-card">
                          <span className="metric-label">未確認障害</span>
                          <strong>{unacknowledgedFaults.length} 件</strong>
                        </div>
                      ) : null}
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
            </div>
          ) : null}

          {isMaintenanceReplayTab ? (
            <ConsolePanel title="リプレイ詳細" subtitle="現在の組の記録要約" tone="info">
              {replay ? (
                <div className="metric-grid compact">
                  <div className="metric-card">
                    <span className="metric-label">受付番号</span>
                    <strong>{replay.registration_number ? `${replay.registration_number} 組目` : "--"}</strong>
                  </div>
                  <div className="metric-card">
                    <span className="metric-label">組名</span>
                    <strong>{formatReplayLabel(replay)}</strong>
                  </div>
                  <div className="metric-card">
                    <span className="metric-label">最終状態</span>
                    <strong>{replay.final_state ? labelForPlayState(replay.final_state) : "--"}</strong>
                  </div>
                  <div className="metric-card">
                    <span className="metric-label">イベント数</span>
                    <strong>{replay.authoritative_events.length}</strong>
                  </div>
                  <div className="metric-card">
                    <span className="metric-label">公式スコア</span>
                    <strong>{replay.official_score}</strong>
                  </div>
                  <div className="metric-card">
                    <span className="metric-label">確定 / 棄却</span>
                    <strong>
                      {replay.confirmed_hits.length} / {replay.rejected_hits.length}
                    </strong>
                  </div>
                </div>
              ) : (
                <div className="empty-state">保守操作から現在の組の記録を読み込んでください。</div>
              )}
            </ConsolePanel>
          ) : isMaintenanceControlTab ? (
            <div className="maintenance-control-workspace">
              <ConsolePanel title="管理操作" subtitle="補正と初期化の実行前確認" tone="warning">
                <div className="metric-grid compact">
                  <div className="metric-card">
                    <span className="metric-label">現在の組</span>
                    <strong>{activePlayLabel}</strong>
                  </div>
                  <div className="metric-card">
                    <span className="metric-label">公式スコア</span>
                    <strong>{activePlay?.official_score ?? 0}</strong>
                  </div>
                  <div className="metric-card">
                    <span className="metric-label">未確認障害</span>
                    <strong>{unacknowledgedFaults.length} 件</strong>
                  </div>
                  <div className="metric-card">
                    <span className="metric-label">リプレイ</span>
                    <strong>{replayLoaded ? "読込済み" : "未読込"}</strong>
                  </div>
                </div>
                <div className="maintenance-control-switch" role="tablist" aria-label="管理操作の種類">
                  <button
                    type="button"
                    className={`maintenance-control-switch-button ${isMaintenanceScoreMode ? "is-active" : ""}`.trim()}
                    onClick={() => setMaintenanceControlMode("score")}
                  >
                    点数修正
                  </button>
                  <button
                    type="button"
                    className={`maintenance-control-switch-button tone-danger ${isMaintenanceWipeMode ? "is-active" : ""}`.trim()}
                    onClick={() => setMaintenanceControlMode("wipe")}
                  >
                    過去データを全部消す
                  </button>
                </div>
                <div className="feed-list maintenance-control-notes">
                  {isMaintenanceScoreMode ? (
                    <article className="feed-row tone-warning">
                      <span>点数修正</span>
                      <strong>現在の組の公式スコアだけを書き換えます</strong>
                      <span>反映後は leaderboard / replay / public mirror まで更新されます。</span>
                    </article>
                  ) : (
                    <article className="feed-row tone-danger">
                      <span>全消去</span>
                      <strong>履歴と上位結果を元に戻せません</strong>
                      <span>運営終了後の初期化作業としてのみ使ってください。</span>
                    </article>
                  )}
                </div>
              </ConsolePanel>

              <div className="maintenance-control-grid">
                {isMaintenanceScoreMode ? (
                  <section className="action-cluster tone-info">
                    <header className="action-cluster-head">
                      <div>
                        <p className="panel-title">点数修正</p>
                        <p className="panel-subtitle">現在の組の公式スコアだけを直します</p>
                      </div>
                    </header>
                    <div className="score-override-panel">
                      <label className="field large">
                        <span className="field-label">上書きスコア</span>
                        <input
                          type="number"
                          min="0"
                          step="1"
                          value={scoreOverrideInput}
                          onChange={(event) => setScoreOverrideInput(event.target.value)}
                        />
                      </label>
                      <div className="action-grid score-override-actions">
                        <button
                          className="action-button tone-info"
                          type="button"
                          disabled={!canOverrideScore}
                          onClick={() => void applyScoreOverride(parsedScoreOverride ?? 0)}
                        >
                          この点数を採用
                        </button>
                        <button
                          className="action-button tone-warning"
                          type="button"
                          disabled={!activePlayId}
                          onClick={() => void applyScoreOverride(0)}
                        >
                          点数を 0 点に戻す
                        </button>
                      </div>
                    </div>
                  </section>
                ) : (
                  <section className="action-cluster tone-danger">
                    <header className="action-cluster-head">
                      <div>
                        <p className="panel-title">過去データを全部消す</p>
                        <p className="panel-subtitle">履歴・リプレイ・テレメトリ・上位結果を初期化します</p>
                      </div>
                    </header>
                    <div className="wipe-panel">
                      <p className="wipe-panel-copy">
                        Control Core の運営データを全消去します。設定は残りますが、プレイ履歴と上位結果は元に戻せません。
                      </p>
                      <div className="action-grid wipe-panel-actions">
                        <button
                          className="action-button tone-danger"
                          type="button"
                          onClick={() => void wipeAllOperationalData()}
                        >
                          過去データを全部消す
                        </button>
                      </div>
                    </div>
                  </section>
                )}
              </div>
            </div>
          ) : isOpsActivityTab ? (
            <>
              <ConsolePanel title="上位結果" subtitle="終了済みプレイの上位一覧" tone="info">
                <div className="leaderboard-table">
                  {snapshot.leaderboard.length > 0 ? (
                    snapshot.leaderboard.map((entry, index) => (
                      <div key={entry.play_id} className="leaderboard-row">
                        <span>{String(index + 1).padStart(2, "0")}</span>
                        <strong>{formatLeaderboardLabel(entry)}</strong>
                        <span>{entry.official_score}</span>
                      </div>
                    ))
                  ) : (
                    <div className="empty-state">まだ上位結果はありません。</div>
                  )}
                </div>
              </ConsolePanel>

              <ConsolePanel title="履歴要約" subtitle="結果と進行ログの要点" tone="neutral">
                <div className="metric-grid compact">
                  <div className="metric-card">
                    <span className="metric-label">最新プレイ</span>
                    <strong>{activePlayLabel}</strong>
                  </div>
                  <div className="metric-card">
                    <span className="metric-label">表示中ログ</span>
                    <strong>{visibleEventLog.length} 件</strong>
                  </div>
                  <div className="metric-card">
                    <span className="metric-label">未確認障害</span>
                    <strong>{unacknowledgedFaults.length} 件</strong>
                  </div>
                  <div className="metric-card">
                    <span className="metric-label">最終更新</span>
                    <strong>{formatClock(snapshot.updated_at)}</strong>
                  </div>
                </div>
              </ConsolePanel>
            </>
          ) : null}

          {isOpsOverviewTab || isMaintenanceAuditTab ? (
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
                    <strong>{nodeStatusChipValue}</strong>
                  </div>
                </div>
              </div>
            </details>

            <details className="compact-drawer">
              <summary>イベントログ</summary>
              <div className="compact-drawer-body">
                <EventLog entries={visibleEventLog} emptyLabel={isOps ? opsPrimaryLogEmptyLabel : "まだイベントはありません。"} />
              </div>
            </details>
          </div>
          ) : null}
        </section>

        {showLogColumn ? <aside id="workspace-activity" className="log-column">
          <ConsolePanel
            title={isOpsActivityTab ? "運営ログ" : "イベントログ"}
            subtitle={isOpsActivityTab ? "進行に関わるログ" : "INFO / WARN / ERROR / CRITICAL"}
            tone="info"
            className="log-panel"
          >
            <EventLog entries={visibleEventLog} emptyLabel={isOps ? opsPrimaryLogEmptyLabel : "まだイベントはありません。"} />
          </ConsolePanel>
        </aside> : null}
      </section> : null}

      {isOpsActionsTab ? (
      <footer id="workspace-actions" className="action-dock">
        <div className="dock-head">
          <div>
            <span className="brand-kicker">操作卓</span>
            <strong>例外対応</strong>
          </div>
          <span className={`signal-tag tone-${aggregateState.tone}`}>{aggregateState.code}</span>
        </div>

        <div className="action-clusters">
          <section className="action-cluster tone-neutral">
            <header className="action-cluster-head">
              <div>
                <p className="panel-title">ここでやること</p>
                <p className="panel-subtitle">通常進行ではなく、やり直しや原因確認のときだけ使います</p>
              </div>
            </header>
            <div className="metric-grid compact">
              <div className="metric-card">
                <span className="metric-label">現在の組</span>
                <strong>{activePlayLabel}</strong>
              </div>
              <div className="metric-card">
                <span className="metric-label">共有キュー</span>
                <strong>{queuedGroupLabel}</strong>
              </div>
              <div className="metric-card">
                <span className="metric-label">運用者</span>
                <strong>{sessionOperatorLabel}</strong>
              </div>
              <div className="metric-card">
                <span className="metric-label">次に見る画面</span>
                <strong>{canAccessMaintenance ? "原因確認へ進む" : "この画面で判断"}</strong>
              </div>
            </div>
          </section>

          {showOpsSecondaryResetAction || showOpsSecondaryMaintenanceAction || showOpsAcknowledgeAction ? (
            <section className="action-cluster tone-warning">
              <header className="action-cluster-head">
                <div>
                  <p className="panel-title">困ったときの操作</p>
                  <p className="panel-subtitle">やり直しや原因確認に使います</p>
                </div>
              </header>
              <div className="action-grid">
                {showOpsSecondaryResetAction ? (
                  <button className="action-button tone-warning" type="button" onClick={() => void runPlayAction("reset")}>
                    この組を待機に戻す
                  </button>
                ) : null}
                {showOpsAcknowledgeAction ? (
                  <button className="action-button tone-info" type="button" onClick={() => void acknowledgeOpenFaults()}>
                    異常を確認済みにする
                  </button>
                ) : null}
                {showOpsSecondaryMaintenanceAction ? (
                  <button className="action-button tone-neutral" type="button" onClick={() => navigate("maintenance")}>
                    原因確認へ進む
                  </button>
                ) : null}
              </div>
            </section>
          ) : null}

          {showOpsDangerAction ? (
            <section className="action-cluster tone-danger">
              <header className="action-cluster-head">
                <div>
                  <p className="panel-title">責任者判断が必要な操作</p>
                  <p className="panel-subtitle">通常進行では使いません</p>
                </div>
              </header>
              <div className="action-grid">
                <button className="action-button tone-danger" type="button" onClick={() => void invalidatePlay()}>
                  この試合を無効にする
                </button>
              </div>
            </section>
          ) : null}
        </div>

        <div className="feed-list dock-feed">
          <article className={`feed-row tone-${opsAttentionTone}`}>
            <span>次操作</span>
            <strong>{opsGuide.primary.label}</strong>
            <span>{opsGuide.primary.detail}</span>
          </article>
          <article className={`feed-row tone-${unacknowledgedFaults.length > 0 ? "warning" : "info"}`}>
            <span>障害状況</span>
            <strong>{unacknowledgedFaults.length > 0 ? `${unacknowledgedFaults.length} 件の確認待ち` : "未確認障害なし"}</strong>
            <span>
              {unacknowledgedFaults.length > 0
                ? "詳細確認や復旧操作は保守画面で行ってください。"
                : "現在の運営進行に影響する障害は見つかっていません。"}
            </span>
          </article>
          <article className={`feed-row tone-${degradedSupportNodes.length > 0 ? "warning" : "safe"}`}>
            <span>補助系</span>
            <strong>{degradedSupportNodes.length > 0 ? `${degradedSupportNodes.length} 台が劣化/停止` : "補助系は待機または正常"}</strong>
            <span>{degradedSupportNodes.length > 0 ? "node 詳細は保守画面に集約しています。" : "運営卓ではプレイ進行を優先できます。"}</span>
          </article>
        </div>
      </footer>
      ) : null}
      </section>
    </main>
  );
}


