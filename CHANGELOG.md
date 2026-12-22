# Changelog

## v1.1.0 - 2026-12-22

### Fixed
- **Add Money receive feedback:** immediate Add Money buys now play the receive sound and show a Bought notification (when enabled by notification toggles).
- **Scheduled buy feedback:** scheduled/auto-executed Add Money buys now play the receive sound and show a Bought notification, including when Simulation Studio is closed. The Studio buy message updates when the scheduled buy executes.
- **Notification settings copy:** clarified that incoming receives and Add Money/Buy completions can trigger sound/toast; sent transactions stay silent.

### Changed
- **Simulation Studio admin-panel polish:** redesigned the Studio panel with a cleaner admin-dashboard layout (top admin/KPI header, structured tab bar, dashboard card grid, refined controls and status surfaces) while keeping Exodus Test branding and existing functionality/IDs.

### Notes
- Simulation only. No real wallet, no real funds, no blockchain transactions.
- Not affiliated with Exodus.
- The installer is unsigned (SmartScreen may warn). Verify SHA-256 from the release/manifest before running.

## v1.0.0 - 2026-12-21

- Initial public release: isolated Exodus Test simulation app, standalone installer, zero-start fresh profiles, and safety/review documentation.
