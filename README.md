# eeumcube-mcp

Model Context Protocol (MCP) server for **Daum EeumCube** (`https://eeumcube.daum.net/moai?w=ai`, `AURORA_CHAT`), built with Bun, strict TypeScript, Zod v4, and `@modelcontextprotocol/sdk`.

Runs directly over native HTTP/SSE with zero browser runtime overhead during normal operation, supports instant anonymous session bootstrap (`__Host-ai_sid`), and includes both **in-MCP interactive Kakao/Daum login** (`eeumcube_auth_login`) and CLI login (`eeumcube-mcp login`).

## Quick Start

### MCP Client Configuration (Claude Desktop / Cursor / Claude Code / Codex / OMP)

```json
{
  "mcpServers": {
    "eeumcube": {
      "command": "npx",
      "args": ["-y", "eeumcube-mcp"]
    }
  }
}
```

Or with Bun:

```json
{
  "mcpServers": {
    "eeumcube": {
      "command": "bunx",
      "args": ["eeumcube-mcp"]
    }
  }
}
```

### Login (Optional — Anonymous Mode Works Immediately)

- **Inside MCP:** Call `eeumcube_auth_login` (opens your locally installed Chrome, Edge, Brave, or Chromium for one-time Kakao/Daum sign-in, saves cookies with `0600` permissions to `~/.config/eeumcube-mcp/session.json`, and hot-reloads the session without restarting MCP). Pass `wait: false` if your client has a short tool timeout.
- **From CLI:**
  ```bash
  npx -y eeumcube-mcp login
  npx -y eeumcube-mcp status
  npx -y eeumcube-mcp logout
  ```
- **Headless / Server environments:** Pass `EEUMCUBE_COOKIE` env var or call `eeumcube_auth_import_cookies` (`eeumcube-mcp login --cookie "..."`).

### Streamable HTTP Mode

```bash
# Localhost only (default 127.0.0.1:3100/mcp)
eeumcube-mcp --http --port 3100

# Remote binding requires explicit --allow-remote AND bearer token
eeumcube-mcp --http --host 0.0.0.0 --port 3100 --allow-remote --auth-token "$EEUMCUBE_MCP_AUTH_TOKEN"
```

When `--allow-remote` is enabled, local browser spawning and arbitrary host filesystem paths are disabled by default (use inline base64 payloads for file upload/download, or explicitly pass `--allowed-dir <path>`).

## Tools, Resources & Prompts

- **Chat & Turns:** `eeumcube_ask`, `eeumcube_regenerate`, `eeumcube_cancel_turn`, `eeumcube_thread_status`
- **Threads:** `eeumcube_list_threads`, `eeumcube_get_thread`, `eeumcube_rename_thread`, `eeumcube_pin_thread`, `eeumcube_delete_thread`, `eeumcube_share_thread`
- **Files:** `eeumcube_upload_file` (up to 5 files, 100 MiB each; images + pdf/doc/docx/ppt/pptx/xls/xlsx/csv/tsv/hwp/hwpx), `eeumcube_download_file`, `eeumcube_file_usage`
- **Trends:** `eeumcube_get_trends`
- **Auth & Terms:** `eeumcube_auth_status`, `eeumcube_auth_login`, `eeumcube_auth_import_cookies`, `eeumcube_auth_logout`, `eeumcube_auth_terms`
- **Resources:** `eeumcube://auth/status`, `eeumcube://trends`, `eeumcube://threads`, `eeumcube://threads/{threadId}`
- **Prompts:** `eeumcube_research`, `eeumcube_trend_briefing`

## Development

```bash
bun install
bun run check   # typecheck + biome lint + bun test + bun build
```
