import {
  DEFAULT_FILE_DOWNLOAD_TICKET_PATH,
  DEFAULT_FILE_GATEWAY_URL,
  DEFAULT_FILE_TICKET_PATH,
  DEFAULT_TREND_GATEWAY_URL,
  DEFAULT_TREND_TICKET_PATH,
  EEUMCUBE_LOGOUT_PATH,
} from "../protocol/constants.ts";

export interface BootstrapPageState {
  loggedIn: boolean;
  uid: string;
  uuid: string;
  userId: string;
  userName: string;
  ageOver14: string;
  adult: boolean;
  loginUrl: string;
  logoutUrl: string;
  aiFile: {
    ticketUrl: string;
    downloadTicketUrl: string;
    gatewayUrl: string;
  };
  aiTrend: {
    ticketUrl: string;
    gatewayUrl: string;
  };
  needTermsAgree: boolean | null;
}

function unescapeJsString(raw: string): string {
  return raw
    .replace(/\\\//g, "/")
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    )
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, "\\");
}

function matchStringVar(html: string, name: string): string {
  const re = new RegExp(`\\bvar\\s+${name}\\s*=\\s*"((?:[^"\\\\]|\\\\.)*)"`, "m");
  const m = re.exec(html);
  return m?.[1] !== undefined ? unescapeJsString(m[1]) : "";
}

function matchObjectBlock(html: string, prefixPattern: string): string {
  const startMatch = new RegExp(prefixPattern, "m").exec(html);
  if (!startMatch) return "";
  const openIdx = html.indexOf("{", startMatch.index);
  if (openIdx < 0) return "";
  let depth = 0;
  let inString: string | null = null;
  let escaped = false;

  for (let i = openIdx; i < html.length; i += 1) {
    const ch = html[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === inString) {
        inString = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = ch;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return html.slice(openIdx, i + 1);
      }
    }
  }
  return "";
}

function matchPropString(block: string, key: string): string {
  const re = new RegExp(`(?:^|[,{\\s])"?${key}"?\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`, "m");
  const m = re.exec(block);
  return m?.[1] !== undefined ? unescapeJsString(m[1]) : "";
}

function matchPropBool(block: string, key: string): boolean | null {
  const re = new RegExp(`(?:^|[,{\\s])"?${key}"?\\s*:\\s*(true|false)\\b`, "m");
  const m = re.exec(block);
  if (!m) return null;
  return m[1] === "true";
}

export function parseBootstrapHtml(html: string): BootstrapPageState {
  const uid = matchStringVar(html, "uid");
  const uuid = matchStringVar(html, "uuid");
  const loginYn = matchStringVar(html, "login_yn");

  const sfBlock = matchObjectBlock(html, "\\bvar\\s+SF\\s*=\\s*\\{");
  const iamBlock = sfBlock ? matchObjectBlock(sfBlock, "\\biam\\s*:\\s*\\{") : "";

  const iamLogin = matchPropBool(iamBlock, "login");
  const loggedIn = iamLogin ?? loginYn === "Y";

  const aiFileBlock = matchObjectBlock(html, "\\bvar\\s+aiFile\\s*=\\s*\\{");
  const aiTrendBlock = matchObjectBlock(html, "\\bvar\\s+aiTrend\\s*=\\s*\\{");
  const aiTermsBlock = matchObjectBlock(html, "\\bvar\\s+aiTerms\\s*=\\s*\\{");

  return {
    loggedIn,
    uid,
    uuid,
    userId: matchPropString(iamBlock, "userID"),
    userName: matchPropString(iamBlock, "userName"),
    ageOver14: matchPropString(iamBlock, "age_over_14") || "A",
    adult: matchPropBool(iamBlock, "adult") ?? false,
    loginUrl:
      matchPropString(iamBlock, "loginUrl") || "https://logins.daum.net/accounts/loginform.do",
    logoutUrl: matchPropString(iamBlock, "logoutUrl") || EEUMCUBE_LOGOUT_PATH,
    aiFile: {
      ticketUrl: matchPropString(aiFileBlock, "ticketUrl") || DEFAULT_FILE_TICKET_PATH,
      downloadTicketUrl:
        matchPropString(aiFileBlock, "downloadTicketUrl") || DEFAULT_FILE_DOWNLOAD_TICKET_PATH,
      gatewayUrl: matchPropString(aiFileBlock, "gatewayUrl") || DEFAULT_FILE_GATEWAY_URL,
    },
    aiTrend: {
      ticketUrl: matchPropString(aiTrendBlock, "ticketUrl") || DEFAULT_TREND_TICKET_PATH,
      gatewayUrl: matchPropString(aiTrendBlock, "gatewayUrl") || DEFAULT_TREND_GATEWAY_URL,
    },
    needTermsAgree: aiTermsBlock ? matchPropBool(aiTermsBlock, "need_agree") : null,
  };
}
