# Station Fighters System Design

## 1. Repo structure

```text
StationFighter/
├─ README.md
├─ docs/
│  ├─ architecture/
│  │  └─ station-fighters-system-design.md
│  ├─ operations/
│  │  └─ safety-boundaries.md
│  └─ decisions/
├─ control/                              # Windows-native Rust workspace
│  ├─ Cargo.toml
│  ├─ crates/
│  │  ├─ sf-app/                         # main binary + internal modules
│  │  ├─ sf-domain/                      # authoritative state machine / scoring / faults
│  │  ├─ sf-contracts/                   # commands / authoritative events / projections
│  │  ├─ sf-field/                       # field wire protocol / serial / device registry
│  │  ├─ sf-api/                         # HTTP / WebSocket / auth facade
│  │  └─ sf-replay/                      # local journal access / rebuild / inspect
│  ├─ config/
│  │  ├─ bundles/
│  │  │  └─ <bundle-id>/
│  │  │     ├─ bundle.toml
│  │  │     ├─ field-topology.toml
│  │  │     ├─ scoring.toml
│  │  │     └─ show.toml
│  │  └─ local/
│  │     ├─ operators.toml
│  │     ├─ firebase.toml
│  │     └─ runtime.toml
│  └─ tools/
├─ apps/                                 # TypeScript/React workspace
│  ├─ package.json
│  ├─ pnpm-workspace.yaml
│  ├─ apps/
│  │  ├─ ops-ui/                         # /ops and /maintenance routes
│  │  └─ public-ui/
│  └─ packages/
│     ├─ control-core-client/
│     ├─ event-contracts/
│     ├─ public-mirror-client/
│     └─ ui-shared/
├─ firmware/
│  ├─ target-node/
│  ├─ station-node/
│  ├─ fx-node/
│  └─ shared/
├─ infra/
│  ├─ wsl/
│  │  ├─ docker-compose.yml
│  │  ├─ nats/
│  │  ├─ postgres/
│  │  └─ otel/
│  └─ firebase/
│     ├─ firebase.json
│     ├─ database.rules.json
│     └─ hosting/
├─ schemas/
│  ├─ commands/
│  ├─ authoritative-events/
│  ├─ telemetry-events/
│  └─ projections/
├─ tools/
│  ├─ replay/
│  ├─ hil/
│  └─ scripts/
├─ tests/
│  ├─ contract/
│  ├─ integration/
│  ├─ e2e/
│  └─ fixtures/
└─ .codex/
   └─ plans/
```

Design intent:
- `control/` is still the only authority-producing codebase.
- v1 keeps Rust split to 6 crates maximum; extra boundaries stay as internal modules until pressure proves they should become crates.
- `apps/ops-ui` and `apps/public-ui` are the only frontend apps in v1.
- authoritative contracts, telemetry contracts, and projections are exported separately so truth and observability do not drift together.

## 2. Component responsibilities

### `sf-app`
- Main process on Windows.
- Owns process startup, dependency wiring, local journal append, projection refresh, mirror export, telemetry emit, and show-control dispatch.
- Keeps these as internal modules in v1:
  - `app::journal`
  - `app::projections`
  - `app::mirror`
  - `app::show`
  - `app::telemetry`

### `sf-domain`
- Sole owner of authoritative play transitions.
- Contains play lifecycle, scoring policy, target enable/disable, and fault handling.
- Emits authoritative facts only; derived notifications stay out.

### `sf-contracts`
- Owns typed definitions for:
  - commands
  - authoritative journal events
  - telemetry/ops events
  - public and ops projections
- Rust stays source-of-truth, TypeScript consumes generated artifacts.

### `sf-field`
- Terminates field-node connections and parses the wire protocol.
- Tracks device sequence, heartbeat freshness, and CRC failures.
- Produces normalized candidate input and telemetry, not official score.

### `sf-api`
- Local HTTP + WebSocket server for authenticated ops/maintenance access.
- Accepts commands, exposes snapshots, and streams authoritative updates and telemetry to trusted clients.

### `sf-replay`
- Provides authoritative journal read access, projection rebuild, play reconstruction, and forensic inspection tools.
- Recommended v1 journal backend: SQLite + WAL with append-only semantics at the application layer.

### Frontends
- `ops-ui`: one authenticated app with `/ops` and `/maintenance` routes.
- `public-ui`: separate read-only app backed only by Firebase mirror.

### Downstream infrastructure
- JetStream, PostgreSQL, and OTel remain non-authoritative replicas/subscribers.
- If they disappear, gameplay and official scoring continue; only replication/analytics lag.

## 3. Event schema proposal

Split the model into three lanes:
- commands
- authoritative journal events
- telemetry / ops events

### 3.1 Command envelope

```json
{
  "schema_version": "1.0.0",
  "command_id": "cmd_01H...",
  "command_type": "play.start",
  "issued_at": "2026-03-22T10:00:00+09:00",
  "issued_by": {
    "operator_id": "ops-01",
    "session_id": "sess_01H..."
  },
  "expected_revision": 12,
  "play_id": "play_20260322_0007",
  "payload": {}
}
```

Rules:
- Commands express intent only.
- Commands become truth only after journal append succeeds.
- `expected_revision` protects against stale or duplicated operator actions.

### 3.2 Authoritative journal envelope

```json
{
  "schema_version": "1.0.0",
  "journal_offset": 1842,
  "stream_id": "play/play_20260322_0007",
  "stream_revision": 13,
  "event_id": "evt_01H...",
  "event_type": "target.hit_confirmed.v1",
  "occurred_at": "2026-03-22T10:00:05.231+09:00",
  "recorded_at": "2026-03-22T10:00:05.234+09:00",
  "play_id": "play_20260322_0007",
  "correlation_id": "cmd_01H...",
  "causation_id": "evt_01H_prev",
  "producer": {
    "kind": "control-core",
    "node_id": "control-pc-01"
  },
  "config_bundle_id": "rules_2026_festival_a",
  "payload": {
    "target_id": "t07",
    "station_id": "station-a",
    "points_awarded": 100,
    "policy": "once_per_play"
  }
}
```

Rules:
- `stream_revision` orders events inside one aggregate stream.
- `journal_offset` orders all authoritative events across the whole system.
- forensic replay must use `journal_offset` when cross-stream ordering matters.
- authoritative journal stays limited to official facts.

### 3.3 Authoritative event families

Config:
- `config.bundle_activated.v1`

Play lifecycle:
- `play.created.v1`
- `play.prepared.v1`
- `play.started.v1`
- `play.ended.v1`
- `play.reset.v1`
- `play.cancelled.v1`

Scoring and target state:
- `target.hit_confirmed.v1`
- `target.hit_rejected.v1`
- `target.enabled.v1`
- `target.disabled.v1`

Faults:
- `fault.raised.v1`
- `fault.acknowledged.v1`
- `fault.cleared.v1`

Explicitly not authoritative:
- `score.updated`
- raw sensor snapshots
- mirror publish success/failure
- show cue completion

### 3.4 Telemetry / ops event envelope

```json
{
  "schema_version": "1.0.0",
  "telemetry_seq": 9021,
  "event_type": "field.raw_snapshot.v1",
  "observed_at": "2026-03-22T10:00:05.120+09:00",
  "source": {
    "kind": "target-node",
    "node_id": "target-node-03"
  },
  "payload": {}
}
```

Telemetry examples:
- `field.raw_snapshot.v1`
- `field.heartbeat.v1`
- `projection.official_score_changed.v1`
- `mirror.publish_succeeded.v1`
- `mirror.publish_failed.v1`
- `show.cue_triggered.v1`
- `show.cue_completed.v1`
- `node.health_changed.v1`

These may be stored, streamed, or sampled independently of the authoritative journal.

### 3.5 Field-node wire protocol

Define this early and keep it versioned.

Required frame fields:
- `protocol_version`
- `node_id`
- `msg_seq`
- `monotonic_ms`
- `message_type`
- `payload`
- `crc32` or equivalent checksum

Suggested message families:
- `heartbeat`
- `hit_candidate`
- `raw_snapshot`
- `reset_ack`
- `fault`

Example:

```json
{
  "protocol_version": 1,
  "node_id": "target-node-03",
  "msg_seq": 1842,
  "monotonic_ms": 92384712,
  "message_type": "hit_candidate",
  "payload": {
    "target_id": "t07",
    "sensor_value": 1
  },
  "crc32": "0x8B7E12F4"
}
```

## 4. Rust crate layout

### `sf-app`
- Binary crate.
- Depends on all others.
- Holds v1 internal modules for:
  - projections
  - public mirror export
  - show control
  - observability
  - journal append orchestration

### `sf-domain`
- Library crate.
- Owns authoritative state machine and scoring policy.
- Contains no HTTP, Firebase, JetStream, or UI logic.

### `sf-contracts`
- Library crate.
- Defines commands, authoritative events, telemetry events, and projection types.
- Exports schema artifacts into `/schemas`.

### `sf-field`
- Library crate.
- Owns field wire protocol parser, serial adapters, node registry, and heartbeat tracking.

### `sf-api`
- Library crate.
- Exposes authenticated HTTP endpoints and WebSocket subscriptions.
- Converts incoming API requests into domain commands.

### `sf-replay`
- Library + CLI crate.
- Owns journal read path, projection rebuild, and forensic replay commands.
- Recommended v1 implementation:
  - SQLite database in WAL mode
  - `journal_events` table with monotonically increasing `journal_offset`
  - optional `play_snapshots` table for cold-start speed

Dependency direction:

```text
sf-app
 ├─ sf-domain
 ├─ sf-contracts
 ├─ sf-field
 ├─ sf-api
 └─ sf-replay

sf-api
 ├─ sf-contracts
 └─ sf-domain

sf-field
 └─ sf-contracts

sf-replay
 ├─ sf-contracts
 └─ sf-domain
```

Rule:
- v1 does not create separate crates for show, mirror, projections, or observability.
- Promote them later only when the internal module boundary becomes painful.

## 5. TypeScript app layout

Use a pnpm workspace under `apps/`.

### Workspace packages
- `packages/event-contracts`
  - generated types from `sf-contracts`
- `packages/control-core-client`
  - HTTP/WS client used by `ops-ui`
- `packages/public-mirror-client`
  - Firebase client used by `public-ui`
- `packages/ui-shared`
  - shared design tokens, auth helpers, and common widgets

### `apps/ops-ui`

One authenticated app with route-level separation:
- `/ops`
- `/maintenance`

Suggested layout:

```text
src/
├─ app/
├─ routes/
│  ├─ ops/
│  └─ maintenance/
├─ features/
│  ├─ auth/
│  ├─ play-control/
│  ├─ faults/
│  ├─ device-health/
│  ├─ replay/
│  └─ simulator/
├─ entities/
├─ widgets/
└─ shared/
```

Responsibilities:
- play lifecycle commands
- authoritative score/snapshot display
- target enable/disable
- fault acknowledgement
- maintenance telemetry and replay inspection

### `apps/public-ui`

Responsibilities:
- render public-safe score and play state
- last confirmed hit
- leaderboard
- show animation state already mirrored from Control Core

Rules:
- reads only from Firebase mirror
- never authenticates to Control Core
- never computes official score from raw or current target matrix state

## 6. Initial API / WebSocket design

Design principle:
- commands go through authenticated HTTP
- realtime goes through authenticated WebSocket
- public traffic does not hit Control Core in normal operation

### 6.1 HTTP API

Health and version:
- `GET /api/v1/health`
- `GET /api/v1/version`
- `GET /api/v1/session`
- `POST /api/v1/auth/login`
- `POST /api/v1/auth/logout`

Play lifecycle:
- `POST /api/v1/plays`
- `GET /api/v1/plays/current`
- `GET /api/v1/plays/{play_id}`
- `POST /api/v1/plays/{play_id}/prepare`
- `POST /api/v1/plays/{play_id}/start`
- `POST /api/v1/plays/{play_id}/end`
- `POST /api/v1/plays/{play_id}/reset`

Operations:
- `POST /api/v1/targets/{target_id}/disable`
- `POST /api/v1/targets/{target_id}/enable`
- `POST /api/v1/faults/{fault_id}/acknowledge`
- `GET /api/v1/nodes`
- `GET /api/v1/faults`
- `GET /api/v1/config/active`

Replay / maintenance:
- `GET /api/v1/plays/{play_id}/events`
- `GET /api/v1/plays/{play_id}/replay`
- `GET /api/v1/telemetry/recent`

Dev/test only:
- `POST /api/v1/dev/sim/events`
- `POST /api/v1/dev/fault-injection`

### 6.2 WebSocket design

Endpoint:
- `GET /ws`

Subscription topics:
- `ops.snapshot`
- `ops.authoritative-events`
- `maintenance.telemetry`
- `maintenance.health`
- `maintenance.replay-status`

Server-to-client payloads:
- `snapshot.full`
- `journal.appended`
- `projection.changed`
- `fault.changed`
- `telemetry.appended`
- `node.health_changed`

Command policy:
- v1 keeps command submission on HTTP only
- WebSocket is for subscribe/unsubscribe and realtime delivery only

### 6.3 Auth model

v1 recommendation:
- keep operator auth local to Control Core
- store hashed operator secrets in `control/config/local/operators.toml`
- issue short-lived session cookie or bearer token
- use scopes:
  - `ops`
  - `maintenance`

Public UI:
- no direct Control Core auth
- Firebase rules allow writes only from the mirror exporter credentials

## 7. Scoring model

Authoritative definition:
- official score for a play is the cumulative sum of `target.hit_confirmed` events for that `play_id`
- it is not current active-target total
- it is not a frontend computation

### 7.1 Play-scoped state

Per active play:
- `play_id`
- `play_state`
- `started_at`, `ended_at`
- `confirmed_hits: Set<TargetId>`
- `score_total`
- `score_breakdown`
- `config_bundle_id`

### 7.2 Candidate-to-confirmed pipeline

```text
field message
→ protocol parse + CRC check
→ candidate normalization
→ validate play is active
→ validate target is enabled
→ validate target not already scored in this play
→ emit target.hit_confirmed or target.hit_rejected
→ append authoritative event to local journal
→ recompute score projection from authoritative state
→ notify ops/public/show paths
```

### 7.3 Default and future policies

Default:
- `once_per_play`

Possible later policies:
- `cooldown_repeat`
- `limited_repeat`
- `station_combo_bonus`
- `timed_multiplier`

Important constraint:
- `projection.official_score_changed` may exist as telemetry, but it is never the authoritative scoring fact
- authoritative replay recomputes score from confirmed-hit events only

## 8. Replay / logging model

Key design choice:
- the authoritative write path stops at local Windows storage first
- WSL2, Firebase, and OTel are async followers

### 8.1 v1 journal model

Recommended implementation:
- SQLite database on Windows local disk
- WAL mode enabled
- append-only application semantics

Minimum tables:

`journal_events`
- `journal_offset INTEGER PRIMARY KEY`
- `stream_id TEXT`
- `stream_revision INTEGER`
- `event_id TEXT`
- `event_type TEXT`
- `play_id TEXT NULL`
- `occurred_at TEXT`
- `recorded_at TEXT`
- `config_bundle_id TEXT`
- `payload_json TEXT`
- `payload_checksum TEXT`

`play_snapshots` optional
- `play_id TEXT PRIMARY KEY`
- `journal_offset INTEGER`
- `snapshot_json TEXT`

### 8.2 Write path

```text
command or field input
→ sf-domain decides authoritative fact
→ append to SQLite journal
→ update in-process projections
→ fan out asynchronously to
   ├─ WebSocket subscribers
   ├─ Firebase mirror
   ├─ JetStream
   ├─ PostgreSQL
   └─ OpenTelemetry
```

If journal append fails:
- no new authoritative transition is accepted
- raise a fault
- block new play start until storage health is restored

### 8.3 Replay capabilities

Replay must support:
- rebuild play state by `play_id`
- inspect cross-stream order by `journal_offset`
- explain why a hit was confirmed or rejected
- rebuild projections
- compare alternative scoring rules offline without changing authority

Example CLI:
- `replay play --play-id <id>`
- `replay events --play-id <id>`
- `replay rebuild-projections`
- `replay diff-rules --play-id <id> --bundle <id>`

## 9. Config model

v1 keeps the versioned bundle intentionally small.

### 9.1 Bundle structure

```text
config/bundles/<bundle-id>/
├─ bundle.toml
├─ field-topology.toml
├─ scoring.toml
└─ show.toml
```

`bundle.toml`
- `bundle_id`
- `bundle_version`
- `created_at`
- `checksum`
- `min_core_version`
- `notes`

### 9.2 Bundle sections

`field-topology.toml`
- stations
- targets
- node IDs
- target-to-station mapping

`scoring.toml`
- target point values
- repeat policy
- disabled-target handling

`show.toml`
- event-to-cue mapping
- cue timing offsets
- public animation mapping

### 9.3 Non-bundle local config

Keep these outside the rules bundle in v1:
- `control/config/local/operators.toml`
- `control/config/local/firebase.toml`
- `control/config/local/runtime.toml`

Reason:
- auth and deploy/runtime settings change on different cadences from game rules
- keeping them outside the bundle reduces accidental churn in replay-relevant config

### 9.4 Activation rules

- Control Core activates one bundle at startup
- activation emits `config.bundle_activated.v1`
- each play stores the active `config_bundle_id`
- mid-play bundle change is blocked by default

## 10. Step-by-step implementation plan

### Phase 0: bootstrap and safety documents
- create the 6-crate Rust workspace and 2-app frontend workspace
- add `docs/operations/safety-boundaries.md`
- add CI for Rust and TypeScript

### Phase 1: lock contracts and wire protocol
- implement `sf-contracts`
- define the field-node protocol with version, sequence, timestamp, type, payload, CRC
- export schema artifacts for TypeScript

### Phase 2: authoritative domain + local journal
- implement `sf-domain`
- implement `sf-replay` journal access with SQLite + WAL
- prove `journal_offset` and `stream_revision` behavior with tests

### Phase 3: field ingestion + dev simulator
- implement `sf-field`
- implement HIL/fault-injection path for dev/test only
- verify candidate input becomes confirmed/rejected authoritative events

### Phase 4: API and combined ops app
- implement `sf-api`
- build `apps/ops-ui` with `/ops` and `/maintenance`
- verify auth, commands, snapshots, and maintenance telemetry

### Phase 5: public mirror and public UI
- implement internal `sf-app` modules for projection, mirror export, and show dispatch
- build `apps/public-ui`
- verify public score is mirrored from Control Core and never client-computed

### Phase 6: replay-first verification
- add replay commands and forensic inspection workflows
- add regression fixtures that rebuild official score from journal only
- verify a full play can be explained end-to-end

### Phase 7: downstream infrastructure and health-lite
- attach JetStream, PostgreSQL, and OTel as followers
- add heartbeat-based target/node states:
  - `healthy`
  - `stale`
  - `degraded`
  - `disabled`
- verify gameplay survives WSL2 outage and catches up later

### Deferred from v1
- dual-path scoring
- hot standby controller
- separate maintenance app
- custom journal engine beyond SQLite + WAL
