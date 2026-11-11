# Changelog

Pi reads this file after `pi update` and shows the entries newer than the version it last saw.

## [0.2.0] - 2026-11-11

Moves the package onto pi 1.5 and the agentic-coding practices it supports: verify every change,
keep credentials out of the repository, and stop blaming a slow checker for a flood of output.

### Changed

- **pi 1.5.2**: dev dependencies pinned to `^1.5.2`; every extension type-checks against the
  published 1.5 types.
- **diagnostics** tells a timeout apart from an output-cap kill and from a cancelled run. Pi 1.5
  reports all three as `killed`, so the old code called a checker that printed too much "slow".
  New `maxBufferBytes` config key (default 4 MiB) caps a run, and an overflow keeps the findings
  it produced plus one line saying the list stops early.
- **git-context** refreshes the footer after a run settles in `live` mode, so the branch and
  changed-file counts stop describing the state before the agent's edits.
- **obsidian** passes `ctx.signal` to its git collection, so Esc cancels a daily log that is
  walking many repositories.

### Added

- **env-switch leak guard**: a `write`, `edit`, `bash` or `powershell` call whose content carries
  the literal value of an active secret is blocked before it runs. Redaction stops the model
  reading a secret; this stops it writing one into your repo. On by default; `"leakGuard": false`
  turns it off, `/env` reports it.
- Output caps (`maxBuffer`) on every subprocess these extensions run, and `truncated` handling
  where the output is parsed.
- `CHANGELOG.md`, so `pi update` can report what changed in this package.

### Fixed

- **env-switch**: `"redact": false` no longer silently disables the leak guard. Redaction and the
  guard are separate switches.
- **env-switch**: a `!command` profile value that prints more than 64 KiB is reported as such
  instead of being used as a credential.

## [0.1.0] - 2026-10-16

First release: `env-switch`, `notes-sync`, `git-context`, `web-tools`, `diagnostics`,
`screenshots`, `obsidian`.
