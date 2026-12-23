# webfetch MCP
[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-ashlrai-webfetch-945df81b/badge.svg)](https://www.tensorblock.co/mcp/servers/github-ashlrai-webfetch-945df81b)


License-first image search and download for any MCP-speaking agent.

Every result ships with a structured license tag (`CC0`, `CC_BY`, `CC_BY_SA`, platform-license tags, `EDITORIAL_LICENSED`, ...), a confidence score, and a ready-to-render attribution line. Covers 25 providers, 18 of them in the default set. Wikimedia Commons, Openverse, iTunes, MusicBrainz CAA, NASA, The Met, Library of Congress, Internet Archive, and Wellcome Collection need no API key.

---

## Why webfetch MCP?

Most image-search tools give you URLs. webfetch gives you URLs **plus** the legal metadata needed to classify them as open/commercial reusable, platform-license, editorial-only, or exploration-only. The MCP layer exposes seven composable tools — search, specialize by artist/album, download with a hash, resolve an arbitrary URL's license, reverse-image-search, and triage a source page — so an agent can go from prompt to attributed asset in a single conversation turn.

- **25 providers**, 18 in the default set, many with no key needed
- **License-first ranking**: CC0 floats to the top; heuristic-only results stay below 0.5 confidence
- **Attribution always included**: one `attributionLine` string, ready for a tooltip or credits footer
- **Free tier needs no API key** for Wikimedia and Openverse; full provider coverage adds optional keys per provider

---

## Install

No clone is needed. Agents launch the server with `npx -y getwebfetch-mcp`
(or `bunx getwebfetch-mcp`). The tested, step-by-step version is in
[docs/QUICKSTART.md](https://github.com/ashlrai/webfetch/blob/main/docs/QUICKSTART.md#mcp-in-60-seconds-no-clone-no-api-keys).

### Claude Desktop

`~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) or
`%APPDATA%\Claude\claude_desktop_config.json` (Windows):

```json
{
  "mcpServers": {
    "webfetch": {
      "command": "npx",
      "args": ["-y", "getwebfetch-mcp"]
    }
  }
}
```

### Claude Code

```bash
claude mcp add --scope user webfetch -- npx -y getwebfetch-mcp
```

(Claude Code reads `~/.claude.json` / `.mcp.json` and ignores `mcpServers` in `~/.claude/settings.json`.)

### Cursor

`~/.cursor/mcp.json` or `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "webfetch": {
      "command": "npx",
      "args": ["-y", "getwebfetch-mcp"]
    }
  }
}
```

### Cline

Paste into Cline's MCP settings JSON (VSCode sidebar → Cline → MCP Servers):

```json
{
  "mcpServers": {
    "webfetch": {
      "command": "npx",
      "args": ["-y", "getwebfetch-mcp"],
      "disabled": false,
      "autoApprove": ["search_images", "search_artist_images", "search_album_cover", "probe_page"]
    }
  }
}
```

Provider keys (`UNSPLASH_ACCESS_KEY`, `PEXELS_API_KEY`, `BRAVE_API_KEY`, ...)
go in an `"env": { ... }` block on the same entry. They're all optional.

### From source

```bash
curl -fsSL https://raw.githubusercontent.com/ashlrai/webfetch/main/install/install.sh | bash
```

This clones to `~/.webfetch/repo`, builds, and registers
`bun run ~/.webfetch/repo/packages/mcp/src/index.ts` with Claude Code in `~/.claude.json`.

---

## Tools

| Tool | Description | Key params |
|------|-------------|------------|
| `search_images` | Federated search across 25 providers. Returns the top candidates with license + attribution. Does not download. For large batches, use CLI handoff: `webfetch batch --jsonl`. | `query`, `providers[]`, `licensePolicy`, `minWidth`, `minHeight` |
| `search_artist_images` | Specialized artist image search with kind-aware provider routing: `portrait`, `album`, `logo`, `performing`. | `artist`, `kind`, `providers[]` |
| `search_album_cover` | Canonical album artwork via MusicBrainz CAA + iTunes + Spotify. Results are `EDITORIAL_LICENSED`. | `artist`, `album` |
| `download_image` | Download a URL to local disk cache. 20 MB cap, content-type guard, SHA-256 hash, host blocklist enforced. | `url`, `maxBytes`, `cacheDir` |
| `fetch_with_license` | Resolve license for any URL via host heuristics + page metadata (`<link rel=license>`, `dc.rights`, OG tags). | `url`, `probe` (also download bytes) |
| `find_similar` | Reverse-image-search a reference URL. Requires `SERPAPI_KEY`. Returns leads — verify before shipping. | `url`, `providers[]` |
| `probe_page` | Enumerate every `<img>` on a webpage with inferred dimensions and per-image heuristic license. Respects `robots.txt`. | `url`, `respectRobots` |

### License tags

Results carry one of: `CC0` · `PUBLIC_DOMAIN` · `CC_BY` · `CC_BY_SA` · `UNSPLASH_LICENSE` · `PEXELS_LICENSE` · `PIXABAY_LICENSE` · `EDITORIAL_LICENSED` · `PRESS_KIT_ALLOWLIST` · `UNKNOWN` (rejected by default). Use `open-only` when platform/editorial licenses are not acceptable.

Migration note: Unsplash, Pexels, and Pixabay are no longer reported as `CC0`.
Agents should treat `UNSPLASH_LICENSE`, `PEXELS_LICENSE`, and
`PIXABAY_LICENSE` as platform-license results, not Creative Commons/public
domain results.

### Batch handoff

MCP tools are meant for interactive agent calls. For hundreds or thousands of
queries, have the agent hand off to the CLI:

```bash
webfetch batch --file queries.txt --jsonl --continue-on-error --candidates 3
```

Input lines are `query` or `query<TAB>provider-a,provider-b`. Each output line
contains `index`, `query`, `status`, `candidateCount`, `candidates`, `top`,
`downloads`, and provider diagnostics.

---

## Auth / env vars

| Provider | Env var | Free tier? |
|----------|---------|------------|
| Wikimedia Commons | — | Yes (no key) |
| Openverse | — | Yes (no key) |
| Unsplash | `UNSPLASH_ACCESS_KEY` | Demo key rate-limited |
| Pexels | `PEXELS_API_KEY` | Free tier available |
| Pixabay | `PIXABAY_API_KEY` | Free tier available |
| Spotify | `SPOTIFY_CLIENT_ID` + `SPOTIFY_CLIENT_SECRET` | Dev app required |
| Brave Search | `BRAVE_API_KEY` | Free tier available |
| SerpApi | `SERPAPI_KEY` | Required for `find_similar` |
| Bright Data managed browser | `BRIGHTDATA_API_TOKEN` | Optional server/cloud fallback |

MusicBrainz CAA and iTunes require no key. Missing keys cause the provider to skip gracefully — other providers still respond.

---

## Demo prompts

Try these in Claude Code or Cursor after installing:

```
Find me a CC-licensed portrait of Miles Davis I can use on an album liner page.
```

```
Search for album artwork for "Kind of Blue" by Miles Davis and show me the attribution line.
```

```
Probe the page at https://commons.wikimedia.org/wiki/File:Miles_Davis.jpg and tell me if I can use it commercially.
```

---

## Requirements

- **Node ≥ 18** or **Bun ≥ 1.0**
- No API key required for basic use (Wikimedia + Openverse cover most editorial needs)

---

## Links

- Landing site + docs: [getwebfetch.com](https://getwebfetch.com)
- One-line install guide: [docs/QUICKSTART.md](https://github.com/ashlrai/webfetch/blob/main/docs/QUICKSTART.md)
- Provider coverage matrix: [docs/PROVIDERS.md](../../docs/PROVIDERS.md)
- License policy details: [docs/LICENSE_POLICY.md](../../docs/LICENSE_POLICY.md)
- Per-agent install guides: [Claude Code](../../docs/INSTALL_CLAUDE_CODE.md) · [Cursor](../../docs/INSTALL_CURSOR.md) · [Cline](../../docs/INSTALL_CLINE.md)
- Issues: [github.com/ashlrai/webfetch/issues](https://github.com/ashlrai/webfetch/issues)
