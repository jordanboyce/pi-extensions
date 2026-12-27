# pi-gateways

Registers OpenAI-compatible **model gateways** with [pi](https://pi.dev): a LiteLLM proxy, a vLLM
or Ollama server on an HPC system, any endpoint that answers `/v1/models` and
`/v1/chat/completions`. Each gateway becomes a pi provider whose model list is read from the
gateway itself, so `/model` shows what it serves today, with the right context windows.

It is written for networks where a gateway is the only way to a model:

- **Keys that rotate.** The key spec is handed to pi unchanged, and pi runs a `!command` key for
  every request, so a replaced key is used without a restart. On a LiteLLM proxy the key's expiry
  is read and you are warned a few days ahead. When the gateway answers 401, you are told how
  *this* gateway's key is replaced instead of being left with the raw error.
- **A proxy and a private CA in the way.** A failed connection is reported as what it is: an
  untrusted certificate, a name that only resolves inside the network, an internal host that was
  sent to the outbound proxy, a login page answering instead of the API.
- **A laptop that leaves the network.** The last catalog is cached, so startup neither waits for
  an unreachable gateway nor forgets its models.

Pi can also list such endpoints by hand in `models.json` (`docs/models.md` in the pi package);
use that when you want a fixed list. This extension is for when the
list should come from the server.

## Setup

Copy `gateways.example.json` to `~/.pi/agent/gateways.json` (`%USERPROFILE%\.pi\agent\` on
Windows; `PI_GATEWAYS_CONFIG` overrides the path) and edit it:

```json
{
  "gateways": {
    "work-litellm": {
      "name": "Work LiteLLM",
      "baseUrl": "https://litellm.corp.example.com/v1",
      "apiKey": "!cat ~/.config/litellm/api-key"
    },
    "hpc": {
      "name": "HPC models",
      "baseUrl": "https://hpc-llm.corp.example.com/v1",
      "apiKey": "$HPC_LLM_API_KEY",
      "kind": "openai"
    }
  }
}
```

Then `/reload` (or restart pi) and pick a model with `/model`, or start with
`pi --model work-litellm/<model id>`. `/gateways` shows what was found.

### The key

`apiKey` takes pi's own forms, and pi resolves it for every request:

| Form | Use it when |
|---|---|
| `!command` | The key changes. `!cat ~/.config/litellm/api-key` (`!type %USERPROFILE%\.config\litellm\api-key` on Windows) reads a file you overwrite when a new key is issued; a token CLI or a password manager (`!op read op://…`) works the same way. Nothing is cached: the next request uses the new key. |
| `$VAR` / `${VAR}` | The key is in the environment, for example put there by [`env-switch`](../env-switch/README.md), which applies its profile before pi picks a model and re-reads rotating values after a 401. |
| *(omitted)* | You would rather paste it: `/login <gateway id>` stores it in pi's `auth.json`, and `/login` again replaces it. |
| a literal | A throwaway key for a local server. The config file is not a place for real secrets. |

`$$` is a literal `$` and `$!` a literal `!`, as in pi.

### What is asked of the gateway

| Request | When | Used for |
|---|---|---|
| `GET <baseUrl>/models` | always | The model ids the key may call. vLLM's `max_model_len` becomes the context window (and `max_output_tokens` when reported). |
| `GET <root>/model_group/info` | `kind` is `"litellm"` or `"auto"` | LiteLLM's context window, output limit, vision and reasoning support, prices (including prompt-cache read/write costs) and mode for each model name. Non-chat modes (embeddings, images, reranking) are not listed. |
| `GET <root>/key/info` | `kind` is `"litellm"` or `"auto"` | The key's expiry and budget. |

`<root>` is the base URL without its `/v1` suffix. With `"kind": "auto"` (the default) the two
LiteLLM requests are tried and their absence is not an error; set `"kind": "openai"` for a plain
server so it is not probed. Requests carry `Authorization: Bearer <key>` and your `headers`, and
go through pi's HTTP client, so `HTTPS_PROXY` / `NO_PROXY` apply.

When this happens: once at the first start (waiting at most 3 seconds), then whenever pi refreshes
model lists (in the background at interactive startup, when `/model` opens, after `/login`), when a
cached catalog is more than a day old, and on `/gateways refresh`. A gateway that could not be
reached at startup is not waited for again for an hour.

### Options

| Key | Meaning |
|---|---|
| `name` | Display name. Default: the id. |
| `baseUrl` | OpenAI-compatible base URL, usually ending in `/v1`. `${VAR}` is filled from the environment. |
| `apiKey` | See above. |
| `api` | `"openai-completions"` (default), `"openai-responses"`, `"anthropic-messages"` or `"google-generative-ai"`. |
| `kind` | `"auto"` (default), `"litellm"` or `"openai"`. |
| `authHeader` | When `true`, sends the resolved API key as `Authorization: Bearer` (useful when calling a LiteLLM Anthropic/custom passthrough route that expects a bearer token). |
| `defaultModel` | Recommended default chat model id for this gateway (`getDefaultModelId()`, pi 1.11+). Without a saved preference, pi picks this model instead of whichever id sorts first. |
| `headers` | Extra request headers; values resolve like `apiKey`. |
| `include` / `exclude` | Model id globs (`*`, `?`, case-insensitive). `exclude` wins. Default `exclude`: embedding, rerank, speech and moderation models; `"exclude": []` lists everything. |
| `defaults` | Settings for models the gateway says nothing about: `preset`, `api`, `baseUrl` (`${VAR}` interpolated), `headers`, `contextWindow`, `maxTokens`, `input` (`["text"]` or `["text","image"]`), `inputLimits`, `reasoning`, `thinkingLevelMap`, `promptCache` (`{ short, long }` seconds for cache warming), `samplingParams`, `samplingParamsByThinkingLevel`, `cost` (USD per million tokens), `compat`, `rank`, `label`. |
| `models` | The same settings per model id or id glob, plus optional `"type": "classifier"` or `"type": "image"` (with explicit `api` and exact id) to declare decision/image models alongside chat models. Globs apply in file order, the exact id last, deep-merging nested objects (`cost`, `compat`, `headers`, `thinkingLevelMap`, `promptCache`, `samplingParams`, `samplingParamsByThinkingLevel`, `inputLimits`). A configured value beats what the gateway reports. Ids without wildcards are also what gets listed while the gateway has never been reached, or with `"discover": false`. |
| `discover` | `false` lists only the ids named in `models` and asks the gateway nothing. |
| `enabled` | `false` keeps the entry without registering it. |
| `timeoutMs` (top level) | Deadline for one discovery round. Default 8000. |
| `warnKeyExpiryDays` (top level) | Warn when a LiteLLM key expires within this many days (useful for monthly rotating keys). Default 3; 0 turns it off. |
| `warnBudgetPercent` (top level) | Warn when a LiteLLM key's spend reaches this percentage of `max_budget`. Default 80; 0 turns it off. |
| `$schema` (top level) | Optional JSON Schema path/URL (see `schemas/gateways.schema.json`) for editor autocomplete and validation. |

Defaults when nothing is known about a model: a 128 000-token context window and 16 384 output
tokens. A server that reports one window (vLLM) shares it between prompt and answer, so the output
limit defaults to a quarter of it.

### Presets, compatibility, thinking, and ranking

Instead of repeating `compat` / sampling boilerplate per glob, any `defaults` or `models` entry
can pick a named **`preset`** (explicit fields in the same entry or a more specific entry override
the preset):

| Preset | Sets |
|---|---|
| `litellm-claude` | `promptCache: { short: 300 }`, `compat: { cacheControlFormat: "anthropic", requiresToolsWithToolHistory: true }` |
| `litellm-claude-5` | `reasoning: true`, `thinkingLevelMap: { minimal: null, xhigh: "xhigh", max: "max" }`, `promptCache: { short: 300 }`, `compat: { cacheControlFormat: "anthropic" }` |
| `vllm-qwen3` | `reasoning: true`, `thinkingLevelMap: { minimal: null, xhigh: "xhigh" }`, per-level `samplingParamsByThinkingLevel`, `compat: { thinkingFormat: "qwen-chat-template", thinkingTokenBudgetField: "thinking_token_budget" }` |
| `vllm-deepseek` | `reasoning: true`, `compat: { thinkingFormat: "deepseek", requiresReasoningContentOnAssistantMessages: true }` |
| `vllm-openai` | `compat: { supportsStore: false, maxTokensField: "max_tokens" }` |

Pi assumes an unknown base URL behaves like api.openai.com. Two defaults differ here for
`openai-completions` gateways, and both can be overridden under `compat`:

- `supportsStore: false`: the `store` field is not sent.
- `maxTokensField: "max_tokens"` for plain servers (`kind` `"openai"`, or `"auto"` without LiteLLM
  metadata), the spelling every self-hosted server accepts. A LiteLLM proxy keeps pi's default
  (`max_completion_tokens`), which it translates per upstream.

Useful per-model settings for LiteLLM and self-hosted servers (all documented in pi's
`models-configuration.md`):

- **Prompt caching behind LiteLLM**: `"compat": { "cacheControlFormat": "anthropic" }` plus
  `"promptCache": { "short": 300 }` (cache lifetime in seconds) enables prompt caching and pi cache
  warming for Claude models behind a proxy. Older LiteLLM proxies in front of Anthropic may also
  need `"compat": { "requiresToolsWithToolHistory": true }`.
- **Self-hosted thinking models (vLLM / SGLang / Qwen / DeepSeek)**: set `"reasoning": true`,
  `thinkingLevelMap` (e.g. `{ "minimal": null, "xhigh": "xhigh" }` to hide unsupported levels or
  opt into `xhigh`/`max`), `samplingParams` / `samplingParamsByThinkingLevel` (distinct
  `temperature`/`top_p`/`top_k` when thinking is `off` vs enabled), and `compat.thinkingFormat` /
  `compat.thinkingTokenBudgetField`.
- **Labels and ranking (pi 1.9+)**: `label` appears next to the model in `/model` and
  `/scoped-models` and is matched by search; `rank` (default `0`, lower sorts first across all
  providers) demotes secondary or fallback models below your primary choices.
- **Vision limits**: `inputLimits.images.resize` (`maxWidth`, `maxHeight`, `maxBytes`,
  `jpegQuality`) caps images before pi stores them in history, avoiding 413/size errors on
  self-hosted VLMs or gateway payload limits.

Confirm each `compat` flag against your server with `/gateways test`; a gateway that claims
compatibility does not always have it.

## `/gateways`

```
work-litellm (Work LiteLLM)  https://litellm.corp.example.com/v1  [openai-completions]
  key: `cat ~/.config/litellm/api-key`, run for every request
  route: direct
  models: 23 (LiteLLM model info, read 5 minutes ago, 4 filtered out)
  default: claude-sonnet-5-6
  key expires in 2 days (2026-12-02 17:10 UTC)
  budget: $82.50 of $100.00 spent (83%)
hpc (HPC models)  https://hpc-llm.corp.example.com/v1  [openai-completions]
  key: $HPC_LLM_API_KEY
  route: through proxy http://proxy.corp.example.com:8080
  models: 2 (model list, cached 3 days ago)
  last refresh failed: proxy http://proxy.corp.example.com:8080 refused to connect to this host (HTTP 403): if the gateway is inside your network, add its host name to NO_PROXY
Network: HTTPS_PROXY=http://proxy.corp.example.com:8080, NO_PROXY=localhost,.corp.example.com, NODE_EXTRA_CA_CERTS=/etc/ssl/corp-ca.pem
```

- `/gateways refresh` asks every gateway again, with the key exactly as pi resolves it for requests
  (stored, variable or command), and publishes the new model lists at once. Keys are never printed;
  proxy credentials are masked.
- `/gateways test [<gateway>[/<model>]]` sends a tiny probe request (16 max tokens + a no-op tool)
  to verify auth, `max_completion_tokens` vs `max_tokens`, tool-calling support, usage reporting,
  and latency, printing actionable `compat` hints when a self-hosted server rejects a field.
- When LiteLLM keys rotate on a schedule (e.g. monthly), use `!command` (such as `!cat ~/.config/litellm/api-key`)
  and `warnKeyExpiryDays: 5` so pi warns before expiry and picks up the new key without restarting;
  for non-expiring HPC/vLLM keys, `"kind": "openai"` with `$VAR` or `/login <id>` skips LiteLLM
  management probes cleanly. When `env-switch` switches profiles (`/env use` or `/env reload`),
  affected gateways automatically refresh in the background.

## Behind a corporate network

- **Proxy.** Set `HTTPS_PROXY` (or `"httpProxy"` in pi's `settings.json`). A gateway inside the
  network must usually *not* go through the outbound proxy: add its host name to `NO_PROXY`
  (`NO_PROXY=localhost,.corp.example.com`). Host names and domain suffixes are what pi's HTTP
  client matches; the `route:` line shows which way each gateway goes.
- **Certificates.** A gateway with a certificate from a private CA, or a proxy that inspects TLS,
  fails with "certificate is not trusted" until Node trusts that CA. Start pi with
  `NODE_EXTRA_CA_CERTS=/path/to/corp-ca.pem`; it has to be in the environment before pi starts, so
  it belongs in your shell profile, not in an env-switch profile.
- **No calls home.** `PI_OFFLINE=1` (or `pi --offline`) stops pi's own requests to pi.dev for
  version checks and catalog refreshes, which a firewall would only time out. Gateway discovery is
  not one of those and keeps working. Pi 1.7 also removed its install and update reporting.
- **Work and personal setups side by side.** Either keep one agent directory and let
  [`env-switch`](../env-switch/README.md) pick keys per repository, or give work its own with
  pi 1.7's `pi --agent-dir ~/.pi/work` (own `settings.json`, `auth.json`, `gateways.json` and
  default model; install this package there with `pi --agent-dir ~/.pi/work install <source>`).
  Away from the work network the gateways simply fail to refresh and keep their cached lists.

## Notes

- The catalog cache is `~/.pi/agent/gateways-cache.json`: model ids, sizes and the key's expiry
  date, never a key.
- A gateway id must not be the id of a provider pi ships with (`openai`, `anthropic`, …): that
  would replace that provider's model list.
- The LiteLLM field names were taken from the LiteLLM 1.111 proxy source and the vLLM one from
  vLLM 0.34. Every field is optional: a gateway that omits or renames one falls back to the
  defaults, and `models` in the config has the last word.
- `catalog.ts` has no pi imports; `test/gateways.test.ts` runs discovery against a local
  `node:http` server (LiteLLM and plain shapes, a refused key, a login page in place of the API).
