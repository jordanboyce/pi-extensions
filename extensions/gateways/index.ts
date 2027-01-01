/**
 * pi-gateways
 *
 * Registers OpenAI-compatible model gateways (a LiteLLM proxy, a vLLM or Ollama server on an HPC
 * system, ...) as pi providers and keeps their model lists current by asking the gateway, so
 * `/model` shows what the gateway serves today with the right context windows, instead of a
 * hand-written `models.json` that drifts.
 *
 *   /gateways [status|refresh]
 *
 * Built for networks where the gateway is the only way to a model: keys that rotate (pi runs a
 * `!command` key for every request; a LiteLLM key's expiry is read and warned about), a proxy and
 * a private CA in the way (failures name which of the three it is), and a laptop that is sometimes
 * off that network (the last catalog is cached, so startup neither waits nor forgets the models).
 *
 * Config: ~/.pi/agent/gateways.json  -  see catalog.ts GatewaysConfig.
 */

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext, type ProviderConfig } from "@earendil-works/pi-coding-agent";
import {
	budgetNotice,
	type Cache,
	cacheEntry,
	type ChatModelDefinition,
	emptyCache,
	DEFAULTS,
	describeFailure,
	discover,
	type Discovery,
	type FetchLike,
	type FetchPostLike,
	formatDuration,
	formatProbeReport,
	fromCache,
	type GatewayApi,
	type GatewayConfig,
	gatewayEnvVars,
	GatewayHttpError,
	type GatewaysConfig,
	interpolateUrl,
	keyExpiryNotice,
	keyHelp,
	keySource,
	parseCache,
	probeGatewayModel,
	proxyFor,
	redactUrl,
	resolveKeySpec,
	shouldAskAtStartup,
	toModelDefinitions,
	validateConfig,
} from "./catalog.ts";

/** A cached catalog older than this is refreshed at startup (bounded by the startup timeout). */
const STALE_MS = 24 * 3_600_000;
/** A `!command` key prints one credential; this bounds a mistake. */
const COMMAND_MAX_BUFFER = 64 << 10;
/** At most one "key rejected" notice per gateway in this window; a retry loop fires many 401s. */
const REJECT_NOTICE_MS = 60_000;

function configPath(): string {
	return process.env.PI_GATEWAYS_CONFIG || join(getAgentDir(), "gateways.json");
}

function cachePath(): string {
	return join(getAgentDir(), "gateways-cache.json");
}

async function loadConfig(): Promise<{ config: GatewaysConfig; error?: string }> {
	const empty: GatewaysConfig = { gateways: {} };
	let text: string;
	try {
		text = await readFile(configPath(), "utf8");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return { config: empty };
		return { config: empty, error: `could not read ${configPath()}: ${(e as Error).message}` };
	}
	try {
		const r = validateConfig(JSON.parse(text));
		return r.error ? { config: empty, error: `${configPath()}: ${r.error}` } : { config: r.config! };
	} catch (e) {
		return { config: empty, error: `${configPath()} is not valid JSON: ${(e as Error).message}` };
	}
}

async function loadCache(): Promise<Cache> {
	try {
		return parseCache(JSON.parse(await readFile(cachePath(), "utf8")));
	} catch {
		return emptyCache();
	}
}

interface State {
	id: string;
	gw: GatewayConfig;
	/** Base URL with `${VAR}` filled in; undefined when a variable is missing (see `error`). */
	baseUrl?: string;
	discovery?: Discovery;
	/** When `discovery` was read from the gateway. */
	fetchedAt?: Date;
	/** True once the gateway answered in this process, as opposed to a catalog loaded from the cache. */
	live: boolean;
	/** Why the last discovery failed, in words the user can act on. */
	error?: string;
	/** The last discovery or request was refused for the key (401/403). */
	keyRejected: boolean;
	lastRejectNotice: number;
	expiryNoticed: boolean;
	budgetNoticed: boolean;
}

export default async function gateways(pi: ExtensionAPI) {
	const loaded = await loadConfig();
	const config = loaded.config;
	const timeoutMs = config.timeoutMs ?? DEFAULTS.timeoutMs;
	let cache = await loadCache();
	const states = new Map<string, State>();
	let emptyNoticed = false;

	for (const [id, gw] of Object.entries(config.gateways)) {
		if (gw.enabled === false) continue;
		const state: State = { id, gw, live: false, keyRejected: false, lastRejectNotice: 0, expiryNoticed: false, budgetNoticed: false };
		try {
			state.baseUrl = interpolateUrl(gw.baseUrl, process.env);
			const entry = cache.catalogs[id];
			state.discovery = fromCache(entry, state.baseUrl);
			if (state.discovery && entry) state.fetchedAt = new Date(entry.fetchedAt);
		} catch (e) {
			state.error = `baseUrl: ${(e as Error).message}`;
		}
		states.set(id, state);
	}

	// -- keys and discovery ---------------------------------------------------

	async function runCommand(line: string): Promise<string> {
		const win = process.platform === "win32";
		const r = await pi.exec(win ? "cmd.exe" : "sh", win ? ["/d", "/s", "/c", line] : ["-c", line], { timeout: 15_000, maxBuffer: COMMAND_MAX_BUFFER });
		if (r.truncated) throw new Error("the key command printed more than 64 KiB; that is not a credential");
		if (r.code !== 0) throw new Error(`the key command exited ${r.code}`);
		return r.stdout;
	}

	const keyDeps = { env: process.env, run: runCommand };

	let cacheWrite: Promise<void> = Promise.resolve();

	function saveCache(): Promise<void> {
		// Concurrent gateway refreshes in the same process must not race on the same temp file or
		// overwrite each other's disk merge; serialize writes in-process and use a unique temp path.
		const next = cacheWrite.then(async () => {
			let tmp: string | undefined;
			try {
				const disk = await loadCache();
				const failed = Object.fromEntries(Object.entries({ ...disk.failed, ...cache.failed }).filter(([id]) => states.has(id) && !states.get(id)!.live));
				cache = { catalogs: { ...disk.catalogs, ...cache.catalogs }, failed };
				const file = cachePath();
				await mkdir(dirname(file), { recursive: true });
				tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
				await writeFile(tmp, `${JSON.stringify(cache, null, "\t")}\n`, "utf8");
				await rename(tmp, file);
				tmp = undefined;
			} catch {
				// The cache only saves a round trip at the next start.
				if (tmp) await rm(tmp, { force: true }).catch(() => undefined);
			}
		});
		cacheWrite = next;
		return next;
	}

	/**
	 * Asks one gateway for its catalog. `key` is the credential pi resolved, when the caller has one;
	 * without it the key spec from the config is resolved here, the same way pi does per request.
	 * Never throws: the outcome is in `state` (`error`, `keyRejected`, `discovery`).
	 */
	async function refresh(state: State, opts: { key?: string; signal?: AbortSignal; timeoutMs: number }): Promise<boolean> {
		const { gw, baseUrl } = state;
		if (!baseUrl || gw.discover === false) return false;
		const signals = [AbortSignal.timeout(opts.timeoutMs)];
		if (opts.signal) signals.push(opts.signal);
		try {
			const key = opts.key ?? (await resolveKeySpec(gw.apiKey, keyDeps));
			const headers: Record<string, string> = {};
			for (const [name, spec] of Object.entries(gw.headers ?? {})) {
				const value = await resolveKeySpec(spec, keyDeps);
				if (value) headers[name] = value;
			}
			const found = await discover(gw, baseUrl, { fetch: fetch as unknown as FetchLike, key, headers, signal: AbortSignal.any(signals) });
			state.discovery = found;
			state.fetchedAt = new Date();
			state.live = true;
			state.error = undefined;
			state.keyRejected = false;
			cache.catalogs[state.id] = cacheEntry(baseUrl, found, state.fetchedAt);
			await saveCache(); // also clears this gateway's failed-startup mark, now that it is live
			return true;
		} catch (e) {
			if (opts.signal?.aborted) return false; // the caller gave up; not a fact about the gateway
			state.keyRejected = e instanceof GatewayHttpError && (e.status === 401 || e.status === 403);
			state.error = describeFailure(e, baseUrl, process.env);
			return false;
		}
	}

	const shutdownController = new AbortController();

	function providerConfig(state: State): ProviderConfig {
		const { gw } = state;
		const defaultModel = gw.defaultModel?.trim() || undefined;
		return {
			name: gw.name ?? state.id,
			baseUrl: state.baseUrl!,
			// Passed through untouched: pi resolves `$VAR` and runs `!command` for every request, so a
			// rotated key is picked up without a restart. Without one, the key comes from /login.
			...(gw.apiKey ? { apiKey: gw.apiKey } : {}),
			api: gw.api ?? "openai-completions",
			...(gw.authHeader !== undefined ? { authHeader: gw.authHeader } : {}),
			...(gw.headers ? { headers: gw.headers } : {}),
			models: toModelDefinitions(gw, state.discovery, process.env) as ProviderConfig["models"],
			// Only attach getDefaultModelId when configured: pi 1.11+ triggers a startup refresh
			// when a provider exposes both getDefaultModelId and refreshModels.
			...(defaultModel ? { getDefaultModelId: () => defaultModel } : {}),
			...(gw.discover === false
				? {}
				: {
						// Pi calls this when it refreshes model lists: in the background at interactive startup,
						// when /model opens and after /login. A failure keeps the list pi already has.
						async refreshModels(context) {
							if (context.allowNetwork) {
								const stored = context.credential?.type === "api_key" ? context.credential.key : undefined;
								await refresh(state, { key: gw.apiKey ? undefined : stored, signal: context.signal, timeoutMs });
							}
							return toModelDefinitions(gw, state.discovery, process.env) as NonNullable<ProviderConfig["models"]>;
						},
					}),
		};
	}

	// Startup: the cache makes this free. Only a gateway without any catalog (first run, or a changed
	// URL) is waited for, with a short deadline, so `pi -p --model <gateway>/<id>` works the first
	// time. A catalog that is a day old is refreshed without waiting, because print and RPC runs never
	// trigger pi's own background refresh.
	const startedAt = new Date();
	const startup = async (state: State): Promise<void> => {
		const ok = await refresh(state, { timeoutMs: DEFAULTS.startupTimeoutMs, signal: shutdownController.signal });
		// A key kept with /login cannot be read this early, so the request went out without one. A
		// refusal then says nothing about the stored key; pi passes that to refreshModels later.
		if (!state.gw.apiKey && state.keyRejected) {
			state.keyRejected = false;
			state.error = undefined;
		} else if (!ok && state.error) {
			cache.failed[state.id] = startedAt.toISOString();
			await saveCache();
		}
	};
	await Promise.all(
		[...states.values()].map(async (state) => {
			if (!state.baseUrl || state.gw.discover === false) return;
			if (shouldAskAtStartup(!!state.discovery, cache.failed[state.id], startedAt)) return startup(state);
			const stale = state.fetchedAt !== undefined && startedAt.getTime() - state.fetchedAt.getTime() > STALE_MS;
			if (state.discovery && stale) {
				void refresh(state, { timeoutMs, signal: shutdownController.signal }).then((ok) => {
					if (!ok || shutdownController.signal.aborted) return;
					try {
						pi.registerProvider(state.id, providerConfig(state));
					} catch {
						// the cached list stays; /gateways reports why
					}
				});
			}
		}),
	);

	const registerErrors: string[] = [];
	for (const state of states.values()) {
		if (!state.baseUrl) continue;
		try {
			pi.registerProvider(state.id, providerConfig(state));
		} catch (e) {
			registerErrors.push(`${state.id}: ${(e as Error).message}`);
		}
	}

	pi.on("session_shutdown", () => {
		shutdownController.abort();
	});

	// -- notices ----------------------------------------------------------------

	/** Things worth saying once: a key about to expire, a LiteLLM key nearing budget, a gateway with nothing to list. */
	function flushNotices(ctx: ExtensionContext): void {
		const warnDays = config.warnKeyExpiryDays ?? DEFAULTS.warnKeyExpiryDays;
		const warnBudget = config.warnBudgetPercent ?? DEFAULTS.warnBudgetPercent;
		for (const state of states.values()) {
			const label = state.gw.name ?? state.id;
			if (!state.expiryNoticed) {
				const notice = keyExpiryNotice(label, state.discovery?.keyInfo, new Date(), warnDays);
				if (notice) {
					state.expiryNoticed = true;
					ctx.ui.notify(`gateways: ${notice} ${keyHelp(state.id, state.gw.apiKey)}`, "warning");
				}
			}
			if (!state.budgetNoticed) {
				const notice = budgetNotice(label, state.discovery?.keyInfo, warnBudget);
				if (notice) {
					state.budgetNoticed = true;
					ctx.ui.notify(`gateways: ${notice}`, "warning");
				}
			}
		}
	}

	function safeModels(state: State) {
		try {
			return toModelDefinitions(state.gw, state.discovery, process.env);
		} catch {
			return [];
		}
	}

	pi.on("session_start", (_event, ctx) => {
		if (loaded.error) ctx.ui.notify(`gateways: ${loaded.error}`, "error");
		for (const e of registerErrors) ctx.ui.notify(`gateways: could not register ${e}`, "error");
		for (const state of states.values()) {
			if (!state.baseUrl && state.error) ctx.ui.notify(`gateways: ${state.id}: ${state.error}`, "error");
		}
		if (!emptyNoticed) {
			// A gateway that is merely unreachable stays quiet while its cached catalog works: that is
			// every session away from the network. One with nothing to offer is worth a line.
			const empty = [...states.values()].filter((s) => s.baseUrl && s.error && !safeModels(s).length);
			if (empty.length) {
				emptyNoticed = true;
				ctx.ui.notify(`gateways: no models from ${empty.map((s) => `${s.id} (${s.error})`).join("; ")}. /gateways shows details.`, "warning");
			}
		}
		flushNotices(ctx);
	});

	pi.on("before_agent_start", (_event, ctx) => {
		flushNotices(ctx); // the background refresh may have learned the expiry/budget after session_start
	});

	// env-switch (same package, loaded first) re-reads a profile's rotating values on a 401 and
	// announces what changed. When it has just replaced this gateway's key, a second notice telling
	// the user to do that would be wrong.
	const envChangedAt = new Map<string, number>();
	pi.events?.on("env-switch:changed", (data) => {
		const names = (data as { names?: unknown } | undefined)?.names;
		if (Array.isArray(names)) for (const n of names) if (typeof n === "string") envChangedAt.set(n, Date.now());
	});

	// When env-switch activates or switches a profile (e.g. /env use inl or /env reload), re-evaluate
	// affected gateways (baseUrl interpolation, stale 401 state, and background catalog refresh).
	pi.events?.on("env-switch:activated", (data) => {
		const names = (data as { names?: unknown } | undefined)?.names;
		const changed = new Set(Array.isArray(names) ? names.filter((n): n is string => typeof n === "string") : []);
		const proxyTouched = [...changed].some((n) => /^(?:https?_proxy|no_proxy)$/i.test(n));
		for (const state of states.values()) {
			const refs = gatewayEnvVars(state.gw);
			const relevant = proxyTouched || refs.some((r) => changed.has(r)) || (!state.baseUrl && refs.length > 0);
			if (!relevant) continue;
			try {
				const nextUrl = interpolateUrl(state.gw.baseUrl, process.env);
				if (nextUrl !== state.baseUrl) {
					state.baseUrl = nextUrl;
					state.error = undefined;
				}
			} catch (e) {
				state.baseUrl = undefined;
				state.error = `baseUrl: ${(e as Error).message}`;
				try {
					pi.unregisterProvider?.(state.id);
				} catch {
					// non-fatal cleanup when profile removes a baseUrl variable
				}
				continue;
			}
			state.keyRejected = false;
			state.expiryNoticed = false;
			state.budgetNoticed = false;
			if (state.gw.discover === false) {
				try {
					pi.registerProvider(state.id, providerConfig(state));
				} catch {
					// /gateways reports details
				}
				continue;
			}
			void refresh(state, { timeoutMs, signal: shutdownController.signal }).then((ok) => {
				if (!ok || shutdownController.signal.aborted) return;
				try {
					pi.registerProvider(state.id, providerConfig(state));
				} catch {
					// /gateways reports details
				}
			});
		}
	});

	// Pi 1.6.1 reports error responses here too. A 401 from a gateway is, nearly always, a rotated
	// or expired key: say so, and how this gateway's key is replaced, instead of leaving the user
	// with the provider's raw error.
	pi.on("after_provider_response", (event, ctx) => {
		if (event.status !== 401 && event.status !== 403) return;
		const state = ctx.model ? states.get(ctx.model.provider) : undefined;
		if (!state) return;
		const now = Date.now();
		const source = keySource(state.gw.apiKey);
		if (source.kind === "env" && source.names.some((n) => now - (envChangedAt.get(n) ?? 0) < 5000)) return; // env-switch just replaced it
		state.keyRejected = true;
		if (now - state.lastRejectNotice < REJECT_NOTICE_MS) return;
		state.lastRejectNotice = now;
		ctx.ui.notify(`gateways: ${state.gw.name ?? state.id} rejected the key (HTTP ${event.status}). ${keyHelp(state.id, state.gw.apiKey)}`, "warning");
	});

	// -- command ----------------------------------------------------------------

	function describeKey(state: State): string {
		const source = keySource(state.gw.apiKey);
		switch (source.kind) {
			case "login":
				return `stored with /login ${state.id}`;
			case "literal":
				return "written in gateways.json";
			case "env":
				return source.names.map((n) => `$${n}${process.env[n] ? "" : " (not set)"}`).join(", ");
			case "command":
				return `\`${source.command}\`, run for every request`;
		}
	}

	function describe(state: State): string[] {
		const name = state.gw.name && state.gw.name !== state.id ? ` (${state.gw.name})` : "";
		if (!state.baseUrl) return [`${state.id}${name}`, `  not registered: ${state.error}`];
		const proxy = proxyFor(state.baseUrl, process.env);
		const listed = safeModels(state);
		const count = listed.length;
		const total = state.discovery?.models.length;
		let origin: string;
		if (!state.discovery) origin = "from gateways.json";
		else {
			const what = state.discovery.source === "litellm" ? "LiteLLM model info" : "model list";
			const age = state.fetchedAt ? `${formatDuration(Date.now() - state.fetchedAt.getTime())} ago` : "earlier";
			origin = `${what}, ${state.live ? "read" : "cached"} ${age}`;
		}
		const hidden = total !== undefined && total > count ? `, ${total - count} filtered out` : "";
		const lines = [
			`${state.id}${name}  ${state.baseUrl}  [${state.gw.api ?? "openai-completions"}]`,
			`  key: ${describeKey(state)}${state.keyRejected ? "  — REJECTED by the gateway" : ""}`,
			`  route: ${proxy ? `through proxy ${redactUrl(proxy)}` : "direct"}`,
			`  models: ${count} (${origin}${hidden})`,
		];
		const defaultModel = state.gw.defaultModel?.trim();
		if (defaultModel) {
			const found = listed.some((m) => (!m.type || m.type === "chat") && m.id === defaultModel);
			lines.push(`  default: ${defaultModel}${found ? "" : " (not in listed chat models)"}`);
		}
		const info = state.discovery?.keyInfo;
		if (info?.expires) {
			const left = info.expires.getTime() - Date.now();
			lines.push(`  key ${left > 0 ? `expires in ${formatDuration(left)}` : `expired ${formatDuration(left)} ago`} (${info.expires.toISOString().slice(0, 16).replace("T", " ")} UTC)`);
		}
		if (info?.maxBudget !== undefined && info.spend !== undefined) {
			const pct = info.maxBudget > 0 ? ` (${Math.round((info.spend / info.maxBudget) * 100)}%)` : "";
			lines.push(`  budget: $${info.spend.toFixed(2)} of $${info.maxBudget.toFixed(2)} spent${pct}`);
		}
		if (state.gw.discover === false) lines.push("  discovery: off");
		else if (state.error) lines.push(`  last refresh failed: ${state.error}`);
		return lines;
	}

	function network(): string {
		const show = (name: string) => process.env[name] ?? process.env[name.toLowerCase()];
		const proxies = ["HTTPS_PROXY", "HTTP_PROXY"].map((n) => (show(n) ? `${n}=${redactUrl(show(n)!)}` : undefined)).filter(Boolean);
		const noProxy = show("NO_PROXY")?.split(/[,\s]+/).filter(Boolean) ?? [];
		const parts = [
			proxies.length ? proxies.join(" ") : "no proxy set",
			// Dozens of entries help nobody here; whether a gateway bypasses the proxy is on its `route:` line.
			`NO_PROXY=${noProxy.length > 4 ? `${noProxy.slice(0, 4).join(",")},… (${noProxy.length} entries)` : noProxy.join(",") || "(unset)"}`,
			`NODE_EXTRA_CA_CERTS=${process.env.NODE_EXTRA_CA_CERTS ?? "(unset)"}`,
		];
		return `Network: ${parts.join(", ")}`;
	}

	async function runProbe(rest: string, ctx: ExtensionContext): Promise<void> {
		const parts = rest.trim().split(/\s+/).filter(Boolean);
		let gwId: string | undefined;
		let modelId: string | undefined;
		if (!parts.length) {
			if (ctx.model && states.has(ctx.model.provider)) {
				gwId = ctx.model.provider;
				modelId = ctx.model.id;
			} else if (states.size === 1) {
				gwId = [...states.keys()][0];
			} else {
				ctx.ui.notify("Usage: /gateways test <gateway>[/<model>]  (or select a gateway model first)", "warning");
				return;
			}
		} else if (parts.length === 1 && parts[0]!.includes("/")) {
			const slash = parts[0]!.indexOf("/");
			gwId = parts[0]!.slice(0, slash);
			modelId = parts[0]!.slice(slash + 1) || undefined;
		} else {
			gwId = parts[0];
			modelId = parts[1];
		}

		const state = gwId ? states.get(gwId) : undefined;
		if (!state) {
			ctx.ui.notify(`gateways: unknown gateway "${gwId}". Known: ${[...states.keys()].join(", ")}`, "error");
			return;
		}
		if (!state.baseUrl) {
			ctx.ui.notify(`gateways: ${state.id} is not registered (${state.error})`, "error");
			return;
		}

		const chatModels = safeModels(state).filter((m): m is ChatModelDefinition => !m.type || m.type === "chat");
		const target = modelId ? chatModels.find((m) => m.id === modelId) : chatModels.find((m) => m.id === state.gw.defaultModel) ?? chatModels[0];
		const targetId = modelId ?? target?.id;
		if (!targetId) {
			ctx.ui.notify(`gateways: no chat models listed for ${state.id}. Pass a model id explicitly: /gateways test ${state.id}/<model>`, "warning");
			return;
		}

		const api: GatewayApi = target?.api ?? state.gw.api ?? "openai-completions";
		const targetBaseUrl = target?.baseUrl ?? state.baseUrl;
		let key: string | undefined;
		try {
			key = (await ctx.modelRegistry.getApiKeyForProvider(state.id)) ?? (await resolveKeySpec(state.gw.apiKey, keyDeps));
		} catch {
			key = await resolveKeySpec(state.gw.apiKey, keyDeps).catch(() => undefined);
		}
		const headers: Record<string, string> = {};
		for (const [hName, spec] of Object.entries({ ...state.gw.headers, ...target?.headers })) {
			const value = await resolveKeySpec(spec, keyDeps).catch(() => undefined);
			if (value) headers[hName] = value;
		}

		const signal = ctx.signal;
		const signals = [AbortSignal.timeout(Math.max(timeoutMs, 15_000))];
		if (signal) signals.push(signal);
		const result = await probeGatewayModel(targetBaseUrl, api, targetId, {
			fetch: fetch as unknown as FetchPostLike,
			key,
			headers,
			authHeader: state.gw.authHeader,
			signal: AbortSignal.any(signals),
			env: process.env,
		});
		if (signal?.aborted) {
			ctx.ui.notify("gateways: test cancelled.", "info");
			return;
		}
		ctx.ui.notify(formatProbeReport(state.id, result), result.ok && !result.recommendations.length ? "info" : "warning");
	}

	pi.registerCommand("gateways", {
		description: "Model gateways (LiteLLM, vLLM, ...): /gateways [status|refresh|test [<gateway>[/<model>]]]",
		getArgumentCompletions: (prefix) => {
			const trimmed = prefix.trimStart();
			if (/^test\s+/i.test(trimmed)) {
				const query = trimmed.slice(4).trimStart().toLowerCase();
				const items: { value: string; label: string }[] = [];
				for (const state of states.values()) {
					if (state.id.toLowerCase().startsWith(query)) items.push({ value: `test ${state.id}`, label: state.id });
					for (const m of safeModels(state)) {
						if (m.type && m.type !== "chat") continue;
						const spec = `${state.id}/${m.id}`;
						if (spec.toLowerCase().includes(query)) items.push({ value: `test ${spec}`, label: spec });
					}
				}
				return items.length ? items.slice(0, 20) : null;
			}
			const subs = ["status", "refresh", "test"].filter((s) => s.startsWith(trimmed.toLowerCase()));
			return subs.length ? subs.map((s) => ({ value: s, label: s })) : null;
		},
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			const firstSpace = trimmed.search(/\s/);
			const sub = (firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace)) || "status";
			const rest = firstSpace === -1 ? "" : trimmed.slice(firstSpace).trim();
			if (sub !== "status" && sub !== "refresh" && sub !== "test") {
				ctx.ui.notify("Usage: /gateways [status|refresh|test [<gateway>[/<model>]]]", "warning");
				return;
			}
			if (loaded.error) {
				ctx.ui.notify(`gateways: ${loaded.error}`, "error");
				return;
			}
			if (!states.size) {
				ctx.ui.notify(`No gateways configured. Create ${configPath()}${existsSync(configPath()) ? " entries" : ""} (see gateways.example.json), then /reload.`, "info");
				return;
			}
			if (sub === "test") {
				await runProbe(rest, ctx);
				return;
			}
			if (sub === "refresh") {
				const signal = ctx.signal;
				await Promise.all(
					[...states.values()].map(async (state) => {
						if (!state.baseUrl) return;
						// The key as pi itself resolves it for requests (stored, variable or command), so a
						// refresh that works here means requests authenticate too.
						let key: string | undefined;
						try {
							key = await ctx.modelRegistry.getApiKeyForProvider(state.id);
						} catch {
							key = undefined;
						}
						if (await refresh(state, { key, signal, timeoutMs })) {
							try {
								pi.registerProvider(state.id, providerConfig(state)); // publishes the new list at once
							} catch (e) {
								state.error = (e as Error).message;
							}
						}
					}),
				);
				if (signal?.aborted) {
					ctx.ui.notify("gateways: refresh cancelled.", "info");
					return;
				}
				for (const state of states.values()) {
					state.expiryNoticed = false;
					state.budgetNoticed = false;
				}
			}
			const failed = [...states.values()].some((s) => s.error || s.keyRejected);
			ctx.ui.notify([...[...states.values()].flatMap(describe), network()].join("\n"), failed ? "warning" : "info");
			if (sub === "refresh") flushNotices(ctx);
		},
	});
}
