import { useEffect, useRef, useState } from "react";
import type { PlayState, PublicScoreboardProjection } from "@station-fighters/event-contracts";
import { subscribeLocalProjection } from "@station-fighters/public-mirror-client";

const mirrorUrl =
  import.meta.env.VITE_PUBLIC_MIRROR_URL ?? "http://127.0.0.1:8080/mirror/public-scoreboard.json";

const initialProjection: PublicScoreboardProjection = {
  schema_version: "1.0.0",
  play_id: null,
  player_name: null,
  play_state: "idle",
  official_score: 0,
  last_confirmed_hit: null,
  leaderboard: [],
  show_state: "idle",
  updated_at: new Date().toISOString()
};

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

function labelForPlayState(state: PlayState): string {
  switch (state) {
    case "created":
      return "受付済み";
    case "prepared":
      return "準備完了";
    case "started":
      return "プレイ中";
    case "ended":
      return "結果表示";
    case "reset":
      return "リセット";
    case "cancelled":
      return "無効試合";
    case "faulted":
      return "異常中";
    default:
      return "待機中";
  }
}

function headlineForPlayState(state: PlayState): string {
  switch (state) {
    case "started":
      return "現在プレイ中";
    case "prepared":
      return "まもなく開始";
    case "ended":
      return "最終結果";
    case "cancelled":
      return "このプレイは無効です";
    case "faulted":
      return "運営対応中";
    default:
      return "次のプレイヤー待機";
  }
}

function toneForPlayState(state: PlayState): "safe" | "warning" | "danger" | "info" {
  switch (state) {
    case "started":
      return "safe";
    case "prepared":
    case "created":
      return "warning";
    case "ended":
    case "reset":
      return "info";
    case "faulted":
    case "cancelled":
      return "danger";
    default:
      return "info";
  }
}

function heroModeForPlayState(state: PlayState): "score" | "waiting" | "notice" {
  switch (state) {
    case "started":
    case "ended":
      return "score";
    case "faulted":
    case "cancelled":
      return "notice";
    default:
      return "waiting";
  }
}

function heroNoticeTitle(state: PlayState): string {
  switch (state) {
    case "prepared":
      return "まもなく開始";
    case "created":
      return "受付完了";
    case "reset":
      return "次のプレイ準備中";
    case "faulted":
      return "異常対応中";
    case "cancelled":
      return "このプレイは無効です";
    default:
      return "次のプレイヤー待機";
  }
}

function heroNoticeDetail(state: PlayState): string {
  switch (state) {
    case "prepared":
      return "案内が終わり次第、まもなく開始します。";
    case "created":
      return "現在の組を受付済みです。準備が整うまでお待ちください。";
    case "reset":
      return "次の組の案内を行っています。";
    case "faulted":
      return "スタッフが運営対応中です。しばらくお待ちください。";
    case "cancelled":
      return "この回の結果は表示対象外です。";
    default:
      return "次のプレイヤーの案内中です。";
  }
}

export default function App() {
  const [projection, setProjection] = useState<PublicScoreboardProjection>(initialProjection);
  const [scoreFlash, setScoreFlash] = useState(false);
  const previousScoreRef = useRef<number | null>(null);

  useEffect(() => subscribeLocalProjection(mirrorUrl, setProjection), []);

  useEffect(() => {
    const previous = previousScoreRef.current;
    previousScoreRef.current = projection.official_score;

    if (previous === null || previous === projection.official_score) {
      return;
    }

    setScoreFlash(true);
    const timeout = window.setTimeout(() => setScoreFlash(false), 420);
    return () => window.clearTimeout(timeout);
  }, [projection.official_score, projection.play_id]);

  const tone = toneForPlayState(projection.play_state);
  const playerName = projection.player_name ?? "次のプレイヤー待機";
  const latestHit = projection.last_confirmed_hit;
  const heroMode = heroModeForPlayState(projection.play_state);

  return (
    <main className="public-shell">
      <header className="public-statusbar">
        <div className="public-brand">
          <span className="public-kicker">Station Fighters</span>
          <h1>公式スコアボード</h1>
          <p>{headlineForPlayState(projection.play_state)}</p>
        </div>

        <div className="public-strip">
          <div className={`public-chip tone-${tone}`}>
            <span>現在状態</span>
            <strong>{labelForPlayState(projection.play_state)}</strong>
          </div>
          <div className="public-chip tone-info">
            <span>最終更新</span>
            <strong>{formatClock(projection.updated_at)}</strong>
          </div>
        </div>
      </header>

      <section className="public-grid">
        <section className="public-panel hero-panel">
          <span className="hero-label">現在プレイヤー</span>
          <strong className="hero-player">{playerName}</strong>

          {heroMode === "score" && projection.player_name ? (
            <div className={`score-readout tone-${tone} ${scoreFlash ? "is-flashing" : ""}`.trim()}>
              <span className="score-readout-label">{projection.play_state === "ended" ? "最終スコア" : "公式スコア"}</span>
              <strong className="score-readout-value">{projection.official_score}</strong>
              <span className="score-readout-meta">{headlineForPlayState(projection.play_state)}</span>
            </div>
          ) : (
            <div className={`hero-notice tone-${tone}`}>
              <span className="hero-notice-label">{heroMode === "waiting" ? "案内表示" : "運営通知"}</span>
              <strong className="hero-notice-title">{heroNoticeTitle(projection.play_state)}</strong>
              <span className="hero-notice-detail">{heroNoticeDetail(projection.play_state)}</span>
            </div>
          )}

          <div className="public-lane">
            <div className="public-lane-card">
              <span>最新の確定命中</span>
              <strong>{latestHit?.target_id ?? "待機中"}</strong>
            </div>
            <div className="public-lane-card">
              <span>配点</span>
              <strong>{latestHit ? `+${latestHit.points_awarded}` : "--"}</strong>
            </div>
            <div className="public-lane-card">
              <span>確定時刻</span>
              <strong>{formatClock(latestHit?.recorded_at)}</strong>
            </div>
            <div className="public-lane-card">
              <span>表示</span>
              <strong>{labelForPlayState(projection.play_state)}</strong>
            </div>
          </div>
        </section>

        <section className="public-side">
          <section className="public-panel spotlight-panel">
            <header className="public-panel-header">
              <h2>最新の確定命中</h2>
            </header>
            <div className="public-panel-body">
              {latestHit ? (
                <div className={`hit-spotlight tone-${tone}`}>
                  <span className="hit-spotlight-label">ターゲット</span>
                  <strong className="hit-spotlight-target">{latestHit.target_id}</strong>
                  <span className="hit-spotlight-points">+{latestHit.points_awarded}</span>
                  <span className="hit-spotlight-time">{formatClock(latestHit.recorded_at)}</span>
                </div>
              ) : (
                <div className="public-empty">確定命中が入ると、ここに最新結果を表示します。</div>
              )}
            </div>
          </section>

          <section className="public-panel">
            <header className="public-panel-header">
              <h2>上位結果</h2>
            </header>
            <div className="public-panel-body leaderboard">
              {projection.leaderboard.length > 0 ? (
                projection.leaderboard.slice(0, 5).map((entry, index) => (
                  <div key={entry.play_id} className="leaderboard-row">
                    <span className="leaderboard-rank">{String(index + 1).padStart(2, "0")}</span>
                    <strong>{entry.player_name}</strong>
                    <span>{entry.official_score}</span>
                  </div>
                ))
              ) : (
                <div className="public-empty">プレイ終了後に上位結果を表示します。</div>
              )}
            </div>
          </section>
        </section>
      </section>
    </main>
  );
}
