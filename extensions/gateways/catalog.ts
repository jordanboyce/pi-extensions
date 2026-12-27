/**
 * Pure logic for pi-gateways: config validation, key specs, model discovery against an
 * OpenAI-compatible gateway (LiteLLM proxy, vLLM, Ollama, ...), the mapping from what a gateway
 * reports to pi model definitions, the on-disk catalog cache, and the network diagnostics
 * (proxy routing, TLS and DNS failure hints). No pi imports, so it runs under plain `node --test`.
 *
 * The LiteLLM shapes were read from the LiteLLM 1.111 proxy source (`/model_group/info`,
 * `/key/info`, the 401 `expired_key` error) and the vLLM one from vLLM 0.34 (`max_model_len` on
 * `/v1/models`). Every field is optional here: a gateway that omits one falls back to defaults.
 */

export const APIS = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"] as const;
export type GatewayApi = (typeof APIS)[number];
export const KINDS = ["auto", "litellm", "openai"] as const;
export type GatewayKind = (typeof KINDS)[number];
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export interface ModelImageResizeConfig {
	maxWidth?: number;
	maxHeight?: number;
	maxBytes?: number;
	jpegQuality?: number;
}

export interface ModelInputLimitsConfig {
	maxRequestBytes?: number;
	images?: {
		resize?: ModelImageResizeConfig;
		maxPerMessage?: number;
		maxPerRequest?: number;
	};
}

export interface ModelPromptCacheConfig {
	/** Best-effort short retention cache lifetime in seconds (pi cache warming). */
	short?: number;
	/** Best-effort long retention cache lifetime in seconds (pi cache warming). */
	long?: number;
}

export interface ModelSettings {
	/** Display name. Default: the model id. */
	name?: string;
	/** Per-model wire protocol override (overrides the gateway's `api`). */
	api?: GatewayApi;
	/** Per-model base URL override (`${VAR}` is replaced from the environment). */
	baseUrl?: string;
	/** Extra request headers for this model. Values resolve like `apiKey`. */
	headers?: Record<string, string>;
	contextWindow?: number;
	maxTokens?: number;
	input?: ("text" | "image")[];
	/** Provider input limits and cache-safe image resize settings. */
	inputLimits?: ModelInputLimitsConfig;
	/** Whether the model supports thinking. */
	reasoning?: boolean;
	/** Maps pi thinking levels to provider values; `null` hides an unsupported level; `xhigh`/`max` are opt-in. */
	thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null>>;
	/** Best-effort prompt cache lifetimes in seconds per retention tier. */
	promptCache?: ModelPromptCacheConfig;
	/** Request-body sampling defaults for OpenAI-compatible APIs. */
	samplingParams?: Record<string, unknown>;
	/** Per-thinking-level sampling overrides merged over `samplingParams` (OpenAI-compatible APIs). */
	samplingParamsByThinkingLevel?: Partial<Record<ThinkingLevel, Record<string, unknown>>>;
	/** USD per million tokens. */
	cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
	/** pi `compat` overrides for this model (see pi's docs/models-configuration.md). */
	compat?: Record<string, unknown>;
	/** Ordering among similar matches in `/model` and fuzzy `--model` lookups (lower sorts first; default 0). */
	rank?: number;
	/** Short note shown next to the model in `/model` and `/scoped-models` and matched in search. */
	label?: string;
}

export interface GatewayConfig {
	/** Display name in `/model` and `/login`. */
	name?: string;
	/** OpenAI-compatible base URL, usually ending in `/v1`. `${VAR}` is replaced from the environment. */
	baseUrl: string;
	/**
	 * How pi gets the key, in pi's own forms: a literal, `$VAR` / `${VAR}`, or `!command` (run for
	 * every request, never cached, which is what a rotating key needs). Omit it to store the key
	 * with `/login <id>`.
	 */
	apiKey?: string;
	/** Wire protocol. Default "openai-completions". */
	api?: GatewayApi;
	/**
	 * "litellm" also reads `/model_group/info` (context windows, vision, reasoning, prices) and
	 * `/key/info` (key expiry). "openai" only reads `/models`. "auto" (default) tries the LiteLLM
	 * endpoints and carries on without them.
	 */
	kind?: GatewayKind;
	/** Send the resolved API key as `Authorization: Bearer` (useful for gateways fronting Anthropic/custom APIs). */
	authHeader?: boolean;
	/** Recommended default chat model id for this gateway (wired into pi's `getDefaultModelId()`). */
	defaultModel?: string;
	/** Extra request headers, sent to the gateway by pi and by discovery. Values resolve like `apiKey`. */
	headers?: Record<string, string>;
	/** Model id globs; when non-empty only matching models are listed. */
	include?: string[];
	/** Model id globs that are never listed. Default: embedding, rerank, speech and moderation models. */
	exclude?: string[];
	/** Settings for every model of this gateway that the gateway itself says nothing about. */
	defaults?: ModelSettings;
	/**
	 * Settings per model id or id glob, applied over what the gateway reports (later entries win).
	 * Ids without wildcards are also listed when discovery is off or has never succeeded.
	 */
	models?: Record<string, ModelSettings>;
	/** Ask the gateway for its model list. Default true. */
	discover?: boolean;
	/** Set false to keep the entry in the file without registering it. */
	enabled?: boolean;
}

export interface GatewaysConfig {
	gateways: Record<string, GatewayConfig>;
	/** Deadline for one discovery round. Default 8000. */
	timeoutMs?: number;
	/** Warn when a LiteLLM key expires within this many days. Default 3; 0 turns the warning off. */
	warnKeyExpiryDays?: number;
}

export const DEFAULTS = {
	timeoutMs: 8000,
	/** Startup waits this long for a gateway that has no cached catalog yet. */
	startupTimeoutMs: 3000,
	warnKeyExpiryDays: 3,
	contextWindow: 128_000,
	maxTokens: 16_384,
	exclude: ["*embed*", "*rerank*", "*whisper*", "*tts*", "*moderation*", "*transcri*"],
} as const;

/** Provider ids pi ships with; a gateway under one of these names would replace that provider's catalog. */
const RESERVED_IDS = new Set([
	"amazon-bedrock",
	"ant-ling",
	"anthropic",
	"azure",
	"baseten",
	"cerebras",
	"cloudflare-ai-gateway",
	"cloudflare-workers-ai",
	"deepseek",
	"fireworks",
	"github-copilot",
	"google",
	"google-ai-ultra",
	"google-vertex",
	"groq",
	"huggingface",
	"kimi-coding",
	"llama.cpp",
	"meta",
	"minimax",
	"minimax-cn",
	"mistral",
	"moonshotai",
	"moonshotai-cn",
	"nvidia",
	"openai",
	"openai-codex",
	"opencode",
	"opencode-go",
	"openrouter",
	"qwen-token-plan",
	"qwen-token-plan-cn",
	"qwen-token-plan-individual",
	"qwen-token-plan-individual-cn",
	"radius",
	"together",
	"typesafe",
	"vercel-ai-gateway",
	"xai",
	"xiaomi",
	"xiaomi-token-plan-ams",
	"xiaomi-token-plan-cn",
	"xiaomi-token-plan-sgp",
	"zai",
	"zai-coding-cn",
]);

// -- validation -----------------------------------------------------------------------

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isStringList(v: unknown): v is string[] {
	return Array.isArray(v) && v.every((s) => typeof s === "string");
}

function positiveInt(v: unknown): v is number {
	return typeof v === "number" && Number.isInteger(v) && v > 0;
}

const THINKING_LEVEL_SET = new Set<string>(THINKING_LEVELS);

function inputLimitsError(v: unknown, where: string): string | undefined {
	if (!isRecord(v)) return `${where} must be an object`;
	if (v.maxRequestBytes !== undefined && !positiveInt(v.maxRequestBytes)) return `${where}.maxRequestBytes must be a positive integer`;
	if (v.images !== undefined) {
		if (!isRecord(v.images)) return `${where}.images must be an object`;
		for (const k of ["maxPerMessage", "maxPerRequest"] as const) {
			if (v.images[k] !== undefined && !positiveInt(v.images[k])) return `${where}.images.${k} must be a positive integer`;
		}
		if (v.images.resize !== undefined) {
			if (!isRecord(v.images.resize)) return `${where}.images.resize must be an object`;
			for (const k of ["maxWidth", "maxHeight", "maxBytes"] as const) {
				if (v.images.resize[k] !== undefined && !positiveInt(v.images.resize[k])) return `${where}.images.resize.${k} must be a positive integer`;
			}
			if (v.images.resize.jpegQuality !== undefined && (!positiveInt(v.images.resize.jpegQuality) || v.images.resize.jpegQuality > 100)) {
				return `${where}.images.resize.jpegQuality must be an integer between 1 and 100`;
			}
		}
	}
	return undefined;
}

function settingsError(v: unknown, where: string): string | undefined {
	if (!isRecord(v)) return `${where} must be an object`;
	if (v.name !== undefined && typeof v.name !== "string") return `${where}.name must be a string`;
	if (v.api !== undefined && !APIS.includes(v.api as GatewayApi)) return `${where}.api must be one of ${APIS.join(", ")}`;
	if (v.baseUrl !== undefined && (typeof v.baseUrl !== "string" || !v.baseUrl.trim())) return `${where}.baseUrl must be a non-empty string`;
	if (v.headers !== undefined && !(isRecord(v.headers) && Object.values(v.headers).every((h) => typeof h === "string"))) {
		return `${where}.headers must map header names to strings`;
	}
	for (const k of ["contextWindow", "maxTokens"] as const) {
		if (v[k] !== undefined && !positiveInt(v[k])) return `${where}.${k} must be a positive integer`;
	}
	if (v.input !== undefined && !(isStringList(v.input) && v.input.length > 0 && v.input.every((i) => i === "text" || i === "image"))) {
		return `${where}.input must be a list of "text" and "image"`;
	}
	if (v.inputLimits !== undefined) {
		const err = inputLimitsError(v.inputLimits, `${where}.inputLimits`);
		if (err) return err;
	}
	if (v.reasoning !== undefined && typeof v.reasoning !== "boolean") return `${where}.reasoning must be true or false`;
	if (v.thinkingLevelMap !== undefined) {
		if (!isRecord(v.thinkingLevelMap)) return `${where}.thinkingLevelMap must be an object`;
		for (const [level, mapped] of Object.entries(v.thinkingLevelMap)) {
			if (!THINKING_LEVEL_SET.has(level)) return `${where}.thinkingLevelMap.${level} is not a known thinking level (${THINKING_LEVELS.join(", ")})`;
			if (mapped !== null && (typeof mapped !== "string" || !mapped.trim())) {
				return `${where}.thinkingLevelMap.${level} must be a non-empty string or null`;
			}
		}
	}
	if (v.promptCache !== undefined) {
		if (!isRecord(v.promptCache)) return `${where}.promptCache must be an object`;
		for (const [tier, ttl] of Object.entries(v.promptCache)) {
			if (tier !== "short" && tier !== "long") return `${where}.promptCache.${tier} must be "short" or "long"`;
			if (!positiveInt(ttl)) return `${where}.promptCache.${tier} must be a positive integer (seconds)`;
		}
	}
	if (v.samplingParams !== undefined && !isRecord(v.samplingParams)) return `${where}.samplingParams must be an object`;
	if (v.samplingParamsByThinkingLevel !== undefined) {
		if (!isRecord(v.samplingParamsByThinkingLevel)) return `${where}.samplingParamsByThinkingLevel must be an object`;
		for (const [level, params] of Object.entries(v.samplingParamsByThinkingLevel)) {
			if (!THINKING_LEVEL_SET.has(level)) return `${where}.samplingParamsByThinkingLevel.${level} is not a known thinking level (${THINKING_LEVELS.join(", ")})`;
			if (!isRecord(params)) return `${where}.samplingParamsByThinkingLevel.${level} must be an object`;
		}
	}
	if (v.cost !== undefined) {
		if (!isRecord(v.cost)) return `${where}.cost must be an object`;
		for (const [k, n] of Object.entries(v.cost)) {
			if (!["input", "output", "cacheRead", "cacheWrite"].includes(k)) return `${where}.cost.${k} is not a known rate`;
			if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return `${where}.cost.${k} must be a non-negative number`;
		}
	}
	if (v.compat !== undefined && !isRecord(v.compat)) return `${where}.compat must be an object`;
	if (v.rank !== undefined && (typeof v.rank !== "number" || !Number.isFinite(v.rank))) return `${where}.rank must be a finite number`;
	if (v.label !== undefined && typeof v.label !== "string") return `${where}.label must be a string`;
	return undefined;
}

/** Checks shape so a typo surfaces as one clear message instead of a provider pi cannot use. */
export function validateConfig(raw: unknown): { config?: GatewaysConfig; error?: string } {
	if (!isRecord(raw)) return { error: "config must be a JSON object" };
	if (!isRecord(raw.gateways)) return { error: '"gateways" object is required' };
	for (const [id, g] of Object.entries(raw.gateways)) {
		const at = `gateways.${id}`;
		if (!/^[a-z0-9][a-z0-9._-]*$/i.test(id)) return { error: `${at}: the id may only hold letters, digits, ".", "_" and "-"` };
		if (RESERVED_IDS.has(id.toLowerCase())) return { error: `${at}: "${id}" is a provider pi ships with; pick another id (e.g. "${id}-gw")` };
		if (!isRecord(g)) return { error: `${at} must be an object` };
		if (typeof g.baseUrl !== "string" || !g.baseUrl.trim()) return { error: `${at}.baseUrl is required` };
		for (const k of ["name", "apiKey"] as const) {
			if (g[k] !== undefined && typeof g[k] !== "string") return { error: `${at}.${k} must be a string` };
		}
		if (g.defaultModel !== undefined && (typeof g.defaultModel !== "string" || !g.defaultModel.trim())) {
			return { error: `${at}.defaultModel must be a non-empty string` };
		}
		if (g.api !== undefined && !APIS.includes(g.api as GatewayApi)) return { error: `${at}.api must be one of ${APIS.join(", ")}` };
		if (g.kind !== undefined && !KINDS.includes(g.kind as GatewayKind)) return { error: `${at}.kind must be one of ${KINDS.join(", ")}` };
		if (g.headers !== undefined && !(isRecord(g.headers) && Object.values(g.headers).every((h) => typeof h === "string"))) {
			return { error: `${at}.headers must map header names to strings` };
		}
		for (const k of ["include", "exclude"] as const) {
			if (g[k] !== undefined && !isStringList(g[k])) return { error: `${at}.${k} must be an array of strings` };
		}
		for (const k of ["discover", "enabled", "authHeader"] as const) {
			if (g[k] !== undefined && typeof g[k] !== "boolean") return { error: `${at}.${k} must be true or false` };
		}
		if (g.defaults !== undefined) {
			const err = settingsError(g.defaults, `${at}.defaults`);
			if (err) return { error: err };
		}
		if (g.models !== undefined) {
			if (!isRecord(g.models)) return { error: `${at}.models must be an object keyed by model id` };
			for (const [mid, m] of Object.entries(g.models)) {
				const err = settingsError(m, `${at}.models.${mid}`);
				if (err) return { error: err };
			}
		}
	}
	if (raw.timeoutMs !== undefined && !positiveInt(raw.timeoutMs)) return { error: '"timeoutMs" must be a positive integer' };
	if (raw.warnKeyExpiryDays !== undefined && !(typeof raw.warnKeyExpiryDays === "number" && raw.warnKeyExpiryDays >= 0)) {
		return { error: '"warnKeyExpiryDays" must be a non-negative number' };
	}
	return { config: raw as unknown as GatewaysConfig };
}

// -- URLs -------------------------------------------------------------------------------

/** `${VAR}` in a base URL, from the environment. A missing variable is an error: a half-built URL helps nobody. */
export function interpolateUrl(value: string, env: Record<string, string | undefined>): string {
	return value.trim().replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => {
		const v = env[name];
		if (!v) throw new Error(`\${${name}} is not set`);
		return v;
	});
}

export function trimSlash(url: string): string {
	return url.replace(/\/+$/, "");
}

/** The server root for LiteLLM's management routes: the base URL without its `/v1` suffix. */
export function rootUrl(baseUrl: string): string {
	return trimSlash(baseUrl).replace(/\/v\d+$/i, "");
}

// -- keys -------------------------------------------------------------------------------

export type KeySource = { kind: "login" } | { kind: "literal" } | { kind: "env"; names: string[] } | { kind: "command"; command: string };

/** How a key spec is obtained, without obtaining it. Used for status lines and for "what do I do about a 401". */
export function keySource(spec: string | undefined): KeySource {
	if (spec === undefined || spec === "") return { kind: "login" };
	if (spec.startsWith("!")) return { kind: "command", command: spec.slice(1).trim() };
	const names = [...spec.matchAll(/\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g)].filter((m) => !isEscaped(spec, m.index)).map((m) => m[1] ?? m[2]!);
	return names.length ? { kind: "env", names } : { kind: "literal" };
}

function isEscaped(spec: string, index: number): boolean {
	return index > 0 && spec[index - 1] === "$" && !(index > 1 && spec[index - 2] === "$");
}

export interface KeyDeps {
	env: Record<string, string | undefined>;
	/** Runs a shell command line and returns its stdout. Throws on failure. */
	run: (commandLine: string) => Promise<string>;
}

/**
 * Resolves a key or header spec the way pi does at request time: a leading `!` runs a command,
 * `$VAR` / `${VAR}` come from the environment, `$$` is a literal `$` and `$!` a literal `!`.
 * Returns undefined when the result is empty (an unset variable, a command that printed nothing).
 */
export async function resolveKeySpec(spec: string | undefined, deps: KeyDeps): Promise<string | undefined> {
	if (!spec) return undefined;
	if (spec.startsWith("!")) return (await deps.run(spec.slice(1).trim())).trim() || undefined;
	const out = spec.replace(/\$(\$|!|\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g, (_m, all: string, braced?: string, bare?: string) => {
		if (all === "$" || all === "!") return all;
		return deps.env[braced ?? bare!] ?? "";
	});
	return out.trim() || undefined;
}

/** What to tell the user when the gateway rejects the key; rotating keys make this a routine event. */
export function keyHelp(id: string, spec: string | undefined): string {
	const source = keySource(spec);
	switch (source.kind) {
		case "login":
			return `Store the new key with /login ${id}.`;
		case "env":
			return `The key comes from ${source.names.map((n) => `$${n}`).join(", ")}: set the new value (with env-switch, /env reload re-reads the profile).`;
		case "command":
			return `The key comes from \`${source.command}\`, which pi runs for every request: once that command prints the new key, nothing else has to change.`;
		case "literal":
			return "The key is written literally in gateways.json: replace it there, then /reload.";
	}
}

// -- globs ------------------------------------------------------------------------------

export function globToRegExp(glob: string): RegExp {
	const re = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
	return new RegExp(`^${re}$`, "i");
}

function matchesAny(id: string, globs: readonly string[]): boolean {
	return globs.some((g) => globToRegExp(g).test(id));
}

/** `exclude` wins over `include`; an empty `include` lists everything else. */
export function isListed(id: string, gw: Pick<GatewayConfig, "include" | "exclude">): boolean {
	if (matchesAny(id, gw.exclude ?? DEFAULTS.exclude)) return false;
	return !gw.include?.length || matchesAny(id, gw.include);
}

// -- discovery --------------------------------------------------------------------------

/** What a gateway said about one model. Only `id` is certain. */
export interface Discovered {
	id: string;
	contextWindow?: number;
	maxTokens?: number;
	vision?: boolean;
	reasoning?: boolean;
	/** LiteLLM `mode`: "chat", "embedding", "image_generation", ... */
	mode?: string;
	/** USD per million tokens. */
	costInput?: number;
	costOutput?: number;
	costCacheRead?: number;
	costCacheWrite?: number;
}

function num(v: unknown): number | undefined {
	return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined;
}

function rate(v: unknown): number | undefined {
	// Gateways quote USD per token; pi wants USD per million. Rounded so 3e-06 becomes 3, not 2.9999999999999996.
	return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v * 1e6 * 1e6) / 1e6 : undefined;
}

/** `GET <base>/models`: the OpenAI list. vLLM adds `max_model_len`, the context window of the served model. */
export function parseModelsList(json: unknown): Discovered[] {
	const data = isRecord(json) && Array.isArray(json.data) ? json.data : Array.isArray(json) ? json : [];
	const out: Discovered[] = [];
	const seen = new Set<string>();
	for (const item of data) {
		if (!isRecord(item) || typeof item.id !== "string" || !item.id || seen.has(item.id)) continue;
		seen.add(item.id);
		const d: Discovered = { id: item.id };
		const ctx = num(item.max_model_len) ?? num(item.context_length) ?? num(item.context_window);
		if (ctx) d.contextWindow = ctx;
		const max = num(item.max_output_tokens);
		if (max) d.maxTokens = max;
		out.push(d);
	}
	return out;
}

/** `GET <root>/model_group/info` of a LiteLLM proxy: one entry per model name a client may send. */
export function parseModelGroupInfo(json: unknown): Discovered[] | undefined {
	if (!isRecord(json) || !Array.isArray(json.data)) return undefined;
	const out: Discovered[] = [];
	for (const item of json.data) {
		if (!isRecord(item) || typeof item.model_group !== "string" || !item.model_group) continue;
		const d: Discovered = { id: item.model_group };
		const ctx = num(item.max_input_tokens);
		if (ctx) d.contextWindow = ctx;
		const max = num(item.max_output_tokens) ?? num(item.max_tokens);
		if (max) d.maxTokens = max;
		if (typeof item.supports_vision === "boolean") d.vision = item.supports_vision;
		if (typeof item.supports_reasoning === "boolean") d.reasoning = item.supports_reasoning;
		if (typeof item.mode === "string") d.mode = item.mode;
		const cin = rate(item.input_cost_per_token);
		if (cin !== undefined) d.costInput = cin;
		const cout = rate(item.output_cost_per_token);
		if (cout !== undefined) d.costOutput = cout;
		const cread = rate(item.cache_read_input_token_cost) ?? rate(item.input_cost_per_token_cache_hit);
		if (cread !== undefined) d.costCacheRead = cread;
		const cwrite = rate(item.cache_creation_input_token_cost);
		if (cwrite !== undefined) d.costCacheWrite = cwrite;
		out.push(d);
	}
	// A proxy answers with `data: []` for a key without models; anything else that is not model
	// groups (another server's JSON at the same path) is "not LiteLLM".
	return out.length || json.data.length === 0 ? out : undefined;
}

export interface KeyInfo {
	expires?: Date;
	/** "active", "expired", "revoked", ... when the proxy reports it. */
	status?: string;
	alias?: string;
	spend?: number;
	maxBudget?: number;
}

/** `GET <root>/key/info` of a LiteLLM proxy, for the key in the Authorization header. */
export function parseKeyInfo(json: unknown): KeyInfo | undefined {
	const info = isRecord(json) && isRecord(json.info) ? json.info : undefined;
	if (!info) return undefined;
	const out: KeyInfo = {};
	if (typeof info.expires === "string") {
		const d = new Date(info.expires);
		if (!Number.isNaN(d.getTime())) out.expires = d;
	}
	if (typeof info.status === "string") out.status = info.status;
	if (typeof info.key_alias === "string" && info.key_alias) out.alias = info.key_alias;
	if (typeof info.spend === "number") out.spend = info.spend;
	if (typeof info.max_budget === "number") out.maxBudget = info.max_budget;
	return out;
}

export interface FetchResponseLike {
	ok: boolean;
	status: number;
	text(): Promise<string>;
}

export type FetchLike = (url: string, init: { method: "GET"; headers: Record<string, string>; signal: AbortSignal }) => Promise<FetchResponseLike>;

export interface DiscoverDeps {
	fetch: FetchLike;
	/** Resolved key, or undefined to ask without one (open local servers). */
	key?: string;
	/** Resolved extra headers. */
	headers?: Record<string, string>;
	signal: AbortSignal;
}

export interface Discovery {
	models: Discovered[];
	/** Where the metadata came from. */
	source: "litellm" | "models";
	keyInfo?: KeyInfo;
}

/** A request the gateway answered with an error status. `status` 401/403 means the key, not the network. */
export class GatewayHttpError extends Error {
	readonly status: number;
	constructor(status: number, url: string, body: string) {
		super(`HTTP ${status} from ${url}${body ? `: ${body}` : ""}`);
		this.name = "GatewayHttpError";
		this.status = status;
	}
}

async function getJson(url: string, deps: DiscoverDeps): Promise<unknown> {
	const headers: Record<string, string> = { Accept: "application/json", ...deps.headers };
	if (deps.key && !Object.keys(headers).some((h) => h.toLowerCase() === "authorization")) headers.Authorization = `Bearer ${deps.key}`;
	const res = await deps.fetch(url, { method: "GET", headers, signal: deps.signal });
	const text = await res.text();
	if (!res.ok) throw new GatewayHttpError(res.status, url, errorText(text));
	try {
		return JSON.parse(text);
	} catch {
		// A captive portal or a proxy's block page answers 200 with HTML.
		throw new Error(`${url} did not answer with JSON (${text.replace(/\s+/g, " ").trim().slice(0, 80)}); is a proxy or login page in the way?`);
	}
}

/** The message inside an OpenAI-style or LiteLLM-style error body, else the start of the body. */
export function errorText(body: string): string {
	try {
		const j = JSON.parse(body) as unknown;
		if (isRecord(j)) {
			const e = j.error;
			if (typeof e === "string") return e.slice(0, 300);
			if (isRecord(e) && typeof e.message === "string") return e.message.slice(0, 300);
			if (typeof j.detail === "string") return j.detail.slice(0, 300);
			if (typeof j.message === "string") return j.message.slice(0, 300);
		}
	} catch {
		// not JSON
	}
	return body.replace(/\s+/g, " ").trim().slice(0, 200);
}

/**
 * Asks a gateway what it serves. `<base>/models` is the list of ids the key may call. A LiteLLM
 * proxy also says how large each model's context is and when the key expires; those two requests
 * are optional and never fail the discovery.
 */
export async function discover(gw: Pick<GatewayConfig, "kind">, baseUrl: string, deps: DiscoverDeps): Promise<Discovery> {
	const base = trimSlash(baseUrl);
	const root = rootUrl(baseUrl);
	const kind = gw.kind ?? "auto";
	const optional = async <T>(url: string, parse: (json: unknown) => T | undefined): Promise<T | undefined> => {
		if (kind === "openai") return undefined;
		try {
			return parse(await getJson(url, deps));
		} catch {
			return undefined;
		}
	};
	const [list, groups, keyInfo] = await Promise.all([
		getJson(`${base}/models`, deps).then(parseModelsList, (e: unknown) => e as Error),
		optional(`${root}/model_group/info`, parseModelGroupInfo),
		optional(`${root}/key/info`, parseKeyInfo),
	]);
	if (list instanceof Error) {
		// Some proxies are set up without the model list route; the group info names the same models.
		if (groups?.length && !(list instanceof GatewayHttpError && (list.status === 401 || list.status === 403))) {
			return { models: groups, source: "litellm", ...(keyInfo ? { keyInfo } : {}) };
		}
		throw list;
	}
	if (!groups) return { models: list, source: "models" };
	const byId = new Map(groups.map((g) => [g.id, g]));
	const models = list.map((m) => ({ ...m, ...byId.get(m.id) }));
	return { models, source: "litellm", ...(keyInfo ? { keyInfo } : {}) };
}

// -- pi model definitions ---------------------------------------------------------------

/** The subset of pi's `ProviderChatModelConfig` this extension fills in. */
export interface ModelDefinition {
	id: string;
	name: string;
	api?: GatewayApi;
	baseUrl?: string;
	headers?: Record<string, string>;
	reasoning: boolean;
	thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null>>;
	promptCache?: ModelPromptCacheConfig;
	input: ("text" | "image")[];
	inputLimits?: ModelInputLimitsConfig;
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
	contextWindow: number;
	maxTokens: number;
	samplingParams?: Record<string, unknown>;
	samplingParamsByThinkingLevel?: Partial<Record<ThinkingLevel, Record<string, unknown>>>;
	compat?: Record<string, unknown>;
	rank?: number;
	label?: string;
}

/** LiteLLM modes that are chat models; anything else it names (embedding, rerank, ...) is not listed. */
const CHAT_MODES = new Set(["chat", "responses"]);

/**
 * `compat` defaults for endpoints that are not api.openai.com. Pi assumes an unknown URL is OpenAI
 * and sends `store`; gateways in front of other vendors reject or warn about it. Self-hosted
 * servers get `max_tokens`, the one spelling all of them accept; a LiteLLM proxy translates
 * `max_completion_tokens` itself, so pi's default stays.
 */
export function defaultCompat(api: GatewayApi, source: Discovery["source"] | "static", kind: GatewayKind): Record<string, unknown> | undefined {
	if (api !== "openai-completions") return undefined;
	const litellm = kind === "litellm" || (kind === "auto" && source === "litellm");
	return litellm ? { supportsStore: false } : { supportsStore: false, maxTokensField: "max_tokens" };
}

function mergeInputLimits(base: ModelInputLimitsConfig | undefined, next: ModelInputLimitsConfig | undefined): ModelInputLimitsConfig | undefined {
	if (!base) return next ? { ...next, ...(next.images ? { images: { ...next.images, ...(next.images.resize ? { resize: { ...next.images.resize } } : {}) } } : {}) } : undefined;
	if (!next) return base;
	const images =
		base.images || next.images
			? {
					...base.images,
					...next.images,
					...(base.images?.resize || next.images?.resize ? { resize: { ...base.images?.resize, ...next.images?.resize } } : {}),
				}
			: undefined;
	return { ...base, ...next, ...(images ? { images } : {}) };
}

function mergeSamplingByLevel(
	base: Partial<Record<ThinkingLevel, Record<string, unknown>>> | undefined,
	next: Partial<Record<ThinkingLevel, Record<string, unknown>>> | undefined,
): Partial<Record<ThinkingLevel, Record<string, unknown>>> | undefined {
	if (!base && !next) return undefined;
	const out: Partial<Record<ThinkingLevel, Record<string, unknown>>> = {};
	for (const level of THINKING_LEVELS) {
		const a = base?.[level];
		const b = next?.[level];
		if (a || b) out[level] = { ...a, ...b };
	}
	return Object.keys(out).length ? out : undefined;
}

function mergeSettings(base: ModelSettings, next: ModelSettings): ModelSettings {
	const cost = base.cost || next.cost ? { ...base.cost, ...next.cost } : undefined;
	const compat = base.compat || next.compat ? { ...base.compat, ...next.compat } : undefined;
	const headers = base.headers || next.headers ? { ...base.headers, ...next.headers } : undefined;
	const thinkingLevelMap = base.thinkingLevelMap || next.thinkingLevelMap ? { ...base.thinkingLevelMap, ...next.thinkingLevelMap } : undefined;
	const promptCache = base.promptCache || next.promptCache ? { ...base.promptCache, ...next.promptCache } : undefined;
	const samplingParams = base.samplingParams || next.samplingParams ? { ...base.samplingParams, ...next.samplingParams } : undefined;
	const samplingParamsByThinkingLevel = mergeSamplingByLevel(base.samplingParamsByThinkingLevel, next.samplingParamsByThinkingLevel);
	const inputLimits = mergeInputLimits(base.inputLimits, next.inputLimits);
	return {
		...base,
		...next,
		...(cost ? { cost } : {}),
		...(compat ? { compat } : {}),
		...(headers ? { headers } : {}),
		...(thinkingLevelMap ? { thinkingLevelMap } : {}),
		...(promptCache ? { promptCache } : {}),
		...(samplingParams ? { samplingParams } : {}),
		...(samplingParamsByThinkingLevel ? { samplingParamsByThinkingLevel } : {}),
		...(inputLimits ? { inputLimits } : {}),
	};
}

function settingsFor(id: string, gw: GatewayConfig): ModelSettings {
	let merged: ModelSettings = gw.defaults ? mergeSettings({}, gw.defaults) : {};
	const entries = Object.entries(gw.models ?? {});
	// Globs first, in file order, then the exact id: the most specific entry has the last word.
	for (const [pattern, s] of [...entries.filter(([p]) => p !== id && /[*?]/.test(p)), ...entries.filter(([p]) => p === id)]) {
		if (pattern !== id && !globToRegExp(pattern).test(id)) continue;
		merged = mergeSettings(merged, s);
	}
	return merged;
}

/**
 * The models pi should list for a gateway: what it reported, filtered and completed with the
 * config. Without a discovery (`discovered` undefined) the ids named in `models` are listed, so a
 * gateway that is unreachable, or one with `"discover": false`, still has a catalog.
 */
export function toModelDefinitions(
	gw: GatewayConfig,
	discovered: Discovery | undefined,
	env: Record<string, string | undefined> = {},
): ModelDefinition[] {
	const gwApi = gw.api ?? "openai-completions";
	const source = discovered?.source ?? "static";
	const kind = gw.kind ?? "auto";
	const found: Discovered[] = discovered
		? discovered.models
		: Object.keys(gw.models ?? {})
				.filter((id) => !/[*?]/.test(id))
				.map((id) => ({ id }));
	const out: ModelDefinition[] = [];
	for (const d of found) {
		if (!isListed(d.id, gw)) continue;
		if (d.mode && !CHAT_MODES.has(d.mode)) continue;
		const s = settingsFor(d.id, gw);
		const effectiveApi = s.api ?? gwApi;
		const base = defaultCompat(effectiveApi, source, kind);
		const contextWindow = s.contextWindow ?? d.contextWindow ?? DEFAULTS.contextWindow;
		// A server that only reports one window (vLLM's max_model_len) shares it between prompt and
		// answer: asking for all of it as output would leave no room for the prompt.
		const maxTokens = s.maxTokens ?? d.maxTokens ?? Math.min(DEFAULTS.maxTokens, Math.max(1024, Math.floor(contextWindow / 4)));
		const compat = { ...base, ...s.compat };
		const baseUrl = s.baseUrl ? interpolateUrl(s.baseUrl, env) : undefined;
		out.push({
			id: d.id,
			name: s.name ?? d.id,
			...(s.api ? { api: s.api } : {}),
			...(baseUrl ? { baseUrl } : {}),
			...(s.headers && Object.keys(s.headers).length ? { headers: s.headers } : {}),
			reasoning: s.reasoning ?? d.reasoning ?? false,
			...(s.thinkingLevelMap && Object.keys(s.thinkingLevelMap).length ? { thinkingLevelMap: s.thinkingLevelMap } : {}),
			...(s.promptCache && Object.keys(s.promptCache).length ? { promptCache: s.promptCache } : {}),
			input: s.input ?? (d.vision ? ["text", "image"] : ["text"]),
			...(s.inputLimits && Object.keys(s.inputLimits).length ? { inputLimits: s.inputLimits } : {}),
			cost: {
				input: s.cost?.input ?? d.costInput ?? 0,
				output: s.cost?.output ?? d.costOutput ?? 0,
				cacheRead: s.cost?.cacheRead ?? d.costCacheRead ?? 0,
				cacheWrite: s.cost?.cacheWrite ?? d.costCacheWrite ?? 0,
			},
			contextWindow,
			maxTokens: Math.min(maxTokens, contextWindow),
			...(s.samplingParams && Object.keys(s.samplingParams).length ? { samplingParams: s.samplingParams } : {}),
			...(s.samplingParamsByThinkingLevel && Object.keys(s.samplingParamsByThinkingLevel).length
				? { samplingParamsByThinkingLevel: s.samplingParamsByThinkingLevel }
				: {}),
			...(Object.keys(compat).length ? { compat } : {}),
			...(s.rank !== undefined ? { rank: s.rank } : {}),
			...(s.label !== undefined && s.label !== "" ? { label: s.label } : {}),
		});
	}
	return out.sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0) || a.id.localeCompare(b.id));
}

// -- cache ------------------------------------------------------------------------------

export interface CacheEntry {
	/** Base URL the catalog was read from; a changed URL invalidates the entry. */
	baseUrl: string;
	fetchedAt: string;
	source: Discovery["source"];
	models: Discovered[];
	keyExpires?: string;
}

export interface Cache {
	/** Last catalog read from each gateway, by gateway id. */
	catalogs: Record<string, CacheEntry>;
	/** When a startup discovery last failed, by gateway id (ISO time). See `shouldAskAtStartup`. */
	failed: Record<string, string>;
}

export function emptyCache(): Cache {
	return { catalogs: {}, failed: {} };
}

/** Reads the cache file's JSON. Anything malformed is dropped: the cache only ever saves a round trip. */
export function parseCache(raw: unknown): Cache {
	const out = emptyCache();
	if (!isRecord(raw)) return out;
	for (const [id, e] of Object.entries(isRecord(raw.catalogs) ? raw.catalogs : {})) {
		if (!isRecord(e) || typeof e.baseUrl !== "string" || typeof e.fetchedAt !== "string" || !Array.isArray(e.models)) continue;
		const models = e.models.filter((m): m is Discovered => isRecord(m) && typeof m.id === "string");
		out.catalogs[id] = {
			baseUrl: e.baseUrl,
			fetchedAt: e.fetchedAt,
			source: e.source === "litellm" ? "litellm" : "models",
			models,
			...(typeof e.keyExpires === "string" ? { keyExpires: e.keyExpires } : {}),
		};
	}
	for (const [id, at] of Object.entries(isRecord(raw.failed) ? raw.failed : {})) {
		if (typeof at === "string" && !Number.isNaN(new Date(at).getTime())) out.failed[id] = at;
	}
	return out;
}

/** A startup discovery that failed is not repeated for this long: every start would wait for the timeout again. */
export const STARTUP_RETRY_MS = 3_600_000;

/**
 * Whether startup should wait for a gateway's answer. Only when there is no catalog at all (first
 * run, or a changed URL), and not again within an hour of a failed attempt: a machine that is away
 * from the gateway's network must not pay the connect timeout on every start. Everything else is
 * refreshed in the background.
 */
export function shouldAskAtStartup(hasCatalog: boolean, failedAt: string | undefined, now: Date): boolean {
	if (hasCatalog) return false;
	if (!failedAt) return true;
	const t = new Date(failedAt).getTime();
	return Number.isNaN(t) || now.getTime() - t > STARTUP_RETRY_MS;
}

export function cacheEntry(baseUrl: string, d: Discovery, now: Date): CacheEntry {
	return {
		baseUrl,
		fetchedAt: now.toISOString(),
		source: d.source,
		models: d.models,
		...(d.keyInfo?.expires ? { keyExpires: d.keyInfo.expires.toISOString() } : {}),
	};
}

/** The cached catalog as a discovery, when it was read from the same base URL. */
export function fromCache(entry: CacheEntry | undefined, baseUrl: string): Discovery | undefined {
	if (!entry || trimSlash(entry.baseUrl) !== trimSlash(baseUrl)) return undefined;
	const expires = entry.keyExpires ? new Date(entry.keyExpires) : undefined;
	return { models: entry.models, source: entry.source, ...(expires && !Number.isNaN(expires.getTime()) ? { keyInfo: { expires } } : {}) };
}

// -- key expiry -------------------------------------------------------------------------

export function formatDuration(ms: number): string {
	const abs = Math.abs(ms);
	if (abs < 90_000) return "a minute";
	if (abs < 90 * 60_000) return `${Math.round(abs / 60_000)} minutes`;
	if (abs < 36 * 3_600_000) return `${Math.round(abs / 3_600_000)} hours`;
	return `${Math.round(abs / 86_400_000)} days`;
}

/** One line about a key that has expired or is about to, else undefined. */
export function keyExpiryNotice(name: string, info: KeyInfo | undefined, now: Date, warnDays: number): string | undefined {
	if (!info) return undefined;
	if (info.status && info.status !== "active") return `${name}: the gateway reports this key as ${info.status}.`;
	if (!info.expires) return undefined;
	const left = info.expires.getTime() - now.getTime();
	if (left <= 0) return `${name}: the key expired ${formatDuration(left)} ago.`;
	if (warnDays > 0 && left <= warnDays * 86_400_000) return `${name}: the key expires in ${formatDuration(left)} (${info.expires.toISOString().slice(0, 16).replace("T", " ")} UTC).`;
	return undefined;
}

// -- network diagnostics ----------------------------------------------------------------

function envOf(env: Record<string, string | undefined>, name: string): string | undefined {
	return env[name.toLowerCase()]?.trim() || env[name.toUpperCase()]?.trim() || undefined;
}

/**
 * The proxy a request to `url` goes through, or undefined when it connects directly. Follows the
 * rules of the HTTP client pi installs (undici's EnvHttpProxyAgent): `HTTPS_PROXY` / `HTTP_PROXY`
 * by scheme, and `NO_PROXY` entries that are `*`, a host name (which also covers its
 * sub-domains, with or without a leading dot or `*.`) or `host:port`.
 */
export function proxyFor(url: string, env: Record<string, string | undefined>): string | undefined {
	let u: URL;
	try {
		u = new URL(url);
	} catch {
		return undefined;
	}
	const proxy = u.protocol === "https:" ? (envOf(env, "https_proxy") ?? envOf(env, "http_proxy")) : envOf(env, "http_proxy");
	if (!proxy) return undefined;
	const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
	const port = u.port || (u.protocol === "https:" ? "443" : "80");
	for (const raw of (envOf(env, "no_proxy") ?? "").split(/[,\s]+/)) {
		if (!raw) continue;
		if (raw === "*") return undefined;
		const m = /^(.+?)(?::(\d+))?$/.exec(raw.toLowerCase());
		if (!m) continue;
		const name = m[1]!.replace(/^\*?\./, "");
		if (m[2] && m[2] !== port) continue;
		if (host === name || host.endsWith(`.${name}`)) return undefined;
	}
	return proxy;
}

/** A proxy URL without its credentials, safe to show. */
export function redactUrl(url: string): string {
	try {
		const u = new URL(url);
		if (u.username || u.password) {
			u.username = "***";
			u.password = "";
		}
		return u.href.replace(/\/$/, "");
	} catch {
		return url.replace(/\/\/[^@/]*@/, "//***@");
	}
}

function errorChain(e: unknown): { message: string; code?: string }[] {
	const out: { message: string; code?: string }[] = [];
	for (let cur: unknown = e, i = 0; cur && i < 5; i++) {
		const err = cur as { message?: unknown; code?: unknown; cause?: unknown };
		out.push({ message: typeof err.message === "string" ? err.message : String(cur), ...(typeof err.code === "string" ? { code: err.code } : {}) });
		cur = err.cause;
	}
	return out;
}

const TLS_CODES = new Set(["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "SELF_SIGNED_CERT_IN_CHAIN", "DEPTH_ZERO_SELF_SIGNED_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "UNABLE_TO_GET_ISSUER_CERT", "CERT_UNTRUSTED"]);

/**
 * A discovery failure as one line the user can act on. `fetch failed` hides the reason in
 * `error.cause`; behind a corporate network the three usual reasons are an untrusted certificate
 * (a private CA, or TLS inspection), a name that only resolves inside the network, and a proxy
 * that is set for a host that should be reached directly (or the other way round).
 */
export function describeFailure(e: unknown, url: string, env: Record<string, string | undefined>): string {
	if (e instanceof GatewayHttpError) {
		if (e.status === 401 || e.status === 403) return `the gateway rejected the key (${e.message})`;
		if (e.status === 407) return `the proxy asks for authentication (HTTP 407): put the credentials in HTTPS_PROXY, or add the gateway's host to NO_PROXY`;
		return e.message;
	}
	const chain = errorChain(e);
	const codes = chain.map((c) => c.code).filter((c): c is string => !!c);
	const deepest = chain[chain.length - 1]?.message ?? String(e);
	const proxy = proxyFor(url, env);
	const via = proxy ? ` (through proxy ${redactUrl(proxy)}; add the host to NO_PROXY if it is inside your network)` : "";
	if ((e as { name?: string })?.name === "TimeoutError" || (e as { name?: string })?.name === "AbortError") return `no answer in time${via}`;
	const tunnel = /Proxy response \((\d+)\)/.exec(chain.map((c) => c.message).join(" "));
	if (tunnel && proxy) {
		// The usual corporate mistake: an internal gateway sent to the outbound proxy, which does not serve internal names.
		return `proxy ${redactUrl(proxy)} refused to connect to this host (HTTP ${tunnel[1]}): if the gateway is inside your network, add its host name to NO_PROXY`;
	}
	if (codes.some((c) => TLS_CODES.has(c)) || /self.signed|unable to (verify|get).*(certificate|issuer)|certificate/i.test(deepest)) {
		return `the certificate is not trusted (${deepest}): start pi with NODE_EXTRA_CA_CERTS pointing at your organisation's CA bundle (PEM)${proxy ? `; the connection goes through proxy ${redactUrl(proxy)}` : ""}`;
	}
	if (codes.includes("ENOTFOUND") || codes.includes("EAI_AGAIN")) {
		return `the host name does not resolve (${deepest})${proxy ? via : ": are you on the network or VPN that serves it?"}`;
	}
	if (codes.includes("ECONNREFUSED") || codes.includes("ECONNRESET") || codes.includes("ETIMEDOUT") || codes.includes("EHOSTUNREACH") || codes.includes("ENETUNREACH") || codes.some((c) => c.startsWith("UND_ERR"))) {
		return `could not connect (${deepest})${via || ": are you on the network or VPN that serves it?"}`;
	}
	return `${deepest}${via}`;
}
