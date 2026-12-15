# eeumcube-mcp

[English](README.md) | 한국어 | [npm](https://www.npmjs.com/package/eeumcube-mcp)

<img src="https://raw.githubusercontent.com/hypn4/eeumcube-mcp/main/assets/scuba-cat.gif" width="240" alt="scubaaa cat">

모두의 AI([다음 이음큐브](https://eeumcube.daum.net)) 출시 기념으로 그냥 만든 MCP 서버입니다.

## 실제로 어떻게 동작하나요?

| 프롬프트 | 시연 |
| --- | --- |
| `이음큐브로 지금 다음 실시간 트렌드 TOP 5 뽑고, 1위 키워드를 트렌드 프리셋으로 요약해줘.` | ![실시간 트렌드 시연](https://raw.githubusercontent.com/hypn4/eeumcube-mcp/main/assets/demo-trends.gif) |
| `이음큐브로 국내 AI 에이전트 MCP 도입 동향을 균형 모드로 조사하고 출처 URL까지 정리해줘.` | ![균형 모드 조사 시연](https://raw.githubusercontent.com/hypn4/eeumcube-mcp/main/assets/demo-research.gif) |

## MCP 클라이언트에는 어떻게 연결하나요?

MCP 클라이언트(Claude Desktop, Cursor, Claude Code, Codex, OMP) 설정에 아래 블록을 넣으면 됩니다. `npx`는 Node.js 22 이상이 필요합니다.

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

Bun으로 실행할 때:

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

## 로그인 없이도 사용할 수 있나요?

네, 익명 모드로 바로 질문할 수 있습니다. 대화 기록 유지나 더 큰 파일 용량이 필요할 때만 로그인하세요.

- **MCP 내부 로그인:** `eeumcube_auth_login`을 호출하면 로컬 Chrome, Edge, Brave, Chromium이 한 번 열려 카카오/다음 로그인을 진행합니다. 쿠키는 `~/.config/eeumcube-mcp/session.json`에 `0600` 권한으로 저장되며 서버 재시작 없이 바로 적용됩니다. 도구 타임아웃이 짧은 클라이언트에서는 `wait: false`를 전달하세요.
- **CLI:**
  ```bash
  npx -y eeumcube-mcp login
  npx -y eeumcube-mcp status
  npx -y eeumcube-mcp logout
  ```
- **헤드리스 및 서버:** `EEUMCUBE_COOKIE` 환경 변수를 설정하거나 `eeumcube_auth_import_cookies`, `eeumcube-mcp login --cookie -`(표준 입력)를 사용하세요.

## Streamable HTTP 모드는 어떻게 실행하나요?

`--http`를 주면 `/mcp`로 열립니다. 기본 주소는 `127.0.0.1:3100`입니다.

```bash
# 로컬호스트 전용
eeumcube-mcp --http --port 3100

# 원격 바인딩은 --allow-remote와 Bearer 토큰이 함께 필요합니다
eeumcube-mcp --http --host 0.0.0.0 --port 3100 --allow-remote --auth-token "$EEUMCUBE_MCP_AUTH_TOKEN"
```

`--allow-remote` 사용 시 로컬 브라우저 실행과 임의 호스트 경로 접근이 기본 차단됩니다. 파일 전송에는 인라인 base64를 쓰거나 `--allowed-dir <path>`를 지정하세요.

## 어떤 도구, 리소스, 프롬프트를 제공하나요?

도구 19개, 리소스 4개, 프롬프트 2개를 제공합니다.

- **채팅 및 턴:** `eeumcube_ask`, `eeumcube_regenerate`, `eeumcube_cancel_turn`, `eeumcube_thread_status`
- **스레드:** `eeumcube_list_threads`, `eeumcube_get_thread`, `eeumcube_rename_thread`, `eeumcube_pin_thread`, `eeumcube_delete_thread`, `eeumcube_share_thread`
- **파일:** `eeumcube_upload_file` (최대 5개, 파일당 100 MiB, 이미지 및 pdf/doc/docx/ppt/pptx/xls/xlsx/csv/tsv/hwp/hwpx 지원), `eeumcube_download_file`, `eeumcube_file_usage`
- **트렌드:** `eeumcube_get_trends`
- **인증 및 약관:** `eeumcube_auth_status`, `eeumcube_auth_login`, `eeumcube_auth_import_cookies`, `eeumcube_auth_logout`, `eeumcube_auth_terms`
- **리소스:** `eeumcube://auth/status`, `eeumcube://trends`, `eeumcube://threads`, `eeumcube://threads/{threadId}`
- **프롬프트:** `eeumcube_research`, `eeumcube_trend_briefing`

## 로컬에서 어떻게 빌드하고 검증하나요?

```bash
bun install
bun run check
```
