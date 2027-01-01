/**
 * Pure logic for pi-env-switch: config shapes, repo matching, value resolution,
 * env apply/restore and secret redaction. No pi imports so it can be unit tested.
 */

export interface Profile {
	description?: string;
	/** Shown as a warning when the profile activates, e.g. "PRODUCTION billing". */
	warn?: string;
	/** Variables to set. Values: literal, `${VAR}` interpolation, `!command`, or `file:path`. */
	env?: Record<string, string>;
	/** Variables to remove from the process while this profile is active. */
	unset?: string[];
	/** Extra variable names (beyond the KEY/TOKEN/SECRET heuristic) whose values are redacted. */
	redact?: string[];
	/**
	 * Regular expressions (case-insensitive) matched against the full command line of the agent's
	 * bash/powershell tool calls while this profile is active. A match blocks the call. A tripwire
	 * against running destructive commands with production credentials, not a security boundary.
	 */
	guard?: string[];
}

export interface Rule {
	profile: string;
	/** Globs against the normalized remote URL, e.g. `github.com/acme/*`. */
	remote?: string | string[];
	/** Globs against git remote *names*, e.g. `acme-*`. Matches if any remote matches. */
	remoteName?: string | string[];
	/** Globs against the absolute repo root path, e.g. `**\/work/acme/**` (no `~` expansion). */
	path?: string | string[];
	/** Globs against the repo name (last URL segment, or folder name). */
	repo?: string | string[];
}

export interface EnvSwitchConfig {
	profiles: Record<string, Profile>;
	rules?: Rule[];
	/** Profile used when nothing else matches. Omit to leave the environment untouched. */
	default?: string;
	/** Redact secret values from tool output before the model sees them. Default true. */
	redact?: boolean;
	/** Block tool calls that would copy an active secret's value into a file or a command. Default true. */
	leakGuard?: boolean;
}

export interface RepoIdentity {
	root: string;
	repoName: string;
	/** Normalized, credential-free remote URL of the primary remote, if any. */
	remote?: string;
	remoteNames: string[];
}

export type ProfileSource = "flag" | "env" | "session" | "pin" | "rule" | "default" | "manual";

export interface Selection {
	name: string;
	source: ProfileSource;
}

// ---------------------------------------------------------------------------
// Normalization + matching
// ---------------------------------------------------------------------------

/** `git@github.com:Acme/Repo.git`, `https://user:tok@github.com/Acme/Repo.git` -> `github.com/acme/repo` */
export function normalizeRemoteUrl(url: string): string {
	let s = url.trim();
	if (!s) return "";
	s = s.replace(/^[a-z+]+:\/\//i, ""); // scheme
	s = s.replace(/^[^@/]+@/, ""); // user[:password]@ (also drops scp-style `git@`)
	s = s.replace(/^([^/:]+):(?!\d+\/)/, "$1/"); // scp-style host:path -> host/path
	s = s.replace(/^([^/:]+):\d+\//, "$1/"); // host:port/path -> host/path
	s = s.replace(/\.git$/i, "").replace(/\/+$/, "");
	return s.toLowerCase();
}

export function normalizePath(p: string): string {
	return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

export function repoNameFromRemote(remote: string): string {
	const last = remote.split("/").filter(Boolean).pop();
	return last ?? "";
}

export function globToRegExp(glob: string): RegExp {
	let re = "";
	for (let i = 0; i < glob.length; i++) {
		const c = glob.charAt(i);
		if (c === "*") {
			if (glob.charAt(i + 1) === "*") {
				re += ".*";
				i++;
			} else {
				re += "[^/]*";
			}
		} else if (c === "?") {
			re += "[^/]";
		} else {
			re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
		}
	}
	return new RegExp(`^${re}$`, "i");
}

function asList(v: string | string[] | undefined): string[] {
	return v === undefined ? [] : Array.isArray(v) ? v : [v];
}

function anyMatch(patterns: string[], candidates: string[], normalize: (s: string) => string): boolean {
	return patterns.some((p) => {
		const re = globToRegExp(normalize(p));
		return candidates.some((c) => re.test(c));
	});
}

/** All fields present on a rule must match (AND); within a field any pattern may match (OR). */
export function ruleMatches(rule: Rule, repo: RepoIdentity): boolean {
	const checks: boolean[] = [];
	const remote = asList(rule.remote);
	if (remote.length) checks.push(!!repo.remote && anyMatch(remote, [repo.remote], normalizeRemoteUrl));
	const names = asList(rule.remoteName);
	if (names.length) checks.push(anyMatch(names, repo.remoteNames, (s) => s));
	const paths = asList(rule.path);
	if (paths.length) checks.push(anyMatch(paths, [normalizePath(repo.root)], normalizePath));
	const repos = asList(rule.repo);
	if (repos.length) checks.push(anyMatch(repos, [repo.repoName], (s) => s));
	return checks.length > 0 && checks.every(Boolean);
}

export interface SelectInput {
	config: EnvSwitchConfig;
	repo: RepoIdentity;
	flag?: string;
	envVar?: string;
	/** Profile this session was forced to earlier (see `rememberedProfile`); ignored when it no longer exists. */
	session?: string;
	pinned?: string;
}

/**
 * Precedence: --env-profile flag > PI_ENV_PROFILE > the profile this session was forced to earlier
 * > .pi/env-profile pin > first matching rule > default.
 */
export function selectProfile(input: SelectInput): Selection | undefined {
	const { config, repo } = input;
	if (input.flag) return { name: input.flag, source: "flag" };
	if (input.envVar) return { name: input.envVar, source: "env" };
	if (input.session && config.profiles[input.session]) return { name: input.session, source: "session" };
	if (input.pinned) return { name: input.pinned, source: "pin" };
	for (const rule of config.rules ?? []) {
		if (ruleMatches(rule, repo)) return { name: rule.profile, source: "rule" };
	}
	if (config.default) return { name: config.default, source: "default" };
	return undefined;
}

/**
 * Value of `--<name> <value>` or `--<name>=<value>` on a command line, or undefined. Arguments
 * after `--` are messages, not flags. Used while the extension loads, before pi hands out flags.
 */
export function flagFromArgv(argv: readonly string[], name: string): string | undefined {
	const flag = `--${name}`;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg === "--") return undefined;
		if (arg === flag) {
			const value = argv[i + 1];
			return value && !value.startsWith("-") ? value : undefined;
		}
		if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1) || undefined;
	}
	return undefined;
}

/** First non-empty, non-comment line of a `.pi/env-profile` pin file. */
export function parsePin(text: string): string | undefined {
	for (const line of text.split(/\r?\n/)) {
		const t = line.trim();
		if (t && !t.startsWith("#")) return t;
	}
	return undefined;
}

// ---------------------------------------------------------------------------
// Session memory
// ---------------------------------------------------------------------------

/** `customType` of the session entries that record a forced profile. */
export const MEMORY_ENTRY = "env-switch";

/** Sources that mean "the user picked this profile", as opposed to a rule or a default picking it. */
export const FORCED_SOURCES: readonly ProfileSource[] = ["flag", "env", "manual", "session"];

export interface ProfileMemory {
	/** The forced profile, or null when the session went back to automatic selection. */
	profile: string | null;
	/** How it was forced the first time: "flag", "env" or "manual". */
	source?: string;
}

/**
 * The profile a session was last forced to, from its branch entries (newest wins), or undefined
 * when it never was or has since gone back to automatic selection.
 *
 * A session resumed by `pi --session <id>`, `/resume`, `/reload` or a terminal that reopens pi
 * (pi 1.7 program resume) starts without the `--env-profile` flag, the `PI_ENV_PROFILE` variable
 * and any `/env use` of the run that created it. Without this record it would fall back to rule
 * matching and could put another profile's keys behind the same conversation.
 */
export function rememberedProfile(entries: readonly unknown[]): { profile: string; source?: string } | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (!isPlainObject(entry) || entry.type !== "custom" || entry.customType !== MEMORY_ENTRY) continue;
		const data = entry.data;
		if (!isPlainObject(data) || typeof data.profile !== "string" || !data.profile) return undefined;
		return { profile: data.profile, source: typeof data.source === "string" ? data.source : undefined };
	}
	return undefined;
}

// ---------------------------------------------------------------------------
// Value resolution
// ---------------------------------------------------------------------------

export interface ResolveDeps {
	env: NodeJS.ProcessEnv;
	/** Runs a shell command line, returning trimmed stdout. Throw on failure. */
	runCommand: (commandLine: string) => Promise<string>;
	readFile: (path: string) => Promise<string>;
}

/** Interpolates `${VAR}` against the *original* environment. Throws on a missing variable. */
export function interpolate(value: string, env: NodeJS.ProcessEnv): string {
	return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => {
		const v = env[name];
		if (v === undefined || v === "") throw new Error(`\${${name}} is not set`);
		return v;
	});
}

export async function resolveValue(raw: string, deps: ResolveDeps): Promise<string> {
	if (raw.startsWith("!")) {
		const out = await deps.runCommand(raw.slice(1).trim());
		return out.trim();
	}
	if (raw.startsWith("file:")) {
		const out = await deps.readFile(interpolate(raw.slice(5).trim(), deps.env));
		return out.trim();
	}
	return interpolate(raw, deps.env);
}

export interface ResolvedProfile {
	name: string;
	profile: Profile;
	values: Record<string, string>;
	errors: string[];
}

export async function resolveProfile(name: string, config: EnvSwitchConfig, deps: ResolveDeps): Promise<ResolvedProfile> {
	const profile = config.profiles[name];
	if (!profile) throw new Error(`Unknown profile "${name}". Known: ${Object.keys(config.profiles).join(", ") || "(none)"}`);
	const values: Record<string, string> = {};
	const errors: string[] = [];
	for (const [key, raw] of Object.entries(profile.env ?? {})) {
		try {
			const v = await resolveValue(raw, deps);
			if (!v) throw new Error("resolved to an empty value");
			values[key] = v;
		} catch (e) {
			errors.push(`${key}: ${(e as Error).message}`);
		}
	}
	return { name, profile, values, errors };
}

/** True when a profile has values that can change while it is active: a `!command` or a `file:`. */
export function hasDynamicValues(profile: Profile): boolean {
	return Object.values(profile.env ?? {}).some((raw) => raw.startsWith("!") || raw.startsWith("file:"));
}

/** Variables whose value differs between two resolutions of a profile (set, changed or gone), sorted. */
export function changedValues(before: Record<string, string>, after: Record<string, string>): string[] {
	const names = new Set([...Object.keys(before), ...Object.keys(after)]);
	return [...names].filter((name) => before[name] !== after[name]).sort();
}

/**
 * Combines a re-resolution after a 401/403 with the previously active values: any key still
 * declared by the profile that failed to re-resolve keeps its previous value so a transient
 * command/file failure never wipes an active key or drops it from secret tracking.
 */
export function mergeReresolved(before: ResolvedProfile, after: ResolvedProfile): ResolvedProfile {
	if (!after.errors.length) return after;
	const values: Record<string, string> = { ...after.values };
	const declared = after.profile.env ?? {};
	for (const [key, prev] of Object.entries(before.values)) {
		if (!(key in values) && key in declared) values[key] = prev;
	}
	return { ...after, values };
}

// ---------------------------------------------------------------------------
// Apply / restore
// ---------------------------------------------------------------------------

/** Tracks the original value of every variable it touches so a profile can be fully undone. */
export class EnvApplier {
	private originals = new Map<string, string | undefined>();
	private env: NodeJS.ProcessEnv;

	constructor(env: NodeJS.ProcessEnv) {
		this.env = env;
	}

	get active(): boolean {
		return this.originals.size > 0;
	}

	apply(values: Record<string, string>, unset: string[] = []): void {
		for (const [key, value] of Object.entries(values)) {
			this.remember(key);
			this.env[key] = value;
		}
		for (const key of unset) {
			if (key in values) continue; // an explicit set wins over unset
			this.remember(key);
			delete this.env[key];
		}
	}

	restore(): void {
		for (const [key, original] of this.originals) {
			if (original === undefined) delete this.env[key];
			else this.env[key] = original;
		}
		this.originals.clear();
	}

	/** A copy of the environment as it would be with the profile undone, without undoing it. */
	baseEnv(): NodeJS.ProcessEnv {
		const base = { ...this.env };
		for (const [key, original] of this.originals) {
			if (original === undefined) delete base[key];
			else base[key] = original;
		}
		return base;
	}

	private remember(key: string): void {
		if (!this.originals.has(key)) this.originals.set(key, this.env[key]);
	}
}

// ---------------------------------------------------------------------------
// Guarded commands
// ---------------------------------------------------------------------------

/** Returns the error message for a guard pattern that does not compile, else undefined. */
export function guardPatternError(pattern: string): string | undefined {
	try {
		new RegExp(pattern, "i");
		return undefined;
	} catch (e) {
		return (e as Error).message;
	}
}

/**
 * First `guard` pattern of the profile that matches `command`, or undefined. Patterns are
 * matched case-insensitively against the whole command line, so `\bgit\s+push\b` catches
 * `git push`, `cd x && git push --force` and `GIT PUSH`.
 */
export function guardMatch(profile: Profile, command: string): string | undefined {
	for (const pattern of profile.guard ?? []) {
		if (guardPatternError(pattern)) continue; // validated at load; a bad pattern cannot block anything
		if (new RegExp(pattern, "i").test(command)) return pattern;
	}
	return undefined;
}

// ---------------------------------------------------------------------------
// Redaction + display
// ---------------------------------------------------------------------------

/** Variable names that are treated as secrets even when the value is too short to redact. */
export const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE)/i;
const MIN_SECRET_LENGTH = 8;

/** Which resolved variables count as secrets: name heuristic plus the profile's explicit `redact` list. */
export function secretsOf(resolved: ResolvedProfile): Record<string, string> {
	const explicit = new Set((resolved.profile.redact ?? []).map((s) => s.toUpperCase()));
	const out: Record<string, string> = {};
	for (const [name, value] of Object.entries(resolved.values)) {
		if (value.length < MIN_SECRET_LENGTH) continue;
		if (SECRET_NAME.test(name) || explicit.has(name.toUpperCase())) out[name] = value;
	}
	return out;
}

/** Encodings of a secret that could accidentally appear in tool output or outbound tool inputs. */
export function secretForms(value: string): string[] {
	const forms = new Set<string>([value]);
	const urlEncoded = encodeURIComponent(value);
	if (urlEncoded !== value) forms.add(urlEncoded);
	const b64 = Buffer.from(value, "utf8").toString("base64");
	forms.add(b64);
	const b64Url = b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
	if (b64Url.length >= MIN_SECRET_LENGTH) forms.add(b64Url);
	return [...forms].sort((a, b) => b.length - a.length);
}

export function redactText(text: string, secrets: Record<string, string>): string {
	let out = text;
	const patterns: Array<{ name: string; form: string }> = [];
	for (const [name, value] of Object.entries(secrets)) {
		if (value.length < MIN_SECRET_LENGTH) continue;
		for (const form of secretForms(value)) patterns.push({ name, form });
	}
	patterns.sort((a, b) => b.form.length - a.form.length);
	for (const { name, form } of patterns) {
		if (out.includes(form)) out = out.split(form).join(`[redacted:${name}]`);
	}
	return out;
}

/**
 * Redacts every string inside a JSON value (tool `structuredContent`, config dumps parsed as
 * JSON). Returns the same reference when nothing changed so callers can skip a no-op replace.
 */
export function redactJson<T>(value: T, secrets: Record<string, string>): T {
	if (typeof value === "string") return redactText(value, secrets) as T;
	if (Array.isArray(value)) {
		let changed = false;
		const next = value.map((item) => {
			const r = redactJson(item, secrets);
			if (r !== item) changed = true;
			return r;
		});
		return (changed ? next : value) as T;
	}
	if (value && typeof value === "object") {
		let changed = false;
		const next: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
			const r = redactJson(v, secrets);
			if (r !== v) changed = true;
			next[k] = r;
		}
		return (changed ? next : value) as T;
	}
	return value;
}

/** `…1234` fingerprint so you can tell keys apart without exposing them. */
export function fingerprint(value: string): string {
	return value.length >= 12 ? `…${value.slice(-4)}` : "set";
}

// ---------------------------------------------------------------------------
// Secret leak guard
// ---------------------------------------------------------------------------

export interface Leak {
	name: string;
	/** The tool input field the value was found in, e.g. `content` or `edits[0].newText`. */
	field: string;
}

/** Built-in tools that only read the workspace: nothing they are given is stored or sent anywhere. */
const READ_ONLY_BUILTINS = new Set(["read", "grep", "find", "ls"]);
/** Nesting below which a tool input is not searched; real inputs are a few levels deep. */
const MAX_INPUT_DEPTH = 8;

/** What a tool says about itself (pi `ToolAnnotations`, as MCP defines them). */
export interface ToolHints {
	readOnlyHint?: boolean;
	openWorldHint?: boolean;
}

/**
 * A tool that cannot carry a value out of the session: it changes nothing and reaches nothing
 * outside. Missing hints take the MCP defaults (not read-only, open world), so a tool has to
 * declare both to be exempt; a read-only web search still sends its query to someone.
 */
export function isContained(toolName: string, hints: ToolHints | undefined): boolean {
	if (READ_ONLY_BUILTINS.has(toolName)) return true;
	return hints?.readOnlyHint === true && hints.openWorldHint === false;
}

function collectStrings(value: unknown, field: string, depth: number, out: { field: string; text: string }[]): void {
	if (typeof value === "string") {
		if (value) out.push({ field: field || "input", text: value });
	} else if (depth >= MAX_INPUT_DEPTH) {
		return;
	} else if (Array.isArray(value)) {
		value.forEach((item, i) => collectStrings(item, `${field}[${i}]`, depth + 1, out));
	} else if (isPlainObject(value)) {
		for (const [k, v] of Object.entries(value)) collectStrings(v, field ? `${field}.${k}` : k, depth + 1, out);
	}
}

/**
 * The parts of a tool call that end up somewhere durable: file contents a write/edit puts on disk,
 * command lines a shell records, and everything handed to a tool that is not contained (an MCP
 * server that writes notes, a codemode script, a web search). A secret that only lives in
 * `process.env` cannot be committed or sent; one copied through these can.
 *
 * `edit` is searched in `newText` only: removing a secret that is already in a file names it in
 * `oldText`, and that has to stay possible.
 */
export function toolTexts(toolName: string, input: unknown, hints?: ToolHints): { field: string; text: string }[] {
	const out: { field: string; text: string }[] = [];
	if (toolName === "write") {
		if (isPlainObject(input) && typeof input.content === "string") out.push({ field: "content", text: input.content });
	} else if (toolName === "edit") {
		if (isPlainObject(input) && Array.isArray(input.edits)) {
			input.edits.forEach((edit, i) => {
				if (isPlainObject(edit) && typeof edit.newText === "string") out.push({ field: `edits[${i}].newText`, text: edit.newText });
			});
		}
	} else if (toolName === "bash" || toolName === "powershell") {
		if (isPlainObject(input) && typeof input.command === "string") out.push({ field: "command", text: input.command });
	} else if (!isContained(toolName, hints)) {
		collectStrings(input, "", 0, out);
	}
	return out;
}

/**
 * First active secret whose literal value this call would persist or send, or undefined. Matches
 * the value, not the name, so `${VAR}` references and the usual `export KEY=…`-free commands pass.
 * Values below the redaction floor are ignored: they are too short to be secrets, and every
 * longer one would match ordinary prose.
 */
export function findSecretLeak(toolName: string, input: unknown, secrets: Record<string, string>, hints?: ToolHints): Leak | undefined {
	const patterns: Array<{ name: string; form: string }> = [];
	for (const [name, value] of Object.entries(secrets)) {
		if (value.length < MIN_SECRET_LENGTH) continue;
		for (const form of secretForms(value)) patterns.push({ name, form });
	}
	patterns.sort((a, b) => b.form.length - a.form.length);
	if (!patterns.length) return undefined;
	for (const { field, text } of toolTexts(toolName, input, hints)) {
		for (const { name, form } of patterns) {
			if (text.includes(form)) return { name, field };
		}
	}
	return undefined;
}

/** Env var -> pi provider id(s), used only to hint when auth.json may shadow a switched key. */
export const PROVIDER_ENV: Record<string, string | readonly string[]> = {
	AI_GATEWAY_API_KEY: "vercel-ai-gateway",
	ANT_LING_API_KEY: "ant-ling",
	ANTHROPIC_API_KEY: "anthropic",
	ANTHROPIC_AUTH_TOKEN: "anthropic",
	ANTHROPIC_OAUTH_TOKEN: "anthropic",
	AZURE_OPENAI_API_KEY: "azure",
	BASETEN_API_KEY: "baseten",
	CEREBRAS_API_KEY: "cerebras",
	CLOUDFLARE_API_KEY: ["cloudflare-workers-ai", "cloudflare-ai-gateway"],
	COPILOT_GITHUB_TOKEN: "github-copilot",
	DEEPSEEK_API_KEY: "deepseek",
	FIREWORKS_API_KEY: "fireworks",
	GEMINI_API_KEY: "google",
	GOOGLE_CLOUD_API_KEY: "google-vertex",
	GROQ_API_KEY: "groq",
	HF_TOKEN: "huggingface",
	KIMI_API_KEY: "kimi-coding",
	META_API_KEY: "meta",
	MINIMAX_API_KEY: "minimax",
	MINIMAX_CN_API_KEY: "minimax-cn",
	MISTRAL_API_KEY: "mistral",
	MOONSHOT_API_KEY: ["moonshotai", "moonshotai-cn"],
	NVIDIA_API_KEY: "nvidia",
	OPENAI_API_KEY: "openai",
	OPENCODE_API_KEY: ["opencode", "opencode-go"],
	OPENROUTER_API_KEY: "openrouter",
	QWEN_TOKEN_PLAN_API_KEY: ["qwen-token-plan", "qwen-token-plan-individual"],
	QWEN_TOKEN_PLAN_CN_API_KEY: ["qwen-token-plan-cn", "qwen-token-plan-individual-cn"],
	QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY: "qwen-token-plan-individual",
	QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY: "qwen-token-plan-individual-cn",
	QWEN_TOKEN_PLAN_TEAM_API_KEY: "qwen-token-plan",
	QWEN_TOKEN_PLAN_TEAM_CN_API_KEY: "qwen-token-plan-cn",
	RADIUS_API_KEY: "radius",
	TOGETHER_API_KEY: "together",
	TYPESAFE_API_KEY: "typesafe",
	XAI_API_KEY: "xai",
	XIAOMI_API_KEY: "xiaomi",
	XIAOMI_TOKEN_PLAN_AMS_API_KEY: "xiaomi-token-plan-ams",
	XIAOMI_TOKEN_PLAN_CN_API_KEY: "xiaomi-token-plan-cn",
	XIAOMI_TOKEN_PLAN_SGP_API_KEY: "xiaomi-token-plan-sgp",
	ZAI_API_KEY: "zai",
	ZAI_CODING_CN_API_KEY: "zai-coding-cn",
};

/** Returns the built-in pi provider id(s) that read `envVar`. */
export function providersForEnvVar(envVar: string): readonly string[] {
	const mapped = PROVIDER_ENV[envVar];
	if (!mapped) return [];
	return typeof mapped === "string" ? [mapped] : mapped;
}

const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return !!v && typeof v === "object" && !Array.isArray(v);
}

function isStringList(v: unknown): v is string[] {
	return Array.isArray(v) && v.every((s) => typeof s === "string");
}

function isGlobField(v: unknown): boolean {
	return v === undefined || typeof v === "string" || isStringList(v);
}

/** Checks shape and references so a typo surfaces as one clear message instead of a crash mid-activation. */
export function validateConfig(raw: unknown): { config?: EnvSwitchConfig; error?: string } {
	if (!isPlainObject(raw)) return { error: "config must be a JSON object" };
	const c = raw;
	if (c.$schema !== undefined && typeof c.$schema !== "string") return { error: '"$schema" must be a string' };
	if (!isPlainObject(c.profiles)) return { error: '"profiles" object is required' };
	for (const [name, p] of Object.entries(c.profiles)) {
		if (!isPlainObject(p)) return { error: `profiles.${name} must be an object` };
		if (p.env !== undefined && !isPlainObject(p.env)) return { error: `profiles.${name}.env must be an object` };
		for (const [k, v] of Object.entries(p.env ?? {})) {
			if (typeof v !== "string") return { error: `profiles.${name}.env.${k} must be a string` };
			if (!VAR_NAME.test(k)) return { error: `profiles.${name}.env has invalid variable name "${k}"` };
		}
		for (const field of ["unset", "redact", "guard"] as const) {
			if (p[field] !== undefined && !isStringList(p[field])) return { error: `profiles.${name}.${field} must be an array of strings` };
		}
		for (const [i, pattern] of (p.guard as string[] | undefined)?.entries() ?? []) {
			const err = guardPatternError(pattern);
			if (err) return { error: `profiles.${name}.guard[${i}] is not a valid regular expression: ${err}` };
		}
		for (const field of ["description", "warn"] as const) {
			if (p[field] !== undefined && typeof p[field] !== "string") return { error: `profiles.${name}.${field} must be a string` };
		}
	}
	if (c.rules !== undefined && !Array.isArray(c.rules)) return { error: '"rules" must be an array' };
	for (const [i, r] of (c.rules ?? []).entries()) {
		if (!isPlainObject(r)) return { error: `rules[${i}] must be an object` };
		if (typeof r.profile !== "string" || !c.profiles[r.profile]) return { error: `rules[${i}] references unknown profile "${String(r.profile)}"` };
		for (const field of ["remote", "remoteName", "path", "repo"] as const) {
			if (!isGlobField(r[field])) return { error: `rules[${i}].${field} must be a string or an array of strings` };
		}
	}
	if (c.default !== undefined && (typeof c.default !== "string" || !c.profiles[c.default])) {
		return { error: `default references unknown profile "${String(c.default)}"` };
	}
	if (c.redact !== undefined && typeof c.redact !== "boolean") return { error: '"redact" must be true or false' };
	if (c.leakGuard !== undefined && typeof c.leakGuard !== "boolean") return { error: '"leakGuard" must be true or false' };
	return { config: c as unknown as EnvSwitchConfig };
}
