import { useEffect, useMemo, useState } from "react";
import type { PlaySnapshot } from "@station-fighters/event-contracts";

type StaffStatusTone = "safe" | "warning" | "danger" | "info";

type StaffConsoleProps = {
  operatorName: string;
  activePlay: PlaySnapshot | null;
  connectionReady: boolean;
  hasBlockingFault: boolean;
  feedback: { title: string; detail: string; tone: StaffStatusTone } | null;
  currentGroupLabel: string;
  hasQueuedGroup: boolean;
  queuedGroupLabel: string;
  nextGroupName: string;
  nextGroupSequence: number;
  nextGroupPreview: string;
  canQueueNextGroup: boolean;
  canClearQueuedGroup: boolean;
  onNextGroupNameChange: (value: string) => void;
  onCreatePlay: () => Promise<void>;
  onCreateQueuedPlay: () => Promise<void>;
  onQueueNextGroup: () => Promise<void>;
  onClearQueuedGroup: () => Promise<void>;
  onPreparePlay: () => Promise<void>;
  onStartPlay: () => Promise<void>;
  onResetPlay: () => Promise<void>;
  onRelogin: () => void;
};

type StaffStage =
  | "idle"
  | "boarding"
  | "dispatch-ready"
  | "running"
  | "unloading"
  | "fault";

function labelForStage(stage: StaffStage): string {
  switch (stage) {
    case "boarding":
      return "乗車確認中";
    case "dispatch-ready":
      return "発車可能";
    case "running":
      return "走行中";
    case "unloading":
      return "降車案内中";
    case "fault":
      return "異常発生";
    default:
      return "待機中";
  }
}

function toneForStage(stage: StaffStage): StaffStatusTone {
  switch (stage) {
    case "dispatch-ready":
      return "safe";
    case "boarding":
    case "unloading":
      return "warning";
    case "running":
      return "info";
    case "fault":
      return "danger";
    default:
      return "safe";
  }
}

export default function StaffConsole(props: StaffConsoleProps) {
  const [boardingChecks, setBoardingChecks] = useState({
    boarded: false,
    safetyBar: false,
    resetReady: false
  });
  const [unloadComplete, setUnloadComplete] = useState(false);
  const [managerCalled, setManagerCalled] = useState(false);

  const playState = props.activePlay?.play_state ?? "idle";
  const currentGroupName = props.currentGroupLabel;

  const stage = useMemo<StaffStage>(() => {
    if (!props.connectionReady || props.hasBlockingFault || playState === "faulted" || playState === "cancelled") {
      return "fault";
    }

    switch (playState) {
      case "created":
        return "boarding";
      case "prepared":
        return "dispatch-ready";
      case "started":
        return "running";
      case "ended":
        return "unloading";
      default:
        return "idle";
    }
  }, [playState, props.connectionReady, props.hasBlockingFault]);

  useEffect(() => {
    setManagerCalled(false);
    if (playState !== "created") {
      setBoardingChecks({
        boarded: false,
        safetyBar: false,
        resetReady: false
      });
    }
    if (playState !== "ended") {
      setUnloadComplete(false);
    }
  }, [playState, props.activePlay?.play_id]);

  const canPrepare = boardingChecks.boarded && boardingChecks.safetyBar && boardingChecks.resetReady;
  const showNextGroupEditor = stage !== "fault";
  const nextGroupActionLabel = props.hasQueuedGroup ? "次の組を更新" : "次の組として保存";
  const queueStatusLabel = props.hasQueuedGroup ? "共有キュー保存済み" : "まだ保存していません";
  const nextGroupHint =
    stage === "idle"
      ? props.hasQueuedGroup
        ? "待機中ならこのまま乗車開始できます。別名で上書きしたいときは下を更新します。"
        : "ここで保存した内容を、そのまま乗車開始に使います。"
      : "前の組の進行中でも、次の組をここへ先に保存できます。";

  let instruction = "次のお客さまを案内してください";
  let detail = "組名を入力してから乗車開始を押してください。";
  let primaryLabel: string | null = null;
  let primaryAction: (() => Promise<void> | void) | null = null;
  let primaryDisabled = false;

  switch (stage) {
    case "boarding":
      instruction = "安全バーと装備を確認してください";
      detail = "必要な確認がそろうまで準備完了は押せません。";
      primaryLabel = "準備完了";
      primaryAction = props.onPreparePlay;
      primaryDisabled = !canPrepare;
      break;
    case "dispatch-ready":
      instruction = "発車できます";
      detail = "責任者の追加判断が不要なら発車を押してください。";
      primaryLabel = "発車";
      primaryAction = props.onStartPlay;
      break;
    case "running":
      instruction = "走行中です。操作しないでください";
      detail = "異常時は責任者を呼んでください。通常操作は不要です。";
      break;
    case "unloading":
      instruction = unloadComplete ? "次の組を案内できます" : "お客さまを降車させてください";
      detail = unloadComplete
        ? "現場が空いたことを確認したら次の組へ進みます。"
        : "降車が完了したら降車完了を押してください。";
      primaryLabel = unloadComplete ? "次の組へ" : "降車完了";
      primaryAction = unloadComplete ? props.onResetPlay : () => setUnloadComplete(true);
      break;
    case "fault":
      instruction = "異常です。責任者を呼んでください";
      detail = "この画面から復旧はできません。責任者到着まで操作を止めてください。";
      primaryLabel = "責任者を呼ぶ";
      primaryAction = () => setManagerCalled(true);
      break;
    default:
      instruction = props.hasQueuedGroup ? "次の組を乗車案内してください" : "次のお客さまを案内してください";
      detail = props.hasQueuedGroup
        ? "運営卓で保存された次の組を共有キューから呼び出します。"
        : "組名を入力してから乗車開始を押してください。";
      primaryLabel = "乗車開始";
      primaryAction = props.hasQueuedGroup ? props.onCreateQueuedPlay : props.onCreatePlay;
      primaryDisabled = props.hasQueuedGroup ? false : !props.nextGroupName.trim();
      break;
  }

  const secondaryButtons = stage === "fault" ? [] : [{ label: "責任者を呼ぶ", action: () => setManagerCalled(true) }];
  const currentGroupNote =
    stage === "idle"
      ? "いま進行中の組はありません。"
      : "いま案内している組です。";

  return (
    <main className={`staff-shell tone-${toneForStage(stage)}`}>
      <header className="staff-header">
        <div className="staff-header-copy">
          <span className="staff-brand">Station Fighters</span>
          <h1>{labelForStage(stage)}</h1>
          <p>係員用オペレーション UI</p>
        </div>
        <div className="staff-header-meta">
          <div className="staff-operator-card">
            <span className="staff-kicker">担当者</span>
            <strong>{props.operatorName}</strong>
            <button type="button" className="staff-operator-reset" onClick={props.onRelogin}>
              担当者を変える
            </button>
          </div>
          <div className={`staff-status-badge tone-${toneForStage(stage)}`}>{labelForStage(stage)}</div>
        </div>
      </header>

      {props.feedback ? (
        <section className={`staff-feedback-card tone-${props.feedback.tone}`}>
          <strong>{props.feedback.title}</strong>
          <p>{props.feedback.detail}</p>
        </section>
      ) : null}

      <section className="staff-main">
        <section className="staff-command-panel">
          <div className="staff-command-meta">
            <article className="staff-inline-card">
              <span className="staff-kicker">現在の状態</span>
              <strong>{labelForStage(stage)}</strong>
              <p>{instruction}</p>
            </article>
            <article className="staff-inline-card">
              <span className="staff-kicker">現在の組</span>
              <strong>{currentGroupName}</strong>
              <p>{currentGroupNote}</p>
            </article>
          </div>

          <section className="staff-instruction-card">
            <span className="staff-kicker">今やること</span>
            <h2>{instruction}</h2>
            <p>{detail}</p>
          </section>

          {stage === "boarding" ? (
            <section className="staff-checklist">
              <label className="staff-check-item">
                <input
                  type="checkbox"
                  checked={boardingChecks.boarded}
                  onChange={(event) => setBoardingChecks((current) => ({ ...current, boarded: event.target.checked }))}
                />
                <span>乗車完了</span>
              </label>
              <label className="staff-check-item">
                <input
                  type="checkbox"
                  checked={boardingChecks.safetyBar}
                  onChange={(event) => setBoardingChecks((current) => ({ ...current, safetyBar: event.target.checked }))}
                />
                <span>安全バー確認</span>
              </label>
              <label className="staff-check-item">
                <input
                  type="checkbox"
                  checked={boardingChecks.resetReady}
                  onChange={(event) => setBoardingChecks((current) => ({ ...current, resetReady: event.target.checked }))}
                />
                <span>リセット完了</span>
              </label>
            </section>
          ) : null}

          {managerCalled ? (
            <section className="staff-help-card">
              <strong>責任者を呼び出しました</strong>
              <p>到着までこの画面では操作を進めないでください。</p>
            </section>
          ) : null}

          <footer className="staff-actions">
            {primaryLabel && primaryAction ? (
              <button className={`staff-primary-button tone-${toneForStage(stage)}`} type="button" disabled={primaryDisabled} onClick={() => void primaryAction()}>
                {primaryLabel}
              </button>
            ) : (
              <div className="staff-static-note">走行中はこの画面で操作しません。</div>
            )}

            <div className="staff-secondary-actions">
              {secondaryButtons.map((button) => (
                <button key={button.label} className="staff-secondary-button" type="button" onClick={button.action}>
                  {button.label}
                </button>
              ))}
            </div>

            <div className="staff-footer-note">
              {stage === "fault"
                ? "異常時の復旧操作は責任者用画面で行います。"
                : "内部状態や保守情報は責任者用画面で確認してください。"}
            </div>
          </footer>
        </section>

        {showNextGroupEditor ? (
          <section className="staff-queue-panel">
            <div className="staff-queue-summary">
              <span className="staff-kicker">次の組</span>
              <strong>{props.hasQueuedGroup ? props.queuedGroupLabel : `${props.nextGroupSequence} / 未登録`}</strong>
              <p className="staff-preview-note">{nextGroupHint}</p>
            </div>

            <label className="staff-input">
              <span>組名</span>
              <div className="staff-input-frame">
                <span className="staff-registration-prefix">{props.nextGroupSequence} /</span>
                <input
                  value={props.nextGroupName}
                  placeholder="例: 田中さま"
                  onChange={(event) => props.onNextGroupNameChange(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && props.canQueueNextGroup) {
                      event.preventDefault();
                      void props.onQueueNextGroup();
                    }
                  }}
                />
              </div>
              <small className="staff-queue-status">{queueStatusLabel}</small>
              <small className="staff-preview-note">{props.nextGroupPreview} として共有キューへ保存されます。</small>
            </label>

            <div className="staff-queue-actions">
              <button
                className="staff-queue-button"
                type="button"
                disabled={!props.canQueueNextGroup}
                onClick={() => void props.onQueueNextGroup()}
              >
                {nextGroupActionLabel}
              </button>
              <button
                className="staff-queue-button is-secondary"
                type="button"
                disabled={!props.canClearQueuedGroup}
                onClick={() => void props.onClearQueuedGroup()}
              >
                次の組をクリア
              </button>
            </div>
          </section>
        ) : null}
      </section>
    </main>
  );
}

