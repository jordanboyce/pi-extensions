# Changelog

Pi reads this file after `pi update` and shows the entries newer than the version it last saw.

## [0.8.0] - 2026-12-27

### Added

- **gateways**:
  - Named model `preset`s (`litellm-claude`, `litellm-claude-5`, `vllm-qwen3`, `vllm-deepseek`,
    `vllm-openai`) for LiteLLM proxies and self-hosted vLLM/SGLang models, overridable per field.
  - `/gateways test [<gateway>[/<model>]]` sends a tiny non-destructive probe request to verify
    auth, `max_completion_tokens` vs `max_tokens`, tool-calling acceptance, usage reporting, and
    latency, with actionable `compat` hints.
  - Proactive LiteLLM budget warnings (`warnBudgetPercent`, default `80%`) with budget spend
    persisted in the offline catalog cache and percentage shown in `/gateways`.
  - Mixed-operation model entries (`"type": "classifier"` and `"type": "image"` with explicit
    `api`) in `gateways.json` alongside chat models (pi `1.11+`).
  - Automatic background refresh when `env-switch` activates or switches a profile affecting a
    gateway's env vars or proxy settings.
- **web-tools**: per-host authenticated request headers (`fetch.headers`, keyed by host glob,
  resolving `$VAR`/`${VAR}`/`!command`) applied strictly per redirect hop so tokens never cross
  hosts on redirects.
- **diagnostics**: default checkers for `ruff` (Python), `cargo check` (Rust), and `shellcheck`
  (`.sh`/`.bash`), plus automatic checks on files touched by `/patch` (`patch:applied`).
- **git-context**: listens to `patch:applied` to refresh footer status and injected git context
  immediately after `/patch` lands changes.
- **schemas & CI**: JSON Schemas in `schemas/` (`gateways`, `env-profiles`, `web-tools`,
  `diagnostics`), `$schema` key support across config validators, and cross-platform (Linux +
  Windows) GitHub Actions CI.

### Changed

- **env-switch**: redaction (`redactText`) and leak guard (`findSecretLeak`) now also detect
  URL-encoded and base64 / base64url encodings of active secrets; profile activation and `/env off`
  emit `env-switch:activated` so peer extensions stay in sync.

## [0.7.0] - 2026-12-27

Upgrades the package to pi `1.12.0` (`>=1.12.0 <2`) and expands `gateways` for LiteLLM proxies and
self-hosted model deployments (vLLM, SGLang, Ollama) using pi `1.9`–`1.12` provider features.

### Added

- **gateways**: full support for pi `1.9`–`1.12` model and provider configuration in `gateways.json`:
  - `defaultModel` on a gateway wires into pi `1.11`'s `getDefaultModelId()`, so fresh sessions pick
    your preferred gateway model instead of whichever ID sorts first.
  - `label` and `rank` (pi `1.9`) on `defaults` and `models` entries to badge models in `/model` /
    `/scoped-models` and rank primary coding models ahead of fallback models.
  - `thinkingLevelMap`, `samplingParams`, and `samplingParamsByThinkingLevel` (fixed in pi `1.9`'s
    `ProviderModelConfig`) for reasoning models on LiteLLM and self-hosted vLLM/SGLang servers.
  - `promptCache` (`short`/`long` lifetimes in seconds) for pi cache warming through LiteLLM,
    `inputLimits` (cache-safe image resize and request limits), `authHeader`, and per-model `api`
    (including `"google-generative-ai"`), `baseUrl` (`${VAR}` interpolated), and `headers`.
  - LiteLLM `/model_group/info` discovery now reads prompt-cache read/write token costs and
    `max_tokens` fallbacks; `/v1/models` reads `max_output_tokens` when present.
  - `/gateways` status reports the configured `defaultModel` (and flags it if missing from the
    listed catalog).
- **docs**: source-backed [pi 1.12 upgrade review](docs/pi-1.12-upgrade.md).

### Changed

- **pi 1.12.0**: pinned `@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`, and
  `@earendil-works/pi-tui` to `1.12.0` (`>=1.12.0 <2` peers), resolving upstream `semver` and
  `minimatch` advisories (`0` npm audit vulnerabilities).
- **gateways**: updated reserved built-in provider IDs through pi `1.12` (including `radius`,
  `google-ai-ultra`, `deepseek`, `nvidia`, `opencode`, etc.) and aborted stale-cache background
  refreshes cleanly on `session_shutdown`.
- **env-switch** & **notes-sync**: updated `PROVIDER_ENV` with newer built-in provider env vars for
  `auth.json` shadowing hints and added `blockedKind: "question"` on interactive dialogs.

### Fixed

- **screenshots** & **patch**: align with pi `1.11` (`#12758`) so literal `@`-prefixed paths (such
  as `@assets/diagram.png` or `@patches/fix.patch`) match directly before falling back to legacy
  leading-`@` stripping.

## [0.6.0] - 2026-12-10

### Added

- **patch** (new extension): `/patch` lets you select a `.patch` or `.diff` file from anywhere on
  your system (recent patches from configurable search folders such as a Claude Desktop scratch
  area, an interactive directory browser, or a typed/dragged path), inspect touched files and
  safety warnings, dry-run `git apply`, and apply it to the current repo root with `git apply`,
  `--index`, `git am --3way`, `--ignore-whitespace`, `--3way`, `--reject`, or agent-assisted
  conflict resolution.

### Fixed

- **env-switch**: transient `!command` / `file:` failures during a 401/403 re-resolve no longer
  wipe the active profile's previous working values or drop them from secret tracking; `/env use`
  and `/env reload` no longer print a stale profile summary after an activation error.
- **diagnostics**: Esc cancellation now aborts running checkers by forwarding the captured
  `ctx.signal` to `pi.exec`, and per-session missing-binary/notice caches reset on `session_start`.
- **gateways**: serialized in-process catalog cache writes with unique temp filenames to eliminate
  concurrent refresh races; `/gateways refresh` now honours Esc cancellation.
- **web-tools**: unsupported binary content types are rejected before downloading up to `maxBytes`,
  redirect bodies are cancelled to avoid socket leaks, `TOKEN.lastIndex` resets cleanly before HTML
  parsing, and `web_search` handles body-read timeouts and cancellations cleanly.
- **notes-sync**: `/notes open` wraps file creation in `withFileMutationQueue`, and Joplin loopback
  requests have a 10 s timeout.

### Changed

- **git-context**: independent read-only git snapshot commands now run in parallel, `refresh`
  forwards `ctx.signal`, and disabling on reload clears stale footer status.

## [0.5.0] - 2026-12-08

### Changed

- **pi 1.8.0**: the three pi development dependencies are pinned exactly; pi peers require
  `>=1.8.0 <2`. Existing gateways, SearXNG, proxy handling, annotations, queued writes, and
  remembered/rotating environment profiles are preserved.
- **web-tools**: structured results now include search `count`, fetch `shown`, and
  `bodyTruncated`, distinguishing the download cap from the display-text cap.

### Fixed

- **obsidian** daily logs collect pi sessions across projects in default storage instead of
  reading only the current project's session folder. Explicit custom stores remain isolated;
  narrower SDK wrappers retain current-store-only behavior.

### Added

- Integration coverage for actual structured web output (including SearXNG), daily-log
  session-store selection, and env-switch nested-call policy hooks.
- Isolated real-pi startup/new/reload smoke tests for all eight extensions, loaded both as
  direct entrypoints and through actual local-package installation, without model requests.
- A source-linked [pi 1.8 upgrade review](docs/pi-1.8-upgrade.md).

## [0.4.0] - 2026-11-30

### Added

- **web-tools**: `web_search` can use a self-hosted [SearXNG](https://github.com/searxng/searxng)
  instance (`"provider": "searxng"` with `search.endpoint`), for networks where Brave and Tavily
  are not reachable or not allowed. No key is needed (a bearer token is sent when
  `SEARXNG_API_KEY` is set, for an instance behind an authenticating proxy), and `search.params`
  passes `engines`, `categories`, `language` and the like to the instance. The tool explains the
  two failures such an instance usually has: HTTP 403 because `json` is not enabled under
  `search.formats`, and an empty page because the instance's engines did not answer.

## [0.3.0] - 2026-11-30

Moves the package onto pi 1.7 and makes it work where the only models are behind a gateway and
the web is behind a proxy: a LiteLLM proxy with keys that rotate, self-hosted models with a
static key, a private CA, and a laptop that also leaves that network.

### Added

- **gateways** (new extension): registers LiteLLM proxies and OpenAI-compatible servers (vLLM,
  Ollama, …) from `gateways.json` as pi providers whose model lists come from the gateway:
  `/models`, plus LiteLLM's `/model_group/info` (context window, output limit, vision, reasoning,
  prices) and `/key/info` (key expiry, budget). The catalog is cached, so startup does not wait
  for an unreachable gateway. Key specs go to pi unchanged, so a `!command` key is run per request
  and a rotated key needs no restart; an expiring LiteLLM key is announced ahead of time; a 401
  says how that gateway's key is replaced. `/gateways [status|refresh]` shows route (direct or
  which proxy), key source, model count and, for a failure, whether it is the key, the proxy, DNS
  or an untrusted certificate.
- **env-switch** remembers a forced profile in the session. A profile chosen with
  `--env-profile`, `PI_ENV_PROFILE` or `/env use` is restored when the session is resumed,
  reloaded or reopened by a terminal (pi 1.7 program resume starts pi without the original flags
  and environment), instead of silently falling back to rule matching. `/env reload` goes back to
  automatic selection.
- **env-switch** re-reads rotating values: after an HTTP 401/403 from a provider, a profile's
  `!command` and `file:` values are read again and a changed key is put in place.
- **web-tools**: `fetch.privateHosts`, host globs that may resolve to private addresses without
  turning `allowPrivate` on for everything.
- Tools declare what they are. `web_fetch`, `web_search`, `save_note` and `save_daily_log` have
  `annotations` (read-only/open-world, or the kind of write) and an `outputSchema` with
  `structuredContent`, so codemode scripts receive data instead of formatted text. `save_note` and
  `save_daily_log` write through pi's file mutation queue.

### Changed

- **pi 1.7.0**: dev dependencies pinned to `^1.7.0`. Every extension gets the agent directory
  from pi's `getAgentDir()`, so `pi --agent-dir <dir>` (1.7) moves these extensions' config files
  with pi's own, and a `~` in `PI_CODING_AGENT_DIR` expands the same way.
- **env-switch** applies the profile while the extension loads, not at `session_start`. Pi picks
  its model in between; a provider whose key comes from the profile used to be dropped at that
  point, and a resumed session came back on another provider.
- **env-switch leak guard** covers every tool that is not contained, not only `write`, `edit`,
  `bash` and `powershell`: extension tools, MCP tools, a `web_search` query, a codemode script.
  Exempt are `read`/`grep`/`find`/`ls` and tools annotated read-only and closed-world. An `edit`
  is still searched in its new text only, so a secret can be removed from a file.
- **diagnostics** reports a checker ended by a signal (a crash, the kernel's OOM killer) as
  unfinished and names the signal. Pi 1.6 reports such an exit as 128 + the signal number; before
  that it was 0 and read as "no errors".
- **obsidian**: a `/daily-log` cancelled with Esc sends nothing to the model (git calls killed by
  the abort used to leave a half-empty digest that was sent anyway); a repository whose `git log`
  hits the output cap keeps the commits that arrived whole and is named in the evidence, as is one
  that timed out. The "Nothing found" dialog reports itself as a question (`blockedKind`, 1.6.1).

### Fixed

- **web-tools**: `web_fetch` refused every URL on a network that resolves public names only at
  its proxy ("could not resolve …"). A URL that leaves through `HTTPS_PROXY` no longer needs a
  local DNS answer; literal private addresses, local names and hosts in `NO_PROXY` are still
  checked.
- **diagnostics**: `/diagnostics` without an argument printed the usage line instead of the status.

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
