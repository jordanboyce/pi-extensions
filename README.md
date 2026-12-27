# pi-extensions

Extensions for the [pi](https://pi.dev) coding agent (`@earendil-works/pi-coding-agent`),
written against the Pi 1.12 extension API and tested on 1.12.0. They run on Windows, macOS and
Linux, on an open network or behind a corporate proxy with a model gateway.

| Extension | What it does |
|---|---|
| [`env-switch`](extensions/env-switch/README.md) | Picks an env profile per repo (git remote, remote name, path) and swaps API keys/tokens in, so production keys and billing tiers never cross projects. Redacts secrets from tool output, blocks tool calls that would write or send an active secret, keeps a forced profile when the session is resumed, and re-reads rotating keys after a 401. |
| [`notes-sync`](extensions/notes-sync/README.md) | `/note`, `/decision`, `/arch`, `/todo` append to a folder Obsidian watches (optionally Joplin), tagged with project and branch. |
| [`git-context`](extensions/git-context/README.md) | Injects branch, recent commits, branch-only commits and uncommitted changes into the system prompt at startup. |
| [`web-tools`](extensions/web-tools/README.md) | `web_fetch` (URL to readable Markdown, with redirect/private-address guards and per-host authenticated headers for internal docs) and `web_search` (Brave Search, Tavily or a self-hosted SearXNG instance) tools for the model. Both work through an HTTP proxy and return structured data to codemode scripts. |
| [`diagnostics`](extensions/diagnostics/README.md) | Runs `tsc`, `pyright`/`ruff`/`pyflakes`, `go vet`, `cargo check` or `shellcheck` after every edit, write or `/patch` and surfaces errors for the touched files immediately. |
| [`screenshots`](extensions/screenshots/README.md) | Attaches image paths in a prompt (Alt+V pastes, drag-and-drop, typed paths) as real images when you send. `/screenshot` adds your newest Win+Shift+S / Cmd+Shift+4 capture, and `/paste-image` adds the clipboard image. |
| [`obsidian`](extensions/obsidian/README.md) | `/daily-log` (today, yesterday or a date) turns the day's git commits (every repo under your roots) and pi/Claude Code sessions into a blog-style daily log the model writes into your vault; `/obsidian status` / `/obsidian open`. Also registers Docker Desktop's `obsidian` MCP server with pi. |
| [`gateways`](extensions/gateways/README.md) | Registers LiteLLM proxies and self-hosted OpenAI-compatible servers (vLLM, SGLang, Ollama, …) as pi providers with live model discovery, named presets, `defaultModel`, `rank`/`label`, `thinkingLevelMap`, `samplingParamsByThinkingLevel`, `promptCache`, `inputLimits`, mixed classifier/image models, monthly key-expiry & budget alerts, `/gateways test` live probes, and automatic refresh on `env-switch` profile changes. |
| [`patch`](extensions/patch/README.md) | `/patch` lets you pick a `.patch` / `.diff` file from your system (recent patches from configurable search folders, an interactive directory browser, or a typed/dragged path), previews files and safety warnings, dry-runs `git apply`, and applies it to the current repo (with `--index`, `git am`, `--ignore-whitespace`, `--3way`, `--reject`, or handing conflicts to pi). |

## Install

Straight from GitHub (pi clones it into its package store and keeps it updated with `pi update`):

```sh
pi install https://github.com/jordanboyce/pi-extensions
pi list
```

Or clone it yourself and install the checkout as a **local package**. Pi loads it in place, so a
`git pull` in the clone updates pi:

```sh
git clone https://github.com/jordanboyce/pi-extensions.git
pi install ./pi-extensions
```

Then `/reload` in a running session. To load only one extension, or to try one without installing:

```sh
pi -e ./pi-extensions/extensions/git-context
```

Each extension folder is self-contained (no cross-imports), so you can also copy one folder into
pi's user extension directory, `~/.pi/agent/extensions/<name>/`, and pi will discover its `index.ts`.

## Configure

Pi keeps user-level files under `~/.pi/agent/` (`%USERPROFILE%\.pi\agent\` on Windows; not
directly under `.pi\`). Config files, all optional except `env-switch`'s profiles, live there next
to pi's own settings:

```
~/.pi/agent/
├── env-profiles.json     # env-switch: profiles + rules  (holds secrets/commands; keep private)
├── notes-sync.json       # notes-sync: vault path, layout, Joplin
├── git-context.json      # git-context: tuning
├── web-tools.json        # web-tools: fetch limits, host lists, search provider
├── diagnostics.json      # diagnostics: checker commands per extension
├── screenshots.json      # screenshots: attach limits, screenshot folders
├── obsidian.json         # obsidian: vault, daily-log path, git roots, sessions, MCP
├── gateways.json         # gateways: LiteLLM / self-hosted model endpoints and how their keys are read
├── patch.json            # patch: search folders (e.g. Claude scratch dir), scan depth, size limits
└── extensions/           # drop-in single-folder installs
```

Starter files are in each extension folder as `*.example.json`. The real names are in
`.gitignore` so they can't be committed by accident. The directory is whatever pi uses: the
extensions ask pi for it, so `pi --agent-dir <dir>` (pi 1.7) and `PI_CODING_AGENT_DIR` move these
files together with pi's own.

### Behind a corporate network

Where the only models are behind a gateway and the web is behind a proxy:

1. Describe the gateways in `gateways.json` ([`gateways`](extensions/gateways/README.md)). Give a
   rotating key as a `!command` (pi runs it per request), a static one as `$VAR` or with `/login`.
2. Set `HTTPS_PROXY` and put internal hosts, the gateway included, in `NO_PROXY`. If the proxy or
   the gateway uses a private CA, start pi with `NODE_EXTRA_CA_CERTS=/path/to/ca.pem`.
3. Set `PI_OFFLINE=1` so pi does not wait on pi.dev for version and catalog checks.
4. `web_fetch` works through the proxy as is; name internal sites in `fetch.privateHosts`
   ([`web-tools`](extensions/web-tools/README.md#behind-a-proxy)). If the hosted search APIs are
   not allowed, point `web_search` at a SearXNG instance inside the network
   (`"provider": "searxng"`).
5. `/gateways` shows each gateway's route, key source, key expiry and the reason for a failure.

The same configuration keeps working away from that network: gateways keep their cached model
lists and report why a refresh failed, and everything else is unaffected.

## Develop

Requires Node 22.18 or newer (the tests run TypeScript directly through Node's type stripping).

```sh
npm install
npm run check                     # tsc --noEmit + regression/integration tests
node --test test/runtime-smoke.test.ts  # isolated real-pi startup/new/reload checks
pi -e ./extensions/env-switch     # run one extension from source; /reload after edits
```

Pi loads TypeScript directly (via `jiti`), so there is no build step. Tests cover the pure logic
of each extension (matching, redaction, formatting, snapshot parsing against a real temp git
repo, a mock Joplin server, a local HTTP server for web fetch/search). Keep each extension's pure
module (`profiles.ts`, `format.ts`, `snapshot.ts`, `web.ts`, `checkers.ts`, `attach.ts`, `digest.ts`, `catalog.ts`, `patch.ts`) free of pi imports so
they stay testable under plain `node --test`.

Pi extensions run with your full user permissions. Read anything you add here before loading it.

## Compatibility

Requires pi `>=1.12.0 <2`, with the three pi development dependencies pinned to exactly `1.12.0`.
`npm run check` type-checks every extension and runs regression and real-runtime integration tests.
See the [pi 1.12 upgrade review](docs/pi-1.12-upgrade.md) (and earlier [pi 1.8 upgrade review](docs/pi-1.8-upgrade.md)) for the source-backed rationale.
Individual capabilities depend on these pi versions:

| Needs | For |
|---|---|
| 1.5.0 | Subprocess output caps (`maxBuffer`, `truncated`). Older releases ignore the options and report an output-cap kill as a timeout. |
| 1.6.0 | Exit codes of signal-ended commands (128 + signal). Older releases report 0, so `diagnostics` cannot tell a checker the kernel killed from a clean run. |
| 1.6.1 | `after_provider_response` for error responses: the 401 handling in `env-switch` and `gateways`. Also `blockedKind` on dialogs. |
| 1.7.0 | `--agent-dir`, and terminals that reopen a session (program resume), which is what `env-switch`'s remembered profile is for. |
| 1.8.0 | `SessionManager.getCustomSessionDir()` for cross-project daily logs while keeping custom `--session-dir` stores isolated. |
| 1.9.0 | Model `label` and `rank` in `/model`, `/scoped-models`, and fuzzy `--model` lookups; `samplingParamsByThinkingLevel` in `ProviderModelConfig`; `outputSchema` in `pi.getAllTools()` and codemode `api()`. |
| 1.11.0 | `ProviderConfig.getDefaultModelId()` for `gateways`'s `defaultModel` selection; literal `@`-prefixed paths in `@` file completion and file tools. |

The daily-log collector uses pi 1.8+'s custom session-directory getter when exposed by the runtime,
with a current-store-only fallback for narrower SDK contexts.

## Adding another extension

1. `extensions/<name>/index.ts` with `export default function (pi: ExtensionAPI) { … }`
   (the factory may be `async`). Put the logic that doesn't need pi in a sibling module with no
   pi imports, and test it in `test/<name>.test.ts`.
2. If it reads a config file, name it `~/.pi/agent/<name>.json`, validate it in the pure module,
   ship `extensions/<name>/<name>.example.json`, and add the real name to `.gitignore`.
3. Add `"./extensions/<name>/index.ts"` to `pi.extensions` in `package.json`, a row to the table
   above, and a line to the config tree if it has a config file. Give it its own `README.md`.
4. Don't start timers/watchers in the factory; use `session_start` and clean up in `session_shutdown`.
   A `tool_result` handler that replaces `content` must also return `structuredContent`, or pi drops it.
   Pi picks its model after the factories and before `session_start`: anything a model's
   availability depends on (a provider, a key in the environment) has to be in place when the
   (async) factory returns.
5. A tool the model calls should say what it is: `annotations` (`readOnlyHint`, `destructiveHint`,
   `openWorldHint`) for permission extensions and for `env-switch`'s leak guard, and an
   `outputSchema` with a matching `structuredContent` when its result is data, so codemode scripts
   get the data rather than the text. A tool that writes files wraps the write in
   `withFileMutationQueue()`. Get the agent directory from `getAgentDir()`, not from the environment.
6. Cap subprocess output: `pi.exec(..., { maxBuffer })` (pi 1.5+) and read `result.truncated`. Pi
   reports an abort, a timeout and an output-cap kill all as `killed`, so tell them apart with
   `truncated` and the abort signal instead of calling every kill a timeout. A command ended by a
   signal exits 128 + the signal number (pi 1.6+), never 0. Pass `ctx.signal` to long-running work
   started from a handler so Esc cancels it, and keep a reference to it: `ctx.signal` reads as
   undefined again once the turn is over, which is when you want to know it was aborted.
7. Use the network through `fetch`: pi routes it through `HTTPS_PROXY` / `NO_PROXY`. Do not assume
   this machine can resolve public host names; behind a proxy it often cannot.
8. Types and examples ship with pi: `docs/extensions.md` and `examples/extensions/` inside
   `@earendil-works/pi-coding-agent`. `docs/packages.md` covers `pi.changelogPath`, the manifest
   field that makes `pi update` show this package's `CHANGELOG.md`.
