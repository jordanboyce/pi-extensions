import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	changedValues,
	EnvApplier,
	findSecretLeak,
	flagFromArgv,
	hasDynamicValues,
	isContained,
	MEMORY_ENTRY,
	mergeReresolved,
	rememberedProfile,
	selectProfile,
	toolTexts,
	type EnvSwitchConfig,
	type RepoIdentity,
} from "../extensions/env-switch/profiles.ts";

const repo: RepoIdentity = { root: "/work/acme/api", repoName: "api", remote: "github.com/acme/api", remoteNames: ["origin"] };
const config: EnvSwitchConfig = {
	profiles: { work: {}, staging: {}, personal: {} },
	rules: [{ profile: "work", remote: "github.com/acme/*" }],
	default: "personal",
};

describe("profile remembered in the session", () => {
	const entry = (data: unknown) => ({ type: "custom", customType: MEMORY_ENTRY, data });

	it("reads the newest record on the branch", () => {
		assert.equal(rememberedProfile([]), undefined);
		assert.deepEqual(rememberedProfile([entry({ profile: "staging", source: "flag" }), { type: "message", message: { role: "user" } }]), { profile: "staging", source: "flag" });
		assert.deepEqual(rememberedProfile([entry({ profile: "staging", source: "flag" }), entry({ profile: "work", source: "manual" })]), { profile: "work", source: "manual" });
	});

	it("treats a null record as 'back to automatic selection', and ignores other extensions' entries", () => {
		assert.equal(rememberedProfile([entry({ profile: "staging", source: "flag" }), entry({ profile: null })]), undefined);
		assert.equal(rememberedProfile([{ type: "custom", customType: "codemode-store", data: { profile: "staging" } }]), undefined);
		assert.equal(rememberedProfile([entry("staging"), entry(undefined)]), undefined, "a malformed newest record means nothing is remembered");
	});

	it("ranks below the flag and the variable, above the pin and the rules", () => {
		assert.deepEqual(selectProfile({ config, repo, session: "staging", pinned: "personal" }), { name: "staging", source: "session" });
		assert.deepEqual(selectProfile({ config, repo, flag: "personal", session: "staging" }), { name: "personal", source: "flag" });
		assert.deepEqual(selectProfile({ config, repo, envVar: "personal", session: "staging" }), { name: "personal", source: "env" });
	});

	it("falls through to the usual selection when the remembered profile was deleted from the config", () => {
		assert.deepEqual(selectProfile({ config, repo, session: "gone" }), { name: "work", source: "rule" });
	});
});

describe("--env-profile on the command line", () => {
	it("reads both spellings and stops at --", () => {
		assert.equal(flagFromArgv(["node", "pi", "--env-profile", "staging"], "env-profile"), "staging");
		assert.equal(flagFromArgv(["node", "pi", "--env-profile=staging", "-p"], "env-profile"), "staging");
		assert.equal(flagFromArgv(["node", "pi", "--", "--env-profile", "staging"], "env-profile"), undefined);
		assert.equal(flagFromArgv(["node", "pi", "--env-profile", "--print"], "env-profile"), undefined, "the next flag is not a value");
		assert.equal(flagFromArgv(["node", "pi", "--env-profile-extra", "x"], "env-profile"), undefined);
		assert.equal(flagFromArgv(["node", "pi"], "env-profile"), undefined);
	});
});

describe("leak guard beyond files and shells", () => {
	const secrets = { LITELLM_API_KEY: "sk-litellm-abcdefghijklmnop" };
	const value = secrets.LITELLM_API_KEY;

	it("exempts only tools that neither change nor reach anything", () => {
		for (const name of ["read", "grep", "find", "ls"]) assert.equal(isContained(name, undefined), true, name);
		assert.equal(isContained("local_lookup", { readOnlyHint: true, openWorldHint: false }), true);
		assert.equal(isContained("web_search", { readOnlyHint: true, openWorldHint: true }), false, "a search query leaves the machine");
		assert.equal(isContained("mcp__notes__append", { readOnlyHint: false }), false);
		assert.equal(isContained("mcp__docs__search", { readOnlyHint: true }), false, "open world is the default when a tool does not say");
		assert.equal(isContained("save_note", undefined), false);
	});

	it("searches every string a non-contained tool is given, with the path of the field", () => {
		assert.deepEqual(toolTexts("save_note", { kind: "note", text: "hello", tags: ["a", { deep: "b" }] }), [
			{ field: "kind", text: "note" },
			{ field: "text", text: "hello" },
			{ field: "tags[0]", text: "a" },
			{ field: "tags[1].deep", text: "b" },
		]);
		assert.deepEqual(toolTexts("codemode", "await tools.write({})"), [{ field: "input", text: "await tools.write({})" }]);
		assert.deepEqual(toolTexts("grep", { pattern: "x" }), []);
		assert.deepEqual(toolTexts("lookup", { q: "x" }, { readOnlyHint: true, openWorldHint: false }), []);
	});

	it("blocks a secret on its way into a note, an MCP call or a search query", () => {
		assert.deepEqual(findSecretLeak("save_note", { kind: "note", text: `key is ${value}` }, secrets), { name: "LITELLM_API_KEY", field: "text" });
		assert.deepEqual(findSecretLeak("mcp__obsidian__append", { file: "a.md", body: { content: `x ${value}` } }, secrets), { name: "LITELLM_API_KEY", field: "body.content" });
		assert.deepEqual(findSecretLeak("web_search", { query: value }, secrets, { readOnlyHint: true, openWorldHint: true }), { name: "LITELLM_API_KEY", field: "query" });
		assert.equal(findSecretLeak("grep", { pattern: value }, secrets), undefined, "looking for a leaked key in the repo has to stay possible");
		assert.equal(findSecretLeak("save_note", { kind: "note", text: "use $LITELLM_API_KEY" }, secrets), undefined);
	});

	it("still lets an edit remove a secret that is already in a file", () => {
		assert.equal(findSecretLeak("edit", { path: ".env", edits: [{ oldText: `KEY=${value}`, newText: "KEY=" }] }, secrets), undefined);
	});

	it("does not walk forever into a hostile input", () => {
		let nested: unknown = value;
		for (let i = 0; i < 40; i++) nested = { a: nested };
		assert.equal(findSecretLeak("save_note", nested, secrets), undefined);
	});
});

describe("values that rotate", () => {
	it("knows which profiles can change while active", () => {
		assert.equal(hasDynamicValues({ env: { A: "literal", B: "${HOME}/x" } }), false);
		assert.equal(hasDynamicValues({ env: { A: "!vault read key" } }), true);
		assert.equal(hasDynamicValues({ env: { A: "file:~/.config/key" } }), true);
		assert.equal(hasDynamicValues({}), false);
	});

	it("names the variables that differ between two resolutions", () => {
		assert.deepEqual(changedValues({ KEY: "old", URL: "u" }, { KEY: "new", URL: "u" }), ["KEY"]);
		assert.deepEqual(changedValues({ KEY: "k" }, { KEY: "k", EXTRA: "e" }), ["EXTRA"]);
		assert.deepEqual(changedValues({ KEY: "k", GONE: "g" }, { KEY: "k" }), ["GONE"]);
		assert.deepEqual(changedValues({ KEY: "k" }, { KEY: "k" }), []);
	});

	it("gives the environment without the profile, without undoing the profile", () => {
		const env: NodeJS.ProcessEnv = { KEEP: "1", KEY: "original", DROP: "x" };
		const applier = new EnvApplier(env);
		applier.apply({ KEY: "profile", NEW: "n" }, ["DROP"]);
		assert.deepEqual(applier.baseEnv(), { KEEP: "1", KEY: "original", DROP: "x" });
		assert.deepEqual(env, { KEEP: "1", KEY: "profile", NEW: "n" }, "the live environment is untouched");
	});

	it("keeps previous values when re-resolution partially or fully fails", () => {
		const profile = { env: { KEY_A: "!get-a", KEY_B: "!get-b" } };
		const before = { name: "work", profile, values: { KEY_A: "old-a-12345", KEY_B: "old-b-12345" }, errors: [] };
		const totalFail = { name: "work", profile, values: {}, errors: ["KEY_A: command exited 1", "KEY_B: command exited 1"] };
		const mergedFail = mergeReresolved(before, totalFail);
		assert.deepEqual(mergedFail.values, before.values);
		assert.deepEqual(changedValues(before.values, mergedFail.values), []);

		const partialFail = { name: "work", profile, values: { KEY_A: "new-a-99999" }, errors: ["KEY_B: command exited 1"] };
		const mergedPartial = mergeReresolved(before, partialFail);
		assert.deepEqual(mergedPartial.values, { KEY_A: "new-a-99999", KEY_B: "old-b-12345" });
		assert.deepEqual(changedValues(before.values, mergedPartial.values), ["KEY_A"]);
	});
});
