# StationFighter Repo Guide

## Install / Build / Test

- Rust backend build:
  - `cd C:\project\StationFighter\control`
  - `cargo build --workspace`
- Rust backend lint:
  - `cargo fmt --all --check`
  - `cargo clippy --workspace --all-targets -- -D warnings`
- Rust backend tests:
  - `cargo test --workspace`
- Frontend build:
  - `cd C:\project\StationFighter\apps`
  - `npm install`
  - `npm run build`
- Repo-root browser tooling check:
  - `cd C:\project\StationFighter`
  - `npm install`
  - `npm run qa:browser:check`
- End-to-end smoke:
  - `powershell -ExecutionPolicy Bypass -File C:\project\StationFighter\tests\e2e\control-core-smoke.ps1`

## Dev Commands

- Start control core:
  - `cd C:\project\StationFighter\control`
  - `cargo run -p sf-app`
- Start ops UI dev server:
  - `cd C:\project\StationFighter\apps`
  - `npm run dev:ops`
  - Opens on `http://127.0.0.1:5173/ops` and `http://127.0.0.1:5173/maintenance`
- Start public UI dev server:
  - `cd C:\project\StationFighter\apps`
  - `npm run dev:public`
  - Opens on `http://127.0.0.1:5174`
- Browser-interactive Codex prep:
  - `cd C:\project\StationFighter`
  - `npx playwright install chromium`
  - Future browser-interactive Codex sessions should be launched from `C:\project\StationFighter`
  - Current sessions cannot gain `js_repl` retroactively
- Replay a play from the local DB:
  - `powershell -ExecutionPolicy Bypass -File C:\project\StationFighter\tools\replay\replay-play.ps1 -PlayId <play_id>`

## Package Managers / Versions

- Rust: stable toolchain via `cargo`
- Node workspace: `npm`
- Windows + PowerShell are the default execution environment

## Architecture Rules

- `control/` is authoritative for state and score.
- Browser apps and Firebase are never authoritative.
- Official score is derived from confirmed hit events only.
- Replay/logging is first-class; do not add client-side score logic.
- HIL/fault injection stays dev/test only.

## Avoid

- Editing `information/` unless explicitly requested.
- Writing official score logic in browser code.
- Touching `apps/node_modules/` or `control/target/`.
- Destructive cleanup of `control/var/` unless explicitly requested.

## Done Condition

- Code and docs updated coherently.
- `cargo fmt --all --check`, `cargo clippy --workspace --all-targets -- -D warnings`, `cargo test --workspace`, and the repo smoke test pass.
- Any new operational steps are documented in `README.md` or repo scripts.
