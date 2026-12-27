# Pi 1.12 extension review

## Evidence and scope

Pi `1.12.0` was released December 25, 2026 (following `1.9.0`, `1.9.1`, `1.10.0`, and `1.11.0`).[1]

Local baseline: the starting checkout (`0.6.0`) pinned pi `1.8.0` and passed TypeScript and all 280 tests.

Research inspected the changelog, docs, and compiled `.d.ts` / `.js` files shipped in the `@earendil-works/pi-coding-agent@1.12.0`, `@earendil-works/pi-ai@1.12.0`, and `@earendil-works/pi-tui@1.12.0` npm tarballs, prioritized for corporate/national-lab agentic coding workflows running behind a LiteLLM proxy and self-hosted model servers (vLLM, SGLang, Ollama).

## Selected changes

### LiteLLM and self-hosted gateway capabilities (`gateways`)

Pi `1.9`–`1.12` expanded `ProviderConfig` and `ProviderChatModelConfig` with fields directly useful for LiteLLM proxies and self-hosted models:[1][2][3]

- **Model labels and ranking (pi `1.9.0`)**: `label` renders next to the model in `/model` and `/scoped-models` and matches in search; `rank` orders similar matches in `/model`, `--list-models`, and fuzzy `--model` lookups.[1][2] `gateways.json` now accepts `label` and `rank` in `defaults` and `models`, leaving `rank` unset (`0`) by default so gateway models are only demoted when explicitly configured.
- **Per-thinking-level sampling and thinking maps (pi `1.9.0`)**: Pi `1.9.0` aligned the exported `ProviderModelConfig` types with the provider runtime so `samplingParamsByThinkingLevel` is first-class on extension providers.[1] `gateways.json` now exposes `thinkingLevelMap`, `samplingParams`, and `samplingParamsByThinkingLevel` with field-level merging across `defaults`, matching globs, and exact model IDs—critical for self-hosted reasoning models (Qwen3, DeepSeek, etc.) on vLLM/SGLang.
- **Default model recommendation (pi `1.11.0`)**: `ProviderConfig.getDefaultModelId()` lets a gateway pick its recommended coding model when no saved preference exists.[1] `gateways.json` adds `defaultModel`, which attaches `getDefaultModelId()` only when configured (avoiding unnecessary extra startup refreshes when unset).
- **Caching, vision limits, and mixed wire protocols**: `gateways.json` now forwards `promptCache` (for pi cache warming behind LiteLLM), `inputLimits` (cache-safe image resize and request limits for VLMs), `authHeader`, and per-model `api` (including `"google-generative-ai"`), `baseUrl` (`${VAR}` interpolated), and `headers`. Per-model `api` overrides compute `defaultCompat` for the model's effective protocol so an `anthropic-messages` override on an `openai-completions` gateway does not inherit `openai-completions`-only `compat` keys.
- **LiteLLM cache-token cost discovery**: `/model_group/info` parsing now extracts `cache_read_input_token_cost` (or `input_cost_per_token_cache_hit`), `cache_creation_input_token_cost`, and `max_tokens` fallbacks; `/v1/models` reads `max_output_tokens` when present.
- **Shutdown cleanup & reserved IDs**: stale-cache background refreshes now abort cleanly on `session_shutdown`, and `RESERVED_IDS` covers built-in providers shipped through pi `1.12.0` (`radius`, `google-ai-ultra`, `deepseek`, `nvidia`, `opencode`, etc.).

### Literal `@`-prefixed paths (`screenshots`, `patch`)

Pi `1.11.0` changed `@` file completion to insert plain paths without a leading `@` and stopped built-in file tools from stripping leading `@` (`#12758`).[1]

- `screenshots`: `findImagePaths` now tests literal `@`-prefixed paths (such as `@assets/diagram.png`) first, falling back to legacy `@`-prefix stripping (`@docs/ui.png` -> `docs/ui.png`) when no literal `@` file exists.
- `patch`: `resolveUserPath` checks an optional `exists` predicate (supplied by `/patch` via `existsSync`) so literal `@`-prefixed paths (such as `@patches/fix.patch`) win before falling back to stripping a leading `@`.
- `diagnostics`: `resolveTarget` already preserved leading `@` and Unicode spaces verbatim; no change was needed.

### Dialog status, provider env hints, and dependency hygiene

- `env-switch`: updated `PROVIDER_ENV` with newer built-in provider environment variables (`BASETEN_API_KEY`, `CEREBRAS_API_KEY`, `HF_TOKEN`, `NVIDIA_API_KEY`, `OPENCODE_API_KEY`, `TYPESAFE_API_KEY`, `AI_GATEWAY_API_KEY`) for accurate `auth.json` shadowing hints, and added `blockedKind: "question"` to `/env use`.
- `notes-sync`: added `blockedKind: "question"` to interactive note prompts for consistent terminal program status.
- `package.json`: pinned `@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`, and `@earendil-works/pi-tui` to `1.12.0` and updated peers to `>=1.12.0 <2`. Upgrading also pulls in `semver@7.8.6` and `minimatch@11.0.13`, leaving `npm audit` with 0 vulnerabilities.

## Changes considered but not needed

- **Pi `1.9.0` codemode `api()` and `pi.getAllTools()` `outputSchema`**: `web_fetch`, `web_search`, `save_note`, and `save_daily_log` already declare `outputSchema`, `structuredContent`, and `annotations`. Runtime smoke coverage now asserts `outputSchema` appears in `pi.getAllTools()`.[1]
- **Pi `1.9.1` / `1.10.0` system prompt `model` section**: `git-context` mutates only `event.systemPromptOptions.sections.git_context` rather than returning a rebuilt `systemPrompt` string, so pi's `model` section tracks model switches automatically.[1]
- **Pi `1.10.0` `codemode` `reachesTools` breaking change & `registerPendingNamespace()`**: no extension registers tools lazily from `tool_call`. `obsidian` registers its MCP server via `pi.registerMcpServer()`, which pi `1.10` automatically tracks as a pending namespace when configured with `codemode` or `deferred` exposure.[1]
- **Pi `1.11.0` decision (`classifier`) and image models in `models.json` / providers**: `gateways` intentionally filters discovered LiteLLM entries to chat modes (`chat`, `responses`) because non-chat entries require explicit pi classifier/image APIs rather than generic OpenAI chat discovery.[1][3]
- **Pi `1.11.0` `ReadonlySessionManager`**: `getCustomSessionDir()` remains omitted from `ReadonlySessionManager`'s public interface in `1.12.0`, so `obsidian` retains its safe runtime feature-detection guard.
- **Pi `1.11.0` TUI rendering optimizations (`ChildLines`, `Box`/`Text`)**: `obsidian` and `patch` message renderers return standard `Box`/`Text` trees without mutating render arrays, benefiting automatically without code changes.[1]

## Verification

Verified with `npm run check` (`tsc --noEmit` + full unit, integration, and isolated real-pi RPC smoke suite) and `npm audit`:

- TypeScript (`tsc --noEmit`): 0 errors.
- Unit, integration, and real-pi RPC smoke tests: all 284 tests pass, including isolated real-pi RPC checks for direct entrypoints, local package installation, `pi.getAllTools()` `outputSchema` exposure, and `gateways` registration of pi `1.9`–`1.12` fields (`defaultModel`, `label`, `rank`, `thinkingLevelMap`, `samplingParamsByThinkingLevel`, `promptCache`, `inputLimits`) without starting any model turn.
- `npm audit`: 0 vulnerabilities.

## Sources

[1] https://github.com/earendil-works/pi/blob/v1.12.0/packages/coding-agent/CHANGELOG.md
[2] https://github.com/earendil-works/pi/blob/v1.12.0/packages/coding-agent/docs/custom-provider.md
[3] https://github.com/earendil-works/pi/blob/v1.12.0/packages/coding-agent/docs/models-configuration.md
