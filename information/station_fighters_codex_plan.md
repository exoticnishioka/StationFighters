# Station Fighters 制御・採点・公開システム企画書（Codex実装用）

## 1. 目的
Station Fighters は、トロッコ型アトラクション上で行うシューティングゲームである。
本システムの目的は、以下を統合した **authoritative なローカル制御・採点・公開基盤** を構築すること。

- 的センサの入力取得
- 1プレイ単位の公式得点確定
- 管理画面からの運営操作
- 客向けリアルタイム表示
- イベントログ保存と後追い解析
- 将来的な信号/安全系との連携

本システムは **Google Sheets を主系にしない**。
Sheets は必要なら後から結果エクスポート先として使うが、制御・採点・公開の主系からは外す。

---

## 2. 設計思想

### 2.1 authoritative source
唯一の権威は **中央PC上の Control Core** とする。

- 公式得点
- 現在プレイ状態
- 的ごとの加点済み状態
- リセット状態
- 管理操作の適用結果

はすべて Control Core が決定する。

### 2.2 ローカル本体 / クラウド鏡
- 本体: ローカルの Windows PC 上で動く Control Core
- 鏡: Firebase Realtime Database + Firebase Hosting

クラウドは客向け公開のための mirror であり、本体ではない。
ネットワーク断でも制御・採点・管理は継続可能にする。

### 2.3 イベント中心設計
本システムは状態の上書きだけでなく、**イベント列を真実の中心**に置く。

例:
- PLAY_CREATED
- PLAY_STARTED
- TARGET_HIT_CANDIDATE
- TARGET_HIT_CONFIRMED
- PLAY_ENDED
- PLAY_RESET
- FAULT_RAISED

### 2.4 UI と本体の分離
- 管理画面 = Web UI（Chromebook / スマホ / PCブラウザ）
- 客向け画面 = 公開Web UI
- 本体 = Rust Control Core

ブラウザは本体ではなく、操作端末 / 表示端末である。

---

## 3. 現時点の採用方針

### 3.1 強く採用したい追加要素

#### A. Show Control Engine
ヒット確定やプレイ状態遷移などの **公式イベント** から、演出系を同期発火する。

目的:
- 実機LED演出
- UI上のヒットアニメーション
- 効果音
- スコア演出
- ランキング演出

をすべて同一イベント起点で同期する。

#### B. Event-Sourced Replay / Forensics
全イベントを記録し、あとからプレイ単位で再現できるようにする。

目的:
- 「なぜこの点数になったか」を説明可能にする
- チャタリングや誤判定を解析できるようにする
- 運営上のトラブル調査を可能にする

### 3.2 Optional later（初期版では実装を薄くしてもよい）

#### C. Sensor Health / Auto Quarantine
的ごとの状態異常を監視し、壊れた的だけを個別に degraded / disabled にできるようにする。

#### D. Dual-Path Scoring
主系採点とは別に shadow 採点系を置き、差分監視に使う。
ただし副系は authoritative source にはしない。

#### E. Versioned Rules / Config
点数テーブルや演出設定を設定バンドルとして version 管理する。

#### F. Hot Standby Controller
待機系 Control Core を将来的に検討するが、初期版では必須ではない。

### 3.3 Dev/Test only

#### G. HIL Simulator + Fault Injection
実機がなくてもイベント注入・故障注入・チャタリング再現を行えるシミュレータを持つ。

**重要:** これは本番時の fallback 本体として使わない。
本番運用で simulation path が authoritative になってはいけない。

---

## 4. 技術スタック

## 4.1 Control Core
- 言語: Rust
- 実行環境: Windows ネイティブ
- 理由:
  - 高速
  - 単一バイナリ化しやすい
  - イベント駆動に向く
  - メモリ安全性が高い
  - 将来 Linux 移植もしやすい

Rust 側で担当するもの:
- authoritative state machine
- scoring engine
- serial / field gateway
- command handling
- event emission
- local WebSocket/API server
- public mirror export

## 4.2 Frontend
- 言語: TypeScript
- フレームワーク: React
- 用途:
  - Ops UI（運営管理画面）
  - Maintenance UI（保守・デバッグ画面）
  - Public UI（客向け画面）

## 4.3 Public mirror
- Firebase Realtime Database
- Firebase Hosting

用途:
- 客向けリアルタイム表示
- 一般公開URLでの閲覧
- ブラウザ側 listener による自動更新

## 4.4 WSL2 側インフラ
WSL2 は周辺基盤用として使う。ハード直結の authoritative path には置かない。

使用候補:
- NATS + JetStream
- PostgreSQL
- OpenTelemetry Collector
- ログ分析 / replay worker

## 4.5 Firmware / Field nodes
- 言語: C++ / Arduino系
- 用途:
  - ターゲット行列読み取り
  - 最小限のデバウンス
  - イベント送信
  - ランプ / LED / 物理演出ノード

---

## 5. システム構成

```text
[Target Node / Station Node / FX Node]
        ↓
[Windows native Control Core (Rust)]
        ├─ local WebSocket / HTTP → Ops UI / Maintenance UI
        ├─ publish → NATS JetStream (WSL2)
        ├─ write → PostgreSQL (WSL2)
        ├─ emit telemetry → OpenTelemetry (WSL2)
        └─ mirror → Firebase Realtime Database
                            ↓
                       Firebase Hosting
                            ↓
                         Public Visitor UI
```

---

## 6. 役割分担

### 6.1 Control Core
- authoritative state machine
- scoring rules
- target latch / confirmed hit management
- command processing
- replay event writing
- health aggregation

### 6.2 Ops UI
- プレイヤー名入力
- プレイ開始 / 終了 / リセット
- 的の有効 / 無効切替
- 現在得点表示
- 管理状態表示
- fault 表示

### 6.3 Public UI
- 現在得点
- 最後のヒット
- ランキング
- プレイ状態
- ショー演出表示

### 6.4 Firmware
- センサー走査
- debounce / candidate event 化
- heartbeat
- 必要なら raw bitmask 送信

---

## 7. authoritative scoring の原則

### 7.1 公式得点の定義
公式得点は **現在反応している的の合計** ではない。

公式得点は、
**そのプレイ中に confirmed されたターゲットの累積合計**
とする。

### 7.2 同一的の扱い
デフォルトでは **1プレイ中1回だけ加点**。
再加点ルールを入れる場合でも config 化し、本体ロジックに明示的に反映する。

### 7.3 scoring pipeline
```text
raw sensor input
→ debounced candidate
→ TARGET_HIT_CANDIDATE
→ Control Core policy check
→ TARGET_HIT_CONFIRMED
→ score projection update
→ UI / show control / public mirror update
```

---

## 8. 通信・イベント方針

### 8.1 MCU → Control Core
最初はテキストベースでもよいが、将来的には versioned event schema にする。

例:
- HEARTBEAT
- RAW bitmask=0x1234
- HIT_CANDIDATE target=7
- RESET_OK
- FAULT code=...

### 8.2 Control Core internal events
例:
- PLAY_CREATED
- PLAY_PREPARED
- PLAY_STARTED
- TARGET_HIT_CONFIRMED
- SCORE_UPDATED
- PLAY_ENDED
- PLAY_RESET
- SHOW_TRIGGERED
- NODE_DEGRADED
- FAULT_RAISED

### 8.3 UI command events
例:
- prepare_play
- start_play
- end_play
- reset_play
- disable_target
- enable_target
- acknowledge_fault

---

## 9. 管理画面と客向け画面の分離

### 管理画面
- 認証あり
- 操作可能
- ローカル本体に直接接続
- Chromebook / スマホから利用可能

### 客向け画面
- 認証なしまたは公開URL
- read-only
- Firebase mirror を参照
- 一般来場者向け

この2つを絶対に混同しない。

---

## 10. Codex に期待する実装の方向性
Codex には「とりあえず動く一枚岩のアプリ」ではなく、**長期的に分割しやすい構造**で作らせたい。

重視すること:
- 明確な責務分離
- authoritative source の固定
- testability
- replayability
- UI と本体の疎結合
- config による可変性
- 将来的な field node / show node 追加余地

### 特に避けたいこと
- browser が authoritative source になること
- Firebase が制御本体になること
- score を client 側で勝手に計算すること
- raw matrix total を公式得点にすること
- simulation path を本番 fallback にすること

---

## 11. 実装対象として期待するモジュール

### Rust
- control-core
- event-schema
- scoring-engine
- serial-gateway
- show-engine
- replay-writer
- public-mirror
- websocket-api

### TypeScript / React
- ops-ui
- maintenance-ui
- public-ui
- shared event/state types

### Firmware
- target-node
- station-node
- fx-node

---

## 12. 最後に
このプロジェクトは「文化祭向けの簡易得点システム」ではなく、
**authoritative local control + event-sourced scoring + public realtime mirror** を持つ、かなり本格的なシステムとして設計する。

本体は Rust Control Core。
UI は TypeScript / React。
公開は Firebase mirror。
周辺基盤は WSL2 上で運用。

最終的に目指すのは、
- 速い
- 壊れても説明できる
- 演出まで綺麗に同期する
- 公開表示もリアルタイム
- 将来拡張しやすい

というシステムである。
