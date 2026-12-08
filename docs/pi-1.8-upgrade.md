# Pi 1.8 extension review

## Evidence and scope

Pi 1.8.0 was released December 3, 2026.[2]

Local verification: npm `latest` resolved to 1.8.0; the starting checkout used 1.5.2 and passed all 177 existing tests.

Before merging, `origin/main` had advanced to package 0.4.0 with pi 1.7 support, gateways, SearXNG, proxy handling, and structured web results. This change was reconciled onto that history as package 0.5.0, retaining all eight extensions and those existing behaviors.

Research uses the official website and the documentation and changelog shipped in the 1.8.0 npm tarball, with version-pinned upstream links below.

Pi supports built-in MCP and Codemode alongside extensions.[1]

Decision: keep local policy, context, screenshots, and vault workflows in these extensions rather than replacing them with another harness.

## Selected changes

### Structured web results

Pi tools can declare `outputSchema` and return `structuredContent`.[3]

Codemode callers receive the structured object instead of scraping model-facing text.[3]

Implementation: retain the structured web results already on current `main`, adding search `count` and fetch `shown`/`bodyTruncated` to the schemas and actual results; preserve readable text, `details`, host policy, redirect checks, limits, cancellation, annotations, providers (including SearXNG), proxy handling, and tool exposure.

These APIs already existed before 1.8; this upgrade extends existing integration rather than claiming they are new in that release.[3]

### Daily log session discovery

Pi 1.8 adds `SessionManager.getCustomSessionDir()` and distinguishes explicitly configured storage from default per-cwd storage.[2]

Default session storage groups files by working directory under the agent's `sessions` root.[4]

Local finding: the old collector starts from `getSessionDir()`, normally selecting only the current project despite promising a cross-project daily log.

Implementation: use the custom directory when supplied; otherwise scan the agent's `sessions` root, preserving custom-store isolation.

Integration caveat: the published 1.8.0 `ReadonlySessionManager` type omits the new getter even though `SessionManager` implements it; feature-detect it without unsafe casts and retain current-store-only behavior for narrower SDK wrappers.

### Verify policy under nested tool calls

Nested calls from Codemode pass through `tool_call` and `tool_result`, with `parentToolCallId`.[3]

Replacing tool `content` without returning `structuredContent` drops the structured data.[3]

Implementation: regression-test the actual env-switch blocking/redaction hooks and preserve both channels; this validates an existing integration rather than treating nested hooks as new in 1.8.

### Compatibility and release hygiene

Local changes: pin the three pi development dependencies to exactly 1.8.0, require compatible pi peers, bump the package version, and add isolated no-model runtime coverage.

## Changes considered but not needed

- Pi 1.6 changes component `render()` to readonly arrays; local renderers compose `Box` and `Text` without mutating their arrays, so no migration is indicated.[2]
- Pi 1.8 changes Windows `getShellConfig()` command transport; none of these extensions call it, so keep `pi.exec(command, args)` rather than introducing shell-spawn workarounds.[2]
- Pi 1.8 adds `pi.appendUsage()` for out-of-band usage such as subagents; no extension owns out-of-band model requests or subagents, so no usage-accounting hook is needed.[2]
- Pi 1.8 supplies new MCP protocol negotiation and a `mcp.json` editor schema; Obsidian already registers through built-in MCP, so do not add another client.[2][5]
- MCP executable names and arguments remain separate, matching the current Windows requirement.[2]
- Provider/model catalog changes belong to the harness and do not justify hardcoding new model IDs into these extensions.[2]

## Verification and limits

Local baseline and post-dependency-update checks both passed 177 tests and TypeScript. The reconciled `npm run check` passed TypeScript and all 264 tests, including real pi RPC loading of all eight entrypoints and installation through the package manifest, plus startup/new/reload lifecycle checks. The runtime context exposes the new session-directory getter; no model turns were started. The credential-free profile emits only pi's expected no-models startup advisory, which the smoke explicitly recognizes.

Docker Obsidian connectivity, clipboard capture, and provider calls require live services and are not covered by a no-model smoke test.

Dependency audit: `npm audit` reports a low-severity `minimatch` advisory through pi 1.8.0's exact upstream pin; no forced downgrade or dependency override is applied.

## Sources

[1] https://pi.dev — Pi official website
[2] https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/CHANGELOG.md
[3] https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/extensions.md
[4] https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/sessions.md
[5] https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/mcp.md
