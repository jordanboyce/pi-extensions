import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { after, before, describe, it } from "node:test";
import {
	buildPrompt,
	collectGit,
	commonDirFromGitFile,
	dailyLogPath,
	dailyLogRelativePath,
	type Digest,
	ensureFrontmatter,
	findOnPath,
	findRepos,
	gitLogArgs,
	obsidianAppConfigPath,
	obsidianOpenUrl,
	parseClaudeSession,
	parseCommandArgs,
	parseGitLog,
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
} from "../extensions/obsidian/digest.ts";

const run = promisify(execFile);
const DAY = resolveDay("2026-03-10")!;

describe("config", () => {
	it("accepts the example file and an empty object", async () => {
		const example = JSON.parse(await readFile(join(import.meta.dirname, "../extensions/obsidian/obsidian.example.json"), "utf8"));
		assert.equal(validateConfig(example).error, undefined);
		assert.equal(validateConfig({}).error, undefined);
	});
	it("reports the first problem in plain words", () => {
		assert.match(validateConfig([]).error!, /JSON object/);
		assert.match(validateConfig({ dailyLog: { fileName: "log.md" } }).error!, /\{\{date\}\}/);
		assert.match(validateConfig({ git: { depth: 9 } }).error!, /depth/);
		assert.match(validateConfig({ mcp: { exposure: "loud" } }).error!, /exposure/);
		assert.match(validateConfig({ mcp: { name: "my server" } }).error!, /mcp\.name/);
		assert.match(validateConfig({ sessions: { pi: "yes" } }).error!, /sessions\.pi/);
		assert.match(validateConfig({ restPort: 70000 }).error!, /restPort/);
		assert.equal(validateConfig({ mcp: false }).error, undefined);
	});
});

describe("days", () => {
	const now = new Date(2026, 10, 4, 9, 30); // 2026-11-04 09:30 local
	it("resolves today, yesterday, -N and explicit dates in local time", () => {
		assert.equal(resolveDay("", now)!.date, "2026-11-04");
		assert.equal(resolveDay("today", now)!.date, "2026-11-04");
		assert.equal(resolveDay("yesterday", now)!.date, "2026-11-03");
		assert.equal(resolveDay("-3", now)!.date, "2026-11-01");
		const d = resolveDay("2026-03-10", now)!;
		assert.equal(d.date, "2026-03-10");
		assert.equal(d.start.getTime(), new Date(2026, 2, 10).getTime());
		assert.equal(d.end.getTime(), new Date(2026, 2, 11).getTime());
		assert.equal(d.label, "Tuesday, 10 March 2026");
	});
	it("rejects nonsense and impossible dates", () => {
		assert.equal(resolveDay("tomorrow", now), undefined);
		assert.equal(resolveDay("2026-02-30", now), undefined);
		assert.equal(resolveDay("10/03/2026", now), undefined);
	});
	it("parses command arguments in any order", () => {
		assert.deepEqual(parseCommandArgs("yesterday preview"), { dayArg: "yesterday", preview: true, unknown: [] });
		assert.deepEqual(parseCommandArgs("--dry-run 2026-03-10"), { dayArg: "2026-03-10", preview: true, unknown: [] });
		assert.deepEqual(parseCommandArgs(""), { dayArg: "", preview: false, unknown: [] });
		assert.deepEqual(parseCommandArgs("today tomorrow"), { dayArg: "today", preview: false, unknown: ["tomorrow"] });
	});
});

describe("vault and note path", () => {
	it("finds Obsidian's own config per platform", () => {
		assert.equal(obsidianAppConfigPath("win32", "C:\\Users\\me", { APPDATA: "C:\\Users\\me\\AppData\\Roaming" }), "C:\\Users\\me\\AppData\\Roaming\\obsidian\\obsidian.json");
		assert.equal(obsidianAppConfigPath("darwin", "/Users/me", {}), "/Users/me/Library/Application Support/obsidian/obsidian.json");
		assert.equal(obsidianAppConfigPath("linux", "/home/me", {}), "/home/me/.config/obsidian/obsidian.json");
		assert.equal(obsidianAppConfigPath("linux", "/home/me", { XDG_CONFIG_HOME: "/cfg" }), "/cfg/obsidian/obsidian.json");
	});
	it("prefers the open vault, then the most recently used one", () => {
		assert.equal(pickVault({ vaults: { a: { path: "/v/a", ts: 5 }, b: { path: "/v/b", ts: 9, open: true }, c: { path: "/v/c", ts: 99 } } }), "/v/b");
		assert.equal(pickVault({ vaults: { a: { path: "/v/a", ts: 5 }, c: { path: "/v/c", ts: 99 } } }), "/v/c");
		assert.equal(pickVault({ vaults: {} }), undefined);
		assert.equal(pickVault(null), undefined);
	});
	it("builds the note path from the template", () => {
		assert.equal(dailyLogRelativePath(undefined, "2026-03-10"), "Daily Log/2026-03-10.md");
		assert.equal(dailyLogRelativePath({ folder: "Journal/{{year}}", fileName: "{{year}}-{{month}}-{{day}} log.md" }, "2026-03-10"), "Journal/{{year}}/2026-03-10 log.md");
		assert.equal(dailyLogRelativePath({ folder: "/Daily\\", fileName: "{{date}}.md" }, "2026-03-10"), "Daily/2026-03-10.md");
		assert.equal(dailyLogRelativePath({ folder: "../../etc", fileName: "{{date}}.md" }, "2026-03-10"), "etc/2026-03-10.md");
		assert.equal(dailyLogPath("C:\\Vault", undefined, "2026-03-10", "win32"), "C:\\Vault\\Daily Log\\2026-03-10.md");
		assert.equal(dailyLogPath("/vault", { folder: "Log" }, "2026-03-10", "posix"), "/vault/Log/2026-03-10.md");
	});
	it("obsidian:// URLs drop the extension and encode the rest", () => {
		assert.equal(obsidianOpenUrl("my notes", "Daily Log/2026-03-10.md"), "obsidian://open?vault=my%20notes&file=Daily%20Log%2F2026-03-10");
	});
	it("ensureFrontmatter adds or completes the frontmatter", () => {
		assert.equal(ensureFrontmatter("# Hi\n\nbody", "2026-03-10", ["daily-log"]), "---\ndate: 2026-03-10\ntags: [daily-log]\n---\n\n# Hi\n\nbody\n");
		assert.equal(ensureFrontmatter("---\ntitle: x\n---\n# Hi\n", "2026-03-10", ["a", "b"]), "---\ndate: 2026-03-10\ntitle: x\ntags: [a, b]\n---\n\n# Hi\n");
		const complete = "---\ndate: 2026-03-10\ntags: [z]\n---\n\n# Hi\n";
		assert.equal(ensureFrontmatter(`\uFEFF${complete.replace(/\n/g, "\r\n")}`, "2026-03-10", ["daily-log"]), complete);
	});
});

describe("git log parsing", () => {
	it("gitLogArgs covers every ref for the day and filters by author", () => {
		const args = gitLogArgs(DAY, "me@example.com");
		assert.ok(args.includes("--all") && args.includes("--source") && args.includes("--no-merges") && args.includes("--shortstat"));
		assert.ok(args.includes("--author=me@example.com"));
		assert.ok(args.some((a) => a === `--since=${DAY.start.toISOString()}`));
		assert.ok(args.some((a) => a === `--until=${DAY.end.toISOString()}`));
		assert.ok(!gitLogArgs(DAY, "*").some((a) => a.startsWith("--author")));
		assert.ok(!gitLogArgs(DAY, undefined).some((a) => a.startsWith("--author")));
	});
	it("parseGitLog reads records with and without a shortstat", () => {
		const out =
			"\x1eaaaa\x1faaa\x1fJane\x1fjane@x.io\x1f2026-03-10T09:15:00-07:00\x1frefs/heads/main\x1ffix: rounding | totals\n 3 files changed, 10 insertions(+), 2 deletions(-)\n\n" +
			"\x1ebbbb\x1fbbb\x1fJane\x1fjane@x.io\x1f2026-03-10T10:00:00-07:00\x1frefs/remotes/origin/feat\x1fdocs only\n 1 file changed, 1 insertion(+)\n";
		const [a, b] = parseGitLog(out);
		assert.deepEqual([a!.short, a!.ref, a!.subject, a!.files, a!.insertions, a!.deletions], ["aaa", "main", "fix: rounding | totals", 3, 10, 2]);
		assert.deepEqual([b!.ref, b!.files, b!.insertions, b!.deletions], ["origin/feat", 1, 1, 0]);
		assert.equal(a!.when.toISOString(), "2026-03-10T16:15:00.000Z");
	});
	it("commonDirFromGitFile reads a worktree pointer and ignores other .git files", () => {
		assert.equal(commonDirFromGitFile("gitdir: D:/vibe-repos/kerf/.git/worktrees/admin\n"), "D:/vibe-repos/kerf/.git");
		assert.equal(commonDirFromGitFile("gitdir: C:\\r\\proj\\.git\\worktrees\\x"), "C:/r/proj/.git");
		assert.equal(commonDirFromGitFile("gitdir: ../.git/modules/sub\n"), undefined, "submodule");
		assert.equal(commonDirFromGitFile("not a pointer"), undefined);
	});
	it("findRepos stops at a repo, skips dot and build folders and honours depth", async () => {
		const tree: Record<string, string[]> = { "/r": ["app", "node_modules", ".hidden", "group"], "/r/group": ["lib", "deep"], "/r/group/deep": ["x"] };
		const repos = new Set(["/r/app/.git", "/r/group/lib/.git", "/r/group/deep/x/.git", "/r/node_modules/.git", "/r/.hidden/.git"]);
		const deps = { listDirs: async (d: string) => tree[d] ?? [], exists: (p: string) => repos.has(p), platform: "posix" };
		assert.deepEqual(await findRepos(["/r"], 2, deps), ["/r/app", "/r/group/lib"]);
		assert.deepEqual(await findRepos(["/r"], 3, deps), ["/r/app", "/r/group/lib", "/r/group/deep/x"]);
		assert.deepEqual(await findRepos(["/r/app", "/r/app"], 2, deps), ["/r/app"]);
	});
});

describe("collectGit against a real repository", () => {
	let root: string;
	const env = { ...process.env, GIT_AUTHOR_NAME: "Jane", GIT_AUTHOR_EMAIL: "jane@x.io", GIT_COMMITTER_NAME: "Jane", GIT_COMMITTER_EMAIL: "jane@x.io" };
	const git = async (dir: string, args: string[]) => {
		try {
			const r = await run("git", args, { cwd: dir, env });
			return { stdout: r.stdout, code: 0 };
		} catch (e) {
			return { stdout: "", code: (e as { code?: number }).code ?? 1 };
		}
	};
	// The temp dir may be an 8.3 short path on Windows while git reports the worktree's common dir by its real path.
	const deps = {
		git,
		canonical: (p: string) => realpathSync.native(p),
		readGitFile: (dir: string) => {
			try {
				const p = join(dir, ".git");
				return statSync(p).isFile() ? readFileSync(p, "utf8") : undefined;
			} catch {
				return undefined;
			}
		},
	};
	const commit = async (dir: string, file: string, msg: string, at: string, who = env) => {
		await writeFile(join(dir, file), `${msg}\n${Math.random()}\n`);
		await run("git", ["add", "."], { cwd: dir, env: who });
		await run("git", ["commit", "-q", "-m", msg], { cwd: dir, env: { ...who, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at } });
	};
	const at = (h: number, m = 0) => new Date(2026, 2, 10, h, m).toISOString();

	before(async () => {
		root = await mkdtemp(join(tmpdir(), "pi-obsidian-git-"));
		const main = join(root, "proj");
		await mkdir(main);
		await run("git", ["init", "-q", "-b", "main", main], { env });
		await commit(main, "a.txt", "yesterday's work", new Date(2026, 2, 9, 18).toISOString());
		await commit(main, "b.txt", "feat: morning change", at(9, 5));
		await commit(main, "c.txt", "someone else's commit", at(11), { ...env, GIT_AUTHOR_NAME: "Bob", GIT_AUTHOR_EMAIL: "bob@x.io" });
		await commit(main, "d.txt", "fix: afternoon", at(15, 45));
		// A worktree on another branch: its commits belong to the same repository.
		await run("git", ["worktree", "add", "-q", "-b", "feature/x", join(root, "proj-wt", "x")], { cwd: main, env });
		await commit(join(root, "proj-wt", "x"), "e.txt", "feat: worktree commit", at(16, 10));
		// A second, unrelated repo with no commits that day.
		const other = join(root, "other");
		await mkdir(other);
		await run("git", ["init", "-q", "-b", "main", other], { env });
		await commit(other, "z.txt", "old", new Date(2026, 1, 1).toISOString());
	});
	after(async () => {
		await rm(root, { recursive: true, force: true }).catch(() => undefined);
	});

	it("folds worktrees into one repo, filters by author and day, and sorts by time", async () => {
		const repos = await findRepos([root], 2, { listDirs: async (d) => (await readdir(d, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name), exists: existsSync });
		assert.equal(repos.length, 3, `found ${repos.join(", ")}`);
		const activity = await collectGit(repos, DAY, { author: "jane@x.io" }, deps);
		assert.equal(activity.length, 1);
		const [proj] = activity;
		assert.equal(proj!.name, "proj");
		assert.equal(proj!.worktrees.length, 1);
		assert.deepEqual(
			proj!.commits.map((c) => c.subject),
			["feat: morning change", "fix: afternoon", "feat: worktree commit"],
		);
		assert.deepEqual(proj!.commits.map((c) => c.ref), ["main", "main", "feature/x"]);
		assert.ok(proj!.commits.every((c) => c.files === 1 && c.insertions === 2));
	});
	it("uses the repo's git identity when no author is configured, and keeps everyone with *", async () => {
		const main = join(root, "proj");
		await run("git", ["config", "user.email", "jane@x.io"], { cwd: main, env });
		const mine = await collectGit([main], DAY, {}, deps);
		assert.equal(mine[0]!.commits.length, 3);
		const everyone = await collectGit([main], DAY, { author: "*" }, deps);
		assert.equal(everyone[0]!.commits.length, 4);
		const capped = await collectGit([main], DAY, { author: "*", maxCommitsPerRepo: 2 }, deps);
		assert.deepEqual([capped[0]!.commits.length, capped[0]!.omitted], [2, 2]);
	});
});

describe("sessions", () => {
	const t = (h: number, m = 0) => new Date(2026, 2, 10, h, m).toISOString();
	const pi = (entries: unknown[]) => entries.map((e) => JSON.stringify(e)).join("\n");

	it("piSessionStart and sessionCandidate pre-filter files", () => {
		assert.equal(piSessionStart("2026-03-10T16-57-31-319Z_01a160af-1cb4.jsonl")!.toISOString(), "2026-03-10T16:57:31.319Z");
		assert.equal(piSessionStart("abc.jsonl"), undefined);
		assert.ok(sessionCandidate(new Date(2026, 2, 9, 23), new Date(2026, 2, 10, 1), DAY), "started yesterday, touched today");
		assert.ok(!sessionCandidate(new Date(2026, 2, 11, 0, 1), new Date(2026, 2, 12), DAY), "started after the day");
		assert.ok(!sessionCandidate(new Date(2026, 2, 9), new Date(2026, 2, 9, 23, 59), DAY), "ended before the day");
		assert.ok(sessionCandidate(undefined, new Date(2026, 2, 10, 12), DAY));
	});

	it("parsePiSession keeps only the day's prompts and counts tool calls", () => {
		const text = pi([
			{ type: "session", version: 3, id: "s1", timestamp: t(8), cwd: "D:\\work\\billing-api" },
			{ type: "session_info", id: "n", parentId: null, timestamp: t(8), name: "Ledger refactor" },
			{ type: "message", id: "a", parentId: null, timestamp: new Date(2026, 2, 9, 22).toISOString(), message: { role: "user", content: "yesterday's prompt" } },
			{ type: "message", id: "b", parentId: "a", timestamp: t(9, 2), message: { role: "user", content: [{ type: "text", text: "Refactor the  ledger\nmodule" }] } },
			{ type: "message", id: "c", parentId: "b", timestamp: t(9, 3), message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "toolCall", name: "read" }, { type: "toolCall", name: "edit" }, { type: "text", text: "ok" }] } },
			{ type: "message", id: "d", parentId: "c", timestamp: t(9, 4), message: { role: "toolResult", toolName: "read", content: [{ type: "text", text: "..." }] } },
			{ type: "message", id: "e", parentId: "d", timestamp: t(9, 5), message: { role: "user", content: "<git_context>injected</git_context>" } },
			{ type: "message", id: "f", parentId: "e", timestamp: t(9, 6), message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "toolCall", name: "edit" }] } },
		]);
		const s = parsePiSession(text, DAY, "f.jsonl")!;
		assert.equal(s.source, "pi");
		assert.equal(s.title, "Ledger refactor");
		assert.equal(s.project, "billing-api");
		assert.deepEqual(s.prompts, ["Refactor the ledger module"]);
		assert.equal(s.promptCount, 2);
		assert.equal(s.assistantCount, 2);
		assert.deepEqual(s.tools, { read: 1, edit: 2 });
		assert.deepEqual(s.models, ["claude-opus-5-5"]);
		assert.equal(s.start.getTime(), new Date(t(9, 2)).getTime());
		assert.equal(s.end.getTime(), new Date(t(9, 6)).getTime());
	});
	it("parsePiSession returns undefined for a session with nothing on that day", () => {
		const text = pi([
			{ type: "session", version: 3, id: "s1", timestamp: t(8), cwd: "/w" },
			{ type: "message", id: "a", parentId: null, timestamp: new Date(2026, 2, 9).toISOString(), message: { role: "user", content: "old" } },
		]);
		assert.equal(parsePiSession(text, DAY, "f.jsonl"), undefined);
		assert.equal(parsePiSession("not json\n{broken", DAY, "f.jsonl"), undefined);
	});
	it("parseClaudeSession skips sidechains, tool results and harness text, and reads the custom title", () => {
		const base = { cwd: "D:\\repos\\clio", gitBranch: "feat/library", sessionId: "x" };
		const text = pi([
			{ type: "custom-title", customTitle: "Collection tools", sessionId: "x" },
			{ ...base, type: "user", timestamp: t(9), message: { role: "user", content: "Add collection level export" } },
			{ ...base, type: "assistant", timestamp: t(9, 1), message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "tool_use", name: "Read" }, { type: "tool_use", name: "Edit" }] } },
			{ ...base, type: "user", timestamp: t(9, 2), message: { role: "user", content: [{ type: "tool_result", content: "stuff" }] } },
			{ ...base, type: "user", timestamp: t(9, 3), isSidechain: true, message: { role: "user", content: "subagent prompt" } },
			{ ...base, type: "user", timestamp: t(9, 4), isMeta: true, message: { role: "user", content: "meta" } },
			{ ...base, type: "user", timestamp: t(9, 5), message: { role: "user", content: [{ type: "text", text: "<system-reminder>\nstuff\n</system-reminder>" }, { type: "text", text: "Now add metrics" }] } },
			{ ...base, type: "assistant", timestamp: t(9, 6), message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "Done" }] } },
			{ type: "last-prompt", lastPrompt: "x" },
		]);
		const s = parseClaudeSession(text, DAY, "c.jsonl")!;
		assert.equal(s.source, "claude");
		assert.equal(s.title, "Collection tools");
		assert.equal(s.branch, "feat/library");
		assert.equal(s.project, "clio");
		assert.equal(s.promptCount, 2);
		assert.deepEqual(s.prompts, ["Add collection level export", "Now add metrics"]);
		assert.equal(s.assistantCount, 2);
		assert.deepEqual(s.tools, { Read: 1, Edit: 1 });
	});
	it("maxPrompts caps the quoted prompts but not the count", () => {
		const entries = [{ type: "session", version: 3, id: "s", timestamp: t(8), cwd: "/w" }];
		for (let i = 0; i < 5; i++) entries.push({ type: "message", id: `m${i}`, parentId: null, timestamp: t(10, i), message: { role: "user", content: `prompt ${i}` } } as never);
		const s = parsePiSession(pi(entries), DAY, "f", 2)!;
		assert.deepEqual([s.prompts.length, s.promptCount], [2, 5]);
	});
	it("projectForCwd maps worktree folders back to the repository", () => {
		const repos = ["kerf", "clio"];
		assert.equal(projectForCwd("D:\\vibe-repos\\kerf-wt\\admin", repos), "kerf");
		assert.equal(projectForCwd("D:\\vibe-repos\\clio\\.claude\\worktrees\\goofy-elion", repos), "clio");
		assert.equal(projectForCwd("/home/me/src/Clio", repos), "clio");
		assert.equal(projectForCwd("/home/me/src/unknown", repos), "unknown");
	});
});

describe("digest and prompt", () => {
	const session = (over: Partial<SessionDigest>): SessionDigest => ({
		source: "claude",
		cwd: "D:\\r\\clio",
		project: "clio",
		start: new Date(2026, 2, 10, 9),
		end: new Date(2026, 2, 10, 10),
		prompts: ["Add export"],
		promptCount: 1,
		assistantCount: 12,
		tools: { Read: 5, Edit: 3 },
		models: ["claude-opus-5-5"],
		file: "c.jsonl",
		...over,
	});
	const digest: Digest = {
		day: DAY,
		repos: [
			{
				name: "clio",
				dir: "D:\\r\\clio",
				worktrees: [],
				omitted: 0,
				commits: [
					{ hash: "a", short: "a1b2c3d", author: "Jane", email: "j@x", when: new Date(2026, 2, 10, 9, 15), ref: "main", subject: "Add export\u202e", files: 3, insertions: 40, deletions: 2 },
					{ hash: "b", short: "b2c3d4e", author: "Jane", email: "j@x", when: new Date(2026, 2, 10, 14, 0), ref: "feat/x", subject: "Tests", files: 1, insertions: 10, deletions: 0 },
				],
			},
		],
		sessions: [session({}), session({ source: "pi", project: "pi-extensions", title: "Obsidian extension", branch: undefined, cwd: "D:\\r\\pi-extensions" })],
		linkable: { Clients: ["Acme", "Beehive Window Cleaning"], Projects: [] },
		notePath: "Daily Log/2026-03-10.md",
		warnings: ["could not read X"],
	};

	it("summarizes and renders every section", () => {
		assert.equal(summarizeDigest(digest), "2 commits in 1 repository, 2 sessions");
		const text = renderDigest(digest);
		assert.match(text, /^# Evidence for Tuesday, 10 March 2026 \(2026-03-10\)/);
		assert.match(text, /## Git commits: 2 in 1 repository \(\+50\/-2 lines\)/);
		assert.match(text, /### clio — 2 commits, \+50\/-2 on main, feat\/x/);
		assert.match(text, /- 09:15 a1b2c3d \[main\] Add export \(3f \+40\/-2\)/);
		assert.ok(!text.includes("\u202e"), "bidi override removed");
		assert.match(text, /## Coding sessions: 2 sessions/);
		assert.match(text, /### clio — 1 session\n- 09:00–10:00 Claude Code: 1 prompt, 12 assistant messages\n {2}tools: Read 5, Edit 3\n {2}> Add export/);
		assert.match(text, /pi: 1 prompt, 12 assistant messages — "Obsidian extension"/);
		assert.match(text, /- Clients: \[\[Acme\]\], \[\[Beehive Window Cleaning\]\]/);
		assert.ok(!/- Projects:/.test(text), "empty link folders are left out");
		assert.match(text, /## Collection warnings\n\n- could not read X/);
		assert.match(text, /does not exist yet/);
	});
	it("includes the existing note and truncates to the cap", () => {
		const text = renderDigest({ ...digest, existingNote: "# Old\n\nold body" });
		assert.match(text, /\(exists, content below\)/);
		assert.match(text, /## Existing note for this date \(Daily Log\/2026-03-10\.md\)\n\n# Old\n\nold body/);
		const small = renderDigest({ ...digest, existingNote: "x".repeat(5000) }, 2000);
		assert.ok(small.length <= 2000);
		assert.match(small, /truncated/);
	});
	it("empty days say so", () => {
		const text = renderDigest({ ...digest, repos: [], sessions: [], warnings: [], linkable: {} });
		assert.match(text, /No commits by you were found/);
		assert.match(text, /No pi or Claude Code sessions/);
		assert.equal(summarizeDigest({ repos: [], sessions: [] }), "0 commits in 0 repositories, 0 sessions");
	});
	it("buildPrompt names the date, the tool, the note path, the style and the existing note", () => {
		const p = buildPrompt({ ...digest, existingNote: "old" }, { tags: ["daily-log", "work"], style: "Be terse." }, "EVIDENCE");
		assert.match(p, /daily log for Tuesday, 10 March 2026 \(2026-03-10\)/);
		assert.match(p, /tags: \[daily-log, work\]/);
		assert.match(p, /call save_daily_log with date "2026-03-10"/);
		assert.match(p, /writes Daily Log\/2026-03-10\.md/);
		assert.match(p, /A note already exists for this date/);
		assert.match(p, /Style notes from my config: Be terse\./);
		assert.match(p, /<daily_log_evidence>\nEVIDENCE\n<\/daily_log_evidence>$/);
		assert.ok(!buildPrompt(digest, undefined, "E").includes("already exists"));
	});
});

describe("mcp and PATH", () => {
	it("findOnPath handles PATHEXT on Windows and plain names elsewhere", () => {
		const files = new Set(["C:\\Program Files\\Docker\\docker.exe", "/usr/bin/docker"]);
		assert.equal(findOnPath("docker", { PATH: "C:\\Windows;C:\\Program Files\\Docker", PATHEXT: ".COM;.EXE;.BAT" }, "win32", (p) => files.has(p)), "C:\\Program Files\\Docker\\docker.exe");
		assert.equal(findOnPath("docker", { PATH: "/bin:/usr/bin" }, "linux", (p) => files.has(p)), "/usr/bin/docker");
		assert.equal(findOnPath("docker", { PATH: "/bin" }, "linux", (p) => files.has(p)), undefined);
		assert.equal(findOnPath("docker", {}, "linux", () => true), undefined);
	});
	it("resolveMcp follows enabled/auto and applies overrides", () => {
		assert.equal(resolveMcp({ mcp: false }, true), undefined);
		assert.equal(resolveMcp({}, false), undefined, "auto without docker");
		assert.deepEqual(resolveMcp({}, true), { name: "obsidian", command: "docker", args: ["mcp", "gateway", "run", "--servers", "obsidian"], exposure: "codemode" });
		assert.equal(resolveMcp({ mcp: true }, false)!.name, "obsidian", "forced on without docker");
		assert.equal(resolveMcp({ mcp: { enabled: false } }, true), undefined);
		const custom = resolveMcp({ mcp: { name: "vault", command: "npx", args: ["-y", "mcp-obsidian"], exposure: "direct" } }, false)!;
		assert.deepEqual(custom, { name: "vault", command: "npx", args: ["-y", "mcp-obsidian"], exposure: "direct" });
	});
});
