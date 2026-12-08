import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import { Check } from "typebox/value";
import webTools from "../extensions/web-tools/index.ts";

interface Result {
	content: { type: string; text: string }[];
	details: Record<string, unknown>;
	structuredContent?: Record<string, unknown>;
}
interface Tool {
	name: string;
	outputSchema?: TSchema;
	execute(id: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<Result>;
}

// All HTTP responses below are local test fixtures, never external research data.
describe("web-tools registered output", () => {
	let dir: string;
	let base: string;
	let previousConfig: string | undefined;
	const tools = new Map<string, Tool>();
	const savedDirs = new Set<string>();
	const longText = "LOCAL_TEST_PAGE paragraph.\n".repeat(200);
	const server = createServer((req, res) => {
		const url = new URL(req.url!, "http://fixture.invalid");
		if (url.pathname === "/redirect") { res.writeHead(302, { Location: "/page" }); res.end(); return; }
		if (url.pathname === "/private-redirect") { res.writeHead(302, { Location: "http://localhost/blocked" }); res.end(); return; }
		if (url.pathname === "/search") {
			res.setHeader("Content-Type", "application/json");
			res.end(JSON.stringify({
				web: { results: url.searchParams.get("q") === "empty" ? [] : [{ title: "Local fixture", url: `${base}/page`, description: "Local test snippet" }] },
				results: [{ title: "Local fixture", url: `${base}/page`, content: "Local SearXNG test snippet" }],
			}));
			return;
		}
		if (url.pathname === "/error") { res.writeHead(503); res.end("local test failure"); return; }
		res.setHeader("Content-Type", "text/plain");
		res.end(url.pathname === "/long" ? longText : "LOCAL_TEST_PAGE");
	});

	async function configure(fetchConfig: Record<string, unknown> = {}, searchConfig: Record<string, unknown> = {}) {
		await writeFile(join(dir, "web-tools.json"), JSON.stringify({
			fetch: { allowPrivate: true, ...fetchConfig },
			search: { provider: "brave", apiKeyEnv: "PI_TEST_WEB_KEY", endpoint: `${base}/search`, ...searchConfig },
		}));
	}

	before(async () => {
		dir = await mkdtemp(join(process.env.TMPDIR || tmpdir(), "pi-web-integration-"));
		previousConfig = process.env.PI_WEB_TOOLS_CONFIG;
		process.env.PI_WEB_TOOLS_CONFIG = join(dir, "web-tools.json");
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		assert.ok(address && typeof address !== "string");
		base = `http://127.0.0.1:${address.port}`;
		webTools({ registerTool(tool: Tool) { tools.set(tool.name, tool); } } as unknown as ExtensionAPI);
		await configure();
	});

	after(async () => {
		if (previousConfig === undefined) delete process.env.PI_WEB_TOOLS_CONFIG;
		else process.env.PI_WEB_TOOLS_CONFIG = previousConfig;
		server.closeAllConnections();
		await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
		for (const path of savedDirs) await rm(path, { recursive: true, force: true });
		await rm(dir, { recursive: true, force: true });
	});

	it("web_fetch declares and returns validated structured page text and metadata", async () => {
		const tool = tools.get("web_fetch")!;
		const result = await tool.execute("fixture-fetch", { url: `${base}/page` });
		assert.ok(tool.outputSchema, "web_fetch must declare an outputSchema");
		assert.ok(result.structuredContent, "web_fetch must return structuredContent");
		assert.equal(Check(tool.outputSchema, result.structuredContent), true);
		assert.equal(result.structuredContent.text, "LOCAL_TEST_PAGE");
		assert.equal(result.structuredContent.finalUrl, `${base}/page`);
		assert.equal(result.structuredContent.truncated, false);
		assert.equal(result.details.finalUrl, `${base}/page`);
		assert.match(result.content[0]!.text, /LOCAL_TEST_PAGE/);
	});

	it("web_search returns validated structured result rows including an empty result set", async () => {
		const previous = process.env.PI_TEST_WEB_KEY;
		process.env.PI_TEST_WEB_KEY = "local-fixture-only-not-a-real-key";
		try {
			const tool = tools.get("web_search")!;
			for (const query of ["local fixture", "empty"]) {
				const result = await tool.execute("fixture-search", { query });
				assert.ok(tool.outputSchema, "web_search must declare an outputSchema");
				assert.ok(result.structuredContent, "web_search must return structuredContent");
				assert.equal(Check(tool.outputSchema, result.structuredContent), true);
				assert.deepEqual(result.structuredContent, result.details);
				assert.equal(result.structuredContent.provider, "brave");
				assert.equal(result.structuredContent.query, query);
				assert.equal(result.structuredContent.count, query === "empty" ? 0 : 1);
				assert.deepEqual(result.structuredContent.results, query === "empty" ? [] : [{ title: "Local fixture", url: `${base}/page`, snippet: "Local test snippet" }]);
			}
		} finally {
			if (previous === undefined) delete process.env.PI_TEST_WEB_KEY;
			else process.env.PI_TEST_WEB_KEY = previous;
		}
	});

	it("keeps SearXNG supported in the registered output schema after the pi upgrade", async () => {
		await configure({}, { provider: "searxng" });
		try {
			const tool = tools.get("web_search")!;
			const result = await tool.execute("fixture-searxng", { query: "local searxng fixture" });
			assert.equal(Check(tool.outputSchema!, result.structuredContent), true);
			assert.equal(result.structuredContent!.provider, "searxng");
			assert.equal(result.structuredContent!.count, 1);
			assert.deepEqual(result.structuredContent!.results, [{ title: "Local fixture", url: `${base}/page`, snippet: "Local SearXNG test snippet" }]);
		} finally { await configure(); }
	});

	it("keeps structured text bounded and points to the real saved full text", async () => {
		const tool = tools.get("web_fetch")!;
		const result = await tool.execute("fixture-long", { url: `${base}/long`, maxChars: 500 });
		const data = result.structuredContent!;
		assert.equal(Check(tool.outputSchema!, data), true);
		assert.equal(data.truncated, true);
		assert.equal(data.bodyTruncated, false);
		assert.ok(String(data.text).length <= 500);
		assert.equal(data.chars, longText.length);
		assert.equal(typeof data.fullTextPath, "string");
		savedDirs.add(dirname(String(data.fullTextPath)));
		assert.equal(await readFile(String(data.fullTextPath), "utf8"), longText);
		assert.equal(result.details.fullTextPath, data.fullTextPath);
	});

	it("reports download truncation separately so saved data is not mistaken for a complete response", async () => {
		await configure({ maxBytes: 1024 });
		try {
			const tool = tools.get("web_fetch")!;
			const result = await tool.execute("fixture-download-cap", { url: `${base}/long` });
			assert.equal(Check(tool.outputSchema!, result.structuredContent), true);
			assert.equal(result.structuredContent!.truncated, true);
			assert.equal(result.structuredContent!.bodyTruncated, true);
			assert.ok(String(result.structuredContent!.text).length < longText.length);
		} finally { await configure(); }
	});

	it("keeps final redirect URLs in structured output", async () => {
		const result = await tools.get("web_fetch")!.execute("fixture-redirect", { url: `${base}/redirect` });
		assert.equal(result.structuredContent!.url, `${base}/redirect`);
		assert.equal(result.structuredContent!.finalUrl, `${base}/page`);
		assert.equal(result.structuredContent!.redirects, 1);
	});

	it("still refuses private addresses and checks host policy on redirected URLs", async () => {
		const tool = tools.get("web_fetch")!;
		try {
			await configure({ allowPrivate: false });
			await assert.rejects(tool.execute("fixture-private", { url: `${base}/page` }), /private|loopback/i);
			await configure({ deny: ["localhost"] });
			await assert.rejects(tool.execute("fixture-hop", { url: `${base}/private-redirect` }), /deny list/i);
		} finally { await configure(); }
	});

	it("throws on HTTP errors and cancellation instead of returning success data", async () => {
		const tool = tools.get("web_fetch")!;
		await assert.rejects(tool.execute("fixture-http-error", { url: `${base}/error` }), /503/);
		const controller = new AbortController();
		controller.abort();
		await assert.rejects(tool.execute("fixture-abort", { url: `${base}/page` }, controller.signal), /cancelled/i);
	});
});
