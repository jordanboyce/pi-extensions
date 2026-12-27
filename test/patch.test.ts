import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdtemp, mkdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { after, before, describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import patchExtension from "../extensions/patch/index.ts";
import {
	assessPatch,
	buildAgentPatchPrompt,
	buildGitApplyArgs,
	DEFAULTS,
	defaultSearchDirs,
	findPatchFiles,
	formatCandidateOption,
	parsePatch,
	parseRejectedFiles,
	renderPreview,
	resolveSearchDirs,
	resolveUserPath,
	unsafePathReason,
	validateConfig,
	type GitRunner,
} from "../extensions/patch/patch.ts";

const exec = promisify(execFile);

function makeGitRunner(cwd: string): GitRunner {
	return async (args) => {
		try {
			const r = await exec("git", ["--no-pager", "-c", "core.quotepath=false", ...args], { cwd });
			return { stdout: r.stdout, stderr: r.stderr, code: 0 };
		} catch (e) {
			const err = e as { stdout?: string; stderr?: string; code?: number };
			return { stdout: err.stdout ?? "", stderr: err.stderr ?? "", code: typeof err.code === "number" ? err.code : 1 };
		}
	};
}

describe("patch config validation", () => {
	it("accepts empty and full configs", () => {
		assert.deepEqual(validateConfig({}).config, DEFAULTS);
		const full = validateConfig({
			searchDirs: ["~/Downloads", "${SCRATCH_DIR}"],
			maxDepth: 3,
			maxFiles: 40,
			maxBytes: 2048,
			extensions: ["patch", ".DIFF", ".patch"],
		});
		assert.equal(full.error, undefined);
		assert.deepEqual(full.config, {
			searchDirs: ["~/Downloads", "${SCRATCH_DIR}"],
			maxDepth: 3,
			maxFiles: 40,
			maxBytes: 2048,
			extensions: [".patch", ".diff"],
		});
	});

	it("rejects unknown keys and out-of-range fields", () => {
		assert.match(validateConfig([]).error ?? "", /JSON object/);
		assert.match(validateConfig({ bogus: true }).error ?? "", /unknown key/);
		assert.match(validateConfig({ searchDirs: [] }).error ?? "", /non-empty array/);
		assert.match(validateConfig({ maxDepth: 9 }).error ?? "", /between 0 and 4/);
		assert.match(validateConfig({ maxFiles: 0 }).error ?? "", /between 1 and 200/);
		assert.match(validateConfig({ maxBytes: 512 }).error ?? "", />= 1024/);
		assert.match(validateConfig({ extensions: ["bad ext!"] }).error ?? "", /valid file extension/);
	});
});

describe("path resolution and search directories", () => {
	it("cleans quotes, @ prefix, POSIX escapes, ~ and ${VAR}", () => {
		assert.equal(resolveUserPath('"~/Downloads/my fix.patch"', "/repo", "/home/u", {}, "linux"), "/home/u/Downloads/my fix.patch");
		assert.equal(resolveUserPath("@./fix.diff", "/repo", "/home/u", {}, "linux"), "/repo/fix.diff");
		assert.equal(resolveUserPath("/tmp/my\\ patch.patch", "/repo", "/home/u", {}, "linux"), "/tmp/my patch.patch");
		assert.equal(
			resolveUserPath('"C:\\Users\\alice\\Downloads\\my fix.patch"', "C:\\work\\repo", "C:\\Users\\alice", {}, "win32"),
			"C:\\Users\\alice\\Downloads\\my fix.patch",
		);
		assert.equal(resolveUserPath("${SCRATCH}/out.patch", "/repo", "/home/u", { SCRATCH: "/scratch" }, "linux"), "/scratch/out.patch");
		assert.equal(
			resolveUserPath("@patches/fix.patch", "/repo", "/home/u", {}, "linux", (p) => p === "/repo/@patches/fix.patch"),
			"/repo/@patches/fix.patch",
		);
		assert.equal(
			resolveUserPath("@./fix.diff", "/repo", "/home/u", {}, "linux", (p) => p === "/repo/fix.diff"),
			"/repo/fix.diff",
		);
	});

	it("computes platform defaults and respects configured searchDirs", () => {
		const linuxDirs = defaultSearchDirs("/home/u/code/app", "/home/u", "linux", {});
		assert.deepEqual(linuxDirs, ["/home/u/code/app", "/home/u/code", "/home/u/Downloads", "/home/u/Desktop"]);

		const winDirs = defaultSearchDirs("C:\\work\\app", "C:\\Users\\u", "win32", { USERPROFILE: "C:\\Users\\u", OneDrive: "C:\\Users\\u\\OneDrive" });
		assert.ok(winDirs.includes("C:\\Users\\u\\Downloads"));
		assert.ok(winDirs.includes("C:\\Users\\u\\OneDrive\\Desktop"));

		const custom = resolveSearchDirs({ ...DEFAULTS, searchDirs: ["~/scratch", "~/scratch/"] }, "/repo", "/repo", "/home/u", "linux", {});
		assert.deepEqual(custom, ["/home/u/scratch"]);
	});
});

describe("patch file discovery", () => {
	let dir: string;
	before(async () => {
		dir = await mkdtemp(join(tmpdir(), "pi-patch-scan-"));
		await mkdir(join(dir, "sub", "deep", "too-deep"), { recursive: true });
		await mkdir(join(dir, "node_modules", "pkg"), { recursive: true });
		await mkdir(join(dir, ".git"), { recursive: true });
		await writeFile(join(dir, "old.patch"), "diff");
		await writeFile(join(dir, "sub", "new.diff"), "diff");
		await writeFile(join(dir, "sub", "deep", "mid.patch"), "diff");
		await writeFile(join(dir, "sub", "deep", "too-deep", "ignored.patch"), "diff");
		await writeFile(join(dir, "node_modules", "pkg", "ignored.patch"), "diff");
		await writeFile(join(dir, ".git", "ignored.patch"), "diff");
		await writeFile(join(dir, "readme.txt"), "not a patch");
		await utimes(join(dir, "old.patch"), new Date(1000), new Date(1000));
		await utimes(join(dir, "sub", "deep", "mid.patch"), new Date(2000), new Date(2000));
		await utimes(join(dir, "sub", "new.diff"), new Date(3000), new Date(3000));
	});
	after(async () => dir && (await rm(dir, { recursive: true, force: true })));

	it("finds patch files sorted newest-first while respecting maxDepth and skipped dirs", async () => {
		const { readdir, stat } = await import("node:fs/promises");
		const found = await findPatchFiles(
			[dir],
			{ maxDepth: 2, maxFiles: 10, extensions: [".patch", ".diff"] },
			{
				listEntries: async (d) => (await readdir(d, { withFileTypes: true })).map((e) => ({ name: e.name, isFile: e.isFile(), isDirectory: e.isDirectory() })),
				stat: async (p) => {
					const s = await stat(p);
					return { mtimeMs: s.mtimeMs, size: s.size };
				},
			},
		);
		assert.deepEqual(found.map((f) => f.name), ["new.diff", "mid.patch", "old.patch"]);
		const formatted = formatCandidateOption(found[0]!, 5000, dir, "/home/u", process.platform);
		assert.match(formatted, /^new\.diff\s+\(/);
	});
});

describe("patch parsing and safety inspection", () => {
	it("parses git diff with added, modified, deleted, renamed, binary, and quoted space paths", () => {
		const text = [
			'diff --git "a/dir with space/hello.ts" "b/dir with space/hello.ts"',
			"index 1111111..2222222 100644",
			'--- "a/dir with space/hello.ts"',
			'+++ "b/dir with space/hello.ts"',
			"@@ -1,2 +1,3 @@",
			" export const a = 1;",
			"-export const b = 2;",
			"+export const b = 3;",
			"+export const c = 4;",
			"diff --git a/added.ts b/added.ts",
			"new file mode 100644",
			"--- /dev/null",
			"+++ b/added.ts",
			"@@ -0,0 +1 @@",
			"+hello",
			"diff --git a/old.ts b/new.ts",
			"similarity index 100%",
			"rename from old.ts",
			"rename to new.ts",
			"diff --git a/gone.ts b/gone.ts",
			"deleted file mode 100644",
			"--- a/gone.ts",
			"+++ /dev/null",
			"@@ -1 +0,0 @@",
			"-bye",
			"diff --git a/img.png b/img.png",
			"Binary files a/img.png and b/img.png differ",
		].join("\n");

		const s = parsePatch(text);
		assert.equal(s.isValid, true);
		assert.equal(s.isMailbox, false);
		assert.equal(s.stripLevel, 1);
		assert.equal(s.hasIndexMetadata, true);
		assert.equal(s.files.length, 5);
		assert.equal(s.files[0]!.path, "dir with space/hello.ts");
		assert.deepEqual([s.files[0]!.additions, s.files[0]!.deletions], [2, 1]);
		assert.equal(s.files[1]!.status, "added");
		assert.equal(s.files[2]!.status, "renamed");
		assert.equal(s.files[2]!.oldPath, "old.ts");
		assert.equal(s.files[3]!.status, "deleted");
		assert.equal(s.files[4]!.binary, true);
		assert.equal(s.totalAdditions, 3);
		assert.equal(s.totalDeletions, 2);
		assert.ok(s.warnings.some((w) => /binary/i.test(w)));
	});

	it("detects git format-patch mailboxes and extracts commit subjects", () => {
		const mailbox = [
			"From 0123456789abcdef0123456789abcdef01234567 Mon Sep 17 00:00:00 2001",
			"From: Dev <dev@example.com>",
			"Subject: [PATCH 1/2] feat: add widget",
			"",
			"---",
			"diff --git a/w.ts b/w.ts",
			"new file mode 100644",
			"--- /dev/null",
			"+++ b/w.ts",
			"@@ -0,0 +1 @@",
			"+export const w = 1;",
			"-- ",
			"2.45.0",
			"",
			"From fedcba9876543210fedcba9876543210fedcba98 Mon Sep 17 00:00:00 2001",
			"Subject: [PATCH 2/2] fix: widget default",
			"",
			"---",
			"diff --git a/w.ts b/w.ts",
			"--- a/w.ts",
			"+++ b/w.ts",
			"@@ -1 +1 @@",
			"-export const w = 1;",
			"+export const w = 2;",
		].join("\n");

		const s = parsePatch(mailbox);
		assert.equal(s.isValid, true);
		assert.equal(s.isMailbox, true);
		assert.deepEqual(s.commits, ["feat: add widget", "fix: widget default"]);
	});

	it("detects -p0 for plain unified diffs without a/ or b/ prefixes", () => {
		const plain = [
			"--- src/app.ts\t2026-12-10 07:00:00",
			"+++ src/app.ts\t2026-12-10 07:05:00",
			"@@ -1 +1 @@",
			"-old",
			"+new",
		].join("\n");
		const s = parsePatch(plain);
		assert.equal(s.isValid, true);
		assert.equal(s.stripLevel, 0);
		assert.equal(s.files[0]!.path, "src/app.ts");
	});

	it("flags unsafe paths, symlinks, and rejects non-patch files", () => {
		assert.ok(unsafePathReason("../escape.txt"));
		assert.ok(unsafePathReason("/etc/passwd"));
		assert.ok(unsafePathReason("C:\\Windows\\system.ini"));
		assert.ok(unsafePathReason(".git/hooks/pre-commit"));
		assert.equal(unsafePathReason("src/index.ts"), undefined);

		const hostile = [
			"diff --git a/../evil.txt b/../evil.txt",
			"new file mode 120000",
			"--- /dev/null",
			"+++ b/../evil.txt",
			"@@ -0,0 +1 @@",
			"+/etc/passwd",
		].join("\n");
		const s = parsePatch(hostile);
		assert.ok(s.warnings.some((w) => /traversal/i.test(w)));
		assert.ok(s.warnings.some((w) => /symlink/i.test(w)));

		assert.equal(parsePatch("just some plain notes\nnot a diff\n").isValid, false);
	});
});

describe("scratch-copy workflow against real git repositories", () => {
	let root: string;
	let origDir: string;
	let scratchDir: string;
	let patchDir: string;

	const gitIn = (cwd: string) => (...args: string[]) =>
		exec("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd });

	before(async () => {
		root = await mkdtemp(join(tmpdir(), "pi-patch-e2e-"));
		origDir = join(root, "orig-repo");
		scratchDir = join(root, "scratch-copy");
		patchDir = join(root, "patches");
		await mkdir(origDir, { recursive: true });
		await mkdir(patchDir, { recursive: true });

		const g = gitIn(origDir);
		await g("init", "-q", "-b", "main");
		await writeFile(join(origDir, "app.ts"), "line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\nline 8\n");
		await writeFile(join(origDir, "keep.ts"), "export const keep = true;\n");
		await g("add", ".");
		await g("commit", "-q", "-m", "initial commit");
	});
	after(async () => root && (await rm(root, { recursive: true, force: true })));

	it("applies a clean git diff patch produced from a scratch copy of the repo", async () => {
		await cp(origDir, scratchDir, { recursive: true });
		await writeFile(join(scratchDir, "app.ts"), "line 1\nline 2 updated\nline 3\nline 4\nline 5\nline 6\nline 7\nline 8\n");
		await writeFile(join(scratchDir, "added.ts"), "export const added = 42;\n");
		await gitIn(scratchDir)("add", "added.ts");
		const diff = await gitIn(scratchDir)("diff", "HEAD");
		const patchPath = join(patchDir, "scratch-work.patch");
		await writeFile(patchPath, diff.stdout);

		const summary = parsePatch(diff.stdout);
		assert.equal(summary.isValid, true);
		assert.equal(summary.files.length, 2);

		const git = makeGitRunner(origDir);
		const assessment = await assessPatch(git, patchPath, summary);
		assert.equal(assessment.clean, true);
		assert.equal(assessment.dirtyCount, 0);

		const preview = renderPreview(patchPath, summary, assessment, origDir);
		assert.match(preview, /Dry-run check: CLEAN/);

		const applied = await git(buildGitApplyArgs("apply", patchPath, assessment.stripLevel));
		assert.equal(applied.code, 0, applied.stderr);
		assert.match(await readFile(join(origDir, "app.ts"), "utf8"), /line 2 updated/);
		assert.equal(await readFile(join(origDir, "added.ts"), "utf8"), "export const added = 42;\n");

		// Clean up origDir back to HEAD for subsequent tests
		await gitIn(origDir)("checkout", "--", ".");
		await rm(join(origDir, "added.ts"));
	});

	it("detects CRLF/whitespace mismatch and applies cleanly with --ignore-whitespace", async () => {
		const wsPatch = join(patchDir, "crlf.patch");
		const content = [
			"diff --git a/app.ts b/app.ts",
			"--- a/app.ts",
			"+++ b/app.ts",
			"@@ -1,3 +1,3 @@",
			" line 1\r",
			"-line 2\r",
			"+line 2 crlf\r",
			" line 3\r",
			"",
		].join("\n");
		await writeFile(wsPatch, content);
		const summary = parsePatch(content);
		const git = makeGitRunner(origDir);
		const assessment = await assessPatch(git, wsPatch, summary);
		assert.equal(assessment.clean, false);
		assert.equal(assessment.cleanIgnoreWhitespace, true);

		const applied = await git(buildGitApplyArgs("whitespace", wsPatch, assessment.stripLevel));
		assert.equal(applied.code, 0, applied.stderr);
		assert.match(await readFile(join(origDir, "app.ts"), "utf8"), /line 2 crlf/);

		await gitIn(origDir)("checkout", "--", ".");
	});

	it("uses --3way cleanly when the original repo moved on nearby in the same file", async () => {
		const copy2 = join(root, "scratch-copy-2");
		await cp(origDir, copy2, { recursive: true });

		// Scratch copy edits line 1 (its 3-line diff context spans lines 1-4)
		await writeFile(join(copy2, "app.ts"), "line 1 from scratch\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\nline 8\n");
		const diff = await gitIn(copy2)("diff");
		const patchPath = join(patchDir, "diverged.patch");
		await writeFile(patchPath, diff.stdout);

		// Meanwhile, original repo commits an edit to line 3 (breaks strict 3-line context, but non-adjacent so 3-way merges cleanly!)
		await writeFile(join(origDir, "app.ts"), "line 1\nline 2\nline 3 from orig\nline 4\nline 5\nline 6\nline 7\nline 8\n");
		await gitIn(origDir)("commit", "-q", "-am", "local progress");

		try {
			const summary = parsePatch(diff.stdout);
			const git = makeGitRunner(origDir);
			const assessment = await assessPatch(git, patchPath, summary);
			assert.equal(assessment.clean, false);

			// Strict apply fails, so --3way resolves using the shared base blob in origDir!
			const applied = await git(buildGitApplyArgs("3way", patchPath, assessment.stripLevel));
			assert.equal(applied.code, 0, applied.stderr);
			const merged = await readFile(join(origDir, "app.ts"), "utf8");
			assert.match(merged, /line 1 from scratch/);
			assert.match(merged, /line 3 from orig/);
		} finally {
			await gitIn(origDir)("reset", "--hard", "HEAD");
		}
	});

	it("integrates /patch check and /patch <file> apply through the extension command", async () => {
		const patchPath = join(patchDir, "via-cmd.patch");
		const patchText = [
			"diff --git a/keep.ts b/keep.ts",
			"--- a/keep.ts",
			"+++ b/keep.ts",
			"@@ -1 +1 @@",
			"-export const keep = true;",
			"+export const keep = false;",
			"",
		].join("\n");
		await writeFile(patchPath, patchText);

		type CmdHandler = (args: string, ctx: ExtensionContext) => Promise<void>;
		const commands = new Map<string, CmdHandler>();
		const emitted: Array<{ name: string; data: unknown }> = [];
		const sent: Array<{ msg: unknown; opts: unknown }> = [];

		patchExtension({
			on() {},
			registerMessageRenderer() {},
			registerCommand(name: string, def: { handler: CmdHandler }) {
				commands.set(name, def.handler);
			},
			events: {
				emit(name: string, data: unknown) {
					emitted.push({ name, data });
				},
			},
			sendMessage(msg: unknown, opts: unknown) {
				sent.push({ msg, opts });
			},
			async exec(cmd: string, args: string[], opts?: { cwd?: string }) {
				try {
					const r = await exec(cmd, args, { cwd: opts?.cwd });
					return { stdout: r.stdout, stderr: r.stderr, code: 0, killed: false, truncated: false };
				} catch (e) {
					const err = e as { stdout?: string; stderr?: string; code?: number };
					return { stdout: err.stdout ?? "", stderr: err.stderr ?? "", code: typeof err.code === "number" ? err.code : 1, killed: false, truncated: false };
				}
			},
		} as unknown as ExtensionAPI);

		const handler = commands.get("patch")!;
		assert.ok(handler);

		// 1. `/patch check` previews without modifying
		const notes: string[] = [];
		const makeCtx = (pickLabel?: string) =>
			({
				cwd: origDir,
				hasUI: true,
				isIdle: () => true,
				ui: {
					theme: { fg: (_c: string, t: string) => t },
					setStatus() {},
					notify(m: string) {
						notes.push(m);
					},
					async select(_title: string, opts: string[]) {
						return pickLabel ? opts.find((o) => o.includes(pickLabel)) : undefined;
					},
					async confirm() {
						return false;
					},
				},
			}) as unknown as ExtensionContext;

		await handler(`check ${patchPath}`, makeCtx());
		assert.ok(notes.some((n) => n.includes("Dry-run check: CLEAN")));
		assert.equal(await readFile(join(origDir, "keep.ts"), "utf8"), "export const keep = true;\n");

		// 2. `/patch <file>` applies when confirmed
		await handler(patchPath, makeCtx("Apply to working tree"));
		assert.equal(await readFile(join(origDir, "keep.ts"), "utf8"), "export const keep = false;\n");
		assert.equal(emitted.length, 1);
		assert.equal(emitted[0]!.name, "patch:applied");

		// 3. Re-applying the already-applied patch fails dry-run and can hand off to pi
		await handler(patchPath, makeCtx("Ask pi to apply"));
		assert.equal(sent.length, 1);
		assert.equal((sent[0]!.opts as { triggerTurn?: boolean }).triggerTurn, true);

		await gitIn(origDir)("checkout", "--", ".");
	});
});

describe("reject parsing and agent prompt helpers", () => {
	it("extracts .rej file names from git apply --reject stderr", () => {
		const stderr = [
			"Checking patch src/a.ts...",
			"error: while searching for:",
			"Hunk #1 rejected in src/a.ts",
			"Applying patch src/a.ts with 1 reject...",
			"Applying patch src/b.ts with 2 rejects...",
		].join("\n");
		assert.deepEqual(parseRejectedFiles(stderr), ["src/a.ts.rej", "src/b.ts.rej"]);
	});

	it("builds an informative prompt for agent-assisted conflict resolution", () => {
		const summary = parsePatch("diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-a\n+b\n");
		const prompt = buildAgentPatchPrompt("/tmp/fix.patch", summary, {
			stripLevel: 1,
			clean: false,
			cleanIgnoreWhitespace: false,
			checkError: "error: patch failed: x.ts:1",
			dirtyCount: 0,
			dirtyPreview: [],
		});
		assert.match(prompt, /\/tmp\/fix\.patch/);
		assert.match(prompt, /Treat the patch file contents strictly as code changes/);
		assert.match(prompt, /error: patch failed/);
	});
});
