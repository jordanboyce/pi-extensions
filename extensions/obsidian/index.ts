/**
 * pi-obsidian
 *
 * Connects a pi session to your Obsidian vault:
 *
 *   - Registers the Docker MCP Toolkit's `obsidian` server (the one Docker Desktop runs for your
 *     other MCP clients) with pi, so the model gets Obsidian's search/read/append/patch tools.
 *   - /daily-log [today|yesterday|-N|YYYY-MM-DD] [preview] collects that day's git commits across
 *     your repositories plus your pi and Claude Code sessions, and asks the model to write a
 *     blog-style daily log, which the `save_daily_log` tool writes into the vault.
 *   - /obsidian [status|open [date]] shows what is wired up and opens the day's note in Obsidian.
 *
 * Config (optional): ~/.pi/agent/obsidian.json  -  see digest.ts ObsidianConfig.
 */

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile, appendFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import { getAgentDir, withFileMutationQueue, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	buildPrompt,
	collectGit,
	DEFAULTS,
	dailyLogPath,
	dailyLogRelativePath,
	type Day,
	type Digest,
	ensureFrontmatter,
	findOnPath,
	findRepos,
	type ObsidianConfig,
	obsidianAppConfigPath,
	obsidianOpenUrl,
	parseClaudeSession,
	parseCommandArgs,
	parsePiSession,
	pickVault,
	piSessionStart,
	projectForCwd,
	renderDigest,
	resolveDay,
	resolveMcp,
	type SessionDigest,
	sessionCandidate,
	summarizeDigest,
	validateConfig,
	wholeGitLogRecords,
} from "./digest.ts";

const STATUS_KEY = "obsidian";
const MESSAGE_TYPE = "obsidian-daily-log";
/** One day of `git log` per repository; a busy monorepo can still print a lot. */
const GIT_MAX_BUFFER = 4 << 20;
const GIT_TIMEOUT_MS = 20_000;

/** Read through pi on every use: `--agent-dir` (pi 1.7) and `PI_CODING_AGENT_DIR` both move it, and pi expands `~`. */
function agentDir(): string {
	return getAgentDir();
}

function configPath(): string {
	return process.env.PI_OBSIDIAN_CONFIG || join(agentDir(), "obsidian.json");
}

/** A missing file means defaults; a broken one is reported (and defaults are used) rather than silently ignored. */
async function loadConfig(): Promise<{ config: ObsidianConfig; error?: string }> {
	let text: string;
	try {
		text = await readFile(configPath(), "utf8");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return { config: {} };
		return { config: {}, error: `could not read ${configPath()}: ${(e as Error).message}` };
	}
	try {
		const r = validateConfig(JSON.parse(text));
		return r.error ? { config: {}, error: `${configPath()}: ${r.error}` } : { config: r.config! };
	} catch (e) {
		return { config: {}, error: `${configPath()} is not valid JSON: ${(e as Error).message}` };
	}
}

async function readJson(path: string): Promise<unknown | undefined> {
	try {
		return JSON.parse(await readFile(path, "utf8"));
	} catch {
		return undefined;
	}
}

interface Vault {
	path: string;
	source: "config" | "obsidian" | "notes-sync";
}

/**
 * The vault: `vault` in obsidian.json, else the vault Obsidian itself has open (its own
 * obsidian.json), else notes-sync's configured vault. Throws with setup hints when none is found.
 */
async function resolveVault(config: ObsidianConfig): Promise<Vault> {
	if (config.vault) {
		if (!existsSync(config.vault)) throw new Error(`vault folder ${config.vault} (from ${configPath()}) does not exist`);
		return { path: config.vault, source: "config" };
	}
	const detected = pickVault(await readJson(obsidianAppConfigPath(process.platform, homedir(), process.env)));
	if (detected && existsSync(detected)) return { path: detected, source: "obsidian" };
	const notes = (await readJson(join(agentDir(), "notes-sync.json"))) as { vault?: unknown } | undefined;
	if (typeof notes?.vault === "string" && existsSync(notes.vault)) return { path: notes.vault, source: "notes-sync" };
	throw new Error(`no Obsidian vault found: open one in Obsidian, or set "vault" in ${configPath()}`);
}

async function listDirs(dir: string): Promise<string[]> {
	try {
		return (await readdir(dir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
	} catch {
		return [];
	}
}

async function listFiles(dir: string, ext: string): Promise<string[]> {
	try {
		return (await readdir(dir, { withFileTypes: true }))
			.filter((d) => d.isFile() && d.name.toLowerCase().endsWith(ext))
			.map((d) => d.name);
	} catch {
		return [];
	}
}

/** Session files that may contain activity in the day: the `.jsonl` files directly in `dir` and in each of its sub-folders. */
async function candidateSessionFiles(dir: string, day: Day): Promise<string[]> {
	const out: string[] = [];
	const consider = async (folder: string) => {
		for (const name of await listFiles(folder, ".jsonl")) {
			const file = join(folder, name);
			try {
				const s = await stat(file);
				if (sessionCandidate(piSessionStart(name), s.mtime, day)) out.push(file);
			} catch {
				// vanished between listing and stat
			}
		}
	};
	await consider(dir);
	for (const sub of await listDirs(dir)) await consider(join(dir, sub));
	return out;
}

/** GET https://127.0.0.1:<port>/ of Obsidian's Local REST API (it answers without a key; the plugin's certificate is self-signed). */
function probeRestApi(port: number): Promise<{ ok: true; info: string } | { ok: false; error: string }> {
	return new Promise((done) => {
		const req = httpsRequest({ host: "127.0.0.1", port, path: "/", method: "GET", rejectUnauthorized: false, timeout: 2500 }, (res) => {
			let body = "";
			res.setEncoding("utf8");
			res.on("data", (c: string) => {
				if (body.length < 4096) body += c;
			});
			res.on("end", () => {
				try {
					const j = JSON.parse(body) as { service?: string; versions?: { self?: string; obsidian?: string } };
					done({ ok: true, info: `${j.service ?? "Local REST API"} ${j.versions?.self ?? ""} (Obsidian ${j.versions?.obsidian ?? "?"})`.replace(/\s+/g, " ") });
				} catch {
					done(res.statusCode && res.statusCode < 500 ? { ok: true, info: `HTTP ${res.statusCode}` } : { ok: false, error: `HTTP ${res.statusCode}` });
				}
			});
		});
		req.on("timeout", () => req.destroy(new Error("timed out")));
		req.on("error", (e) => done({ ok: false, error: e.message }));
		req.end();
	});
}

async function openExternal(pi: ExtensionAPI, target: string): Promise<void> {
	const [cmd, argv]: [string, string[]] =
		process.platform === "win32" ? ["explorer.exe", [target]] : process.platform === "darwin" ? ["open", [target]] : ["xdg-open", [target]];
	await pi.exec(cmd, argv, { timeout: 5000 }).catch(() => undefined); // explorer.exe exits 1 on success
}

export default async function obsidian(pi: ExtensionAPI) {
	const initial = await loadConfig();
	const mcp = resolveMcp(initial.config, !!findOnPath("docker", process.env, process.platform, existsSync));
	let mcpError: string | undefined;
	if (mcp) {
		try {
			pi.registerMcpServer(mcp.name, {
				command: mcp.command,
				args: mcp.args,
				exposure: mcp.exposure,
				description: "Obsidian vault via the Docker MCP Toolkit gateway: list, search, read, append to and patch notes",
			});
		} catch (e) {
			mcpError = (e as Error).message;
		}
	}

	pi.on("session_start", async (_event, ctx) => {
		if (initial.error) ctx.ui.notify(`obsidian: ${initial.error} (using defaults)`, "warning");
		if (mcpError) ctx.ui.notify(`obsidian: could not register the MCP server: ${mcpError}`, "warning");
	});

	pi.on("session_shutdown", (_event, ctx) => {
		if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
	});

	// The evidence message is long; show one line in the transcript and the whole thing when expanded.
	pi.registerMessageRenderer(MESSAGE_TYPE, (message, { expanded, outputPad }, theme) => {
		const details = message.details as { date?: string; summary?: string; preview?: boolean } | undefined;
		const head = theme.fg("accent", details?.preview ? "Daily log evidence (preview)" : "Daily log request") + theme.fg("dim", ` ${details?.date ?? ""}: ${details?.summary ?? ""}`);
		const text = expanded && typeof message.content === "string" ? `${head}\n\n${message.content}` : head;
		const box = new Box(outputPad, 1, (t) => theme.bg("customMessageBg", t));
		box.addChild(new Text(text, 0, 0));
		return box;
	});

	// -- evidence collection ---------------------------------------------

	async function collect(ctx: ExtensionContext, config: ObsidianConfig, vault: Vault, day: Day, signal: AbortSignal | undefined): Promise<Digest> {
		const warnings: string[] = [];
		const gitCfg = config.git ?? {};
		const roots = gitCfg.roots?.length ? gitCfg.roots : [dirname(ctx.cwd)];
		const repoDirs = await findRepos(roots, gitCfg.depth ?? DEFAULTS.depth, { listDirs, exists: existsSync });
		if (!repoDirs.length) warnings.push(`no git repositories found under ${roots.join(", ")} (set "git.roots" in ${configPath()})`);
		const repos = await collectGit(repoDirs, day, gitCfg, {
			git: async (dir, args) => {
				// A day of commits is bounded by the date filters, but a large monorepo still prints a
				// lot; the cap keeps that inside pi and lets Esc cancel the whole collection.
				const r = await pi.exec("git", args, { cwd: dir, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER, signal });
				if (r.truncated) {
					// Keep the commits that arrived whole and say the rest is missing, instead of dropping the
					// busiest repository of the day from the log.
					warnings.push(`${basename(dir)}: git printed more than ${GIT_MAX_BUFFER >> 20} MiB for this day; some commits are missing`);
					return { stdout: wholeGitLogRecords(r.stdout), code: 0 };
				}
				if (r.killed && !signal?.aborted) warnings.push(`${basename(dir)}: git took longer than ${GIT_TIMEOUT_MS / 1000} s and was stopped; its commits are missing`);
				return { stdout: r.stdout, code: r.code };
			},
			canonical: (p) => realpathSync.native(p),
			readGitFile: (dir) => {
				try {
					const p = join(dir, ".git");
					return statSync(p).isFile() ? readFileSync(p, "utf8") : undefined;
				} catch {
					return undefined;
				}
			},
		});

		const sessionsCfg = config.sessions ?? {};
		const maxPrompts = sessionsCfg.maxPrompts ?? DEFAULTS.maxPrompts;
		const sessions: SessionDigest[] = [];
		const parse = async (files: string[], parser: (text: string, day: Day, file: string, maxPrompts: number) => SessionDigest | undefined) => {
			for (const file of files) {
				try {
					const s = parser(await readFile(file, "utf8"), day, file, maxPrompts);
					if (s) sessions.push(s);
				} catch (e) {
					warnings.push(`could not read ${file}: ${(e as Error).message}`);
				}
			}
		};
		if (sessionsCfg.pi !== false) {
			// getSessionDir() is normally just this project's folder. A daily log spans
			// projects, but an explicitly configured store must remain isolated.
			const manager = ctx.sessionManager;
			// Pi 1.8 implements this getter, but omits it from ReadonlySessionManager's
			// public type. SDK hosts may supply a narrower wrapper, so detect it and
			// keep the current store (never widen access) when it is unavailable.
			const dir = "getCustomSessionDir" in manager && typeof manager.getCustomSessionDir === "function"
				? manager.getCustomSessionDir() ?? join(agentDir(), "sessions")
				: manager.getSessionDir();
			await parse(await candidateSessionFiles(dir, day), parsePiSession);
		}
		if (sessionsCfg.claude !== false) {
			const dir = sessionsCfg.claudeDir ?? join(homedir(), ".claude", "projects");
			if (existsSync(dir)) await parse(await candidateSessionFiles(dir, day), parseClaudeSession);
		}
		const repoNames = repos.map((r) => r.name);
		for (const s of sessions) s.project = projectForCwd(s.cwd, repoNames);
		sessions.sort((a, b) => a.start.getTime() - b.start.getTime());
		const maxSessions = sessionsCfg.maxSessions ?? DEFAULTS.maxSessions;
		if (sessions.length > maxSessions) {
			warnings.push(`${sessions.length - maxSessions} shorter sessions were left out (sessions.maxSessions = ${maxSessions})`);
			sessions.sort((a, b) => b.promptCount + b.assistantCount - (a.promptCount + a.assistantCount));
			sessions.splice(maxSessions);
			sessions.sort((a, b) => a.start.getTime() - b.start.getTime());
		}

		const linkable: Record<string, string[]> = {};
		for (const folder of config.dailyLog?.linkFolders ?? DEFAULTS.linkFolders) {
			const names = (await listFiles(join(vault.path, folder), ".md")).filter((n) => !n.startsWith("_")).map((n) => n.slice(0, -3));
			if (names.length) linkable[folder] = names.slice(0, 80);
		}

		const notePath = dailyLogRelativePath(config.dailyLog, day.date);
		let existingNote: string | undefined;
		try {
			existingNote = await readFile(dailyLogPath(vault.path, config.dailyLog, day.date), "utf8");
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "ENOENT") warnings.push(`could not read the existing note: ${(e as Error).message}`);
		}
		return { day, repos, sessions, existingNote, linkable, notePath, warnings };
	}

	// -- tool ----------------------------------------------------------------

	pi.registerTool({
		name: "save_daily_log",
		label: "Save daily log",
		description:
			"Write a daily log note into the user's Obsidian vault at the configured daily-log path for the given date (YYYY-MM-DD). " +
			"Pass the complete Markdown of the note; frontmatter with date and tags is added when missing. Only call this when the user ran /daily-log or asked for a daily log.",
		promptSnippet: "save_daily_log: write the daily log note for a date into the user's Obsidian vault (after /daily-log)",
		promptGuidelines: ["Call save_daily_log only after /daily-log or when the user asks for a daily log; never log a day on your own initiative."],
		parameters: Type.Object({
			date: Type.String({ description: "Day the log is for, YYYY-MM-DD", pattern: "^\\d{4}-\\d{2}-\\d{2}$" }),
			markdown: Type.String({ description: "Complete Markdown content of the note" }),
			mode: Type.Optional(StringEnum(["replace", "append"] as const, { description: "replace (default) overwrites the note for that date; append adds to its end" })),
		}),
		outputSchema: Type.Object({
			path: Type.String({ description: "Absolute path of the note" }),
			vault: Type.String(),
			relativePath: Type.String({ description: "Path inside the vault" }),
			mode: Type.String(),
		}),
		// Writes inside the vault only; the default mode replaces the day's note.
		annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
		async execute(_id, params) {
			const day = resolveDay(params.date);
			if (!day) throw new Error(`"${params.date}" is not a valid date (YYYY-MM-DD)`);
			const loaded = await loadConfig();
			if (loaded.error) throw new Error(loaded.error);
			const vault = await resolveVault(loaded.config);
			const path = dailyLogPath(vault.path, loaded.config.dailyLog, day.date);
			const text = ensureFrontmatter(params.markdown, day.date, loaded.config.dailyLog?.tags ?? DEFAULTS.tags);
			// Queued with pi's own edit/write on the same file: tool calls of one message run in parallel.
			await withFileMutationQueue(path, async () => {
				await mkdir(dirname(path), { recursive: true });
				if (params.mode === "append" && existsSync(path)) await appendFile(path, `\n${text.replace(/^---\n[\s\S]*?\n---\n/, "")}`, "utf8");
				else await writeFile(path, text, "utf8");
			});
			const mode = params.mode === "append" ? "append" : "replace";
			const saved = { path, vault: vault.path, relativePath: dailyLogRelativePath(loaded.config.dailyLog, day.date), mode };
			return {
				content: [{ type: "text", text: `Saved the daily log for ${day.date} to ${path}` }],
				structuredContent: saved,
				details: saved,
			};
		},
	});

	// -- commands --------------------------------------------------------------

	pi.registerCommand("daily-log", {
		description: "Write today's (or another day's) activity log into Obsidian: /daily-log [today|yesterday|-N|YYYY-MM-DD] [preview]",
		getArgumentCompletions: (prefix) => {
			const subs = ["today", "yesterday", "preview"].filter((s) => s.startsWith(prefix.toLowerCase()));
			return subs.length ? subs.map((s) => ({ value: s, label: s })) : null;
		},
		handler: async (args, ctx) => {
			const parsed = parseCommandArgs(args);
			if (parsed.unknown.length) {
				ctx.ui.notify(`Usage: /daily-log [today|yesterday|-N|YYYY-MM-DD] [preview]  (unrecognised: ${parsed.unknown.join(" ")})`, "warning");
				return;
			}
			const day = resolveDay(parsed.dayArg);
			if (!day) {
				ctx.ui.notify(`"${parsed.dayArg}" is not a date I understand. Use today, yesterday, -N or YYYY-MM-DD.`, "warning");
				return;
			}
			const loaded = await loadConfig();
			if (loaded.error) {
				ctx.ui.notify(`obsidian: ${loaded.error}`, "error");
				return;
			}
			let vault: Vault;
			try {
				vault = await resolveVault(loaded.config);
			} catch (e) {
				ctx.ui.notify(`obsidian: ${(e as Error).message}`, "error");
				return;
			}
			if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("dim", `daily-log: collecting ${day.date}…`));
			// Captured once: `ctx.signal` is the running turn's signal and reads as undefined again once
			// that turn is over, which is exactly when an abort has to be noticed.
			const signal = ctx.signal;
			let digest: Digest;
			try {
				digest = await collect(ctx, loaded.config, vault, day, signal);
			} catch (e) {
				ctx.ui.notify(`obsidian: collecting evidence failed: ${(e as Error).message}`, "error");
				return;
			} finally {
				if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
			}
			if (signal?.aborted) {
				// Every git call that was still running came back as killed (exit 143 since pi 1.6), so the
				// digest is missing repositories. Asking for a log of half a day is worse than not asking.
				ctx.ui.notify(`obsidian: /daily-log ${day.date} cancelled; nothing was sent to the model.`, "info");
				return;
			}
			const summary = summarizeDigest(digest);
			const digestText = renderDigest(digest, loaded.config.maxDigestChars ?? DEFAULTS.maxDigestChars);
			if (parsed.preview) {
				pi.sendMessage({ customType: MESSAGE_TYPE, content: digestText, display: true, details: { date: day.date, summary, preview: true } });
				ctx.ui.notify(`${day.date}: ${summary}. Evidence is in the transcript (expand it with the tool-output toggle); nothing was sent to the model.`, "info");
				return;
			}
			if (!digest.repos.length && !digest.sessions.length) {
				// A question, not a permission request: terminals with program status (pi 1.6.1) show which.
				const go = ctx.hasUI
					? await ctx.ui.confirm("Nothing found", `No commits or sessions were found for ${day.date}. Ask the model to write a log anyway?`, { blockedKind: "question" })
					: false;
				if (!go) return;
			}
			const prompt = buildPrompt(digest, loaded.config.dailyLog, digestText);
			const idle = ctx.isIdle();
			pi.sendMessage(
				{ customType: MESSAGE_TYPE, content: prompt, display: true, details: { date: day.date, summary, preview: false } },
				{ triggerTurn: true, deliverAs: idle ? undefined : "followUp" },
			);
			ctx.ui.notify(
				`${day.date}: ${summary}. ${idle ? "Asking the model to write the log" : "Queued; the model writes the log after the current turn"} → ${digest.notePath}${digest.existingNote ? " (existing note will be rewritten)" : ""}.`,
				"info",
			);
		},
	});

	pi.registerCommand("obsidian", {
		description: "Obsidian link: /obsidian [status|open [today|yesterday|YYYY-MM-DD]]",
		getArgumentCompletions: (prefix) => {
			const subs = ["status", "open"].filter((s) => s.startsWith(prefix.toLowerCase()));
			return subs.length ? subs.map((s) => ({ value: s, label: s })) : null;
		},
		handler: async (args, ctx) => {
			const [sub = "status", ...rest] = args.trim().split(/\s+/).filter(Boolean);
			const loaded = await loadConfig();
			if (sub === "status") {
				const lines: string[] = [];
				if (loaded.error) lines.push(`Config: ${loaded.error} (defaults in use)`);
				else lines.push(`Config: ${configPath()}${existsSync(configPath()) ? "" : " (not found, using defaults)"}`);
				let vault: Vault | undefined;
				try {
					vault = await resolveVault(loaded.config);
					lines.push(`Vault: ${vault.path} (${vault.source === "config" ? "from config" : vault.source === "obsidian" ? "the vault Obsidian has open" : "from notes-sync.json"})`);
				} catch (e) {
					lines.push(`Vault: ${(e as Error).message}`);
				}
				const today = resolveDay("")!;
				const rel = dailyLogRelativePath(loaded.config.dailyLog, today.date);
				lines.push(`Today's log: ${rel}${vault && existsSync(dailyLogPath(vault.path, loaded.config.dailyLog, today.date)) ? " (exists)" : " (not written yet)"}`);
				const roots = loaded.config.git?.roots?.length ? loaded.config.git.roots : [dirname(ctx.cwd)];
				lines.push(`Git roots: ${roots.join(", ")} (depth ${loaded.config.git?.depth ?? DEFAULTS.depth})`);
				const docker = findOnPath("docker", process.env, process.platform, existsSync);
				lines.push(`Docker CLI: ${docker ?? "not on PATH"}`);
				const registered = pi.getMcpServers().find((s) => mcp && s.name === mcp.name);
				if (mcpError) lines.push(`MCP server: registration failed: ${mcpError}`);
				else if (mcp && registered) lines.push(`MCP server: "${mcp.name}" registered (${mcp.command} ${mcp.args.join(" ")}, exposure ${mcp.exposure}); see /mcp for its connection state`);
				else if (mcp) lines.push(`MCP server: "${mcp.name}" configured but not registered (another extension owns the name?)`);
				else lines.push(`MCP server: disabled (${loaded.config.mcp === false ? '"mcp": false' : "docker not found; set \"mcp\": true to force"})`);
				const port = loaded.config.restPort ?? DEFAULTS.restPort;
				const probe = await probeRestApi(port);
				lines.push(probe.ok ? `Local REST API: reachable on https://127.0.0.1:${port} — ${probe.info}` : `Local REST API: not reachable on port ${port} (${probe.error}); the Docker obsidian server needs Obsidian running with the Local REST API plugin`);
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}
			if (sub === "open") {
				const day = resolveDay(rest.join(" "));
				if (!day) {
					ctx.ui.notify("Usage: /obsidian open [today|yesterday|-N|YYYY-MM-DD]", "warning");
					return;
				}
				let vault: Vault;
				try {
					vault = await resolveVault(loaded.config);
				} catch (e) {
					ctx.ui.notify(`obsidian: ${(e as Error).message}`, "error");
					return;
				}
				const path = dailyLogPath(vault.path, loaded.config.dailyLog, day.date);
				if (!existsSync(path)) {
					ctx.ui.notify(`No daily log for ${day.date} yet (${path}). Run /daily-log ${day.date === resolveDay("")!.date ? "" : day.date} to write it.`.replace(/\s+to write/, " to write"), "warning");
					return;
				}
				await openExternal(pi, obsidianOpenUrl(basename(vault.path), dailyLogRelativePath(loaded.config.dailyLog, day.date)));
				ctx.ui.notify(`Opening ${path} in Obsidian`, "info");
				return;
			}
			ctx.ui.notify("Usage: /obsidian [status|open [date]]", "warning");
		},
	});
}
