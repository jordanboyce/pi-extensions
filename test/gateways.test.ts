import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import {
	budgetNotice,
	cacheEntry,
	type ChatModelDefinition,
	defaultCompat,
	describeFailure,
	discover,
	errorText,
	type FetchLike,
	type FetchPostLike,
	formatProbeReport,
	fromCache,
	type GatewayConfig,
	gatewayEnvVars,
	GatewayHttpError,
	interpolateUrl,
	isListed,
	keyExpiryNotice,
	keyHelp,
	keySource,
	parseCache,
	parseKeyInfo,
	parseModelGroupInfo,
	parseModelsList,
	probeGatewayModel,
	proxyFor,
	redactUrl,
	resolveKeySpec,
	rootUrl,
	shouldAskAtStartup,
	STARTUP_RETRY_MS,
	toModelDefinitions,
	validateConfig,
} from "../extensions/gateways/catalog.ts";

describe("config", () => {
	it("accepts a LiteLLM proxy and a self-hosted server", () => {
		const r = validateConfig({
			gateways: {
				litellm: { baseUrl: "https://llm.corp.example/v1", apiKey: "!cat ~/.config/llm/key", kind: "litellm", models: { "claude-*": { compat: { cacheControlFormat: "anthropic" } } } },
				hpc: { baseUrl: "https://hpc.corp.example/v1", apiKey: "$HPC_API_KEY", defaults: { contextWindow: 32768, input: ["text"] } },
			},
			timeoutMs: 5000,
		});
		assert.equal(r.error, undefined);
		assert.equal(Object.keys(r.config!.gateways).length, 2);
	});

	it("names the problem instead of registering a broken provider", () => {
		assert.match(validateConfig([]).error!, /JSON object/);
		assert.match(validateConfig({}).error!, /"gateways" object is required/);
		assert.match(validateConfig({ gateways: { a: {} } }).error!, /gateways\.a\.baseUrl is required/);
		assert.match(validateConfig({ gateways: { "bad id": { baseUrl: "x" } } }).error!, /may only hold/);
		assert.match(validateConfig({ gateways: { openai: { baseUrl: "x" } } }).error!, /provider pi ships with/);
		assert.match(validateConfig({ gateways: { a: { baseUrl: "x", api: "grpc" } } }).error!, /api must be one of/);
		assert.match(validateConfig({ gateways: { a: { baseUrl: "x", kind: "vllm" } } }).error!, /kind must be one of/);
		assert.match(validateConfig({ gateways: { a: { baseUrl: "x", headers: { h: 1 } } } }).error!, /headers must map/);
		assert.match(validateConfig({ gateways: { a: { baseUrl: "x", include: "gpt-*" } } }).error!, /include must be an array/);
		assert.match(validateConfig({ gateways: { a: { baseUrl: "x", defaults: { contextWindow: "32k" } } } }).error!, /contextWindow must be a positive integer/);
		assert.match(validateConfig({ gateways: { a: { baseUrl: "x", models: { m: { input: ["audio"] } } } } }).error!, /input must be a list/);
		assert.match(validateConfig({ gateways: { a: { baseUrl: "x", models: { m: { cost: { input: -1 } } } } } }).error!, /non-negative/);
		assert.match(validateConfig({ gateways: {}, timeoutMs: 0 }).error!, /timeoutMs/);
	});
});

describe("urls and keys", () => {
	it("fills ${VAR} into a base URL and refuses a half-built one", () => {
		assert.equal(interpolateUrl(" https://${HOST}/v1 ", { HOST: "llm.corp.example" }), "https://llm.corp.example/v1");
		assert.throws(() => interpolateUrl("https://${HOST}/v1", {}), /\$\{HOST\} is not set/);
	});

	it("finds the server root for LiteLLM's management routes", () => {
		assert.equal(rootUrl("https://llm.corp.example/v1"), "https://llm.corp.example");
		assert.equal(rootUrl("https://llm.corp.example/v1/"), "https://llm.corp.example");
		assert.equal(rootUrl("https://corp.example/llm/v1"), "https://corp.example/llm");
		assert.equal(rootUrl("http://localhost:4000"), "http://localhost:4000");
	});

	it("says where a key comes from without reading it", () => {
		assert.deepEqual(keySource(undefined), { kind: "login" });
		assert.deepEqual(keySource("sk-literal"), { kind: "literal" });
		assert.deepEqual(keySource("$LITELLM_API_KEY"), { kind: "env", names: ["LITELLM_API_KEY"] });
		assert.deepEqual(keySource("${A}-${B}"), { kind: "env", names: ["A", "B"] });
		assert.deepEqual(keySource("!cat ~/.key"), { kind: "command", command: "cat ~/.key" });
		assert.deepEqual(keySource("price$$USD"), { kind: "literal" }, "$$ is a literal dollar, not a variable");
	});

	it("resolves a key the way pi does per request", async () => {
		const ran: string[] = [];
		const deps = {
			env: { KEY: "from-env", EMPTY: "" },
			run: async (line: string) => {
				ran.push(line);
				return "  from-command\n";
			},
		};
		assert.equal(await resolveKeySpec("literal", deps), "literal");
		assert.equal(await resolveKeySpec("$KEY", deps), "from-env");
		assert.equal(await resolveKeySpec("Bearer ${KEY}", deps), "Bearer from-env");
		assert.equal(await resolveKeySpec("a$$b$!c", deps), "a$b!c");
		assert.equal(await resolveKeySpec("$MISSING", deps), undefined);
		assert.equal(await resolveKeySpec(undefined, deps), undefined);
		assert.equal(await resolveKeySpec("!token-cli print", deps), "from-command");
		assert.deepEqual(ran, ["token-cli print"]);
	});

	it("tells the user how this gateway's key is replaced", () => {
		assert.match(keyHelp("llm", undefined), /\/login llm/);
		assert.match(keyHelp("llm", "$LITELLM_API_KEY"), /\$LITELLM_API_KEY.*\/env reload/);
		assert.match(keyHelp("llm", "!cat ~/.key"), /`cat ~\/\.key`.*nothing else has to change/);
		assert.match(keyHelp("llm", "sk-literal"), /gateways\.json/);
	});
});

describe("what a gateway reports", () => {
	it("reads an OpenAI model list, and vLLM's context window", () => {
		assert.deepEqual(parseModelsList({ object: "list", data: [{ id: "a", object: "model" }, { id: "qwen", max_model_len: 32768, root: "/m/qwen" }, { id: "a" }, { object: "model" }, "junk"] }), [
			{ id: "a" },
			{ id: "qwen", contextWindow: 32768 },
		]);
		assert.deepEqual(parseModelsList({ error: "nope" }), []);
		assert.deepEqual(parseModelsList([{ id: "bare-array" }]), [{ id: "bare-array" }]);
	});

	it("reads LiteLLM model groups: windows, vision, reasoning, mode and prices per million", () => {
		const groups = parseModelGroupInfo({
			data: [
				{ model_group: "claude", providers: ["bedrock"], max_input_tokens: 200000.0, max_output_tokens: 64000.0, input_cost_per_token: 3e-6, output_cost_per_token: 1.5e-5, mode: "chat", supports_vision: true, supports_reasoning: true },
				{ model_group: "embed", max_input_tokens: 8191, mode: "embedding", input_cost_per_token: 2e-8 },
				{ model_group: "bare", max_input_tokens: null, max_output_tokens: null, mode: null },
				{ providers: ["x"] },
			],
		});
		assert.deepEqual(groups, [
			{ id: "claude", contextWindow: 200000, maxTokens: 64000, vision: true, reasoning: true, mode: "chat", costInput: 3, costOutput: 15 },
			{ id: "embed", contextWindow: 8191, mode: "embedding", costInput: 0.02 },
			{ id: "bare" },
		]);
	});

	it("does not mistake another server's JSON for LiteLLM", () => {
		assert.equal(parseModelGroupInfo({ detail: "Not Found" }), undefined);
		assert.equal(parseModelGroupInfo({ data: [{ id: "x" }] }), undefined);
		assert.deepEqual(parseModelGroupInfo({ data: [] }), [], "a proxy with no models for this key is still a proxy");
	});

	it("reads a key's expiry and budget", () => {
		const info = parseKeyInfo({ key: "sk-...", info: { key_alias: "laptop", spend: 12.5, max_budget: 100, expires: "2026-12-07T00:00:00Z", status: "active" } });
		assert.equal(info!.expires!.toISOString(), "2026-12-07T00:00:00.000Z");
		assert.deepEqual({ ...info, expires: undefined }, { expires: undefined, status: "active", alias: "laptop", spend: 12.5, maxBudget: 100 });
		assert.deepEqual(parseKeyInfo({ info: { expires: null } }), {});
		assert.equal(parseKeyInfo({ detail: "Not Found" }), undefined);
	});

	it("pulls the message out of the usual error bodies", () => {
		assert.equal(errorText('{"error":{"message":"Authentication Error - Expired Key.","type":"expired_key"}}'), "Authentication Error - Expired Key.");
		assert.equal(errorText('{"error":"Unauthorized"}'), "Unauthorized");
		assert.equal(errorText('{"detail":"Not Found"}'), "Not Found");
		assert.equal(errorText("<html>  Access\n denied </html>"), "<html> Access denied </html>");
	});
});

describe("models pi is told about", () => {
	const litellm = {
		source: "litellm" as const,
		models: [
			{ id: "claude-sonnet", contextWindow: 200000, maxTokens: 64000, vision: true, reasoning: true, mode: "chat", costInput: 3, costOutput: 15 },
			{ id: "text-embedding-3-small", mode: "embedding" },
			{ id: "whisper-1" },
			{ id: "bare" },
		],
	};

	it("lists chat models with the gateway's numbers and drops the rest", () => {
		const defs = toModelDefinitions({ baseUrl: "x" }, litellm);
		assert.deepEqual(
			defs.map((d) => d.id),
			["bare", "claude-sonnet"],
		);
		assert.deepEqual(defs[1], {
			id: "claude-sonnet",
			name: "claude-sonnet",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200000,
			maxTokens: 64000,
			compat: { supportsStore: false },
		});
		assert.deepEqual({ ...defs[0], compat: undefined, cost: undefined }, { id: "bare", name: "bare", reasoning: false, input: ["text"], cost: undefined, contextWindow: 128000, maxTokens: 16384, compat: undefined });
	});

	it("leaves room for the prompt when a server reports one shared window", () => {
		const defs = toModelDefinitions({ baseUrl: "x", kind: "openai" }, { source: "models", models: [{ id: "qwen", contextWindow: 32768 }, { id: "tiny", contextWindow: 2048 }] }) as ChatModelDefinition[];
		assert.equal(defs[0]!.maxTokens, 8192);
		assert.equal(defs[1]!.maxTokens, 1024);
		assert.deepEqual(defs[0]!.compat, { supportsStore: false, maxTokensField: "max_tokens" });
	});

	it("applies defaults, then globs in file order, then the exact id", () => {
		const gw: GatewayConfig = {
			baseUrl: "x",
			defaults: { contextWindow: 50000, cost: { input: 1 } },
			models: {
				"claude-*": { compat: { cacheControlFormat: "anthropic" }, maxTokens: 8000 },
				"claude-sonnet": { name: "Sonnet", maxTokens: 9000, cost: { output: 2 } },
				"*": { reasoning: false },
			},
		};
		const [def] = toModelDefinitions(gw, { source: "litellm", models: [{ id: "claude-sonnet", contextWindow: 200000, reasoning: true, costInput: 3 }] }) as ChatModelDefinition[];
		assert.equal(def!.name, "Sonnet");
		assert.equal(def!.contextWindow, 50000, "a configured value beats what the gateway reports");
		assert.equal(def!.maxTokens, 9000, "the exact id has the last word");
		assert.equal(def!.reasoning, false);
		assert.deepEqual(def!.cost, { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 });
		assert.deepEqual(def!.compat, { supportsStore: false, cacheControlFormat: "anthropic" });
	});

	it("honours include and exclude, with a default exclude for non-chat models", () => {
		assert.equal(isListed("text-embedding-3-small", {}), false);
		assert.equal(isListed("bge-reranker-v2", {}), false);
		assert.equal(isListed("text-embedding-3-small", { exclude: [] }), true);
		assert.equal(isListed("gpt-5", { include: ["claude-*"] }), false);
		assert.equal(isListed("claude-opus", { include: ["claude-*"], exclude: ["*opus*"] }), false);
		assert.equal(isListed("Claude-Sonnet", { include: ["claude-*"] }), true);
	});

	it("falls back to the ids named in the config when the gateway was never reached", () => {
		const gw: GatewayConfig = { baseUrl: "x", models: { "qwen3-coder": { contextWindow: 65536 }, "claude-*": { reasoning: true } } };
		const defs = toModelDefinitions(gw, undefined) as ChatModelDefinition[];
		assert.deepEqual(
			defs.map((d) => [d.id, d.contextWindow]),
			[["qwen3-coder", 65536]],
		);
		assert.deepEqual(toModelDefinitions({ baseUrl: "x" }, undefined), []);
	});

	it("only sets compat for the chat-completions protocol", () => {
		assert.equal(defaultCompat("anthropic-messages", "models", "auto"), undefined);
		assert.equal(defaultCompat("google-generative-ai", "models", "auto"), undefined);
		assert.deepEqual(defaultCompat("openai-completions", "static", "litellm"), { supportsStore: false });
		assert.deepEqual(defaultCompat("openai-completions", "static", "auto"), { supportsStore: false, maxTokensField: "max_tokens" });
	});

	it("validates pi 1.9-1.12 gateway and model fields and rejects bad values", () => {
		const ok = validateConfig({
			gateways: {
				"inl-litellm": {
					baseUrl: "https://litellm.inl.example/v1",
					apiKey: "$INL_LITELLM_API_KEY",
					kind: "litellm",
					authHeader: true,
					defaultModel: "claude-sonnet-5-6",
					defaults: {
						label: "INL LiteLLM",
						promptCache: { short: 300 },
						inputLimits: { maxRequestBytes: 20_000_000, images: { resize: { maxWidth: 1568, maxHeight: 1568, maxBytes: 524288, jpegQuality: 80 }, maxPerMessage: 4 } },
					},
					models: {
						"qwen3-*": {
							reasoning: true,
							thinkingLevelMap: { minimal: null, xhigh: "xhigh" },
							samplingParams: { temperature: 0.7 },
							samplingParamsByThinkingLevel: { off: { temperature: 0.2 }, high: { temperature: 1.0, top_k: 20 } },
							rank: 1,
						},
						"claude-sonnet-5-6": {
							api: "anthropic-messages",
							baseUrl: "https://${LITELLM_HOST}/anthropic",
							headers: { "X-Team": "agentic" },
							rank: 0,
							label: "INL primary",
						},
					},
				},
			},
		});
		assert.equal(ok.error, undefined);
		assert.match(validateConfig({ gateways: { radius: { baseUrl: "x" } } }).error!, /provider pi ships with/);
		assert.match(validateConfig({ gateways: { "google-ai-ultra": { baseUrl: "x" } } }).error!, /provider pi ships with/);
		assert.match(validateConfig({ gateways: { a: { baseUrl: "x", defaultModel: "   " } } }).error!, /defaultModel must be a non-empty string/);
		assert.match(validateConfig({ gateways: { a: { baseUrl: "x", authHeader: "yes" } } }).error!, /authHeader must be true or false/);
		assert.match(validateConfig({ gateways: { a: { baseUrl: "x", models: { m: { api: "grpc" } } } } }).error!, /api must be one of/);
		assert.match(validateConfig({ gateways: { a: { baseUrl: "x", models: { m: { thinkingLevelMap: { turbo: "high" } } } } } }).error!, /not a known thinking level/);
		assert.match(validateConfig({ gateways: { a: { baseUrl: "x", models: { m: { thinkingLevelMap: { low: "" } } } } } }).error!, /non-empty string or null/);
		assert.match(validateConfig({ gateways: { a: { baseUrl: "x", models: { m: { promptCache: { medium: 60 } } } } } }).error!, /must be "short" or "long"/);
		assert.match(validateConfig({ gateways: { a: { baseUrl: "x", models: { m: { promptCache: { short: 0 } } } } } }).error!, /positive integer/);
		assert.match(validateConfig({ gateways: { a: { baseUrl: "x", models: { m: { samplingParamsByThinkingLevel: { high: "bad" } } } } } }).error!, /must be an object/);
		assert.match(validateConfig({ gateways: { a: { baseUrl: "x", models: { m: { inputLimits: { images: { resize: { jpegQuality: 101 } } } } } } } }).error!, /between 1 and 100/);
		assert.match(validateConfig({ gateways: { a: { baseUrl: "x", models: { m: { rank: "first" } } } } }).error!, /finite number/);
		assert.match(validateConfig({ gateways: { a: { baseUrl: "x", models: { m: { label: 42 } } } } }).error!, /label must be a string/);
	});

	it("parses LiteLLM cache read/write costs and max_tokens fallback, and forwards pi 1.9-1.12 fields", () => {
		const groups = parseModelGroupInfo({
			data: [
				{
					model_group: "claude-sonnet",
					max_input_tokens: 200000,
					max_tokens: 32000,
					input_cost_per_token: 3e-6,
					output_cost_per_token: 1.5e-5,
					cache_read_input_token_cost: 3e-7,
					cache_creation_input_token_cost: 3.75e-6,
					mode: "chat",
					supports_vision: true,
					supports_reasoning: true,
				},
				{
					model_group: "qwen3-coder",
					max_input_tokens: 131072,
					max_output_tokens: 16384,
					input_cost_per_token_cache_hit: 1e-7,
					mode: "chat",
					supports_reasoning: true,
				},
			],
		});
		assert.equal(groups![0]!.maxTokens, 32000);
		assert.equal(groups![0]!.costCacheRead, 0.3);
		assert.equal(groups![0]!.costCacheWrite, 3.75);
		assert.equal(groups![1]!.costCacheRead, 0.1);

		const gw: GatewayConfig = {
			baseUrl: "https://litellm.inl.example/v1",
			kind: "litellm",
			defaults: {
				label: "INL",
				headers: { "X-Gateway": "inl" },
				samplingParams: { temperature: 0.7 },
				samplingParamsByThinkingLevel: { off: { temperature: 0.2, top_p: 0.8 } },
				inputLimits: { images: { resize: { maxWidth: 1568, jpegQuality: 80 } } },
			},
			models: {
				"qwen3-*": {
					rank: 2,
					label: "self-hosted",
					thinkingLevelMap: { minimal: null, xhigh: "xhigh" },
					samplingParamsByThinkingLevel: { off: { top_p: 0.9 }, high: { top_k: 20 } },
				},
				"claude-sonnet": {
					api: "anthropic-messages",
					baseUrl: "https://${HOST}/anthropic",
					headers: { "X-Model": "claude" },
					promptCache: { short: 300 },
					inputLimits: { images: { resize: { maxHeight: 1568 }, maxPerMessage: 4 } },
					rank: 0,
					label: "primary",
				},
			},
		};
		const defs = toModelDefinitions(gw, { source: "litellm", models: groups! }, { HOST: "litellm.inl.example" }) as ChatModelDefinition[];
		assert.deepEqual(
			defs.map((d) => d.id),
			["claude-sonnet", "qwen3-coder"],
			"models sort by rank first, then id",
		);
		const claude = defs[0]!;
		assert.equal(claude.api, "anthropic-messages");
		assert.equal(claude.baseUrl, "https://litellm.inl.example/anthropic");
		assert.equal(claude.compat, undefined, "per-model anthropic-messages override drops openai-completions defaultCompat");
		assert.deepEqual(claude.headers, { "X-Gateway": "inl", "X-Model": "claude" });
		assert.deepEqual(claude.promptCache, { short: 300 });
		assert.deepEqual(claude.inputLimits, { images: { resize: { maxWidth: 1568, maxHeight: 1568, jpegQuality: 80 }, maxPerMessage: 4 } });
		assert.deepEqual(claude.cost, { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 });
		assert.equal(claude.rank, 0);
		assert.equal(claude.label, "primary");

		const qwen = defs[1]!;
		assert.equal(qwen.rank, 2);
		assert.equal(qwen.label, "self-hosted");
		assert.deepEqual(qwen.thinkingLevelMap, { minimal: null, xhigh: "xhigh" });
		assert.deepEqual(qwen.samplingParams, { temperature: 0.7 });
		assert.deepEqual(qwen.samplingParamsByThinkingLevel, { off: { temperature: 0.2, top_p: 0.9 }, high: { top_k: 20 } });
	});
});

describe("cache", () => {
	const now = new Date("2026-11-30T12:00:00Z");

	it("round-trips a catalog and its key expiry", () => {
		const d = { source: "litellm" as const, models: [{ id: "a", contextWindow: 1000 }], keyInfo: { expires: new Date("2026-12-07T00:00:00Z") } };
		const entry = cacheEntry("https://llm.corp.example/v1", d, now);
		const cache = parseCache(JSON.parse(JSON.stringify({ catalogs: { llm: entry }, failed: { hpc: now.toISOString(), junk: "not a date" } })));
		assert.deepEqual(fromCache(cache.catalogs.llm, "https://llm.corp.example/v1/"), d);
		assert.deepEqual(cache.failed, { hpc: now.toISOString() });
	});

	it("ignores a catalog read from another URL, and a damaged file", () => {
		const entry = cacheEntry("https://old.example/v1", { source: "models", models: [] }, now);
		assert.equal(fromCache(entry, "https://new.example/v1"), undefined);
		assert.deepEqual(parseCache("garbage"), { catalogs: {}, failed: {} });
		assert.deepEqual(parseCache({ catalogs: { a: { baseUrl: 1 } }, failed: [] }), { catalogs: {}, failed: {} });
	});

	it("waits at startup only for a gateway with no catalog, and not again right after a failure", () => {
		assert.equal(shouldAskAtStartup(true, undefined, now), false);
		assert.equal(shouldAskAtStartup(false, undefined, now), true);
		assert.equal(shouldAskAtStartup(false, new Date(now.getTime() - 60_000).toISOString(), now), false);
		assert.equal(shouldAskAtStartup(false, new Date(now.getTime() - STARTUP_RETRY_MS - 1).toISOString(), now), true);
	});
});

describe("key expiry", () => {
	const now = new Date("2026-11-30T12:00:00Z");
	it("warns inside the window, reports an expired key, and stays quiet otherwise", () => {
		assert.match(keyExpiryNotice("Work", { expires: new Date("2026-12-02T12:00:00Z") }, now, 3)!, /Work: the key expires in 2 days \(2026-12-02 12:00 UTC\)/);
		assert.match(keyExpiryNotice("Work", { expires: new Date("2026-11-30T15:00:00Z") }, now, 3)!, /expires in 3 hours/);
		assert.match(keyExpiryNotice("Work", { expires: new Date("2026-11-29T12:00:00Z") }, now, 3)!, /expired 24 hours ago/);
		assert.match(keyExpiryNotice("Work", { status: "revoked" }, now, 3)!, /reports this key as revoked/);
		assert.equal(keyExpiryNotice("Work", { expires: new Date("2026-12-30T12:00:00Z") }, now, 3), undefined);
		assert.equal(keyExpiryNotice("Work", { expires: new Date("2026-12-02T12:00:00Z") }, now, 0), undefined, "0 turns the early warning off");
		assert.equal(keyExpiryNotice("Work", undefined, now, 3), undefined);
	});
});

describe("network diagnostics", () => {
	const env = { HTTPS_PROXY: "http://user:pw@proxy.corp.example:8080", NO_PROXY: "localhost,.corp.example,*.lab.example,hpc.example:8443" };

	it("follows HTTPS_PROXY and NO_PROXY like pi's HTTP client", () => {
		assert.equal(proxyFor("https://api.example.com/v1", env), env.HTTPS_PROXY);
		assert.equal(proxyFor("https://llm.corp.example/v1", env), undefined);
		assert.equal(proxyFor("https://corp.example/v1", env), undefined);
		assert.equal(proxyFor("https://a.b.lab.example/", env), undefined);
		assert.equal(proxyFor("https://hpc.example:8443/v1", env), undefined);
		assert.equal(proxyFor("https://hpc.example/v1", env), env.HTTPS_PROXY, "the port in NO_PROXY has to match");
		assert.equal(proxyFor("https://notcorp.example/", env), env.HTTPS_PROXY);
		assert.equal(proxyFor("http://plain.example/", env), undefined, "HTTPS_PROXY does not cover http URLs");
		assert.equal(proxyFor("http://plain.example/", { http_proxy: "http://p:1" }), "http://p:1");
		assert.equal(proxyFor("https://x.example/", { https_proxy: "http://p:1", no_proxy: "*" }), undefined);
		assert.equal(proxyFor("not a url", env), undefined);
	});

	it("never shows proxy credentials", () => {
		assert.equal(redactUrl("http://user:pw@proxy.corp.example:8080"), "http://***@proxy.corp.example:8080");
		assert.equal(redactUrl("http://proxy.corp.example:8080/"), "http://proxy.corp.example:8080");
	});

	const cause = (message: string, code?: string) => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(message), code ? { code } : {}) });

	it("turns `fetch failed` into the reason and the fix", () => {
		const url = "https://llm.corp.example/v1";
		assert.match(describeFailure(cause("unable to verify the first certificate", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"), url, {}), /certificate is not trusted.*NODE_EXTRA_CA_CERTS/);
		assert.match(describeFailure(cause("self-signed certificate in certificate chain", "SELF_SIGNED_CERT_IN_CHAIN"), url, {}), /NODE_EXTRA_CA_CERTS/);
		assert.match(describeFailure(cause("getaddrinfo ENOTFOUND llm.corp.example", "ENOTFOUND"), url, {}), /does not resolve.*network or VPN/);
		assert.match(describeFailure(cause("connect ECONNREFUSED 10.0.0.5:443", "ECONNREFUSED"), url, {}), /could not connect.*network or VPN/);
		assert.match(describeFailure(Object.assign(new Error("timeout"), { name: "TimeoutError" }), url, {}), /no answer in time/);
	});

	it("points at NO_PROXY when an internal gateway was sent to the outbound proxy", () => {
		const outside = { HTTPS_PROXY: "http://proxy.corp.example:8080" };
		assert.match(describeFailure(cause("Proxy response (403) !== 200 when HTTP Tunneling"), "https://llm.internal.example/v1", outside), /proxy http:\/\/proxy\.corp\.example:8080 refused.*HTTP 403.*NO_PROXY/);
		assert.match(describeFailure(cause("connect ETIMEDOUT", "ETIMEDOUT"), "https://llm.internal.example/v1", outside), /through proxy.*NO_PROXY/);
	});

	it("separates a refused key from a network problem", () => {
		assert.match(describeFailure(new GatewayHttpError(401, "https://x/v1/models", "Expired Key"), "https://x/v1", {}), /rejected the key.*Expired Key/);
		assert.match(describeFailure(new GatewayHttpError(407, "https://x/v1/models", ""), "https://x/v1", {}), /proxy asks for authentication/);
		assert.match(describeFailure(new GatewayHttpError(503, "https://x/v1/models", "down"), "https://x/v1", {}), /HTTP 503/);
	});
});

describe("discovery against a local server", () => {
	let server: Server;
	let base = "";
	let mode: "litellm" | "vllm" | "litellm-no-list" | "html" = "litellm";
	const seen: { path: string; auth?: string; extra?: string }[] = [];

	before(async () => {
		server = createServer((req, res) => {
			const path = new URL(req.url ?? "/", "http://x").pathname;
			seen.push({ path, auth: req.headers.authorization, extra: req.headers["x-team"] as string | undefined });
			const json = (status: number, body: unknown) => {
				res.writeHead(status, { "content-type": "application/json" });
				res.end(JSON.stringify(body));
			};
			if (req.headers.authorization !== "Bearer good") return json(401, { error: { message: "Authentication Error - Expired Key.", type: "expired_key", code: "401" } });
			if (mode === "html") {
				res.writeHead(200, { "content-type": "text/html" });
				return res.end("<html><body>Sign in to continue</body></html>");
			}
			if (path === "/v1/models") {
				if (mode === "litellm-no-list") return json(404, { detail: "Not Found" });
				return json(200, { object: "list", data: mode === "vllm" ? [{ id: "qwen", max_model_len: 32768 }] : [{ id: "claude" }, { id: "embed" }, { id: "unlisted-in-groups" }] });
			}
			if (mode !== "vllm" && path === "/model_group/info") {
				return json(200, { data: [{ model_group: "claude", max_input_tokens: 200000, max_output_tokens: 64000, mode: "chat", supports_vision: true }, { model_group: "embed", mode: "embedding" }] });
			}
			if (mode !== "vllm" && path === "/key/info") return json(200, { key: "x", info: { expires: "2026-12-07T00:00:00Z" } });
			return json(404, { detail: "Not Found" });
		});
		await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
		base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
	});

	after(async () => {
		await new Promise<void>((done) => server.close(() => done()));
	});

	const deps = (key: string | undefined, headers?: Record<string, string>) => ({ fetch: fetch as unknown as FetchLike, key, headers, signal: AbortSignal.timeout(5000) });

	it("merges the model list with LiteLLM's model info and the key's expiry", async () => {
		mode = "litellm";
		seen.length = 0;
		const d = await discover({}, base, deps("good", { "X-Team": "infra" }));
		assert.equal(d.source, "litellm");
		assert.deepEqual(d.models, [{ id: "claude", contextWindow: 200000, maxTokens: 64000, vision: true, mode: "chat" }, { id: "embed", mode: "embedding" }, { id: "unlisted-in-groups" }]);
		assert.equal(d.keyInfo!.expires!.toISOString(), "2026-12-07T00:00:00.000Z");
		assert.deepEqual(seen.map((s) => s.path).sort(), ["/key/info", "/model_group/info", "/v1/models"]);
		assert.ok(seen.every((s) => s.auth === "Bearer good" && s.extra === "infra"));
		assert.deepEqual(
			toModelDefinitions({ baseUrl: base }, d).map((m) => m.id),
			["claude", "unlisted-in-groups"],
		);
	});

	it("reads a plain OpenAI-compatible server and does not probe it when told its kind", async () => {
		mode = "vllm";
		seen.length = 0;
		const auto = await discover({}, base, deps("good"));
		assert.deepEqual(auto, { models: [{ id: "qwen", contextWindow: 32768 }], source: "models" });
		seen.length = 0;
		await discover({ kind: "openai" }, base, deps("good"));
		assert.deepEqual(
			seen.map((s) => s.path),
			["/v1/models"],
		);
	});

	it("uses the model groups when the proxy has no list route", async () => {
		mode = "litellm-no-list";
		const d = await discover({}, base, deps("good"));
		assert.equal(d.source, "litellm");
		assert.deepEqual(
			d.models.map((m) => m.id),
			["claude", "embed"],
		);
	});

	it("reports a refused key as such, with the proxy's own words", async () => {
		mode = "litellm";
		await assert.rejects(discover({}, base, deps("stale")), (e: unknown) => {
			assert.ok(e instanceof GatewayHttpError);
			assert.equal(e.status, 401);
			assert.match(describeFailure(e, base, {}), /rejected the key.*Expired Key/);
			return true;
		});
	});

	it("notices a login page answering in place of the API", async () => {
		mode = "html";
		await assert.rejects(discover({ kind: "openai" }, base, deps("good")), /did not answer with JSON.*proxy or login page/);
	});

	it("reports a server that is not there", async () => {
		// A port that was just released: nothing listens there, and fetch does not refuse it up front.
		const probe = createServer();
		await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
		const port = (probe.address() as AddressInfo).port;
		await new Promise<void>((done) => probe.close(() => done()));
		const dead = `http://127.0.0.1:${port}/v1`;
		await assert.rejects(discover({ kind: "openai" }, dead, deps("good")), (e: unknown) => {
			assert.match(describeFailure(e, dead, {}), /could not connect/);
			return true;
		});
	});
});

describe("presets, mixed models, budget alerts, and live probe", () => {
	it("expands named presets underneath explicit overrides and validates mixed classifier/image entries", () => {
		const valid = validateConfig({
			$schema: "./schemas/gateways.schema.json",
			warnBudgetPercent: 85,
			gateways: {
				hpc: {
					baseUrl: "https://${HPC_HOST}/v1",
					apiKey: "$HPC_KEY",
					headers: { "X-Env": "$EXTRA_HDR" },
					kind: "openai",
					models: {
						"qwen3-coder": { preset: "vllm-qwen3", samplingParams: { temperature: 0.5 } },
						"judge-v1": { type: "classifier", api: "llama-cpp-classify", contextWindow: 32768 },
						"flux-v1": { type: "image", api: "openrouter-images", output: ["image"] },
					},
				},
			},
		});
		assert.equal(valid.error, undefined);
		assert.match(validateConfig({ gateways: { a: { baseUrl: "x", models: { m: { preset: "unknown" } } } } }).error ?? "", /preset must be one of/);
		assert.match(validateConfig({ gateways: { a: { baseUrl: "x", models: { "clf-*": { type: "classifier", api: "llama-cpp-classify" } } } } }).error ?? "", /exact model id, not a glob/);
		assert.match(validateConfig({ gateways: { a: { baseUrl: "x", models: { clf: { type: "classifier" } } } } }).error ?? "", /api is required/);
		assert.match(validateConfig({ gateways: {}, warnBudgetPercent: 101 }).error ?? "", /between 0 and 100/);

		const gw = valid.config!.gateways.hpc!;
		assert.deepEqual(gatewayEnvVars(gw).sort(), ["EXTRA_HDR", "HPC_HOST", "HPC_KEY"]);

		const defs = toModelDefinitions(gw, { source: "models", models: [{ id: "qwen3-coder", contextWindow: 131072 }] });
		const qwen = defs.find((d) => d.id === "qwen3-coder")!;
		assert.equal(qwen.type, undefined);
		if (!qwen.type) {
			assert.equal(qwen.reasoning, true);
			assert.deepEqual(qwen.samplingParams, { temperature: 0.5, top_p: 0.8 }, "explicit field overrides preset per key");
			assert.deepEqual(qwen.compat, {
				supportsStore: false,
				maxTokensField: "max_tokens",
				thinkingFormat: "qwen-chat-template",
				thinkingTokenBudgetField: "thinking_token_budget",
			});
		}
		const clf = defs.find((d) => d.id === "judge-v1")!;
		assert.equal(clf.type, "classifier");
		assert.equal(clf.api, "llama-cpp-classify");
		const img = defs.find((d) => d.id === "flux-v1")!;
		assert.equal(img.type, "image");
		assert.deepEqual(img.type === "image" ? img.output : [], ["image"]);
	});

	it("warns on LiteLLM budget thresholds and preserves spend/budget in cache", () => {
		assert.equal(budgetNotice("INL", { spend: 50, maxBudget: 100 }, 80), undefined);
		assert.match(budgetNotice("INL", { spend: 82.5, maxBudget: 100 }, 80) ?? "", /83% \(\$82\.50 of \$100\.00\)/);
		assert.match(budgetNotice("INL", { spend: 105, maxBudget: 100 }, 80) ?? "", /exhausted/);
		assert.equal(budgetNotice("INL", { spend: 105, maxBudget: 100 }, 0), undefined);

		const now = new Date("2026-12-27T12:00:00Z");
		const entry = cacheEntry("https://llm.inl.example/v1", { source: "litellm", models: [], keyInfo: { spend: 42.25, maxBudget: 100 } }, now);
		const parsed = parseCache(JSON.parse(JSON.stringify({ catalogs: { inl: entry }, failed: {} })));
		const restored = fromCache(parsed.catalogs.inl, "https://llm.inl.example/v1");
		assert.equal(restored?.keyInfo?.spend, 42.25);
		assert.equal(restored?.keyInfo?.maxBudget, 100);
	});

	it("probes OpenAI-compatible and Anthropic endpoints and emits actionable compat hints", async () => {
		const calls: Array<{ url: string; body: Record<string, unknown>; headers: Record<string, string> }> = [];
		const mockPost: FetchPostLike = async (url, init) => {
			const body = JSON.parse(init.body) as Record<string, unknown>;
			calls.push({ url, body, headers: init.headers });
			if (url.endsWith("/chat/completions") && "max_completion_tokens" in body) {
				return { ok: false, status: 400, text: async () => '{"error":{"message":"max_completion_tokens is not supported"}}' };
			}
			if (url.endsWith("/chat/completions") && "tools" in body && body.model === "no-tools") {
				return { ok: false, status: 400, text: async () => '{"error":{"message":"auto tool choice requires --enable-auto-tool-choice"}}' };
			}
			if (url.endsWith("/messages") && !init.headers.Authorization) {
				return { ok: false, status: 401, text: async () => '{"error":"Bearer token required"}' };
			}
			return {
				ok: true,
				status: 200,
				text: async () => JSON.stringify(body.model === "no-usage" ? { choices: [] } : { choices: [], usage: { prompt_tokens: 4, completion_tokens: 1 } }),
			};
		};

		const fallback = await probeGatewayModel("https://hpc.inl.example/v1", "openai-completions", "qwen3-coder", {
			fetch: mockPost,
			key: "k",
			signal: AbortSignal.timeout(5000),
			env: {},
		});
		assert.equal(fallback.ok, true);
		assert.equal(fallback.maxTokensField, "max_tokens");
		assert.equal(fallback.toolsAccepted, true);
		assert.equal(fallback.usageReported, true);
		assert.match(formatProbeReport("hpc", fallback), /maxTokensField.*max_tokens/);

		const noTools = await probeGatewayModel("https://hpc.inl.example/v1", "openai-completions", "no-tools", {
			fetch: mockPost,
			key: "k",
			signal: AbortSignal.timeout(5000),
			env: {},
		});
		assert.equal(noTools.ok, true);
		assert.equal(noTools.toolsAccepted, false);
		assert.match(noTools.recommendations.join(" "), /--enable-auto-tool-choice/);

		const anthropic401 = await probeGatewayModel("https://litellm.inl.example/anthropic", "anthropic-messages", "claude-sonnet", {
			fetch: mockPost,
			key: "k",
			signal: AbortSignal.timeout(5000),
			env: {},
		});
		assert.equal(anthropic401.ok, false);
		assert.match(anthropic401.recommendations.join(" "), /authHeader.*true/);
	});
});
