# pi-web-tools

[pi](https://pi.dev) ships no web tools. This extension gives the model the two that are missed
most often: **`web_fetch`** (read a page) and **`web_search`** (find pages). Both are
model-callable tools; there are no slash commands.

## Tools

### `web_fetch(url, maxChars?)`

GETs the URL and returns its readable text, the final URL after redirects and the content type.

| Served as | Returned as |
|---|---|
| HTML | Markdown. Scripts, styles, `<nav>`, `<footer>`, `<aside>`, forms controls and hidden elements are dropped; `<main>` (or a lone `<article>`) is preferred over the whole body. Headings, paragraphs, lists, links (made absolute), inline and fenced code, blockquotes, tables and definition lists are rendered. |
| Markdown, plain text, other `text/*` | As served |
| JSON | Pretty-printed |
| Anything else (images, PDF, binaries) | Refused with a clear error |

The converter is a small hand-written tokenizer, not a browser: JavaScript-rendered pages return
whatever the server sent. Mislabelled `text/plain` that is really HTML is sniffed and converted.
Charsets come from the `Content-Type` header or a `<meta charset>`.

Limits:

- Only `http:` and `https:`. URLs with embedded credentials are refused.
- Loopback, private-network (RFC 1918, CGNAT), link-local (including cloud metadata
  `169.254.169.254`), `localhost`/`*.localhost`/`*.local`/`*.internal` names, and host names that
  **resolve** to any of those are refused unless `fetch.allowPrivate` is `true` or the host is
  named in `fetch.privateHosts`. Every redirect hop is checked again, so a public page cannot
  bounce the agent into your LAN.
- At most 5 redirects; the response body stops downloading at `fetch.maxBytes` (2 MiB default);
  the request is aborted after `fetch.timeoutMs` (20 s default).
- Output is cut at `maxChars` (the parameter, capped by `fetch.maxChars`, 40 000 default). When
  cut, the result ends with a note saying how much was shown and the path of a temp file holding
  the full text, which the model can open with its `read` tool.

### `web_search(query, count?)`

Calls one provider's HTTP API and returns a numbered list of `title / URL / snippet` rows, ending
with a reminder that snippets are excerpts. Supported providers:

| Provider | Default key variable | Endpoint |
|---|---|---|
| [Brave Search API](https://brave.com/search/api/) | `BRAVE_SEARCH_API_KEY` | `https://api.search.brave.com/res/v1/web/search` (GET, `X-Subscription-Token`) |
| [Tavily](https://tavily.com/) | `TAVILY_API_KEY` | `https://api.tavily.com/search` (POST, `Authorization: Bearer`) |
| [SearXNG](https://github.com/searxng/searxng), self-hosted | none needed (`SEARXNG_API_KEY` if set) | `<your instance>/search?q=…&format=json` (GET) |

The key is read from the environment at call time, never from the config file, and is sent only in
a header or JSON body (never in the URL, so it does not end up in logs). With the variable unset
the tool fails with a message naming the variable and provider. HTTP 401/403 and 429 responses get
hints as well. `count` is clamped to 1–20.

#### Self-hosted search (SearXNG)

For a network where the hosted search APIs are not reachable or not allowed, point `web_search`
at a SearXNG instance you or your organisation run:

```json
{
  "search": {
    "provider": "searxng",
    "endpoint": "https://search.corp.example.com",
    "params": { "engines": "duckduckgo,wikipedia", "language": "en" }
  }
}
```

- `endpoint` is the instance's base URL (a sub-path works; `/search` is added when missing). It is
  required: there is no default instance.
- **The instance must allow JSON.** SearXNG answers `format=json` with HTTP 403 until `json` is
  listed under `search.formats` in its `settings.yml` (`formats: [html, json]`). The tool says so
  when it gets that 403.
- No key is needed. If the instance sits behind a reverse proxy that wants a token, put it in
  `SEARXNG_API_KEY` (or the variable named by `apiKeyEnv`) and it is sent as
  `Authorization: Bearer`.
- `params` are extra query parameters passed to the instance: `engines`, `categories`,
  `language`, `safesearch`, `time_range`. Use `engines` to keep searches on the engines your
  network allows.
- SearXNG has no result-count parameter, so the first page is cut to `count`.
- When the instance returns nothing because its engines did not answer (a common state behind a
  firewall, where the instance needs its own outgoing proxy), the tool reports which engines and
  why instead of "no results".
- An instance on your internal network is reached directly when its host is in `NO_PROXY`. The
  result URLs are then fetched by `web_fetch` through your proxy as usual.

### For scripts and permission extensions

Both tools declare an output schema, so a [codemode](https://pi.dev) script that calls
`tools.web_search()` or `tools.web_fetch()` gets data instead of the formatted text:
`{ provider, query, count, results: [{ title, url, snippet }] }` and
`{ url, finalUrl, status, contentType, kind, title?, redirects, text, chars, shown, truncated, bodyTruncated, fullTextPath? }`.
The text is bounded by `maxChars`; `bodyTruncated` distinguishes a download-size cap from
a display-text cap, because even a saved file cannot contain bytes omitted by the download cap.
A script can search, fetch the top results in parallel and hand the model only the passages that
matter. Both are annotated read-only and open-world, which is what a permission extension reads
to decide whether a call needs confirming.

### Prompt guidance

Each tool adds guidelines to pi's system prompt: fetch a page before quoting or summarising it,
cite the URLs you rely on, and read the saved full text rather than guessing when a result was
truncated.

## Setup

Nothing is required for `web_fetch`. For `web_search`, export an API key:

```sh
export BRAVE_SEARCH_API_KEY=...     # or TAVILY_API_KEY with "provider": "tavily"
```

or configure a self-hosted SearXNG instance (see above), which needs no key.

Optionally copy `web-tools.example.json` to `~/.pi/agent/web-tools.json`
(`%USERPROFILE%\.pi\agent\` on Windows):

```json
{
  "fetch": {
    "timeoutMs": 20000,
    "maxBytes": 2097152,
    "maxChars": 40000,
    "allowPrivate": false,
    "allow": [],
    "deny": ["*.internal.example.com"]
  },
  "search": { "provider": "brave", "apiKeyEnv": "BRAVE_SEARCH_API_KEY", "count": 5 }
}
```

| Key | Meaning |
|---|---|
| `fetch.timeoutMs` | Abort a request after this long. Default 20000 (minimum 1000). |
| `fetch.maxBytes` | Stop downloading a body after this many bytes. Default 2 MiB. |
| `fetch.maxChars` | Default and ceiling for the `maxChars` parameter. Default 40000. |
| `fetch.allowPrivate` | Allow loopback/private/link-local targets (local dev servers). Default `false`. |
| `fetch.privateHosts` | Host globs that may resolve to private addresses while `allowPrivate` stays off, e.g. `["*.corp.example.com"]` for an internal wiki or Git server. |
| `fetch.allow` | Host globs. When non-empty, only matching hosts may be fetched. |
| `fetch.deny` | Host globs that may never be fetched. Checked before `allow`. |
| `fetch.userAgent` | `User-Agent` header. |
| `search.provider` | `"brave"` (default), `"tavily"` or `"searxng"` (self-hosted). |
| `search.apiKeyEnv` | Environment variable holding the key. Defaults per provider, see above. |
| `search.count` | Default number of results. Default 5, at most 20. |
| `search.endpoint` | Override the provider URL (proxy, tests). Required for `"searxng"`: your instance's URL. |
| `search.params` | `"searxng"` only: extra query parameters such as `engines`, `categories`, `language`. |

Host globs: `*` matches any run of characters and matching is case-insensitive on the host name
without port. `*.example.com` does **not** match `example.com` itself; list both if you want both.

`PI_WEB_TOOLS_CONFIG` overrides the config path. A config that fails validation makes both tools
fail with the file name and the offending key until it is fixed.

## Behind a proxy

Pi routes `fetch` through `HTTPS_PROXY` / `HTTP_PROXY` and honours `NO_PROXY` (its `httpProxy`
setting sets the same variables), and both tools use that client, so they work on a network that
only reaches the web through a proxy.

- On such a network this machine often cannot resolve public host names at all; the proxy does.
  When a URL leaves through the proxy, `web_fetch` therefore skips its own DNS lookup. Literal
  private addresses and local names are still refused, and a host listed in `NO_PROXY` connects
  directly, so it is still resolved and checked.
- Internal sites resolve to private addresses and are refused by default. Name them in
  `fetch.privateHosts` rather than turning `allowPrivate` on, which would also open `localhost`
  and the metadata addresses to the model.
- Brave and Tavily are public APIs. If your network does not allow them, use the `"searxng"`
  provider with an instance inside the network (see "Self-hosted search" above); `search.endpoint`
  can also point at a relay that speaks a provider's API.
- A proxy that inspects TLS needs its CA trusted by Node: start pi with `NODE_EXTRA_CA_CERTS`
  pointing at the CA bundle.

## Notes

- Private-address checks resolve the host once before connecting; a DNS record that changes
  between the check and the connection (DNS rebinding) is not caught. Keep `allowPrivate` off on
  machines that can reach things you would not want the model to read.
- Fetched content is untrusted. The tool returns it verbatim as text; it is up to the model (and
  pi's prompt) to treat instructions found in pages as data.
- Everything except the actual `fetch` and DNS calls lives in `web.ts`, which has no pi imports;
  `test/web-tools.test.ts` runs it against a local `node:http` server (redirect chains, caps,
  charsets, the search providers) and never touches the network; `test/web-search-searxng.test.ts`
  does the same for a SearXNG instance.
