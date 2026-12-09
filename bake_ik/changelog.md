# Change log
## 1.1.0
- Added `generateController` option (`false` skips generating the `.rp_ac.json` controller file and `ac.ik.*` entries in `entityFile` so custom animation controllers can trigger `ik_read_*` / `ik_solve_*`).
- Automatically create a minimal `.entity.json` containing only the generated IK entries when `entityFile` does not exist yet (no `format_version`), so it can be kept separate and merged into a main `.entity.json`. Using other tools like ModularMC.

## 1.0.0
Initial release.
