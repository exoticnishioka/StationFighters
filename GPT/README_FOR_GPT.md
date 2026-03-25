# StationFighter GPT Handoff

## What this bundle is
- Curated files for reviewing the current UI split:
  - `/ops`: dense operations console
  - `/maintenance`: maintenance / replay console
  - `/staff`: simplified staff wizard
  - `/public`: public scoreboard
- The backend is authoritative. Browser UI is not the score authority.

## Recommended reading order
1. `README.md`
2. `plans/2026-03-22__ops-hmi-redesign.md`
3. `apps/apps/ops-ui/src/App.tsx`
4. `apps/apps/ops-ui/src/index.css`
5. `apps/apps/ops-ui/src/StaffConsole.tsx`
6. `apps/apps/public-ui/src/App.tsx`
7. `apps/apps/public-ui/src/index.css`
8. `apps/packages/control-core-client/src/index.ts`
9. `screenshots/`

## What changed recently
- Ops / maintenance console was redesigned into a dark practical HMI style.
- A separate `/staff` UI was added for simple operator flow.
- Public UI was simplified to be more audience-facing.
- `/ops` central board was recently reorganized so the 4x4 target grid uses full width and selected-target detail sits above the grid.

## Good review questions
- Are `ops` and `maintenance` separated enough by responsibility?
- Is the `staff` UI simple enough for non-technical operators?
- Is the public scoreboard hiding too little or too much internal detail?
- Is the operations console readable enough at Chromebook width?

## Notes
- Screenshots are current local captures from the dev server.
- `control-core-client` is included only to show what UI actions exist.
