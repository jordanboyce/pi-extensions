/**
 * pi-patch
 *
 * Select a `.patch` / `.diff` file from anywhere on your system (e.g. a patch exported from a
 * Claude Desktop scratch copy of the repo) and safely inspect, dry-run, and apply it to the
 * repository pi is currently working in.
 *
 *   /patch                 pick from recent patches, browse folders, or enter a path
 *   /patch <file>          inspect and apply a specific patch file
 *   /patch <dir>           browse a directory for patch files
 *   /patch browse [dir]    open the interactive directory browser
 *   /patch check <file>    dry-run check and diffstat without modifying the repo
 *   /patch status          show repo root, search folders, and discovered patches
 *
 * Config (optional): ~/.pi/agent/patch.json  -  see patch.ts PatchConfig.
 */

import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import {
	assessPatch,
	buildAgentPatchPrompt,
	buildGitApplyArgs,
	DEFAULTS,
	findPatchFiles,
	formatAge,
	formatBytes,
	formatCandidateOption,
	hasPatchExtension,
	parsePatch,
	parseRejectedFiles,
	renderPreview,
	resolveSearchDirs,
	resolveUserPath,
	validateConfig,
	type ApplyMode,
	type DirEntry,
	type GitRunner,
	type PatchAssessment,
	type PatchCandidate,
	type PatchConfig,
	type PatchSummary,
} from "./patch.ts";

const STATUS_KEY = "patch";
const MESSAGE_TYPE = "patch-apply";
const GIT_MAX_BUFFER = 4 << 20;
const GIT_TIMEOUT_MS = 30_000;

const BROWSE_LABEL = "[Browse directories…]";
const ENTER_PATH_LABEL = "[Enter file path…]";
const SHOW_ALL_LABEL = "[Show all files in this folder]";
const SHOW_PATCHES_ONLY_LABEL = "[Show only patch files]";
const CANCEL_LABEL = "Cancel";

function configPath(): string {
	return process.env.PI_PATCH_CONFIG || join(getAgentDir(), "patch.json");
}

/** A missing file means defaults; a broken one is reported (and defaults are used) rather than silently ignored. */
async function loadConfig(): Promise<{ config: PatchConfig; error?: string }> {
	let text: string;
	try {
		text = await readFile(configPath(), "utf8");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return { config: { ...DEFAULTS, extensions: [...DEFAULTS.extensions] } };
		return { config: { ...DEFAULTS, extensions: [...DEFAULTS.extensions] }, error: `could not read ${configPath()}: ${(e as Error).message}` };
	}
	try {
		const r = validateConfig(JSON.parse(text));
		return r.error ? { config: { ...DEFAULTS, extensions: [...DEFAULTS.extensions] }, error: `${configPath()}: ${r.error}` } : { config: r.config! };
	} catch (e) {
		return { config: { ...DEFAULTS, extensions: [...DEFAULTS.extensions] }, error: `${configPath()} is not valid JSON: ${(e as Error).message}` };
	}
}

async function listDirEntries(dir: string): Promise<DirEntry[]> {
	try {
		const raw = await readdir(dir, { withFileTypes: true });
		return raw.map((d) => ({ name: d.name, isFile: d.isFile(), isDirectory: d.isDirectory() }));
	} catch {
		return [];
	}
}

async function statSafe(p: string): Promise<{ mtimeMs: number; size: number; isFile: boolean; isDirectory: boolean } | undefined> {
	try {
		const s = await stat(p);
		return { mtimeMs: s.mtimeMs, size: s.size, isFile: s.isFile(), isDirectory: s.isDirectory() };
	} catch {
		return undefined;
	}
}

export default function patchExtension(pi: ExtensionAPI) {
	let config: PatchConfig = { ...DEFAULTS, extensions: [...DEFAULTS.extensions] };
	let recentCache: PatchCandidate[] = [];

	function gitFor(cwd: string, signal?: AbortSignal): GitRunner {
		return async (args) => {
			const r = await pi.exec("git", ["--no-pager", "-c", "core.quotepath=false", ...args], {
				cwd,
				timeout: GIT_TIMEOUT_MS,
				maxBuffer: GIT_MAX_BUFFER,
				signal,
			});
			return { stdout: r.stdout, stderr: r.stderr, code: r.code, truncated: r.truncated };
		};
	}

	async function repoRootOf(cwd: string, signal?: AbortSignal): Promise<string | undefined> {
		const r = await gitFor(cwd, signal)(["rev-parse", "--show-toplevel"]);
		return r.code === 0 ? r.stdout.trim() || undefined : undefined;
	}

	async function scanPatches(repoRoot: string, cwd: string): Promise<{ dirs: string[]; patches: PatchCandidate[] }> {
		const dirs = resolveSearchDirs(config, repoRoot, cwd, homedir(), process.platform, process.env);
		const patches = await findPatchFiles(
			dirs,
			{ maxDepth: config.maxDepth, maxFiles: config.maxFiles, extensions: config.extensions },
			{
				listEntries: listDirEntries,
				stat: async (p) => {
					const s = await statSafe(p);
					return s?.isFile ? { mtimeMs: s.mtimeMs, size: s.size } : undefined;
				},
				platform: process.platform,
			},
		);
		recentCache = patches;
		return { dirs, patches };
	}

	/** Prompts the user to type/paste/drag a patch file path. */
	async function promptForPath(ctx: ExtensionContext): Promise<string | undefined> {
		const raw = await ctx.ui.input(
			"Patch file path",
			"Path to .patch or .diff file (supports ~, relative paths, quotes, or drag-and-drop)",
			{ blockedKind: "question" },
		);
		if (!raw?.trim()) return undefined;
		return resolveUserPath(raw, ctx.cwd, homedir(), process.env, process.platform, existsSync);
	}

	/** Interactive TUI directory browser built on `ctx.ui.select` so it works locally, in WSL, and over SSH. */
	async function browseForPatch(ctx: ExtensionContext, startDir: string): Promise<string | undefined> {
		let dir = startDir;
		let showAll = false;
		const home = homedir();
		const platform = process.platform;

		for (;;) {
			const entries = await listDirEntries(dir);
			const now = Date.now();

			const fileEntries = entries.filter((e) => e.isFile && (showAll || hasPatchExtension(e.name, config.extensions)));
			const filesWithStat = (
				await Promise.all(
					fileEntries.map(async (e) => {
						const full = join(dir, e.name);
						const s = await statSafe(full);
						return s ? { name: e.name, path: full, mtimeMs: s.mtimeMs, size: s.size } : undefined;
					}),
				)
			)
				.filter((x): x is { name: string; path: string; mtimeMs: number; size: number } => !!x)
				.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));

			const dirs = entries
				.filter((e) => e.isDirectory && e.name !== ".git" && e.name !== "node_modules")
				.sort((a, b) => a.name.localeCompare(b.name));

			const parent = dirname(dir);
			const optionToAction = new Map<string, { kind: "up" } | { kind: "dir"; path: string } | { kind: "file"; path: string } | { kind: "toggle" } | { kind: "input" }>();
			const options: string[] = [];

			if (parent && parent !== dir) {
				const label = "..  (parent folder)";
				options.push(label);
				optionToAction.set(label, { kind: "up" });
			}
			for (const f of filesWithStat) {
				const label = `${f.name}  (${formatAge(now - f.mtimeMs)}, ${formatBytes(f.size)})`;
				options.push(label);
				optionToAction.set(label, { kind: "file", path: f.path });
			}
			for (const d of dirs) {
				const label = `${d.name}/`;
				options.push(label);
				optionToAction.set(label, { kind: "dir", path: join(dir, d.name) });
			}
			const toggleLabel = showAll ? SHOW_PATCHES_ONLY_LABEL : SHOW_ALL_LABEL;
			options.push(toggleLabel, ENTER_PATH_LABEL);
			optionToAction.set(toggleLabel, { kind: "toggle" });
			optionToAction.set(ENTER_PATH_LABEL, { kind: "input" });

			const title = `Browse for patch: ${dir}`;
			const picked = await ctx.ui.select(title, options, { blockedKind: "question" });
			if (!picked) return undefined;
			const action = optionToAction.get(picked);
			if (!action) return undefined;
			if (action.kind === "up") {
				dir = parent;
			} else if (action.kind === "dir") {
				dir = action.path;
			} else if (action.kind === "toggle") {
				showAll = !showAll;
			} else if (action.kind === "input") {
				return promptForPath(ctx);
			} else {
				return action.path;
			}
		}
	}

	/** Lets the user choose a patch from recent discovered files, browse directories, or type a path. */
	async function pickPatchFile(ctx: ExtensionContext, repoRoot: string): Promise<string | undefined> {
		const { patches } = await scanPatches(repoRoot, ctx.cwd);
		const now = Date.now();
		const home = homedir();
		const platform = process.platform;

		const labelToPath = new Map<string, string>();
		const options: string[] = [];
		for (const p of patches) {
			const label = formatCandidateOption(p, now, repoRoot, home, platform);
			options.push(label);
			labelToPath.set(label, p.path);
		}
		options.push(BROWSE_LABEL, ENTER_PATH_LABEL);

		const title = patches.length
			? `Select a patch to apply to ${basename(repoRoot)} (${patches.length} found)`
			: `No recent ${config.extensions.join("/")} files found — browse or enter a path`;
		const picked = await ctx.ui.select(title, options, { blockedKind: "question" });
		if (!picked) return undefined;
		if (picked === BROWSE_LABEL) return browseForPatch(ctx, dirname(repoRoot) || repoRoot);
		if (picked === ENTER_PATH_LABEL) return promptForPath(ctx);
		return labelToPath.get(picked);
	}

	function sendToAgent(ctx: ExtensionContext, patchPath: string, summary: PatchSummary, assessment: PatchAssessment, opts?: { conflictFiles?: string[]; rejectedFiles?: string[] }): void {
		const prompt = buildAgentPatchPrompt(patchPath, summary, assessment, opts);
		const idle = ctx.isIdle();
		pi.sendMessage(
			{
				customType: MESSAGE_TYPE,
				content: prompt,
				display: true,
				details: {
					patch: basename(patchPath),
					files: summary.files.length,
					additions: summary.totalAdditions,
					deletions: summary.totalDeletions,
				},
			},
			{ triggerTurn: true, deliverAs: idle ? undefined : "followUp" },
		);
		ctx.ui.notify(
			idle
				? `Asking pi to apply ${basename(patchPath)} (${summary.files.length} file${summary.files.length === 1 ? "" : "s"})…`
				: `Queued; pi will apply ${basename(patchPath)} after the current turn.`,
			"info",
		);
	}

	/** Inspects, dry-runs, previews, and (unless `checkOnly`) prompts to apply a patch file. */
	async function processPatch(ctx: ExtensionContext, repoRoot: string, patchPath: string, checkOnly: boolean): Promise<void> {
		const info = await statSafe(patchPath);
		if (!info) {
			ctx.ui.notify(`patch: file not found: ${patchPath}`, "error");
			return;
		}
		if (!info.isFile) {
			if (info.isDirectory && !checkOnly && ctx.hasUI) {
				const chosen = await browseForPatch(ctx, patchPath);
				if (chosen) await processPatch(ctx, repoRoot, chosen, false);
				return;
			}
			ctx.ui.notify(`patch: not a file: ${patchPath}`, "error");
			return;
		}
		if (info.size === 0) {
			ctx.ui.notify(`patch: ${patchPath} is empty.`, "warning");
			return;
		}
		if (info.size > config.maxBytes) {
			ctx.ui.notify(
				`patch: ${basename(patchPath)} is ${formatBytes(info.size)}, over the ${formatBytes(config.maxBytes)} limit (raise "maxBytes" in ${configPath()} if intended).`,
				"error",
			);
			return;
		}

		let raw: string;
		try {
			raw = await readFile(patchPath, "utf8");
		} catch (e) {
			ctx.ui.notify(`patch: could not read ${patchPath}: ${(e as Error).message}`, "error");
			return;
		}

		const summary = parsePatch(raw);
		if (!summary.isValid) {
			ctx.ui.notify(`patch: ${basename(patchPath)} does not look like a unified diff or git patch.`, "error");
			return;
		}

		const signal = ctx.signal;
		const git = gitFor(repoRoot, signal);
		if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("dim", `patch: checking ${basename(patchPath)}…`));
		let assessment: PatchAssessment;
		try {
			assessment = await assessPatch(git, patchPath, summary);
		} catch (e) {
			ctx.ui.notify(`patch: dry-run check failed: ${(e as Error).message}`, "error");
			return;
		} finally {
			if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
		}
		if (signal?.aborted) {
			ctx.ui.notify("patch: cancelled.", "info");
			return;
		}

		const preview = renderPreview(patchPath, summary, assessment, repoRoot);
		ctx.ui.notify(preview, summary.warnings.length || !assessment.clean ? "warning" : "info");

		if (checkOnly || !ctx.hasUI) return;

		// Build context-aware action menu based on dry-run results
		const actions: Array<{ label: string; kind: ApplyMode | "agent" | "cancel" }> = [];
		if (assessment.clean) {
			actions.push({ label: "Apply to working tree (git apply)", kind: "apply" });
			actions.push({ label: "Apply and stage (git apply --index)", kind: "index" });
			if (summary.isMailbox) {
				actions.push({ label: `Apply as commit${summary.commits.length === 1 ? "" : "s"} (git am --3way)`, kind: "am" });
			}
		} else {
			if (assessment.cleanIgnoreWhitespace) {
				actions.push({ label: "Apply ignoring whitespace (git apply --ignore-whitespace)", kind: "whitespace" });
			}
			actions.push({ label: "Apply with 3-way merge (git apply --3way)", kind: "3way" });
			if (summary.isMailbox) {
				actions.push({ label: `Apply as commit${summary.commits.length === 1 ? "" : "s"} with 3-way merge (git am --3way)`, kind: "am" });
			}
			actions.push({ label: "Apply matching hunks + write .rej files (git apply --reject)", kind: "reject" });
			actions.push({ label: "Ask pi to apply this patch intelligently", kind: "agent" });
		}
		actions.push({ label: CANCEL_LABEL, kind: "cancel" });

		const choice = await ctx.ui.select(
			`Apply ${basename(patchPath)} (${summary.files.length} file${summary.files.length === 1 ? "" : "s"}, +${summary.totalAdditions}/-${summary.totalDeletions})?`,
			actions.map((a) => a.label),
			{ blockedKind: "question" },
		);
		const selected = actions.find((a) => a.label === choice);
		if (!selected || selected.kind === "cancel") {
			ctx.ui.notify("patch: cancelled; repository untouched.", "info");
			return;
		}
		if (selected.kind === "agent") {
			sendToAgent(ctx, patchPath, summary, assessment);
			return;
		}

		await executeApply(ctx, repoRoot, git, patchPath, summary, assessment, selected.kind, signal);
	}

	async function executeApply(
		ctx: ExtensionContext,
		repoRoot: string,
		git: GitRunner,
		patchPath: string,
		summary: PatchSummary,
		assessment: PatchAssessment,
		mode: ApplyMode,
		signal: AbortSignal | undefined,
	): Promise<void> {
		const args = buildGitApplyArgs(mode, patchPath, assessment.stripLevel);
		if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("dim", `patch: applying ${basename(patchPath)}…`));
		let res: { stdout: string; stderr: string; code: number; truncated?: boolean };
		try {
			res = await git(args);
		} catch (e) {
			ctx.ui.notify(`patch: git ${args[0]} failed: ${(e as Error).message}`, "error");
			return;
		} finally {
			if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
		}
		if (signal?.aborted) {
			ctx.ui.notify("patch: cancelled.", "warning");
			return;
		}

		const detail = (res.stderr || res.stdout).trim();

		if (res.code === 0) {
			pi.events?.emit("patch:applied", {
				repoRoot,
				patchPath,
				mode,
				files: summary.files.map((f) => f.path),
			});
			const undoHint =
				mode === "am"
					? "Review with `git log` / `git show`."
					: mode === "index"
						? "Changes are staged; review with `git diff --cached`."
						: `Review with \`git status\` / \`git diff\`. Undo with \`git apply -R ${JSON.stringify(patchPath)}\`.`;
			ctx.ui.notify(
				`Applied ${basename(patchPath)} (${summary.files.length} file${summary.files.length === 1 ? "" : "s"}, +${summary.totalAdditions}/-${summary.totalDeletions}) via \`git ${args.slice(0, -2).join(" ")}\`.\n${undoHint}${detail ? `\n${detail}` : ""}`,
				"info",
			);
			return;
		}

		// Partial / conflicted apply handling
		if (mode === "3way") {
			const unmerged = await git(["diff", "--name-only", "--diff-filter=U"]);
			const conflictFiles = unmerged.code === 0 ? unmerged.stdout.split(/\r?\n/).filter(Boolean) : [];
			if (conflictFiles.length) {
				ctx.ui.notify(
					`git apply --3way applied with merge conflicts in ${conflictFiles.length} file${conflictFiles.length === 1 ? "" : "s"}:\n${conflictFiles.map((f) => `  • ${f}`).join("\n")}`,
					"warning",
				);
				if (ctx.hasUI) {
					const resolveWithPi = await ctx.ui.confirm(
						"Resolve conflicts with pi?",
						`Ask pi to resolve the merge conflict markers in ${conflictFiles.join(", ")}?`,
						{ blockedKind: "question" },
					);
					if (resolveWithPi) sendToAgent(ctx, patchPath, summary, assessment, { conflictFiles });
				}
				return;
			}
		}

		if (mode === "reject") {
			const rejectedFiles = parseRejectedFiles(res.stderr);
			ctx.ui.notify(
				`git apply --reject applied matching hunks.${rejectedFiles.length ? `\nRejected hunks saved in:\n${rejectedFiles.map((f) => `  • ${f}`).join("\n")}` : ""}${detail ? `\n${detail}` : ""}`,
				"warning",
			);
			if (rejectedFiles.length && ctx.hasUI) {
				const finishWithPi = await ctx.ui.confirm(
					"Apply rejected hunks with pi?",
					`Ask pi to apply the remaining hunks from ${rejectedFiles.join(", ")} and remove the .rej files?`,
					{ blockedKind: "question" },
				);
				if (finishWithPi) sendToAgent(ctx, patchPath, summary, assessment, { rejectedFiles });
			}
			return;
		}

		if (mode === "am") {
			ctx.ui.notify(
				`git am stopped with conflicts:\n${detail || `git am exited ${res.code}`}\nResolve conflicts and run \`git am --continue\`, or undo with \`git am --abort\`.`,
				"warning",
			);
			return;
		}

		ctx.ui.notify(`patch: git ${args[0]} failed (exit ${res.code}):\n${detail || "(no output)"}`, "error");
	}

	// -- lifecycle ----------------------------------------------------------

	pi.on("session_start", async (_event, ctx) => {
		const loaded = await loadConfig();
		config = loaded.config;
		recentCache = [];
		if (loaded.error) ctx.ui.notify(`patch: ${loaded.error} (using defaults)`, "warning");
	});

	pi.on("session_shutdown", (_event, ctx) => {
		if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
	});

	pi.registerMessageRenderer(MESSAGE_TYPE, (message, { expanded, outputPad }, theme) => {
		const details = message.details as { patch?: string; files?: number; additions?: number; deletions?: number } | undefined;
		const head =
			theme.fg("accent", "Patch apply request") +
			theme.fg(
				"dim",
				details?.patch
					? ` ${details.patch} (${details.files ?? 0} files, +${details.additions ?? 0}/-${details.deletions ?? 0})`
					: "",
			);
		const text = expanded && typeof message.content === "string" ? `${head}\n\n${message.content}` : head;
		const box = new Box(outputPad, 1, (t) => theme.bg("customMessageBg", t));
		box.addChild(new Text(text, 0, 0));
		return box;
	});

	// -- command ------------------------------------------------------------

	pi.registerCommand("patch", {
		description: "Select and apply a .patch/.diff file to this repository: /patch [<file>|<dir>|browse [dir]|check <file>|status]",
		getArgumentCompletions: (prefix) => {
			const trimmed = prefix.trimStart();
			const subs = ["browse", "check", "status"].filter((s) => s.startsWith(trimmed.toLowerCase()));
			const files = recentCache
				.filter((p) => p.name.toLowerCase().includes(trimmed.toLowerCase()) || p.path.toLowerCase().includes(trimmed.toLowerCase()))
				.slice(0, 10)
				.map((p) => ({ value: /\s/.test(p.path) ? `"${p.path}"` : p.path, label: `${p.name} (${p.dir})` }));
			const items = [...subs.map((s) => ({ value: s, label: s })), ...files];
			return items.length ? items : null;
		},
		handler: async (args, ctx) => {
			const loaded = await loadConfig();
			config = loaded.config;
			if (loaded.error) ctx.ui.notify(`patch: ${loaded.error} (using defaults)`, "warning");

			const signal = ctx.signal;
			const repoRoot = await repoRootOf(ctx.cwd, signal);
			if (signal?.aborted) return;
			if (!repoRoot) {
				ctx.ui.notify("patch: current directory is not inside a git repository.", "error");
				return;
			}

			const raw = args.trim();
			if (!raw) {
				if (!ctx.hasUI) {
					ctx.ui.notify("Usage: /patch <file>  (or /patch check <file>, /patch status)", "warning");
					return;
				}
				const picked = await pickPatchFile(ctx, repoRoot);
				if (picked) await processPatch(ctx, repoRoot, picked, false);
				return;
			}

			const firstSpace = raw.search(/\s/);
			const head = (firstSpace === -1 ? raw : raw.slice(0, firstSpace)).toLowerCase();
			const rest = firstSpace === -1 ? "" : raw.slice(firstSpace).trim();

			if (head === "status") {
				const { dirs, patches } = await scanPatches(repoRoot, ctx.cwd);
				const statusRes = await gitFor(repoRoot, signal)(["status", "--porcelain=v1"]);
				const dirtyCount = statusRes.code === 0 ? statusRes.stdout.split(/\r?\n/).filter(Boolean).length : 0;
				const lines = [
					`Target repo: ${repoRoot} (${dirtyCount ? `${dirtyCount} uncommitted change${dirtyCount === 1 ? "" : "s"}` : "clean"})`,
					`Extensions: ${config.extensions.join(", ")} (depth ${config.maxDepth}, max ${formatBytes(config.maxBytes)})`,
					"Search folders:",
					...dirs.map((d) => `  ${d}`),
					`Recent patches found: ${patches.length}`,
					...patches.slice(0, 8).map((p) => `  • ${formatCandidateOption(p, Date.now(), repoRoot, homedir(), process.platform)}`),
				];
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}

			if (head === "help" || head === "--help" || head === "-h") {
				ctx.ui.notify(
					[
						"Usage: /patch [<file>|<dir>|browse [dir]|check <file>|status]",
						"  /patch               pick from recent patches, browse folders, or enter a path",
						"  /patch <file>        inspect, dry-run, and apply a patch file",
						"  /patch browse [dir]  browse directories for a patch file",
						"  /patch check <file>  dry-run check and diffstat without modifying the repo",
						"  /patch status        show repo root, search folders, and discovered patches",
					].join("\n"),
					"info",
				);
				return;
			}

			if (head === "browse") {
				if (!ctx.hasUI) {
					ctx.ui.notify("patch: interactive browsing requires UI mode. Pass a file path instead: /patch <file>", "warning");
					return;
				}
				const start = rest ? resolveUserPath(rest, ctx.cwd, homedir(), process.env, process.platform, existsSync) : dirname(repoRoot) || repoRoot;
				const info = await statSafe(start);
				const dir = info?.isDirectory ? start : dirname(repoRoot) || repoRoot;
				const chosen = await browseForPatch(ctx, dir);
				if (chosen) await processPatch(ctx, repoRoot, chosen, false);
				return;
			}

			if (head === "check") {
				let target: string | undefined;
				if (rest) {
					target = resolveUserPath(rest, ctx.cwd, homedir(), process.env, process.platform, existsSync);
				} else if (ctx.hasUI) {
					target = await pickPatchFile(ctx, repoRoot);
				}
				if (!target) {
					if (!ctx.hasUI) ctx.ui.notify("Usage: /patch check <file>", "warning");
					return;
				}
				await processPatch(ctx, repoRoot, target, true);
				return;
			}

			// Direct path (file or directory) — supports spaces, quotes, ~, and drag-and-drop
			const resolved = resolveUserPath(raw, ctx.cwd, homedir(), process.env, process.platform, existsSync);
			await processPatch(ctx, repoRoot, resolved, false);
		},
	});
}
