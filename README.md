# Station Fighters

Station Fighters is an event-driven trolley shooting control system built around a Windows-native Rust Control Core.

## What is implemented

- Authoritative Rust control core in `control/`
- Local-first SQLite journal with replay tooling
- HTTP + WebSocket ops API
- Read-only public mirror artifact at `var/public-scoreboard.json`
- React ops UI and public UI in `apps/`
- Versioned rule bundle and local operator/runtime config
- Safety-boundary and architecture documentation in `docs/`

## Quick start

### 1. Rust backend

```powershell
cd C:\project\StationFighter\control
cargo run -p sf-app
```

The control core starts on `http://127.0.0.1:8080`.

Default local operator credentials for v1 bootstrap:

- username: `admin`
- password: local test password
- login after entering a non-empty `担当者名`

Dedicated local role accounts are also available in `control/config/local/operators.toml`:

- `ops` for `/ops` and `/staff` with the same local test password
- `maintenance` for `/maintenance` with the same local test password

The ops/maintenance login flow now requires a real operator display-name. To change the active operator, log out and log back in.

Rotate this in `control/config/local/operators.toml` before any real deployment.

### 2. Replay CLI

```powershell
cd C:\project\StationFighter\control
cargo run -p sf-replay --bin replay -- --db var/station_fighters.db play <play_id>
```

### 3. Frontend workspace

```powershell
cd C:\project\StationFighter\apps
npm install
npm run build
```

Dev servers:

```powershell
cd C:\project\StationFighter\apps
npm run dev:ops
npm run dev:public
```

The dev servers bind to `127.0.0.1` on fixed ports:

- Ops: `http://127.0.0.1:5173/ops`
- Maintenance: `http://127.0.0.1:5173/maintenance`
- Public: `http://127.0.0.1:5174`

`strictPort` is enabled in both Vite apps. If one of these ports is already occupied, Vite exits instead of silently moving to another port.

### 3.1 Browser-interactive Codex sessions

Repo-root browser tooling is available for Codex sessions.

```powershell
cd C:\project\StationFighter
npm install
npm run qa:browser:check
```

To use browser interaction in a future Codex session:

- start Codex from `C:\project\StationFighter`
- make sure the session exposes `js_repl`
- note that an already-running session cannot gain `js_repl` retroactively

### 4. End-to-end smoke

```powershell
powershell -ExecutionPolicy Bypass -File C:\project\StationFighter\tests\e2e\control-core-smoke.ps1
```

This launches the real control-core process with isolated temp paths via `SF_RUNTIME_*` / `SF_FIREBASE_*` environment overrides, then verifies replay and public mirror outputs.
It also verifies the v1 node-health sequence `healthy -> stale -> degraded -> disabled` using the real background monitor.

### 5. Config overrides

The backend supports optional environment-variable overrides for isolated runs and automation:

- `SF_CONFIG_ROOT`
- `SF_RUNTIME_HOST`
- `SF_RUNTIME_PORT`
- `SF_RUNTIME_DATA_DIR`
- `SF_RUNTIME_DATABASE_PATH`
- `SF_RUNTIME_BUNDLE_ID`
- `SF_RUNTIME_NODE_ID`
- `SF_RUNTIME_NODE_HEALTH_TICK_MS`
- `SF_RUNTIME_NODE_STALE_AFTER_MS`
- `SF_RUNTIME_NODE_DEGRADED_AFTER_MS`
- `SF_RUNTIME_NODE_DISABLED_AFTER_MS`
- `SF_FIREBASE_ENABLED`
- `SF_FIREBASE_DATABASE_URL`
- `SF_FIREBASE_AUTH_TOKEN`
- `SF_FIREBASE_MIRROR_PATH`
- `SF_FIREBASE_LOCAL_MIRROR_PATH`

## Runtime notes

- The official score is derived only from `target.hit_confirmed` events.
- Browser UIs are not authoritative.
- Firebase is disabled by default in local config. The mirror exporter still writes `var/public-scoreboard.json`.
- WSL2 services under `infra/wsl/` are downstream only.
- Node health is maintained inside the control core from local receive timestamps and exposed as `healthy`, `stale`, `degraded`, or `disabled`.

## Key paths

- `control/config/bundles/festival_v1/`
- `control/config/local/`
- `docs/architecture/station-fighters-system-design.md`
- `docs/operations/safety-boundaries.md`
- `apps/apps/ops-ui/`
- `apps/apps/public-ui/`
