import type { JsonValue, PluginContext } from "cursor-byok:plugin";
import type { OAuth2AddMethod, OAuth2Begin, OAuth2Poll } from "cursor-byok:resource";
import {
  call,
  domainOf,
  isRetryable,
  messageOf,
  object,
  randomHex,
  RETRY_ACCOUNT,
  RETRY_TOKEN,
  text,
} from "./api.ts";
import { signedInDraft } from "./resources.ts";
import {
  APP_VERSION,
  POLL_INTERVAL_MS,
  SIGN_IN_TIMEOUT_MS,
  siteName,
  type WorkBuddySite,
} from "./sites.ts";

const STATE_PATH = "/v2/plugin/auth/state";
const TOKEN_PATH = "/v2/plugin/auth/token";
const ACCOUNT_PATH = "/v2/plugin/login/account";

/**
 * 取授权的三个端点都不带账号凭证:state 还没登录,token 用 state 换,
 * account 只有刚拿到的那个 token。这几个头让网关跳过账号校验。
 */
const NO_ACCOUNT_HEADERS: Record<string, string> = {
  "x-no-authorization": "true",
  "x-no-user-id": "true",
  "x-no-enterprise-id": "true",
  "x-no-department-info": "true",
};

/** 登录流程的内存状态:一次授权流程的 state。 */
type Session = {
  state: string;
};

function parseSession(value: JsonValue): Session {
  const session = object(value);
  const state = text(session?.state);
  if (!state) throw new Error("WorkBuddy sign-in session is invalid");
  return { state };
}

async function begin(site: WorkBuddySite, context: PluginContext): Promise<OAuth2Begin> {
  const platform = encodeURIComponent(site.platform);
  const data = object(
    await call(site, context, "POST", `${STATE_PATH}?platform=${platform}`, NO_ACCOUNT_HEADERS, {}),
  );
  const state = text(data?.state);
  const authUrl = text(data?.authUrl);
  if (!state || !authUrl) throw new Error("WorkBuddy gave no sign-in page");
  // 登录页按插件版本与本次会话 id 记录这次登录;桌面端就是这么拼的。
  const url = new URL(authUrl);
  if (url.protocol !== "https:") throw new Error("WorkBuddy gave no sign-in page");
  url.searchParams.set("version", APP_VERSION);
  url.searchParams.set("loginSessionId", randomHex(16));
  const session: Session = { state };
  return {
    session: session as unknown as JsonValue,
    // 外部链接式登录没有设备码,界面只打开链接。
    userCode: "",
    verificationUrl: url.toString(),
    expiresAtMs: Date.now() + SIGN_IN_TIMEOUT_MS,
    pollIntervalMs: POLL_INTERVAL_MS,
  };
}

async function poll(
  site: WorkBuddySite,
  sessionValue: JsonValue,
  context: PluginContext,
): Promise<OAuth2Poll> {
  const session = parseSession(sessionValue);
  const query = `?state=${encodeURIComponent(session.state)}`;
  let tokens: unknown;
  try {
    tokens = await call(site, context, "GET", TOKEN_PATH + query, {});
  } catch (error) {
    if (isRetryable(error, RETRY_TOKEN)) return { status: "pending" };
    return { status: "failed", message: `WorkBuddy sign-in: ${messageOf(error)}` };
  }
  const accessToken = text(object(tokens)?.accessToken);
  // 令牌还没就绪,或就绪但为空:再问。
  if (!accessToken) return { status: "pending" };
  let account: unknown;
  try {
    account = await call(site, context, "GET", ACCOUNT_PATH + query, {
      authorization: `Bearer ${accessToken}`,
      "x-domain": domainOf(site, text(object(tokens)?.domain)),
      "x-no-user-id": "true",
      "x-no-enterprise-id": "true",
    });
  } catch (error) {
    if (isRetryable(error, RETRY_ACCOUNT)) return { status: "pending" };
    return { status: "failed", message: `WorkBuddy sign-in: ${messageOf(error)}` };
  }
  const uid = text(object(account)?.uid);
  if (!uid) return { status: "failed", message: "WorkBuddy sign-in gave no account" };
  return {
    status: "completed",
    resources: [
      signedInDraft(site, {
        uid,
        displayName: text(object(account)?.nickname) ?? text(object(account)?.phoneNumber),
        tokens,
      }),
    ],
  };
}

/** 站点自己的外部链接登录:申请 state 与登录页,再轮询令牌与账号。 */
export function signInMethod(site: WorkBuddySite): OAuth2AddMethod {
  const name = siteName(site, "zh-CN");
  return {
    type: "oauth2.0",
    id: `${site.id}-sign-in`,
    displayName: {
      "en-US": `Sign in with ${siteName(site, "en-US")}`,
      "zh-CN": `使用${name}登录`,
    },
    description: {
      "en-US": "Opens the sign-in page in your browser and adds the account when it is confirmed.",
      "zh-CN": "在浏览器中打开登录页,确认后自动添加该账号。",
    },
    begin: (context) => begin(site, context),
    poll: (session, context) => poll(site, session, context),
  };
}
