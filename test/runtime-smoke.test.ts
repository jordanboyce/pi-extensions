import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { it } from "node:test";

const repo = resolve(import.meta.dirname, "..");
const piRoot = resolve(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "..");
const manifest = JSON.parse(await readFile(join(piRoot, "package.json"), "utf8"));
const cli = join(piRoot, manifest.bin.pi);
const packageManifest = JSON.parse(await readFile(join(repo, "package.json"), "utf8"));
const expected = ["env", "note", "decision", "arch", "todo", "notes", "git-context", "diagnostics", "screenshot", "paste-image", "daily-log", "obsidian", "gateways", "patch"];

interface RecordLine { type: string; id?: string; success?: boolean; data?: Record<string, unknown>; [key: string]: unknown }

async function runCli(args: string[], cwd: string, env: NodeJS.ProcessEnv) {
	const child = spawn(process.execPath, [cli, ...args], { cwd, env, windowsHide: true });
	const done = once(child, "close");
	let stdout = "", stderr = "";
	child.stdout.setEncoding("utf8").on("data", (s) => { stdout += s; });
	child.stderr.setEncoding("utf8").on("data", (s) => { stderr += s; });
	child.stdin.end();
	const timer = setTimeout(() => child.kill(), 30_000);
	try {
		const [code] = await done;
		assert.equal(code, 0, `pi ${args.join(" ")} failed: ${stderr}\n${stdout}`);
		return { stdout, stderr };
	} finally { clearTimeout(timer); child.kill(); }
}

for (const mode of ["entrypoints", "package"] as const) {
	it(`loads all manifest extensions via ${mode} in real pi RPC with new-session and reload lifecycle`, { timeout: 90_000 }, async () => {
		const dir = await mkdtemp(join(process.env.TMPDIR || tmpdir(), "pi-runtime-smoke-"));
		const agent = join(dir, "agent");
		const cwd = join(dir, "cwd");
		await mkdir(agent, { recursive: true });
		await mkdir(cwd, { recursive: true });
		// Allowlist OS plumbing only: never inherit provider credentials or PI_* overrides.
		const env: NodeJS.ProcessEnv = {};
		for (const key of ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "LANG"]) {
			if (process.env[key]) env[key] = process.env[key];
		}
		Object.assign(env, { PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", TEMP: dir, TMP: dir, TMPDIR: dir });
		await writeFile(join(agent, "obsidian.json"), JSON.stringify({ vault: dir, mcp: false, sessions: { pi: false, claude: false } }));
		await writeFile(join(agent, "notes-sync.json"), JSON.stringify({ vault: dir }));
		const probe = join(dir, "probe.mjs");
		await writeFile(probe, `export default function(pi) {
			pi.on("session_start", (event, ctx) => pi.appendEntry("smoke-lifecycle", {
				reason: event.reason,
				hasCustomDirectoryGetter: typeof ctx.sessionManager.getCustomSessionDir === "function",
				toolNames: pi.getAllTools().map((tool) => tool.name),
				toolsWithOutputSchema: pi.getAllTools().filter((tool) => tool.outputSchema !== undefined).map((tool) => tool.name)
			}));
			pi.registerCommand("smoke-reload", { description: "Test-only reload", handler: async (_args, ctx) => { await ctx.reload(); } });
		}`);
		let child: ReturnType<typeof spawn> | undefined;
		try {
			const args = ["--mode", "rpc", "--no-session", "--offline", "--no-skills", "--no-prompt-templates", "--no-approve"];
			if (mode === "entrypoints") {
				args.push("--no-extensions");
				for (const entry of packageManifest.pi.extensions) args.push("-e", resolve(repo, entry));
			} else {
				await runCli(["install", repo], cwd, env);
				const settings = JSON.parse(await readFile(join(agent, "settings.json"), "utf8"));
				assert.ok(JSON.stringify(settings.packages).includes(repo.replaceAll("\\", "/")) || JSON.stringify(settings.packages).includes(repo.replaceAll("\\", "\\\\")), "isolated package installation must be saved");
			}
			args.push("-e", probe);
			child = spawn(process.execPath, [cli, ...args], { cwd, env, windowsHide: true, stdio: "pipe" });
			const closed = once(child, "close");
			const pending = new Map<string, { resolve: (r: RecordLine) => void; reject: (e: Error) => void }>();
			const records: RecordLine[] = [];
			let buffer = "", stderr = "", sequence = 0;
			child.stderr!.setEncoding("utf8").on("data", (s) => { stderr += s; });
			child.on("error", (e) => { for (const p of pending.values()) p.reject(e); });
			child.on("close", () => { for (const p of pending.values()) p.reject(new Error(`pi exited before response: ${stderr}`)); });
			child.stdout!.setEncoding("utf8").on("data", (s: string) => {
				buffer += s;
				let nl: number;
				while ((nl = buffer.indexOf("\n")) !== -1) {
					const line = buffer.slice(0, nl).replace(/\r$/, "");
					buffer = buffer.slice(nl + 1);
					if (!line) continue;
					try {
						const record = JSON.parse(line) as RecordLine;
						records.push(record);
						if (record.type === "response" && record.id) pending.get(record.id)?.resolve(record);
					} catch (e) { for (const p of pending.values()) p.reject(new Error(`Invalid RPC JSON: ${String(e)}`)); }
				}
			});
			async function request(type: string, fields: Record<string, unknown> = {}) {
				const id = `smoke-${++sequence}`;
				const timer = setTimeout(() => pending.get(id)?.reject(new Error(`RPC timeout for ${type}: ${stderr}`)), 25_000);
				try {
					const record = await new Promise<RecordLine>((resolve, reject) => {
						pending.set(id, { resolve, reject });
						child!.stdin!.write(`${JSON.stringify({ id, type, ...fields })}\n`);
					});
					assert.equal(record.success, true, JSON.stringify(record));
					return record.data!;
				} finally { clearTimeout(timer); pending.delete(id); }
			}
			async function verify(reason: string) {
				const { commands } = await request("get_commands");
				const names = (commands as { name: string }[]).map((c) => c.name);
				for (const name of expected) assert.ok(names.includes(name), `missing /${name}`);
				await request("get_state");
				const { entries } = await request("get_entries");
				const probes = (entries as { customType?: string; data?: Record<string, unknown> }[]).filter((e) => e.customType === "smoke-lifecycle");
				assert.ok(probes.some((e) => e.data?.reason === reason), `no ${reason} lifecycle probe: ${JSON.stringify(probes)}`);
				assert.equal(probes.at(-1)!.data!.hasCustomDirectoryGetter, true, "real extension context must expose the getter used by daily-log");
				const toolNames = probes.at(-1)!.data!.toolNames as string[];
				const withSchema = probes.at(-1)!.data!.toolsWithOutputSchema as string[];
				for (const name of ["web_fetch", "web_search", "save_note", "save_daily_log"]) {
					assert.ok(toolNames.includes(name), `missing registered tool ${name}`);
					assert.ok(withSchema.includes(name), `tool ${name} should expose outputSchema via pi.getAllTools()`);
				}
			}
			await verify("startup");
			await request("new_session");
			await verify("new");
			await request("prompt", { message: "/smoke-reload" });
			await verify("reload");
			assert.equal(records.filter((r) => r.type === "extension_error").length, 0);
			assert.equal(records.filter((r) => r.type === "agent_start").length, 0, "smoke must never call a model");
			child.stdin!.end();
			const exitTimer = setTimeout(() => child!.kill(), 10_000);
			try { assert.equal((await closed)[0], 0, stderr); } finally { clearTimeout(exitTimer); }
			// A credential-free profile legitimately has no available models. Permit
			// only pi's exact startup advisory; all other stderr still fails the smoke.
			const noModels = `Warning: No models available. Use /login to log into a provider via OAuth or API key. See:\n  ${join(piRoot, "docs", "providers.md")}\n  ${join(piRoot, "docs", "models.md")}\n`;
			assert.ok(stderr === "" || stderr === noModels, stderr);
		} finally {
			if (child && child.exitCode === null) { const closed = once(child, "close"); child.kill(); await closed; }
			await rm(dir, { recursive: true, force: true });
		}
	});
}

it("registers a LiteLLM gateway with pi 1.9-1.12 fields and selects defaultModel in real pi RPC", { timeout: 60_000 }, async () => {
	const dir = await mkdtemp(join(process.env.TMPDIR || tmpdir(), "pi-gateway-smoke-"));
	const agent = join(dir, "agent");
	const cwd = join(dir, "cwd");
	await mkdir(agent, { recursive: true });
	await mkdir(cwd, { recursive: true });
	const env: NodeJS.ProcessEnv = {};
	for (const key of ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "LANG"]) {
		if (process.env[key]) env[key] = process.env[key];
	}
	Object.assign(env, { PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", INL_GATEWAY_KEY: "test-key-not-sent", TEMP: dir, TMP: dir, TMPDIR: dir });
	await writeFile(
		join(agent, "gateways.json"),
		JSON.stringify({
			gateways: {
				"inl-litellm": {
					name: "INL LiteLLM",
					baseUrl: "https://litellm.inl.example/v1",
					apiKey: "$INL_GATEWAY_KEY",
					kind: "litellm",
					discover: false,
					defaultModel: "z-primary-coder",
					models: {
						"a-fallback": {
							label: "fallback",
							rank: 2,
							contextWindow: 32768,
							maxTokens: 8192,
						},
						"qwen3-preset": {
							preset: "vllm-qwen3",
							label: "preset",
							rank: 1,
						},
						"z-primary-coder": {
							name: "Primary Coder",
							label: "INL primary",
							rank: 0,
							reasoning: true,
							thinkingLevelMap: { minimal: null, xhigh: "xhigh" },
							promptCache: { short: 300 },
							samplingParams: { temperature: 0.7 },
							samplingParamsByThinkingLevel: { off: { temperature: 0.2 }, high: { temperature: 1.0 } },
							inputLimits: { images: { resize: { maxWidth: 1568, maxHeight: 1568, jpegQuality: 80 } } },
							contextWindow: 131072,
							maxTokens: 16384,
						},
						"judge-v1": {
							type: "classifier",
							api: "typesafe-system-one",
							contextWindow: 32768,
						},
						"flux-v1": {
							type: "image",
							api: "openrouter-images",
							output: ["image"],
						},
					},
				},
			},
		}),
	);
	let child: ReturnType<typeof spawn> | undefined;
	try {
		const args = [
			"--mode",
			"rpc",
			"--no-session",
			"--offline",
			"--no-skills",
			"--no-prompt-templates",
			"--no-approve",
			"--no-extensions",
			"-e",
			resolve(repo, "./extensions/gateways/index.ts"),
		];
		child = spawn(process.execPath, [cli, ...args], { cwd, env, windowsHide: true, stdio: "pipe" });
		const closed = once(child, "close");
		const pending = new Map<string, { resolve: (r: RecordLine) => void; reject: (e: Error) => void }>();
		const records: RecordLine[] = [];
		let buffer = "", stderr = "", sequence = 0;
		child.stderr!.setEncoding("utf8").on("data", (s) => { stderr += s; });
		child.on("error", (e) => { for (const p of pending.values()) p.reject(e); });
		child.on("close", () => { for (const p of pending.values()) p.reject(new Error(`pi exited before response: ${stderr}`)); });
		child.stdout!.setEncoding("utf8").on("data", (s: string) => {
			buffer += s;
			let nl: number;
			while ((nl = buffer.indexOf("\n")) !== -1) {
				const line = buffer.slice(0, nl).replace(/\r$/, "");
				buffer = buffer.slice(nl + 1);
				if (!line) continue;
				const record = JSON.parse(line) as RecordLine;
				records.push(record);
				if (record.type === "response" && record.id) pending.get(record.id)?.resolve(record);
			}
		});
		async function request(type: string, fields: Record<string, unknown> = {}) {
			const id = `gw-${++sequence}`;
			const timer = setTimeout(() => pending.get(id)?.reject(new Error(`RPC timeout for ${type}: ${stderr}`)), 25_000);
			try {
				const record = await new Promise<RecordLine>((resolve, reject) => {
					pending.set(id, { resolve, reject });
					child!.stdin!.write(`${JSON.stringify({ id, type, ...fields })}\n`);
				});
				assert.equal(record.success, true, JSON.stringify(record));
				return record.data!;
			} finally { clearTimeout(timer); pending.delete(id); }
		}
		const state = await request("get_state");
		const selected = state.model as { provider?: string; id?: string; label?: string; rank?: number; thinkingLevelMap?: Record<string, unknown>; samplingParamsByThinkingLevel?: Record<string, unknown>; promptCache?: Record<string, unknown> } | undefined;
		assert.equal(selected?.provider, "inl-litellm");
		assert.equal(selected?.id, "z-primary-coder", "pi 1.11+ getDefaultModelId must pick defaultModel over alphabetically first a-fallback");
		assert.equal(selected?.label, "INL primary");
		assert.equal(selected?.rank, 0);
		assert.deepEqual(selected?.thinkingLevelMap, { minimal: null, xhigh: "xhigh" });
		assert.deepEqual(selected?.samplingParamsByThinkingLevel, { off: { temperature: 0.2 }, high: { temperature: 1.0 } });
		assert.deepEqual(selected?.promptCache, { short: 300 });

		const { models } = await request("get_available_models");
		const gwModels = (models as { provider: string; id: string; label?: string; rank?: number }[]).filter((m) => m.provider === "inl-litellm");
		assert.deepEqual(
			gwModels.map((m) => ({ id: m.id, label: m.label, rank: m.rank })),
			[
				{ id: "z-primary-coder", label: "INL primary", rank: 0 },
				{ id: "qwen3-preset", label: "preset", rank: 1 },
				{ id: "a-fallback", label: "fallback", rank: 2 },
			],
		);
		assert.equal(records.filter((r) => r.type === "extension_error").length, 0);
		assert.equal(records.filter((r) => r.type === "agent_start").length, 0);
		child.stdin!.end();
		const exitTimer = setTimeout(() => child!.kill(), 10_000);
		try { assert.equal((await closed)[0], 0, stderr); } finally { clearTimeout(exitTimer); }
		assert.equal(stderr, "");
	} finally {
		if (child && child.exitCode === null) { const closed = once(child, "close"); child.kill(); await closed; }
		await rm(dir, { recursive: true, force: true });
	}
});
