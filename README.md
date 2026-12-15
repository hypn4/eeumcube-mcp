# eeumcube-mcp

English | [한국어](README.ko.md) | [npm](https://www.npmjs.com/package/eeumcube-mcp)

<img src="https://raw.githubusercontent.com/hypn4/eeumcube-mcp/main/assets/scuba-cat.gif" width="240" alt="scubaaa cat">

Just an MCP server made to celebrate the launch of [Daum EeumCube](https://eeumcube.daum.net) (Everyone's AI).

## What does it look like in action?

| Prompt | Demo |
| --- | --- |
| Fetch the top 5 Daum realtime trends and summarize the #1 keyword with `planPreset: "trending_topic"`. | ![Realtime trends demo](https://raw.githubusercontent.com/hypn4/eeumcube-mcp/main/assets/demo-trends.gif) |
| Research domestic AI agent MCP adoption trends in `balanced` mode with source URLs. | ![Balanced research demo](https://raw.githubusercontent.com/hypn4/eeumcube-mcp/main/assets/demo-research.gif) |

## How do I connect it to an MCP client?

Add this block to your MCP client config (Claude Desktop, Cursor, Claude Code, Codex, or OMP). Requires Node.js 22+ for `npx`, or Bun for `bunx`.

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

With Bun:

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

## Do I need to log in?

No. Anonymous mode works immediately. Log in only when you want saved thread history or higher upload quota.

- **Inside MCP:** Call `eeumcube_auth_login` to open local Chrome, Edge, Brave, or Chromium once for Kakao/Daum sign-in. Cookies are saved to `~/.config/eeumcube-mcp/session.json` (`0600`) and reloaded without restarting MCP. Use `wait: false` if your client has a short tool timeout.
- **CLI:**
  ```bash
  npx -y eeumcube-mcp login
  npx -y eeumcube-mcp status
  npx -y eeumcube-mcp logout
  ```
- **Headless or server:** Set `EEUMCUBE_COOKIE`, call `eeumcube_auth_import_cookies`, or pipe cookies via `eeumcube-mcp login --cookie -`.

## How do I run it over Streamable HTTP?

Pass `--http` to serve MCP at `/mcp` (default `127.0.0.1:3100`).

```bash
# Localhost only
eeumcube-mcp --http --port 3100

# Remote binding requires --allow-remote and a bearer token
eeumcube-mcp --http --host 0.0.0.0 --port 3100 --allow-remote --auth-token "$EEUMCUBE_MCP_AUTH_TOKEN"
```

With `--allow-remote`, local browser launch and arbitrary host file paths are blocked by default. Use inline base64 payloads or pass `--allowed-dir <path>`.

## What tools, resources, and prompts are included?

19 tools, 4 resources, and 2 prompts are included.

- **Chat and turns:** `eeumcube_ask`, `eeumcube_regenerate`, `eeumcube_cancel_turn`, `eeumcube_thread_status`
- **Threads:** `eeumcube_list_threads`, `eeumcube_get_thread`, `eeumcube_rename_thread`, `eeumcube_pin_thread`, `eeumcube_delete_thread`, `eeumcube_share_thread`
- **Files:** `eeumcube_upload_file` (up to 5 files, 100 MiB each; images and pdf/doc/docx/ppt/pptx/xls/xlsx/csv/tsv/hwp/hwpx), `eeumcube_download_file`, `eeumcube_file_usage`
- **Trends:** `eeumcube_get_trends`
- **Auth and terms:** `eeumcube_auth_status`, `eeumcube_auth_login`, `eeumcube_auth_import_cookies`, `eeumcube_auth_logout`, `eeumcube_auth_terms`
- **Resources:** `eeumcube://auth/status`, `eeumcube://trends`, `eeumcube://threads`, `eeumcube://threads/{threadId}`
- **Prompts:** `eeumcube_research`, `eeumcube_trend_briefing`

## How do I build and verify locally?

```bash
bun install
bun run check
```
