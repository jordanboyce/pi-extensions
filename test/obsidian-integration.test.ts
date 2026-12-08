import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { SessionManager, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import obsidian from "../extensions/obsidian/index.ts";

type Handler = (args: string, ctx: ExtensionCommandContext) => Promise<void>;

for (const mode of ["default", "custom", "readonly-wrapper"] as const) {
	it(`daily-log preview respects the ${mode} pi session store`, async () => {
		const dir = await mkdtemp(join(process.env.TMPDIR || tmpdir(), "pi-obsidian-integration-"));
		const previous = { agent: process.env.PI_CODING_AGENT_DIR, config: process.env.PI_OBSIDIAN_CONFIG };
		try {
			process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
			process.env.PI_OBSIDIAN_CONFIG = join(dir, "obsidian.json");
			const vault = join(dir, "vault");
			const projects = join(dir, "projects");
			await mkdir(vault, { recursive: true });
			await mkdir(projects, { recursive: true });
			await writeFile(process.env.PI_OBSIDIAN_CONFIG, JSON.stringify({ vault, mcp: false, git: { roots: [projects] }, sessions: { claude: false } }));
			const now = Date.now();
			const customDir = mode === "custom" ? join(dir, "custom-sessions") : undefined;
			const current = SessionManager.create(join(projects, "project-alpha"), customDir);
			const other = SessionManager.create(join(projects, "project-beta"));
			current.appendMessage({ role: "user", content: "LOCAL_TEST_ALPHA_ACTIVITY", timestamp: now });
			other.appendMessage({ role: "user", content: "LOCAL_TEST_BETA_ACTIVITY", timestamp: now });
			assert.equal(current.getCustomSessionDir(), customDir);
			const commands = new Map<string, Handler>();
			const messages: { content: string }[] = [];
			const notifications: string[] = [];
			const api = {
				on() {}, registerTool() {}, registerMessageRenderer() {},
				registerCommand(name: string, command: { handler: Handler }) { commands.set(name, command.handler); },
				sendMessage(message: { content: string }) { messages.push(message); },
			} as unknown as ExtensionAPI;
			await obsidian(api);
			const ctx = { cwd: join(projects, "project-alpha"), hasUI: false, sessionManager: mode === "readonly-wrapper" ? { getSessionDir: () => current.getSessionDir() } : current, ui: { notify(text: string) { notifications.push(text); } } } as unknown as ExtensionCommandContext;
			await commands.get("daily-log")!("today preview", ctx);
			assert.equal(messages.length, 1, notifications.join("\n"));
			assert.match(messages[0]!.content, /LOCAL_TEST_ALPHA_ACTIVITY/);
			if (mode === "default") assert.match(messages[0]!.content, /LOCAL_TEST_BETA_ACTIVITY/);
			else assert.doesNotMatch(messages[0]!.content, /LOCAL_TEST_BETA_ACTIVITY/);
		} finally {
			if (previous.agent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous.agent;
			if (previous.config === undefined) delete process.env.PI_OBSIDIAN_CONFIG; else process.env.PI_OBSIDIAN_CONFIG = previous.config;
			await rm(dir, { recursive: true, force: true });
		}
	});
}
