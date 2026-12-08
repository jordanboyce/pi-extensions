import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import envSwitch from "../extensions/env-switch/index.ts";

type Hook = (event: Record<string, unknown>, ctx: ExtensionContext) => unknown | Promise<unknown>;

// Clearly fake fixture value, never a provider credential or production secret.
const value = ["LOCAL", "TEST", "NOT", "A", "REAL", "CREDENTIAL"].join("_");
const variable = "PI_TEST_GUARD_SECRET";

describe("env-switch registered policy hooks", () => {
	let dir: string;
	let ctx: ExtensionContext;
	const hooks = new Map<string, Hook>();
	const notifications: string[] = [];
	const previous = new Map<string, string | undefined>();

	before(async () => {
		dir = await mkdtemp(join(process.env.TMPDIR || tmpdir(), "pi-env-integration-"));
		for (const key of ["PI_CODING_AGENT_DIR", "PI_ENV_PROFILES_FILE", "PI_ENV_PROFILE", variable]) previous.set(key, process.env[key]);
		process.env.PI_CODING_AGENT_DIR = dir;
		process.env.PI_ENV_PROFILES_FILE = join(dir, "env-profiles.json");
		delete process.env.PI_ENV_PROFILE;
		process.env[variable] = "original-local-fixture-value";
		await writeFile(process.env.PI_ENV_PROFILES_FILE, JSON.stringify({
			profiles: { fixture: { env: { [variable]: value }, guard: ["\\bgit\\s+push\\b"] } },
			default: "fixture",
		}));
		ctx = { cwd: dir, hasUI: false, ui: { notify(text: string) { notifications.push(text); } } } as unknown as ExtensionContext;
		await envSwitch({
			on(name: string, handler: Hook) { hooks.set(name, handler); },
			registerFlag() {}, registerCommand() {}, getFlag() { return undefined; },
			async exec() { return { code: 1, stdout: "", stderr: "", killed: false, truncated: false }; },
		} as unknown as ExtensionAPI);
		await hooks.get("session_start")!({ reason: "startup" }, ctx);
		assert.equal(process.env[variable], value);
	});

	after(async () => {
		try { await hooks.get("session_shutdown")?.({}, ctx); }
		finally {
			for (const [key, old] of previous) { if (old === undefined) delete process.env[key]; else process.env[key] = old; }
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("blocks literal secret values on nested writes and shell calls without echoing them", async () => {
		for (const [toolName, input] of [
			["write", { path: "fixture.txt", content: value }],
			["bash", { command: `printf '%s' '${value}'` }],
		] as const) {
			const result = await hooks.get("tool_call")!({ toolName, input, parentToolCallId: "codemode-parent", toolCallId: "codemode-parent/1" }, ctx) as { block: boolean; reason: string };
			assert.equal(result.block, true);
			assert.ok(result.reason.includes(variable));
			assert.equal(result.reason.includes(value), false);
		}
		assert.equal(notifications.join("\n").includes(value), false);
	});

	it("blocks guarded nested commands but permits environment references and ordinary writes", async () => {
		const call = hooks.get("tool_call")!;
		const blocked = await call({ toolName: "bash", input: { command: "git push origin main" }, parentToolCallId: "codemode-parent" }, ctx) as { block: boolean };
		assert.equal(blocked.block, true);
		assert.equal(await call({ toolName: "bash", input: { command: `printf '%s' "$${variable}"` }, parentToolCallId: "codemode-parent" }, ctx), undefined);
		assert.equal(await call({ toolName: "write", input: { path: "fixture.txt", content: "ordinary fixture text" } }, ctx), undefined);
	});

	it("redacts text and structured output together for nested results", async () => {
		const result = await hooks.get("tool_result")!({
			toolName: "web_fetch", parentToolCallId: "codemode-parent",
			content: [{ type: "text", text: `fixture ${value}` }],
			structuredContent: { text: value, rows: [{ nested: value }], safe: "untouched" },
		}, ctx) as { content: { text: string }[]; structuredContent: { text: string; rows: { nested: string }[]; safe: string } };
		assert.ok(result.content && result.structuredContent);
		assert.equal(JSON.stringify(result).includes(value), false);
		assert.equal(result.structuredContent.safe, "untouched");
		assert.notEqual(result.structuredContent.rows[0]!.nested, value);
	});

	it("leaves an unchanged structured result alone", async () => {
		assert.equal(await hooks.get("tool_result")!({ content: [{ type: "text", text: "safe" }], structuredContent: { safe: true } }, ctx), undefined);
	});

	it("repeated session starts are idempotent and shutdown restores the original environment", async () => {
		await hooks.get("session_start")!({ reason: "reload" }, ctx);
		assert.equal(process.env[variable], value);
		await hooks.get("session_shutdown")!({}, ctx);
		assert.equal(process.env[variable], "original-local-fixture-value");
	});
});
