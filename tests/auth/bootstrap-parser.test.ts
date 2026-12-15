import { describe, expect, test } from "bun:test";
import { parseBootstrapHtml } from "../../src/auth/bootstrap-parser.ts";

const LOGGED_OUT_HTML = `<!doctype html><html><head><script type="text/javascript">
var uid = "";
var uuid = "92b5e564-573b-4dbd-8c08-d4656705d4f9";
var login_yn = "N";
var SF = {
phase: "prod",
internal: false,
iam: {
login: false,
age_over_14: "A",
userID: "",
userName: "",
loginUrl: "https:\\/\\/logins.daum.net\\/accounts\\/loginform.do",
logoutUrl: "\\/ai\\/moai\\/logout?url=https%3A%2F%2Feeumcube.daum.net%2Fmoai%3Fw%3Dai",
adult: false
}
};
</script><script>
var aiTrend = {ticketUrl: "\\/ai\\/moai\\/trend\\/ticket", gatewayUrl: "https:\\/\\/gateway.daum.net\\/realtime-trend\\/web-v1\\/keywords"};
var aiFile = {ticketUrl: "\\/ai\\/moai\\/file\\/ticket", downloadTicketUrl: "\\/ai\\/moai\\/file\\/download-ticket", gatewayUrl: "https:\\/\\/gateway.daum.net\\/media\\/moai-artifacts\\/v1\\/artifacts\\/v1"};
var aiTerms = null;
</script></head></html>`;

const LOGGED_IN_HTML = `<!doctype html><html><head><script>
var uid = "u_test_1";
var uuid = "92b5e564-573b-4dbd-8c08-d4656705d4f9";
var login_yn = "Y";
var SF = {
phase: "prod",
iam: {
login: true,
age_over_14: "Y",
userID: "daum_user_12345",
userName: "testuser",
loginUrl: "https:\\/\\/logins.daum.net\\/accounts\\/loginform.do",
logoutUrl: "\\/ai\\/moai\\/logout?url=https%3A%2F%2Feeumcube.daum.net%2Fmoai%3Fw%3Dai",
adult: true
}
};
var aiTerms = {"need_agree": true};
</script></head></html>`;

describe("parseBootstrapHtml", () => {
  test("parses logged-out HTML inline JS literals with escaped slashes", () => {
    const state = parseBootstrapHtml(LOGGED_OUT_HTML);
    expect(state.loggedIn).toBe(false);
    expect(state.uid).toBe("");
    expect(state.uuid).toBe("92b5e564-573b-4dbd-8c08-d4656705d4f9");
    expect(state.ageOver14).toBe("A");
    expect(state.adult).toBe(false);
    expect(state.loginUrl).toBe("https://logins.daum.net/accounts/loginform.do");
    expect(state.logoutUrl).toBe(
      "/ai/moai/logout?url=https%3A%2F%2Feeumcube.daum.net%2Fmoai%3Fw%3Dai",
    );
    expect(state.aiTrend).toEqual({
      ticketUrl: "/ai/moai/trend/ticket",
      gatewayUrl: "https://gateway.daum.net/realtime-trend/web-v1/keywords",
    });
    expect(state.aiFile).toEqual({
      ticketUrl: "/ai/moai/file/ticket",
      downloadTicketUrl: "/ai/moai/file/download-ticket",
      gatewayUrl: "https://gateway.daum.net/media/moai-artifacts/v1/artifacts/v1",
    });
    expect(state.needTermsAgree).toBeNull();
  });

  test("parses logged-in HTML inline JS literals and aiTerms flag", () => {
    const state = parseBootstrapHtml(LOGGED_IN_HTML);
    expect(state.loggedIn).toBe(true);
    expect(state.uid).toBe("u_test_1");
    expect(state.userId).toBe("daum_user_12345");
    expect(state.userName).toBe("testuser");
    expect(state.ageOver14).toBe("Y");
    expect(state.adult).toBe(true);
    expect(state.needTermsAgree).toBe(true);
  });
});
