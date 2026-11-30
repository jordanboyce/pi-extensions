/**
 * Behaviour that follows from pi 1.6/1.7 and from running behind a proxy: checkers ended by a
 * signal, cut-off git logs, and the web_fetch URL policy when requests leave through a proxy.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyExec, signalFromExitCode, signalMessage } from "../extensions/diagnostics/checkers.ts";
import { parseGitLog, wholeGitLogRecords } from "../extensions/obsidian/digest.ts";
import { checkUrl, proxyFor, validateConfig } from "../extensions/web-tools/web.ts";

describe("checkers ended by a signal (pi 1.6 exit codes)", () => {
	const signals = { SIGHUP: 1, SIGINT: 2, SIGABRT: 6, SIGIOT: 6, SIGKILL: 9, SIGSEGV: 11, SIGTERM: 15 };
	const base = { stdout: "", stderr: "", code: 0, killed: false, truncated: false };

	it("names the signal behind 128 + n", () => {
		assert.equal(signalFromExitCode(137, "linux", signals), "SIGKILL");
		assert.equal(signalFromExitCode(139, "darwin", signals), "SIGSEGV");
		assert.equal(signalFromExitCode(134, "linux", signals), "SIGABRT", "the common name wins over its alias");
		assert.equal(signalFromExitCode(143, "linux", signals), "SIGTERM");
	});

	it("leaves ordinary exit codes, unknown numbers and Windows alone", () => {
		assert.equal(signalFromExitCode(0, "linux", signals), undefined);
		assert.equal(signalFromExitCode(2, "linux", signals), undefined);
		assert.equal(signalFromExitCode(128, "linux", signals), undefined);
		assert.equal(signalFromExitCode(128 + 40, "linux", signals), undefined);
		assert.equal(signalFromExitCode(255, "linux", signals), undefined);
		assert.equal(signalFromExitCode(137, "win32", signals), undefined);
		assert.equal(signalFromExitCode(Number.NaN, "linux", signals), undefined);
	});

	it("reports a checker the kernel killed as unfinished, not as a clean run", () => {
		const run = classifyExec({ ...base, stdout: "a.ts(1,1): error TS1: x", code: 137 }, false, "linux");
		assert.equal(run.kind, "done");
		assert.equal(run.kind === "done" && run.signal, "SIGKILL");
		assert.match(signalMessage("tsc", "SIGKILL", 137), /tsc was ended by SIGKILL \(the system may have run out of memory\).*exit code 137.*findings may be missing/);
		assert.doesNotMatch(signalMessage("go vet", "SIGSEGV", 139), /memory/);
	});

	it("still reads pi's own kills by their flags, whatever the exit code says", () => {
		assert.deepEqual(classifyExec({ ...base, code: 143, killed: true }, false, "linux"), { kind: "timeout" });
		assert.deepEqual(classifyExec({ ...base, code: 143, killed: true }, true, "linux"), { kind: "cancelled" });
		assert.deepEqual(classifyExec({ ...base, code: 1 }, false, "linux"), { kind: "done", output: "\n", code: 1 });
	});
});

describe("git log cut off by the output cap", () => {
	const record = (hash: string, subject: string) => `\x1e${hash}\x1f${hash.slice(0, 7)}\x1fAda\x1fada@example.com\x1f2026-11-30T10:00:00+00:00\x1frefs/heads/main\x1f${subject}\n 1 file changed, 2 insertions(+)\n`;

	it("keeps the commits that arrived whole and drops the cut one", () => {
		const full = record("a".repeat(40), "first") + record("b".repeat(40), "second");
		const cut = full + record("c".repeat(40), "third").slice(0, 30);
		assert.deepEqual(
			parseGitLog(wholeGitLogRecords(cut)).map((c) => c.subject),
			["first", "second"],
		);
		assert.equal(parseGitLog(wholeGitLogRecords(cut)).every((c) => c.files === 1), true);
	});

	it("returns nothing when even the first record is incomplete", () => {
		assert.equal(wholeGitLogRecords(record("a".repeat(40), "only").slice(0, 20)), "");
		assert.equal(wholeGitLogRecords(""), "");
	});
});

describe("web_fetch behind a proxy", () => {
	const noLookup = async (host: string): Promise<string[]> => {
		throw new Error(`unexpected DNS lookup for ${host}`);
	};
	const lookup = async (host: string): Promise<string[]> => {
		if (host === "wiki.corp.example") return ["10.20.30.40"];
		throw new Error(`getaddrinfo ENOTFOUND ${host}`);
	};
	const env = { HTTPS_PROXY: "http://proxy.corp.example:8080", NO_PROXY: "localhost,.corp.example" };
	const proxied = (url: URL) => proxyFor(url.href, env) !== undefined;

	it("does not need this machine to resolve a name the proxy resolves", async () => {
		assert.equal((await checkUrl("https://docs.python.org/3/", {}, { lookup: noLookup, proxied })).hostname, "docs.python.org");
	});

	it("explains the proxy when a direct lookup fails", async () => {
		await assert.rejects(checkUrl("https://docs.python.org/3/", {}, { lookup }), /could not resolve docs\.python\.org.*HTTPS_PROXY/);
	});

	it("still refuses literal private addresses and local names, proxy or not", async () => {
		await assert.rejects(checkUrl("https://10.0.0.5/", {}, { lookup: noLookup, proxied: () => true }), /private address 10\.0\.0\.5/);
		await assert.rejects(checkUrl("https://localhost:8443/", {}, { lookup: noLookup, proxied: () => true }), /local host name/);
		await assert.rejects(checkUrl("https://169.254.169.254/latest", {}, { lookup: noLookup, proxied: () => true }), /private address/);
	});

	it("resolves and checks hosts that bypass the proxy", async () => {
		await assert.rejects(checkUrl("https://wiki.corp.example/page", {}, { lookup, proxied }), /resolves to private address 10\.20\.30\.40.*fetch\.privateHosts/);
	});

	it("lets named internal hosts through without opening every private address", async () => {
		const cfg = { privateHosts: ["*.corp.example", "build.internal"] };
		assert.equal((await checkUrl("https://wiki.corp.example/page", cfg, { lookup: noLookup, proxied })).hostname, "wiki.corp.example");
		assert.equal((await checkUrl("http://build.internal/job/1", cfg, { lookup: noLookup })).hostname, "build.internal", "a .internal name is local unless named");
		await assert.rejects(checkUrl("http://127.0.0.1:8080/", cfg, { lookup: noLookup }), /private address 127\.0\.0\.1/);
		await assert.rejects(checkUrl("https://wiki.corp.example/", { ...cfg, deny: ["wiki.*"] }, { lookup: noLookup }), /deny list/);
	});

	it("validates privateHosts", () => {
		assert.ok(validateConfig({ fetch: { privateHosts: ["*.corp.example"] } }).config);
		assert.match(validateConfig({ fetch: { privateHosts: "*.corp.example" } }).error ?? "", /fetch\.privateHosts must be an array of host globs/);
	});

	it("reads proxy settings like pi's HTTP client", () => {
		assert.equal(proxyFor("https://example.com/", env), env.HTTPS_PROXY);
		assert.equal(proxyFor("https://wiki.corp.example/", env), undefined);
		assert.equal(proxyFor("https://example.com/", {}), undefined);
	});
});
