import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import {
	buildSearchRequest,
	type FetchLike,
	formatSearchResults,
	parseSearchResponse,
	resolveSearchConfig,
	searchWeb,
	searxngSearchUrl,
	unresponsiveEngines,
	validateConfig,
} from "../extensions/web-tools/web.ts";

const realFetch = fetch as unknown as FetchLike;

describe("searxng config", () => {
	it("needs the instance's URL and nothing else", () => {
		assert.ok(validateConfig({ search: { provider: "searxng", endpoint: "https://search.corp.example.com" } }).config);
		assert.match(validateConfig({ search: { provider: "searxng" } }).error ?? "", /search\.endpoint is required with "provider": "searxng"/);
		assert.deepEqual(resolveSearchConfig({ provider: "searxng", endpoint: "http://localhost:8888" }), { provider: "searxng", apiKeyEnv: "SEARXNG_API_KEY", count: 5, endpoint: "http://localhost:8888" });
	});

	it("takes extra query parameters, but not the ones the tool sets, and not for other providers", () => {
		assert.ok(validateConfig({ search: { provider: "searxng", endpoint: "http://s.test", params: { engines: "duckduckgo,wikipedia", language: "en" } } }).config);
		assert.match(validateConfig({ search: { provider: "searxng", endpoint: "http://s.test", params: { format: "html" } } }).error ?? "", /search\.params\.format is set by the tool/);
		assert.match(validateConfig({ search: { provider: "searxng", endpoint: "http://s.test", params: { engines: ["a"] } } }).error ?? "", /search\.params must map/);
		assert.match(validateConfig({ search: { provider: "brave", params: { engines: "x" } } }).error ?? "", /only used with "provider": "searxng"/);
	});
});

describe("searxng requests and responses", () => {
	it("finds the search route from a base URL, with or without a path", () => {
		assert.equal(searxngSearchUrl("https://search.example.com").href, "https://search.example.com/search");
		assert.equal(searxngSearchUrl("https://search.example.com/").href, "https://search.example.com/search");
		assert.equal(searxngSearchUrl("https://search.example.com/search").href, "https://search.example.com/search");
		assert.equal(searxngSearchUrl("https://corp.example.com/searxng/").href, "https://corp.example.com/searxng/search");
	});

	it("asks for JSON, adds the configured parameters and sends a key only when there is one", () => {
		const open = buildSearchRequest("searxng", "https://search.example.com", "", "pi agent", 5, undefined, { engines: "duckduckgo", language: "en", q: "ignored", Format: "html" });
		assert.equal(open.url, "https://search.example.com/search?engines=duckduckgo&language=en&q=pi+agent&format=json");
		assert.equal(open.init.method, "GET");
		assert.equal(open.init.headers?.Authorization, undefined);
		const keyed = buildSearchRequest("searxng", "https://search.example.com", "secret-token", "x", 5);
		assert.equal(keyed.init.headers?.Authorization, "Bearer secret-token");
		assert.ok(!keyed.url.includes("secret"));
	});

	it("reads title, url and content from a SearXNG response", () => {
		const results = parseSearchResponse("searxng", {
			query: "pi",
			number_of_results: 2,
			results: [
				{ url: "https://a.test/", title: "A &amp; B", content: "first  <b>hit</b>", engine: "duckduckgo", score: 1.2 },
				{ url: "magnet:?xt=urn", title: "not a web page" },
				{ url: "https://b.test/", title: "", content: "" },
			],
			answers: [],
			unresponsive_engines: [],
		});
		assert.deepEqual(results, [
			{ title: "A & B", url: "https://a.test/", snippet: "first hit" },
			{ title: "https://b.test/", url: "https://b.test/", snippet: "" },
		]);
		assert.match(formatSearchResults("pi", results, "searxng"), /2 results from searxng for "pi"/);
	});

	it("lists engines that did not answer", () => {
		assert.deepEqual(unresponsiveEngines({ unresponsive_engines: [["google", "timeout"], ["bing", ""], "brave", [42]] }), ["google: timeout", "bing", "brave"]);
		assert.deepEqual(unresponsiveEngines({ results: [] }), []);
	});
});

describe("searxng against a local instance", () => {
	let server: Server;
	let base = "";
	const seen: { url: string; auth?: string }[] = [];

	before(async () => {
		server = createServer((req, res) => {
			const url = new URL(req.url ?? "/", "http://x");
			seen.push({ url: req.url ?? "", auth: req.headers.authorization });
			const json = (status: number, body: unknown) => {
				res.writeHead(status, { "content-type": "application/json" });
				res.end(JSON.stringify(body));
			};
			if (url.pathname === "/locked/search") {
				res.writeHead(403, { "content-type": "text/html" });
				return res.end("<h1>403 Forbidden</h1>");
			}
			if (url.pathname === "/private/search" && req.headers.authorization !== "Bearer proxy-token") return json(401, { message: "token required" });
			if (!url.pathname.endsWith("/search") || url.searchParams.get("format") !== "json") return json(404, { error: "not found" });
			const q = url.searchParams.get("q") ?? "";
			if (q === "down") return json(200, { query: q, number_of_results: 0, results: [], unresponsive_engines: [["google", "timeout"], ["duckduckgo", "access denied"]] });
			if (q === "broken") return json(200, { error: "search error" });
			if (q === "nothing") return json(200, { query: q, number_of_results: 0, results: [], unresponsive_engines: [] });
			json(200, {
				query: q,
				number_of_results: 30,
				results: Array.from({ length: 30 }, (_, i) => ({ url: `https://r${i}.test/`, title: `Result ${i} for ${q}`, content: `snippet ${i}`, engine: "duckduckgo" })),
				unresponsive_engines: [],
			});
		});
		await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
		base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});

	after(async () => {
		await new Promise<void>((done) => server.close(() => done()));
	});

	it("searches without a key and cuts the page to the requested count", async () => {
		seen.length = 0;
		const results = await searchWeb("pi agent", 3, { provider: "searxng", endpoint: base, params: { language: "en" } }, { fetch: realFetch, env: {} });
		assert.deepEqual(
			results.map((r) => r.url),
			["https://r0.test/", "https://r1.test/", "https://r2.test/"],
		);
		assert.equal(results[0]!.title, "Result 0 for pi agent");
		assert.equal(seen[0]!.url, "/search?language=en&q=pi+agent&format=json");
		assert.equal(seen[0]!.auth, undefined);
		assert.equal((await searchWeb("pi", undefined, { provider: "searxng", endpoint: base }, { fetch: realFetch, env: {} })).length, 5, "the default count applies");
		assert.equal((await searchWeb("pi", 500, { provider: "searxng", endpoint: base }, { fetch: realFetch, env: {} })).length, 20, "the ceiling applies");
	});

	it("sends a bearer token when the instance sits behind one", async () => {
		const cfg = { provider: "searxng" as const, endpoint: `${base}/private`, apiKeyEnv: "SEARCH_PROXY_TOKEN" };
		assert.equal((await searchWeb("pi", 1, cfg, { fetch: realFetch, env: { SEARCH_PROXY_TOKEN: "proxy-token" } })).length, 1);
		await assert.rejects(searchWeb("pi", 1, cfg, { fetch: realFetch, env: {} }), /searxng search API returned HTTP 401 \(check SEARCH_PROXY_TOKEN\)/);
	});

	it("explains a refused JSON format, unreachable engines and an instance error", async () => {
		const cfg = { provider: "searxng" as const, endpoint: base };
		await assert.rejects(searchWeb("pi", 1, { provider: "searxng", endpoint: `${base}/locked` }, { fetch: realFetch, env: {} }), /HTTP 403 \(a SearXNG instance refuses format=json until "json" is listed under search\.formats/);
		await assert.rejects(searchWeb("down", 1, cfg, { fetch: realFetch, env: {} }), /no results because its engines did not answer \(google: timeout; duckduckgo: access denied\)/);
		await assert.rejects(searchWeb("broken", 1, cfg, { fetch: realFetch, env: {} }), /searxng search failed: search error/);
		assert.deepEqual(await searchWeb("nothing", 1, cfg, { fetch: realFetch, env: {} }), [], "an honest empty result is not an error");
	});

	it("says what is missing when no instance is configured", async () => {
		await assert.rejects(searchWeb("pi", 1, { provider: "searxng" }, { fetch: realFetch, env: {} }), /needs "search\.endpoint".*URL of your instance/);
	});
});
