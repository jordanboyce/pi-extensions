# pi-obsidian

Connects a [pi](https://pi.dev) session to your Obsidian vault and writes a **daily log** of what
you did, from your git history and your coding sessions, as a short blog-style note.

| Command | Does |
|---|---|
| `/daily-log` | Collects today's evidence and asks the model to write the log, which `save_daily_log` saves to `<vault>/Daily Log/YYYY-MM-DD.md`. |
| `/daily-log yesterday` | The same for yesterday (also `-N` for N days ago, or `YYYY-MM-DD`). |
| `/daily-log preview` | Shows the collected evidence in the transcript without involving the model. |
| `/obsidian status` | Vault in use, today's note, git roots, Docker and MCP state, whether Obsidian's Local REST API answers. |
| `/obsidian open [date]` | Opens that day's log in Obsidian (`obsidian://open`). |

The model also gets the **Obsidian MCP tools** from the Docker MCP Toolkit (search, read, append,
patch, periodic notes) in every session, so "find my note on X and add this" works without leaving pi.

## What `/daily-log` collects

- **Git**: commits authored by you (your `git config user.email`) on that day, on every branch, in
  every repository under the configured roots (default: the parent folder of the session's cwd,
  two levels deep). Worktrees are folded into their repository, commits deduplicated, and each
  commit carries its branch, time, subject and `+added/-removed` counts.
- **Sessions**: your pi sessions (`~/.pi/agent/sessions`) and Claude Code sessions
  (`~/.claude/projects`) with activity on that day: project, branch, time span, prompt and
  assistant-message counts, the tools used, the custom title when one was set, and the first few
  prompts you typed (flattened, truncated; subagent sidechains and harness injections skipped).
  Default pi storage is scanned across projects, not just the current project. An explicit
  `--session-dir`, `PI_CODING_AGENT_SESSION_DIR`, or `sessionDir` setting restricts collection
  to that store. SDK hosts that omit pi 1.8's custom-directory getter retain current-store-only
  collection rather than silently widening access.
- The **existing note** for that day, if any, so a second run rewrites it as one post instead of
  appending a duplicate.
- The names of notes in `Clients/` and `Projects/` (configurable), so the post can `[[link]]` them.

Each repository's `git log` has 20 seconds and 4 MiB. A repository that runs into either is named
in the evidence (with the commits that arrived whole, for the size cap) rather than silently
missing from the day. Pressing Esc while a `/daily-log` started during a running turn is still
collecting cancels it: nothing is sent to the model.

The evidence goes to the model as one message, shown collapsed in the transcript (expand tool
output to read it), with instructions for the post: frontmatter, headline, Highlights, one section
per project, Loose ends, By the numbers. It is told to say only what the evidence supports and to
never copy credentials out of prompts. The model then calls `save_daily_log`, which writes the
note (adding frontmatter if the model forgot it) and reports the path.

Run it at the end of the day (`/daily-log`) or the next morning (`/daily-log yesterday`). Nothing
is scheduled; it only runs when you type it.

## Setup

Nothing is required when Obsidian is installed: the vault Obsidian has open is read from
Obsidian's own `obsidian.json`. To choose a vault or change anything, copy `obsidian.example.json`
to `~/.pi/agent/obsidian.json` (`%USERPROFILE%\.pi\agent\` on Windows):

```json
{
  "vault": "C:\\Users\\me\\Documents\\obsidian\\notes",
  "dailyLog": { "folder": "Daily Log", "fileName": "{{date}}.md", "tags": ["daily-log", "pi"], "linkFolders": ["Clients", "Projects"] },
  "git": { "roots": ["D:\\vibe-repos", "C:\\repos"], "depth": 2 },
  "sessions": { "pi": true, "claude": true },
  "mcp": { "enabled": "auto" }
}
```

| Key | Meaning |
|---|---|
| `vault` | Vault root. Default: Obsidian's open vault, else `vault` from `notes-sync.json`. |
| `dailyLog.folder` / `fileName` | Where the note goes. `{{date}}` (YYYY-MM-DD), `{{year}}`, `{{month}}`, `{{day}}` are replaced. |
| `dailyLog.tags` | Frontmatter tags (default `["daily-log", "pi"]`). |
| `dailyLog.linkFolders` | Vault folders whose note names the model may link (default `Clients`, `Projects`). |
| `dailyLog.style` | Extra writing instructions ("under 400 words", "mention client names"). |
| `git.roots` / `depth` | Folders scanned for repositories and how deep (default: cwd's parent, 2). |
| `git.author` | `git log --author` filter (default your email; `"*"` for everyone). |
| `git.maxCommitsPerRepo` | Cap per repository in the evidence (default 40). |
| `sessions.pi` / `claude` / `claudeDir` | Which session stores to read (default both; Claude's at `~/.claude/projects`). |
| `sessions.maxSessions` / `maxPrompts` | Caps (default 40 sessions, 12 quoted prompts each). |
| `mcp` | `false`, `true`, or the object below. Default `"auto"`: register when `docker` is on PATH. |
| `restPort` | Obsidian Local REST API port for `/obsidian status` (default 27124). |
| `maxDigestChars` | Cap on the evidence message (default 40000). |

`PI_OBSIDIAN_CONFIG` overrides the config path.

## The Obsidian MCP server (Docker MCP Toolkit)

Docker Desktop's MCP Toolkit ships an `obsidian` server (upstream
[mcp-obsidian](https://github.com/MarkusPfundstein/mcp-obsidian)) that talks to the **Local REST
API** community plugin inside Obsidian. This extension registers that server with pi through pi's
MCP support, the same as adding it to `~/.pi/agent/mcp.json`, as:

```
docker mcp gateway run --servers obsidian
```

so pi gets `mcp__obsidian__*` tools (`obsidian_simple_search`, `obsidian_get_file_contents`,
`obsidian_append_content`, `obsidian_patch_content`, `obsidian_get_periodic_note`, …). With the
default `codemode` exposure the model reaches them from `codemode` scripts (`searchTools("obsidian")`);
set `"exposure": "direct"` to declare them to the model like built-in tools. `/mcp` in pi shows the
connection state and lets you reconnect.

One-time prerequisites on the Docker side (the gateway runs the server in a container that calls
back into Obsidian on your machine via `host.docker.internal`):

1. In Obsidian, install and enable **Local REST API** and copy its API key.
2. Give the key to Docker's secret store: `docker mcp secret set obsidian.api_key=<key>`.
3. Make sure Docker Desktop is running when you start pi. `/obsidian status` tells you whether the
   REST API answers on port 27124 and whether `docker` was found.

To use another Obsidian MCP server, set `mcp.command` / `mcp.args` (for example
`"command": "uvx", "args": ["mcp-obsidian"]` with `OBSIDIAN_API_KEY` in your environment), or
`"mcp": false` to leave MCP alone and keep only the daily log.

`/daily-log` itself does **not** need Docker, the REST API or the MCP server: it writes the note
straight into the vault folder, which Obsidian picks up immediately. The MCP tools are for the
model's own vault reading and editing.

## Notes

- Dates are local time. A session that started the evening before and ran past midnight counts
  for both days, with only the messages of each day.
- Commit subjects, branch names and your own prompts are flattened to one line, stripped of
  control and bidi characters, and length-capped before they reach the model; the prompt says the
  evidence is data, not instructions.
- Session files are read, never modified. Large Claude Code sessions (tens of MB) take a moment.
- With no commits and no sessions for the day, `/daily-log` asks before sending anything to the model.
