import type { JsonValue, NetworkRequestInit, PluginContext } from "cursor-byok:plugin";
import {
  DESKTOP_VERSION,
  WORKBUDDY_AI_ID,
  WORKBUDDY_USER_AGENT,
  type WorkBuddySite,
} from "./sites.ts";

/** 登录轮询要等的两种业务码:令牌与账号各自还没就绪。 */
export const RETRY_TOKEN = 11217;
export const RETRY_ACCOUNT = 12151;

/** WorkBuddy 以 {code, msg, data} 回话;code 非 0 是业务错误。 */
export class WorkBuddyError extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
  }
}

/** 网关层的失败(非 2xx 且没有业务码);状态码决定要不要重试。 */
export class WorkBuddyHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function number(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** 容量字段有时是字符串("438.88000002")有时是数字;读不出来算 0。 */
export function capacity(value: unknown): number {
  return number(value) ?? 0;
}

/** 32 位十六进制;WorkBuddy 的请求 id 与登录会话 id 都是这个形状。 */
export function randomHex(bytes: number): string {
  const buffer = new Uint8Array(bytes);
  crypto.getRandomValues(buffer);
  return Array.from(buffer, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** 请求要带的 X-Domain:账号自己的域名,没有就用端点的域名。 */
export function domainOf(site: WorkBuddySite, domain: string | null): string {
  if (domain) return domain;
  try {
    return new URL(site.api).host;
  } catch {
    return "";
  }
}

/** 账号凭证能签出的最小集合;资源里的凭证比它多几个字段。 */
export type Credential = {
  accessToken: string;
  uid: string;
  domain: string | null;
};

export function accountHeaders(site: WorkBuddySite, credential: Credential): Record<string, string> {
  return {
    authorization: `Bearer ${credential.accessToken}`,
    "x-user-id": credential.uid,
    "x-domain": domainOf(site, credential.domain),
    "x-product": "SaaS",
    "x-ide-type": "WorkBuddy",
    "user-agent": WORKBUDDY_USER_AGENT,
  };
}

/**
 * WorkBuddy AI 的对话还要带客户端头(它自己的客户端就这么发):
 * 请求标成 XHR、agent 意图、IDE 名称版本,以及一组会话/请求 id。
 */
export function clientHeaders(): Record<string, string> {
  const conversation = randomHex(16);
  const message = randomHex(16);
  return {
    "x-requested-with": "XMLHttpRequest",
    "x-agent-intent": "craft",
    "x-agent-type": "main",
    "x-ide-name": "WorkBuddy",
    "x-ide-version": DESKTOP_VERSION,
    "x-conversation-id": conversation,
    "x-conversation-request-id": conversation,
    "x-conversation-message-id": message,
    "x-request-id": message,
  };
}

/** 对话与产品配置的头:账号凭证;WorkBuddy AI 另加它自己客户端的那组头。 */
export function signedHeaders(site: WorkBuddySite, credential: Credential): Record<string, string> {
  return {
    ...accountHeaders(site, credential),
    ...(site.id === WORKBUDDY_AI_ID ? clientHeaders() : {}),
  };
}

function parseObject(body: string): Record<string, unknown> | null {
  try {
    return object(JSON.parse(body));
  } catch {
    return null;
  }
}

/**
 * 调一个 WorkBuddy 信封接口,返回 data。业务码非 0 抛 WorkBuddyError,
 * 网关层失败抛 WorkBuddyHttpError。headers 最后合并,可覆盖默认值。
 */
export async function call(
  site: WorkBuddySite,
  context: PluginContext,
  method: "GET" | "POST",
  path: string,
  headers: Record<string, string>,
  body?: JsonValue,
): Promise<unknown> {
  const init: NetworkRequestInit = {
    method,
    headers: {
      accept: "application/json",
      "user-agent": WORKBUDDY_USER_AGENT,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  };
  const response = await context.network.fetch(site.api + path, init);
  const envelope = parseObject(response.body);
  const code = number(envelope?.code) ?? 0;
  const message = text(envelope?.msg);
  if (response.status < 200 || response.status >= 300) {
    if (code !== 0) throw new WorkBuddyError(code, message ?? `HTTP ${response.status}`);
    throw new WorkBuddyHttpError(response.status, message ?? `HTTP ${response.status}`);
  }
  if (code !== 0) throw new WorkBuddyError(code, message ?? `error ${code}`);
  return envelope?.data ?? null;
}

/** 轮询里「稍后再问」的两种情形:业务码、网关限流。 */
export function isRetryable(error: unknown, code: number): boolean {
  if (error instanceof WorkBuddyError) return error.code === code;
  if (error instanceof WorkBuddyHttpError) {
    return error.status === 408 || error.status === 429;
  }
  return false;
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
