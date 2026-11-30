# pi-env-switch

Per-repository environment switching for [pi](https://pi.dev). On session start it works out
which repo you're in (git remote URL, remote names, path, repo name), picks a **profile**, and
injects that profile's variables (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, custom service tokens)
into the pi process. Switching repos can't leave the previous repo's billing tier active, and
variables are restored on exit/reload.

## Setup

1. Copy `env-profiles.example.json` to `~/.pi/agent/env-profiles.json` (`%USERPROFILE%\.pi\agent\`
   on Windows) and edit it. (Honors `PI_CODING_AGENT_DIR`; override the file with `PI_ENV_PROFILES_FILE`.)
2. Start pi inside a repo. The footer shows `env:<profile>`.

## Profiles

```jsonc
"acme-dev": {
  "description": "…",
  "warn": "shown as a warning on activation",
  "env":   { "NAME": "<value>" },
  "unset": ["OPENAI_API_KEY"],     // removed while this profile is active
  "redact": ["ACME_BASE_URL"]      // extra names to redact (KEY/TOKEN/SECRET/PASSWORD are automatic)
}
```

Value forms:

| Form | Meaning |
|---|---|
| `literal` | used as-is (avoid for real secrets) |
| `${OTHER_VAR}` | interpolated from your real environment (e.g. a user-level var per project) |
| `!command` | stdout of a command, e.g. `!op read op://Vault/item/field`, `!pass show acme/key` |
| `file:path` | contents of a file (trimmed); `${VAR}` works inside the path, e.g. `file:${HOME}/.secrets/token` (`${USERPROFILE}` on Windows) |

## Choosing the profile

Precedence, first hit wins:

1. `--env-profile <name>` CLI flag
2. `PI_ENV_PROFILE` environment variable
3. The profile this session was forced to earlier (see below)
4. `.pi/env-profile` in the repo root: a single line holding a profile name (safe to commit)
5. First matching entry in `rules`
6. `default`

**A session keeps the profile you forced.** When a profile comes from the flag, the variable or
`/env use`, its name is recorded in the session. Resuming that session (`pi --continue`,
`/resume`, `/reload`, or a terminal that reopens pi after a restart, which pi 1.7 supports) starts
without the flag and without the shell environment of the original run; without the record it
would fall back to rule matching and could put another profile's keys behind the same
conversation. The restore is announced, and `/env reload` or `/env off` goes back to automatic
selection (and records that). A remembered profile that is no longer in the config is reported
and ignored.

**The profile is applied before pi picks its model.** Pi chooses the model (your default,
`--model`, or the one a resumed session used) while extensions load, before any session event. A
provider whose key comes from this profile, such as `"apiKey": "$WORK_KEY"` in `models.json` or in
[`gateways`](../gateways/README.md), would have no key at that moment and pi would fall back to
another provider. The extension therefore applies the flag/variable/pin/rule selection while it
loads and reuses those values when the session starts, so a `!command` runs once per start.

A rule can match on `remote` (URL glob, normalized to `host/owner/repo`, so `git@` and `https://`
forms are equivalent), `remoteName` (any git remote's name), `path` (absolute repo root, forward
slashes or backslashes; `~` is not expanded, so write `**/work/acme/**` or the full path), and
`repo`. Fields in one rule are ANDed; a list within a field is ORed. Globs are case-insensitive;
`*` stays within a path segment, `**` crosses them.

## Guarded commands

A profile can list regular expressions that the agent's shell commands must not match while it
is active:

```jsonc
"acme-prod": {
  "warn": "PRODUCTION keys are active.",
  "env": { … },
  "guard": ["\\bgit\\s+push\\b", "\\bterraform\\s+(apply|destroy)\\b", "\\bkubectl\\s+(apply|delete|rollout)\\b"]
}
```

Patterns are matched case-insensitively against the whole command line of every `bash` and
`powershell` tool call (so `cd api && git push --force` is caught). A match blocks the call before
it runs; the model is told which profile and pattern blocked it and to ask you instead, and you
get a warning in the UI. `/env` lists the active guards.

This is a tripwire against the agent running a destructive command with production credentials,
not a security boundary: it only inspects the command text, so an indirect route (a script that
pushes, an alias) gets through, and commands you type yourself with `!` are never blocked.
Patterns that don't compile are rejected when the config loads.

## Commands

| Command | Does |
|---|---|
| `/env` | Active profile, how it was chosen, and the variables set: secrets as a `…1234` fingerprint, plain settings (base URLs, regions) in full; also says whether the leak guard is on |
| `/env list` | All profiles (`*` marks the active one) |
| `/env use <name>` | Switch for this session; the choice is kept when the session is resumed |
| `/env off` | Restore the original environment |
| `/env reload` | Re-read the config and select again by flag, variable, pin and rules (after editing it, or to drop a profile restored from the session) |

## Safety properties

- **Repos can't define values.** Only your user-level file holds secrets and commands; a repo can
  only *name* a profile. A hostile clone can at worst pick one of your own profiles.
- **Redaction.** While a profile is active, values of variables named like `*KEY*`, `*TOKEN*`,
  `*SECRET*`, `*PASSWORD*` (≥ 8 chars) are replaced with `[redacted:NAME]` in tool output, so
  `env`/`printenv` or a leaked config dump doesn't put them in the model's context. Both the text
  content and a tool's `structuredContent` (JSON results) are redacted. Set `"redact": false` at
  the top level to disable.
- **Leak guard.** Redaction stops the model *reading* a secret; the leak guard stops it *writing
  one into your repo or sending it somewhere*. While a profile is active, a tool call that
  carries the literal value of an active secret is blocked before it runs: the model is told which
  variable and which field, and to leave the value to you. A `.env` file the agent writes is one
  `git add -A` away from a pushed credential, which is why this is on by default for every
  profile, guarded or not. What is searched:
  - `write` content, the new text of an `edit` (not the old text, so removing a secret from a file
    stays possible), and `bash` / `powershell` command lines;
  - every string given to any other tool: extension tools such as `save_note`, MCP tools (a notes
    or ticket server would store it), a `web_search` query, a codemode script. Calls a codemode
    script makes are checked one by one as well.
  - Not searched: `read`, `grep`, `find`, `ls`, and tools whose annotations declare them both
    read-only and closed-world (`readOnlyHint: true`, `openWorldHint: false`).

  Values under 8 characters are ignored (they match ordinary prose), and `${VAR}` references pass.
  Set `"leakGuard": false` at the top level to disable; `/env` shows whether it is on and how many
  secrets it tracks.
- **Not hidden from commands the agent runs.** Variables live in the pi process, so child
  processes (bash tool, test runs) inherit them. That's intended, but it means the agent can use
  the keys; redaction only stops it *reading* them, and the leak guard only catches the value
  copied verbatim (a command that prints `$KEY` into a file is not literal in the call text).
- `.gitignore` in this repo excludes `env-profiles.json`, so a real config can't be committed by accident.

## Caveats

- Provider keys are read from `process.env` at request time, so a switch takes effect on the
  next request. If `auth.json` holds a stored credential for the same provider, it may take
  priority over the environment; the extension warns once when it sees this. `/logout <provider>`
  removes the stored key.
- `!command` values run through `cmd.exe /c` on Windows (`sh -c` elsewhere) with a 15 s timeout.
  They're re-run on every activation (start, `/env use`, `/env reload`).
- **Keys that rotate.** A `!command` or `file:` value is read when the profile activates, so a key
  replaced during a long session keeps being sent. When a provider answers HTTP 401 or 403 (pi
  reports error responses to extensions since 1.6.1), the active profile's values are read again,
  at most every 30 seconds; if one changed, the new value is put in place and you are told to send
  the prompt again. Literal and `${VAR}` values cannot change this way and are not re-read.
- The early activation (see "Choosing the profile") uses pi's working directory and the command
  line, since no session exists yet; anything that fails there is reported when the session
  starts and runs the same steps.
