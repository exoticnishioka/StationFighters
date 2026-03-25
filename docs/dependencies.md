# Dependencies

## Rust Workspace

| Name | Version | Purpose | Why needed | Alternatives considered |
| --- | --- | --- | --- | --- |
| `axum` | `0.8.1` | Local HTTP/WebSocket API server | Simple Rust-native API surface for ops commands and read-only projections | `actix-web` was heavier than needed for this control-core-first v1 |
| `tokio` | `1.44.2` | Async runtime | Required for the local API server, journal IO, and websocket fan-out | Sync-only execution would complicate WS and replay IO |
| `sqlx` | `0.8.2` | Local SQLite journal access | Durable local-first append/read path without writing a custom journal engine | `rusqlite` was possible, but `sqlx` gave async pool support with less glue code |
| `serde` / `serde_json` / `toml` | `1.0.217` / `1.0.138` / `0.8.8` | Event/config serialization | Core event contracts, config bundles, and API payloads are all config-driven and versioned | Hand-rolled parsers were rejected because replay/config integrity matters |
| `chrono` | `0.4.39` | UTC timestamp handling | Event envelopes and replay reports need stable timestamps | `time` was possible, but `chrono` kept serde use simpler for v1 |
| `uuid` | `1.11.0` | Play/session identifiers | Needed for `play_id` suffixes and session tokens | Custom random ID generation was unnecessary |
| `tower-http` | `0.6.2` | CORS and HTTP tracing layers | Minimal operational middleware for local browser clients | Custom middleware would add noise in v1 |
| `tracing` / `tracing-subscriber` | `0.1.41` / `0.3.20` | Structured logging | Keeps control-core logging consistent and auditable | `log` + backend split was less coherent for future observability |
| `reqwest` | `0.12.12` | Optional Firebase mirror push and HTTP E2E test | Needed for local mirror export and end-to-end verification | Firebase SDK would move too much logic into a non-authoritative path |
| `clap` | `4.5.29` | Replay CLI | Minimal CLI for replay inspection | Manual argv parsing was not worth it |
| `crc32fast` | `1.4.2` | Field-frame CRC validation | Wire protocol needs explicit checksum verification | Implementing CRC by hand was unnecessary risk |
| `sha2` | `0.10.8` | Operator password hashing | Local v1 auth keeps plaintext passwords out of config storage | More advanced auth stacks were deferred from v1 |
| `anyhow` / `thiserror` | `1.0.95` / `2.0.11` | Error handling | Keeps domain/infrastructure errors explicit while allowing ergonomic app wiring | Plain boxed errors were too loose for replay/control paths |

## TypeScript Workspace

| Name | Version | Purpose | Why needed | Alternatives considered |
| --- | --- | --- | --- | --- |
| `react` / `react-dom` | `18.3.1` | Ops/Public UI rendering | Sufficient for fast local operator/public dashboards | Larger UI frameworks were unnecessary for v1 |
| `vite` | `7.3.1` | Frontend dev/build tooling | Fast local builds for two browser apps and shared packages | CRA/Next.js were heavier than needed for kiosk-style apps |
| `typescript` | `5.6.3` | Shared type-safe contracts | Keeps UI contracts aligned with authoritative backend shapes | Plain JS would increase drift between control core and clients |
| `@vitejs/plugin-react` | `5.0.4` | React build integration | Standard Vite React pipeline | Manual Babel wiring adds maintenance with no benefit |
| `playwright` | `1.58.2` | Browser-driven QA for future Codex sessions | Allows browser interaction and visual/functional verification from the frontend workspace | Manual browser testing alone would be slower and less reproducible |

## Repo Tooling

| Name | Version | Purpose | Why needed | Alternatives considered |
| --- | --- | --- | --- | --- |
| `playwright` | `1.58.2` | Browser-driven QA from the repository root | Lets root-started Codex sessions resolve Playwright without changing into `apps/` first | Relying on the nested `apps/` install would make root-started sessions fail module resolution |

## Infra / Platform Dependencies

| Name | Version | Purpose | Why needed | Alternatives considered |
| --- | --- | --- | --- | --- |
| Firebase Realtime Database + Hosting | External service | Public mirror only | Real-time public display sync without becoming authoritative | Direct browser-to-core access was rejected for public clients |
| NATS JetStream | External service | Future event distribution/replay backbone | Fits future replay/ops distribution while staying outside authority | Kafka was too heavy for this v1 footprint |
| PostgreSQL | External service | Future analytics / projection sink | Good downstream store for non-authoritative reporting | Using the journal DB for all analytics would over-couple the authority path |
| OpenTelemetry Collector | External service | Future logs/metrics/traces export | Keeps observability external to control logic | Ad hoc exporters would fragment operations later |
