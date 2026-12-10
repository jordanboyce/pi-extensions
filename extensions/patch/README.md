# pi-patch

Select a `.patch` or `.diff` file from anywhere on your system and safely inspect, dry-run, and
apply it to the git repository [pi](https://pi.dev) is currently working in.

Built for workflows where changes are prepared in a separate copy of a repository (for example,
using Claude Desktop's scratch area to work on a copy of a repo and exporting a patch file) and
then brought back into your primary checkout.

## Commands

| Command | Does |
|---|---|
| `/patch` | Lists recent `.patch` / `.diff` files from your search folders (newest first), plus options to browse directories interactively or enter/paste/drag a path |
| `/patch <file>` | Inspects, dry-runs, and offers to apply a specific patch file (supports `~`, relative paths, quotes, and terminal drag-and-drop) |
| `/patch <dir>` | Opens the interactive directory browser starting in `<dir>` |
| `/patch browse [dir]` | Opens the interactive directory browser (defaults to the parent of the repo root) |
| `/patch check <file>` | Parses and dry-runs a patch without modifying the repository |
| `/patch status` | Shows the target repo root, working-tree cleanliness, configured search folders, and recently found patches |

## How it works

1. **Always targets the repo root.** Even if pi was started in a subdirectory, `git apply` / `git am`
   runs from `git rev-parse --show-toplevel`, matching how patches from a repo copy are rooted.
2. **Pre-apply inspection & safety checks.** Before running git, the patch is parsed to show:
   - format (`git diff`, plain unified diff with automatic `-p0` / `-p1` detection, or `git format-patch` mailbox with commit subjects),
   - files added / modified / deleted / renamed and `+insertions/-deletions`,
   - whether the target working tree has uncommitted changes,
   - safety warnings for path traversal (`..`), absolute paths, `.git/` targets, symlinks (`120000`), or binary diffs.
3. **Dry-run before touching anything.** Runs `git apply --check` (and checks `--ignore-whitespace`
   when strict apply fails, which catches Windows CRLF vs. Linux LF differences).
4. **Context-aware apply options:**
   - **Clean dry-run:** apply to working tree (`git apply`), apply and stage (`git apply --index`),
     or apply as commits (`git am --3way`, for `git format-patch` files).
   - **Whitespace mismatch:** apply ignoring whitespace (`git apply --ignore-whitespace`), or fall
     back to 3-way merge.
   - **Conflicts / diverged repo:** apply with 3-way merge (`git apply --3way`, using git's object
     blobs when the scratch copy shares history with the target repo), apply matching hunks with
     `.rej` files (`git apply --reject`), or **ask pi to apply the patch intelligently** so the
     model reads the patch and merges the changes cleanly around your newer local edits.
   - If `--3way` leaves conflict markers or `--reject` produces `.rej` files, pi immediately offers
     to resolve the conflicts or finish applying the rejected hunks.

## Config (optional)

`~/.pi/agent/patch.json` (`%USERPROFILE%\.pi\agent\patch.json` on Windows; override with
`PI_PATCH_CONFIG`). Starter file: [`patch.example.json`](patch.example.json).

| Key | Default | Meaning |
|---|---|---|
| `searchDirs` | repo root, repo parent, `~/Downloads`, `~/Desktop` | Folders scanned by `/patch` for recent patch files. Supports `~` and `${VAR}` (e.g. point it at your Claude Desktop scratch folder). |
| `maxDepth` | `2` | How many subfolder levels deep to scan inside each search folder (`0`–`4`). Skips `.git`, `node_modules`, `dist`, `build`, etc. |
| `maxFiles` | `25` | Maximum number of recent patch files shown in the picker (`1`–`200`). |
| `maxBytes` | `10485760` (10 MiB) | Maximum patch file size accepted. |
| `extensions` | `[".patch", ".diff"]` | File extensions listed by default (the directory browser also has a toggle to show all files, e.g. `.txt`). |

## Example: pointing at a Claude Desktop scratch folder

```json
{
  "searchDirs": [
    "${USERPROFILE}\\Documents\\claude-scratch",
    "~/Downloads",
    "~/Desktop"
  ],
  "maxDepth": 3
}
```

With that in place, running `/patch` immediately surfaces the newest patch files exported from your
scratch copies at the top of the selector.
