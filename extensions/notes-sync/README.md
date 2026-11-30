# pi-notes-sync

Log decisions, architecture notes and todos from a [pi](https://pi.dev) session straight into a
folder your Obsidian vault watches (and optionally Joplin), tagged with the current **project**
and **git branch**. Nothing to switch windows for: type `/decision …` and keep working.

## Commands

| Command | Writes |
|---|---|
| `/note <text>` | a timestamped note |
| `/decision <text>` | a decision (and its why) |
| `/arch <text>` | an architecture note |
| `/todo <text>` | an Obsidian Tasks checkbox: `- [ ] text #pi #todo #project/x #branch/y ➕ 2026-10-16` (the trailing field is Tasks' created date, so its queries can sort and filter by it) |
| `/notes` (`path`) | the file this repo's notes go to |
| `/notes recent` | headings and todo lines of the last few entries |
| `/notes open` | open that file in Obsidian (via `obsidian://open`) when `vault` is set, else in the default app for `.md`; creates the file if it doesn't exist yet |

With no text in the TUI, the command prompts for it. The model also gets a `save_note` tool
(disable with `"modelTool": false`) so you can say "log that decision"; its prompt guidance tells
it to call the tool only when you explicitly ask.

## Setup

With Obsidian installed, nothing is required: notes go to `Pi Notes/` inside the vault Obsidian
currently has open (the first save tells you which). To pin a vault or change the layout, copy
`notes-sync.example.json` to `~/.pi/agent/notes-sync.json` (`%USERPROFILE%\.pi\agent\` on
Windows) and point `vault` at your vault root (a Windows path needs doubled backslashes in JSON,
e.g. `"C:\\Users\\me\\Obsidian\\Work"`):

```json
{
  "vault": "/Users/me/Documents/Obsidian/Work",
  "folder": "Pi Notes",
  "layout": "project",
  "tags": ["pi"],
  "modelTool": true
}
```

| Key | Meaning |
|---|---|
| `vault` / `folder` | Notes land in `<vault>/<folder>`. Without `vault`, the vault Obsidian currently has open (read from Obsidian's own `obsidian.json`) is used and pi tells you once; with no Obsidian at all they go to `~/.pi/agent/notes`. |
| `layout` | `project` (default): `<folder>/<project>.md`. `daily`: `<folder>/<project>/YYYY-MM-DD.md`. |
| `tags` | Added to every entry (default `["pi"]`). |
| `modelTool` | Register the `save_note` tool for the model (default `true`). It returns `{ path, kind, warnings }` to codemode scripts, is annotated as a non-destructive write, and queues with pi's own `edit`/`write` on the same note file. |
| `logCompaction` | Log each compaction's Key Decisions as a decision entry (default `false`, see below). |
| `joplin` | See below. |

`PI_NOTES_DIR` overrides the destination folder entirely; `PI_NOTES_CONFIG` overrides the config path.

## What lands in the vault

```markdown
---
project: "billing-api"
tags: [pi, project/billing-api]
---

# billing-api — pi notes

## 2026-10-16 14:03 · decision

**Project:** billing-api · **Branch:** `feature/new-ledger`

Use SQLite for local dev; Postgres is overkill here.

#pi #decision #project/billing-api #branch/feature/new-ledger
```

- **Project** = the repo name from the `origin` remote (or the first remote when there is no
  `origin`), so worktrees and renamed folders still agree; else the folder name.
  **Branch** = current branch, or `detached-<sha>`.
- Tags are Obsidian-valid (`/` nests: `#branch/feature/new-ledger`). File names are sanitized for
  Windows (reserved names, `<>:"|?*`, trailing dots).
- Append-only: a first write creates the file with frontmatter; later writes only append.
  Concurrent sessions are safe.

## Compaction decisions (optional)

When a long session is compacted, pi replaces the conversation with a structured summary that
has a **Key Decisions** section. With `"logCompaction": true`, the bullets of that section are
appended to the project's note as one `decision` entry titled `Compaction summary (<reason>)`,
where the reason is `manual`, `threshold` or `overflow`. Nothing is written when the section is
missing or empty. It is off by default because not every session's summary is worth a vault entry.

## Joplin (optional)

Joplin has no watched-folder import, so this uses its local Data API. Enable it in Joplin under
*Options → Web Clipper*, copy the token into an environment variable, and add:

```json
"joplin": { "port": 41184, "notebook": "Pi Notes", "tokenEnv": "JOPLIN_TOKEN" }
```

Each entry also becomes a Joplin note (title `[decision] …`) in that notebook, with the same tags.
The host must be loopback and the token is read from the environment, never from the config file.
If Joplin is closed or rejects the call, the Markdown file is still written and you get a warning.
This path is covered by tests against a mock server, not against a live Joplin.
