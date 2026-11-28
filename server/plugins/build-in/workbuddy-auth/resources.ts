import type { JsonValue, PluginContext } from "cursor-byok:plugin";
import type {
  ResourceDraft,
  ResourceImportFile,
  ResourceImportResult,
  ResourceImportSupport,
  ResourceMetric,
  ResourcePatch,
  ResourceSnapshot,
  ResourceState,
  ResourceView,
} from "cursor-byok:resource";
import {
  accountHeaders,
  call,
  capacity,
  domainOf,
  number,
  object,
  text,
  WorkBuddyHttpError,
} from "./api.ts";
import { siteName, type WorkBuddySite } from "./sites.ts";

/** 额度查询挂在 API 根下,不带 /v2 前缀。 */
const QUOTA_PATH = "/billing/meter/get-user-resource-summary";
/** 刷新 access token:refresh token 走请求头,不在体里。 */
const REFRESH_PATH = "/v2/plugin/auth/token/refresh";
/** 额度耗尽后的冷却兜底时长;summary 不给重置时刻,只能等下一次查询。 */
const COOLDOWN_MS = 60 * 60 * 1000;
/** access token 到期前多久就换新的。 */
const REFRESH_MARGIN_MS = 60 * 1000;

/** 单条账号资源的 privateData。 */
export type WorkBuddyCredential = {
  uid: string;
  accessToken: string;
  refreshToken: string | null;
  /** unix ms,access token 失效时刻;0 表示上游没给。 */
  expiresAtMs: number;
  /** unix ms,refresh token 失效时刻;0 表示上游没给。 */
  refreshExpiresAtMs: number;
  /** X-Domain 要用它;空则回落到端点域名。 */
  domain: string | null;
  displayName: string;
  quota: WorkBuddyQuota | null;
};

/** 账号的积分额度,来自 resource summary 的套餐容量。 */
export type WorkBuddyQuota = {
  planLabel: string | null;
  remainingPercent: number | null;
  limitReached: boolean;
  updatedAtMs: number;
};

export type CredentialCandidate = {
  uid: string;
  accessToken: string;
  refreshToken: string | null;
  expiresAtMs: number;
  refreshExpiresAtMs: number;
  domain: string | null;
  displayName: string | null;
};

/** expiresAt/expiresIn 二选一;都给不出算 0(未知)。 */
function expiryMs(expiresAt: unknown, expiresIn: unknown, nowMs: number): number {
  const at = number(expiresAt);
  if (at !== null && at > 0) return at > 10_000_000_000 ? at : at * 1000;
  const seconds = number(expiresIn);
  return seconds !== null && seconds > 0 ? nowMs + seconds * 1000 : 0;
}

/** 登录与刷新回话里的令牌字段;两个接口的形状相同。 */
function tokenFields(tokens: unknown, nowMs = Date.now()): {
  accessToken: string | null;
  refreshToken: string | null;
  expiresAtMs: number;
  refreshExpiresAtMs: number;
  domain: string | null;
} {
  const body = object(tokens);
  return {
    accessToken: text(body?.accessToken),
    refreshToken: text(body?.refreshToken),
    expiresAtMs: expiryMs(body?.expiresAt, body?.expiresIn, nowMs),
    refreshExpiresAtMs: expiryMs(body?.refreshExpiresAt, body?.refreshExpiresIn, nowMs),
    domain: text(body?.domain),
  };
}

export function credentialDraft(site: WorkBuddySite, candidate: CredentialCandidate): ResourceDraft {
  const credential: WorkBuddyCredential = {
    uid: candidate.uid,
    accessToken: candidate.accessToken,
    refreshToken: candidate.refreshToken,
    expiresAtMs: candidate.expiresAtMs,
    refreshExpiresAtMs: candidate.refreshExpiresAtMs,
    domain: candidate.domain,
    displayName: candidate.displayName ?? candidate.uid,
    quota: null,
  };
  return { key: `${site.id}:${candidate.uid}`, privateData: credential as unknown as JsonValue };
}

/** 登录流程拿到令牌与账号后的新资源;令牌缺失时抛错,由调用方判失败。 */
export function signedInDraft(
  site: WorkBuddySite,
  input: { uid: string; displayName: string | null; tokens: unknown },
): ResourceDraft {
  const fields = tokenFields(input.tokens);
  if (!fields.accessToken) throw new Error("WorkBuddy gave no token");
  return credentialDraft(site, {
    uid: input.uid,
    displayName: input.displayName,
    accessToken: fields.accessToken,
    refreshToken: fields.refreshToken,
    expiresAtMs: fields.expiresAtMs,
    refreshExpiresAtMs: fields.refreshExpiresAtMs,
    domain: fields.domain,
  });
}

/** 用一次刷新回话更新令牌,保留账号身份与额度。 */
function mergeTokens(
  credential: WorkBuddyCredential,
  tokens: unknown,
  nowMs = Date.now(),
): WorkBuddyCredential {
  const fields = tokenFields(tokens, nowMs);
  return {
    ...credential,
    accessToken: fields.accessToken ?? credential.accessToken,
    refreshToken: fields.refreshToken ?? credential.refreshToken,
    expiresAtMs: fields.expiresAtMs || credential.expiresAtMs,
    refreshExpiresAtMs: fields.refreshExpiresAtMs || credential.refreshExpiresAtMs,
    domain: fields.domain ?? credential.domain,
  };
}

export function accountData(resource: ResourceSnapshot): WorkBuddyCredential {
  const data = object(resource.privateData);
  const uid = text(data?.uid);
  const accessToken = text(data?.accessToken);
  if (!uid || !accessToken) {
    throw new Error("WorkBuddy account resource is missing its tokens");
  }
  return {
    uid,
    accessToken,
    refreshToken: text(data?.refreshToken),
    expiresAtMs: number(data?.expiresAtMs) ?? 0,
    refreshExpiresAtMs: number(data?.refreshExpiresAtMs) ?? 0,
    domain: text(data?.domain),
    displayName: text(data?.displayName) ?? uid,
    quota: (data?.quota ?? null) as WorkBuddyQuota | null,
  };
}

/** 上游没给失效时刻时一律按可用处理,等它拒绝再说。 */
function nearExpiry(expiresAtMs: number, nowMs: number): boolean {
  if (expiresAtMs === 0) return false;
  return nowMs >= expiresAtMs - REFRESH_MARGIN_MS;
}

async function refreshCredential(
  site: WorkBuddySite,
  credential: WorkBuddyCredential,
  context: PluginContext,
): Promise<WorkBuddyCredential> {
  const data = await call(site, context, "POST", REFRESH_PATH, {
    "x-refresh-token": credential.refreshToken ?? "",
    "x-auth-refresh-source": "plugin",
    "x-domain": domainOf(site, credential.domain),
  }, {});
  if (!text(object(data)?.accessToken)) throw new Error("WorkBuddy gave no refreshed token");
  return mergeTokens(credential, data);
}

/**
 * 取一个能用的 access token:临期就用 refresh token 换,换不动时若手上
 * 还有未过期的 token 就继续用。刷新成功的结果经 patch 写回资源。
 */
export async function credentialWithFreshToken(
  site: WorkBuddySite,
  resource: ResourceSnapshot,
  context: PluginContext,
): Promise<{ credential: WorkBuddyCredential; patch: ResourcePatch | null }> {
  const credential = accountData(resource);
  const now = Date.now();
  if (!nearExpiry(credential.expiresAtMs, now)) return { credential, patch: null };
  const refreshUsable = credential.refreshToken !== null &&
    (credential.refreshExpiresAtMs === 0 || now < credential.refreshExpiresAtMs);
  if (!refreshUsable) {
    if (credential.accessToken) return { credential, patch: null };
    throw new Error("this WorkBuddy account is signed out; sign in again");
  }
  let refreshed: WorkBuddyCredential;
  try {
    refreshed = await refreshCredential(site, credential, context);
  } catch (error) {
    // 一次换令牌的抖动不该让还在有效期内的 token 失效。
    if (credential.accessToken) return { credential, patch: null };
    throw error;
  }
  return {
    credential: refreshed,
    patch: { privateData: refreshed as unknown as JsonValue, state: { status: "ready" } },
  };
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, value));
}

/** 解析 resource summary:套餐总容量与已用容量折算成剩余占比。 */
export function parseQuota(data: unknown, nowMs = Date.now()): WorkBuddyQuota {
  const summary = object(data) ?? {};
  const packages = Array.isArray(summary.Packages) ? summary.Packages : [];
  let total = 0;
  let used = 0;
  for (const raw of packages) {
    const entry = object(raw);
    if (!entry) continue;
    total += capacity(entry.CycleTotalCapacity);
    used += capacity(entry.CycleUsedCapacity);
  }
  const remainingPercent = total > 0 ? clampPercent(100 - (100 * used) / total) : null;
  return {
    planLabel: summary.IsPaidUser === true ? "Pro" : "Free",
    remainingPercent,
    limitReached: remainingPercent !== null && remainingPercent <= 0,
    updatedAtMs: nowMs,
  };
}

/** 额度耗尽即冷却一个兜底时长;summary 没有重置时刻,只能等再次查询。 */
export function quotaState(quota: WorkBuddyQuota, nowMs = Date.now()): ResourceState {
  if (!quota.limitReached) return { status: "ready" };
  return {
    status: "cooling",
    retryAtMs: nowMs + COOLDOWN_MS,
    message: "WorkBuddy credits are exhausted",
  };
}

export function quotaExhaustedPatch(
  credential: WorkBuddyCredential,
  nowMs = Date.now(),
): ResourcePatch {
  const quota: WorkBuddyQuota = {
    planLabel: credential.quota?.planLabel ?? null,
    remainingPercent: 0,
    limitReached: true,
    updatedAtMs: nowMs,
  };
  return {
    privateData: { ...credential, quota } as unknown as JsonValue,
    state: quotaState(quota, nowMs),
  };
}

export function presentAccount(site: WorkBuddySite, resource: ResourceSnapshot): ResourceView {
  const data = accountData(resource);
  const metrics: ResourceMetric[] = [];
  const quota = data.quota;
  if (quota && quota.remainingPercent !== null) {
    metrics.push({
      id: "credits",
      label: { "en-US": "Credits", "zh-CN": "积分额度" },
      unit: "percent",
      value: quota.remainingPercent,
    });
  }
  return {
    displayName: data.displayName,
    description: quota?.planLabel ?? siteName(site, "en-US"),
    ...(metrics.length > 0 ? { metrics } : {}),
  };
}

export async function refreshAccount(
  site: WorkBuddySite,
  resource: ResourceSnapshot,
  context: PluginContext,
): Promise<ResourcePatch> {
  const { credential } = await credentialWithFreshToken(site, resource, context);
  let data: unknown;
  try {
    data = await call(site, context, "POST", QUOTA_PATH, accountHeaders(site, credential), {});
  } catch (error) {
    if (
      error instanceof WorkBuddyHttpError && (error.status === 401 || error.status === 403)
    ) {
      return {
        state: { status: "invalid", message: "WorkBuddy authorization expired; sign in again" },
      };
    }
    throw error;
  }
  const quota = parseQuota(data);
  return {
    privateData: { ...credential, quota } as unknown as JsonValue,
    state: quotaState(quota),
  };
}

/**
 * 桌面端自己的登录会话(shared data/auth/<id>.info):凭证保护打开时令牌是
 * 对象而不是字符串,读不出来。
 */function storedCandidate(content: unknown): CredentialCandidate | null {
  const root = object(content);
  const account = object(root?.account);
  const auth = object(root?.auth);
  const uid = text(account?.uid);
  const accessToken = text(auth?.accessToken);
  if (!uid || !accessToken) return null;
  const now = Date.now();
  return {
    uid,
    accessToken,
    refreshToken: text(auth?.refreshToken),
    expiresAtMs: expiryMs(auth?.expiresAt, auth?.expiresIn, now),
    refreshExpiresAtMs: expiryMs(auth?.refreshExpiresAt, auth?.refreshExpiresIn, now),
    domain: text(auth?.domain),
    displayName: text(account?.nickname) ?? text(account?.phoneNumber),
  };
}

export function credentialImport(site: WorkBuddySite): ResourceImportSupport {
  const name = siteName(site, "zh-CN");
  return {
    displayName: {
      "en-US": "Import a WorkBuddy session",
      "zh-CN": `导入${name}登录会话`,
    },
    description: {
      "en-US": "Import the desktop app's auth session file, so an already signed-in account is reused.",
      "zh-CN": "导入桌面端 auth 目录下的登录会话文件,直接复用已登录的账号。",
    },
    accept: [".info", ".json"],
    multiple: true,
    parse: async (files: ResourceImportFile[]): Promise<ResourceImportResult> => {
      const warnings: string[] = [];
      const resources: ResourceDraft[] = [];
      for (const file of files) {
        let content: unknown;
        try {
          content = JSON.parse(file.content);
        } catch {
          warnings.push(`${file.name}: not valid JSON`);
          continue;
        }
        const candidate = storedCandidate(content);
        if (!candidate) {
          warnings.push(`${file.name}: no readable WorkBuddy session (tokens may be protected)`);
          continue;
        }
        resources.push(credentialDraft(site, candidate));
      }
      if (resources.length === 0) {
        throw new Error(warnings.join("; ") || "the file holds no WorkBuddy session");
      }
      return { resources, ...(warnings.length > 0 ? { warnings } : {}) };
    },
  };
}
