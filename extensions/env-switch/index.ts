/**
 * pi-env-switch
 *
 * Switches the process environment (API keys, service tokens) per repository so
 * production keys and billing tiers don't get mixed up between projects.
 *
 * Profiles live in ~/.pi/agent/env-profiles.json (never in a repo). A repo can
 * only *name* a profile (`.pi/env-profile`) or be matched by a rule; it can never
 * define values, so cloning an untrusted repo can't inject variables or commands.
 */

import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	changedValues,
	EnvApplier,
	findSecretLeak,
	fingerprint,
	flagFromArgv,
	FORCED_SOURCES,
	guardMatch,
	hasDynamicValues,
	MEMORY_ENTRY,
	mergeReresolved,
	normalizeRemoteUrl,
	parsePin,
	PROVIDER_ENV,
	redactJson,
	redactText,
	rememberedProfile,
	repoNameFromRemote,
	resolveProfile,
	SECRET_NAME,
	secretsOf,
	selectProfile,
	validateConfig,
	type EnvSwitchConfig,
	type ProfileMemory,
	type RepoIdentity,
	type ResolvedProfile,
	type ResolveDeps,
	type Selection,
} from "./profiles.ts";

const STATUS_KEY = "env-switch";
/** git plumbing answers are small; a cap keeps a pathological repo from buffering inside pi. */
const GIT_MAX_BUFFER = 1 << 20;
/** A `!command` value is meant to print one credential; anything near this size is a mistake. */
const COMMAND_MAX_BUFFER = 64 << 10;
/** After a 401, dynamic profile values are read again at most this often. */
const RERESOLVE_INTERVAL_MS = 30_000;

/** Read through pi on every use: `--agent-dir` (pi 1.7) and `PI_CODING_AGENT_DIR` both move it, and pi expands `~`. */
function configPath(): string {
	return process.env.PI_ENV_PROFILES_FILE || join(getAgentDir(), "env-profiles.json");
}

async function readJson(path: string): Promise<unknown | undefined> {
	try {
		return JSON.parse(await readFile(path, "utf8"));
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw e;
	}
}

export default async function envSwitch(pi: ExtensionAPI) {
	const applier = new EnvApplier(process.env);
	let current: { selection: Selection; resolved: ResolvedProfile; secrets: Record<string, string> } | undefined;
	let config: EnvSwitchConfig | undefined;
	let repo: RepoIdentity | undefined;
	let warnedShadow = false;
	/** The forced profile recorded in the session so far; `null` once it is known that none is. */
	let remembered: { profile: string; source?: string } | null = null;
	let lastReresolve = 0;
	/** The profile applied while the extension loaded, until the first `session_start` takes it over. */
	let early: ResolvedProfile | undefined;

	pi.registerFlag("env-profile", {
		description: "pi-env-switch: force a profile by name for this run",
		type: "string",
	});

	// -- helpers ------------------------------------------------------------

	async function git(cwd: string, args: string[]): Promise<string | undefined> {
		try {
			const r = await pi.exec("git", args, { cwd, timeout: 5000, maxBuffer: GIT_MAX_BUFFER });
			return r.code === 0 ? r.stdout.trim() : undefined;
		} catch {
			return undefined;
		}
	}

	async function identify(cwd: string): Promise<RepoIdentity> {
		const root = (await git(cwd, ["rev-parse", "--show-toplevel"])) ?? cwd;
		const names = ((await git(root, ["remote"])) ?? "").split(/\r?\n/).filter(Boolean);
		const primary = names.includes("origin") ? "origin" : names[0];
		const url = primary ? await git(root, ["remote", "get-url", primary]) : undefined;
		const remote = url ? normalizeRemoteUrl(url) : undefined;
		return {
			root,
			remote,
			remoteNames: names,
			repoName: (remote && repoNameFromRemote(remote)) || basename(root).toLowerCase(),
		};
	}

	/** `${VAR}` references see `baseEnv`: the user's real environment, captured after any previous profile is undone. */
	function deps(baseEnv: NodeJS.ProcessEnv): ResolveDeps {
		return {
			env: baseEnv,
			readFile: (p) => readFile(p, "utf8"),
			runCommand: async (line) => {
				const win = process.platform === "win32";
				const r = await pi.exec(win ? "cmd.exe" : "sh", win ? ["/d", "/s", "/c", line] : ["-c", line], { timeout: 15000, maxBuffer: COMMAND_MAX_BUFFER });
				if (r.truncated) throw new Error(`command printed more than ${COMMAND_MAX_BUFFER / 1024} KiB; that is not a single credential`);
				if (r.code !== 0) throw new Error(`command exited ${r.code}`);
				return r.stdout;
			},
		};
	}

	function clear(ctx: ExtensionContext, notifyPeers = false): void {
		const prev = current ? [...Object.keys(current.resolved.values), ...(current.resolved.profile.unset ?? [])] : [];
		applier.restore();
		current = undefined;
		if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
		if (notifyPeers && prev.length) pi.events?.emit("env-switch:activated", { profile: null, names: prev });
	}

	async function loadConfig(): Promise<{ config?: EnvSwitchConfig; error?: string }> {
		try {
			const raw = await readJson(configPath());
			if (raw === undefined) return {};
			return validateConfig(raw);
		} catch (e) {
			return { error: `could not read ${configPath()}: ${(e as Error).message}` };
		}
	}

	/**
	 * `manual` is a profile from `/env use`. `fromSession` lets the profile this session was forced
	 * to earlier take part in the selection; `/env reload` leaves it out, which is how a session
	 * goes back to automatic selection.
	 */
	async function activate(ctx: ExtensionContext, manual?: string, fromSession = false): Promise<boolean> {
		// Validate before touching anything, so a typo in `/env use` or a broken config keeps the working profile.
		const loaded = await loadConfig();
		if (loaded.error) {
			ctx.ui.notify(`env-switch: ${loaded.error}`, "error");
			return false;
		}
		if (manual && !loaded.config?.profiles[manual]) {
			const known = Object.keys(loaded.config?.profiles ?? {}).join(", ") || "(none)";
			ctx.ui.notify(`env-switch: unknown profile "${manual}". Known: ${known}`, "error");
			return false;
		}
		config = loaded.config;
		const reuse = early;
		early = undefined;
		const prevNames = current ? [...Object.keys(current.resolved.values), ...(current.resolved.profile.unset ?? [])] : [];

		applier.restore();
		const baseEnv = { ...process.env };
		current = undefined;
		if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);

		repo = await identify(ctx.cwd);
		const flag = pi.getFlag("env-profile");
		const pinned = parsePin((await readFile(join(repo.root, ".pi", "env-profile"), "utf8").catch(() => "")) ?? "");
		const session = fromSession ? remembered?.profile : undefined;
		if (session && config && !config.profiles[session]) {
			ctx.ui.notify(`env-switch: this session used profile "${session}", which is no longer in ${configPath()}; selecting by the usual rules.`, "warning");
		}

		let selection: Selection | undefined;
		if (manual) {
			selection = { name: manual, source: "manual" };
		} else if (config) {
			selection = selectProfile({
				config,
				repo,
				flag: typeof flag === "string" && flag ? flag : undefined,
				envVar: process.env.PI_ENV_PROFILE || undefined,
				session,
				pinned,
			});
		} else if (pinned || (typeof flag === "string" && flag)) {
			ctx.ui.notify(`env-switch: a profile was requested but ${configPath()} does not exist`, "warning");
		}
		if (!selection) {
			if (prevNames.length) pi.events?.emit("env-switch:activated", { profile: null, names: prevNames });
			return true;
		}
		if (!config) {
			ctx.ui.notify(`env-switch: no config at ${configPath()}`, "warning");
			return false;
		}

		let resolved: ResolvedProfile;
		if (!manual && reuse && reuse.name === selection.name) {
			// Resolved moments ago while the extension loaded: a `!command` (a password manager, a token
			// CLI) must not run twice per start.
			resolved = reuse;
		} else {
			try {
				resolved = await resolveProfile(selection.name, config, deps(baseEnv));
			} catch (e) {
				ctx.ui.notify(`env-switch: ${(e as Error).message}`, "error");
				return false;
			}
		}

		applier.apply(resolved.values, resolved.profile.unset);
		// Secrets are tracked even with `"redact": false`: redaction and the leak guard are separate
		// switches, and the guard is the one that keeps a value out of a file.
		current = { selection, resolved, secrets: secretsOf(resolved) };
		const touched = [...new Set([...prevNames, ...Object.keys(resolved.values), ...(resolved.profile.unset ?? [])])];
		if (!reuse || manual) {
			pi.events?.emit("env-switch:activated", { profile: resolved.name, names: touched });
		}

		if (ctx.hasUI) {
			ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg(resolved.profile.warn ? "warning" : "dim", `env:${resolved.name}`));
		}
		if (resolved.errors.length) {
			ctx.ui.notify(`env-switch: ${resolved.name}: could not resolve\n  ${resolved.errors.join("\n  ")}`, "warning");
		}
		if (selection.source === "session") {
			const how = remembered?.source === "flag" ? "--env-profile" : remembered?.source === "env" ? "PI_ENV_PROFILE" : "/env use";
			ctx.ui.notify(`env-switch: profile "${resolved.name}" restored from this session (it was chosen with ${how}). /env reload goes back to automatic selection.`, "info");
		}
		if (resolved.profile.warn) ctx.ui.notify(`env-switch: ${resolved.name}: ${resolved.profile.warn}`, "warning");
		await warnIfShadowed(ctx, resolved);
		return true;
	}

	/**
	 * Records the forced profile in the session, so a later resume gets the same keys. Written with
	 * the next prompt rather than at once: an entry appended to a session that never gets a message
	 * would only create empty session files.
	 */
	function remember(): void {
		const source = current?.selection.source;
		const forced = current && source && FORCED_SOURCES.includes(source) ? current.resolved.name : null;
		if (forced === (remembered?.profile ?? null)) return;
		const data: ProfileMemory = forced ? { profile: forced, source: source === "session" ? remembered?.source : source } : { profile: null };
		pi.appendEntry(MEMORY_ENTRY, data);
		remembered = forced ? { profile: forced, source: data.source } : null;
	}

	/** auth.json credentials may outrank environment variables; flag that instead of silently using the wrong key. */
	async function warnIfShadowed(ctx: ExtensionContext, resolved: ResolvedProfile): Promise<void> {
		if (warnedShadow) return;
		try {
			const auth = (await readJson(join(getAgentDir(), "auth.json"))) as Record<string, unknown> | undefined;
			if (!auth) return;
			const shadowed = Object.keys(resolved.values)
				.map((k) => PROVIDER_ENV[k])
				.filter((p): p is string => !!p && p in auth);
			if (shadowed.length) {
				warnedShadow = true;
				ctx.ui.notify(
					`env-switch: auth.json has stored credentials for ${shadowed.join(", ")}. ` +
						`If pi keeps using the old key, run /logout for that provider so the profile's key is used.`,
					"warning",
				);
			}
		} catch {
			/* advisory only */
		}
	}

	// -- lifecycle ----------------------------------------------------------

	pi.on("session_start", async (_event, ctx) => {
		try {
			remembered = rememberedProfile(ctx.sessionManager.getBranch()) ?? null;
		} catch {
			remembered = null; // a runtime without a readable session: select as if it were new
		}
		await activate(ctx, undefined, true);
	});

	pi.on("before_agent_start", () => {
		try {
			remember();
		} catch {
			/* memory is a convenience; a session that cannot take the entry still runs */
		}
	});

	// Keys that rotate: a profile value from a `!command` or a `file:` is read once, when the profile
	// activates, so a key replaced during a long session keeps being sent until the provider answers
	// 401. Pi reports error responses here since 1.6.1; that is the moment to read the value again.
	pi.on("after_provider_response", async (event, ctx) => {
		if (event.status !== 401 && event.status !== 403) return;
		if (!current || !config || !hasDynamicValues(current.resolved.profile)) return;
		const now = Date.now();
		if (now - lastReresolve < RERESOLVE_INTERVAL_MS) return; // a retry loop answers 401 many times
		lastReresolve = now;
		const { selection, resolved: before } = current;
		let after: ResolvedProfile;
		try {
			after = await resolveProfile(before.name, config, deps(applier.baseEnv()));
		} catch {
			return;
		}
		if (current?.resolved !== before) return; // the profile was switched while the values were read
		const merged = mergeReresolved(before, after);
		if (after.errors.length) {
			ctx.ui.notify(`env-switch: ${before.name}: could not re-read rotating values after HTTP ${event.status}\n  ${after.errors.join("\n  ")}`, "warning");
		}
		const changed = changedValues(before.values, merged.values);
		if (!changed.length) return;
		applier.restore();
		applier.apply(merged.values, merged.profile.unset);
		current = { selection, resolved: merged, secrets: secretsOf(merged) };
		// Other extensions that would tell the user to replace this key (gateways) can stay quiet.
		pi.events?.emit("env-switch:changed", { profile: merged.name, names: changed });
		ctx.ui.notify(`env-switch: ${merged.name}: ${changed.join(", ")} changed since the profile was activated; the new value${changed.length === 1 ? " is" : "s are"} in place after an HTTP ${event.status}. Send the prompt again.`, "info");
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		clear(ctx);
	});

	// Keep secrets out of model-visible tool output (e.g. `env`, `printenv`, config dumps).
	// Pi drops `structuredContent` when a handler replaces `content` alone, so both are
	// redacted and returned together.
	pi.on("tool_result", (event) => {
		if (config?.redact === false) return;
		const secrets = current?.secrets;
		if (!secrets || Object.keys(secrets).length === 0) return;
		let changed = false;
		const content = event.content.map((part) => {
			if (part.type !== "text") return part;
			const text = redactText(part.text, secrets);
			if (text === part.text) return part;
			changed = true;
			return { ...part, text };
		});
		const structuredContent = event.structuredContent === undefined ? undefined : redactJson(event.structuredContent, secrets);
		if (structuredContent !== event.structuredContent) changed = true;
		if (!changed) return undefined;
		return structuredContent === undefined ? { content } : { content, structuredContent };
	});

	/**
	 * What a tool declares about itself. Built-in file and shell tools are handled by name; for
	 * everything else (extension tools, MCP tools, codemode) the annotations decide whether a call
	 * can carry a value out of the session.
	 */
	function toolHints(toolName: string): { readOnlyHint?: boolean; openWorldHint?: boolean } | undefined {
		try {
			return pi.getAllTools().find((t) => t.name === toolName)?.annotations;
		} catch {
			return undefined;
		}
	}

	// Guarded commands: while a profile with `guard` patterns is active, matching shell commands
	// issued by the agent are blocked before they run. Commands the user types with `!` are not
	// affected; the guard exists to stop the agent, not the person.
	pi.on("tool_call", (event, ctx) => {
		// Leak guard first: it applies to every profile, guarded or not. The active secrets are known
		// here, so a call that copies one into a file, a shell line or a tool that writes or reaches
		// outside is refused before it lands — a `.env` written by the agent is one `git add -A` away
		// from a pushed credential. Calls a codemode script makes arrive here like any other.
		const secrets = current?.secrets;
		if (config?.leakGuard !== false && secrets && Object.keys(secrets).length) {
			const leak = findSecretLeak(event.toolName, event.input, secrets, toolHints(event.toolName));
			if (leak) {
				const name = current!.resolved.name;
				ctx.ui.notify(`env-switch: blocked a ${event.toolName} call that carries the value of ${leak.name} (profile "${name}") in ${leak.field}.`, "warning");
				return {
					block: true,
					reason:
						`env-switch: ${leak.field} of this ${event.toolName} call contains the value of ${leak.name}, which is active from profile "${name}". ` +
						`Secrets stay in the environment: ask the user to put this value in place themselves, and write a reference such as $${leak.name} or an empty placeholder instead. ` +
						`Set "leakGuard": false in ${configPath()} to turn this off.`,
				};
			}
		}

		const profile = current?.resolved.profile;
		if (!profile?.guard?.length) return;
		if (event.toolName !== "bash" && event.toolName !== "powershell") return;
		const command = event.input.command;
		if (typeof command !== "string") return;
		const pattern = guardMatch(profile, command);
		if (!pattern) return;
		const name = current!.resolved.name;
		ctx.ui.notify(`env-switch: blocked a ${event.toolName} command while profile "${name}" is active (matched /${pattern}/).`, "warning");
		return {
			block: true,
			reason:
				`env-switch: profile "${name}" blocks commands matching /${pattern}/. ` +
				`Ask the user to run it themselves, or to switch profiles with /env use <name> first.`,
		};
	});

	// -- commands -----------------------------------------------------------

	function describe(): string {
		if (!current) {
			return `No profile active.\nConfig: ${configPath()}${config ? "" : " (not found)"}\nRepo: ${repo?.repoName ?? "?"}${repo?.remote ? ` (${repo.remote})` : ""}`;
		}
		const { selection, resolved, secrets } = current;
		// Secrets show as a fingerprint; plain settings (base URLs, regions) are shown in full.
		const show = (k: string, v: string) => (k in secrets || SECRET_NAME.test(k) ? fingerprint(v) : v);
		const lines = [
			`Profile: ${resolved.name} (via ${selection.source})`,
			...(resolved.profile.description ? [resolved.profile.description] : []),
			`Repo: ${repo?.repoName ?? "?"}${repo?.remote ? ` (${repo.remote})` : ""}`,
			"Set:",
			...Object.entries(resolved.values).map(([k, v]) => `  ${k} = ${show(k, v)}`),
		];
		if (resolved.profile.unset?.length) lines.push(`Unset: ${resolved.profile.unset.join(", ")}`);
		if (resolved.profile.guard?.length) lines.push(`Guarded commands: ${resolved.profile.guard.map((g) => `/${g}/`).join(", ")}`);
		lines.push(`Leak guard: ${config?.leakGuard === false ? "off" : `on (${Object.keys(secrets).length} tracked secret${Object.keys(secrets).length === 1 ? "" : "s"})`}`);
		if (resolved.errors.length) lines.push("Unresolved:", ...resolved.errors.map((e) => `  ${e}`));
		return lines.join("\n");
	}

	pi.registerCommand("env", {
		description: "Show or switch the active env profile: /env [status|list|use <name>|off|reload]",
		getArgumentCompletions: (prefix) => {
			const [sub = "", arg] = prefix.split(/\s+/);
			if (arg !== undefined && sub === "use" && config) {
				return Object.keys(config.profiles)
					.filter((n) => n.startsWith(arg))
					.map((n) => ({ value: `use ${n}`, label: n }));
			}
			const subs = ["status", "list", "use", "off", "reload"].filter((s) => s.startsWith(prefix));
			return subs.length ? subs.map((s) => ({ value: s, label: s })) : null;
		},
		handler: async (args, ctx) => {
			const [sub = "status", ...rest] = args.trim().split(/\s+/).filter(Boolean);
			switch (sub) {
				case "status":
					ctx.ui.notify(describe(), "info");
					return;
				case "list": {
					const names = Object.entries(config?.profiles ?? {}).map(
						([n, p]) => `${n === current?.resolved.name ? "*" : " "} ${n}${p.description ? ` - ${p.description}` : ""}`,
					);
					ctx.ui.notify(names.length ? names.join("\n") : `No profiles. Create ${configPath()}`, "info");
					return;
				}
				case "use": {
					let name = rest[0];
					if (!name && ctx.hasUI && config) name = (await ctx.ui.select("Env profile", Object.keys(config.profiles), { blockedKind: "question" })) ?? "";
					if (!name) {
						ctx.ui.notify("Usage: /env use <profile>", "warning");
						return;
					}
					if (await activate(ctx, name)) ctx.ui.notify(describe(), "info");
					return;
				}
				case "off":
					clear(ctx, true);
					ctx.ui.notify("Environment restored; no profile active.", "info");
					return;
				case "reload":
					// Re-selects by flag, variable, pin and rules; a profile restored from the session is dropped.
					if (await activate(ctx)) ctx.ui.notify(describe(), "info");
					return;
				default:
					ctx.ui.notify("Usage: /env [status|list|use <name>|off|reload]", "warning");
			}
		},
	});

	// -- early activation -----------------------------------------------------

	// Pi picks its model (the default, `--model`, or the one a resumed session used) after the
	// extensions have loaded and before `session_start`. A provider whose key this profile supplies
	// (`"apiKey": "$WORK_KEY"` in models.json or a gateway) has no key at that moment, so pi would
	// drop it and fall back to another provider without saying much. Applying the profile here, while
	// pi waits for this factory, puts the keys in place first. `session_start` then runs the full
	// selection (it knows the session and can report problems) and reuses these values.
	try {
		const loaded = await loadConfig();
		if (loaded.config) {
			const cwd = process.cwd();
			const here = await identify(cwd);
			const selection = selectProfile({
				config: loaded.config,
				repo: here,
				// Extension flags are not readable until the session starts; the command line is.
				flag: flagFromArgv(process.argv, "env-profile"),
				envVar: process.env.PI_ENV_PROFILE || undefined,
				pinned: parsePin(await readFile(join(here.root, ".pi", "env-profile"), "utf8").catch(() => "")),
			});
			if (selection) {
				const resolved = await resolveProfile(selection.name, loaded.config, deps({ ...process.env }));
				applier.apply(resolved.values, resolved.profile.unset);
				early = resolved;
			}
		}
	} catch {
		// Nothing can be shown this early; `session_start` runs the same steps and reports what failed.
	}
}
