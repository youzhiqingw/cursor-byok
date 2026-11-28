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

export const RESOURCE_TYPE = "copilot-account";

/** GitHub API 上的 Copilot 内部接口:账号身份/配额,以及短期 Copilot token。 */
const USER_URL = "https://api.github.com/copilot_internal/user";
const TOKEN_URL = "https://api.github.com/copilot_internal/v2/token";

/** token 交换会返回该 SKU 的地址;企业版在按 SKU 分隔的主机上。 */
const DEFAULT_API_BASE_URL = "https://api.githubcopilot.com";

/** Copilot API 按编辑器身份归类请求;缺头会被拒绝。 */
const EDITOR_HEADERS: Record<string, string> = {
  "Editor-Version": "vscode/1.104.0",
  "Editor-Plugin-Version": "copilot-chat/0.31.0",
  "Copilot-Integration-Id": "vscode-chat",
  "User-Agent": "GitHubCopilotChat/0.31.0",
};

const EXPIRY_MARGIN_MS = 120_000;
const ONE_HOUR_MS = 60 * 60 * 1000;

export type CopilotSession = {
  token: string;
  /** 该 token 对应的 Copilot API 根地址;对话与模型目录都用它。 */
  apiBaseUrl: string;
  expiresAt: number;
};

/** Copilot 模型由哪套协议调用;目录按模型声明它,Auto 按选中的模型声明。 */
export type CopilotEndpoint = "chat" | "responses";

export function copilotEndpoint(value: unknown): CopilotEndpoint {
  return value === "responses" ? "responses" : "chat";
}

/**
 * Auto 会话:模型由 Copilot 挑选,请求带着会话 token、按选中的模型发送。
 * 与 Copilot token 一样缓存在资源上,到期前复用。
 */
export type CopilotAutoSession = {
  token: string;
  model: string;
  endpoint: CopilotEndpoint;
  expiresAt: number;
};

/** premium 请求额度;GitHub 以剩余占比与剩余条数同时给出。 */
export type AccountQuota = {
  planLabel: string | null;
  remaining: number | null;
  entitlement: number | null;
  remainingPercent: number | null;
  unlimited: boolean;
  resetAtMs: number | null;
  limitReached: boolean;
  updatedAtMs: number;
};

/** 单条 copilot-account 资源的 privateData 形状。 */
export type AccountData = {
  githubToken: string;
  displayName: string;
  quota: AccountQuota | null;
  session: CopilotSession | null;
  /** Auto 模型的会话;账号没用过 Auto 时为 null。 */
  autoSession: CopilotAutoSession | null;
};

/** 一次身份查询的结果:GitHub 登录名与当前配额。 */
export type CopilotIdentity = {
  login: string | null;
  quota: AccountQuota;
};

export type CredentialCandidate = {
  githubToken: string;
  refreshToken: string | null;
  displayName: string | null;
};

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function number(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function percent(value: unknown): number | null {
  const parsed = number(value);
  return parsed === null ? null : Math.max(0, Math.min(100, parsed));
}

function httpsBaseUrl(value: unknown): string | null {
  const base = text(value);
  return base !== null && base.startsWith("https://") ? base.replace(/\/+$/, "") : null;
}

/** epoch 秒、毫秒与 ISO 日期都按同一语义读取。 */
function timestamp(value: unknown): number | null {
  const numeric = number(value);
  if (numeric !== null) return numeric > 10_000_000_000 ? numeric : numeric * 1000;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

async function tokenFingerprint(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(
    new Uint8Array(digest).slice(0, 8),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** GitHub token 本身不含账号信息;用令牌指纹做稳定的去重键。 */
async function accountKey(githubToken: string): Promise<string> {
  return `copilot:${await tokenFingerprint(githubToken)}`;
}

function githubHeaders(githubToken: string): Record<string, string> {
  return {
    accept: "application/json",
    authorization: `token ${githubToken}`,
    "user-agent": "GitHubCopilotChat/0.31.0",
    // Copilot 内部接口要求指定 GitHub API 版本。
    "x-github-api-version": "2025-04-01",
  };
}

/** Copilot API 请求头;`accept` 留给调用方(流式需要 text/event-stream)。 */
export function copilotApiHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, ...EDITOR_HEADERS };
}

function failure(prefix: string, status: number, body: string): string {
  if (status === 401) return `${prefix} (HTTP 401): sign in again`;
  if (status === 403) return `${prefix} (HTTP 403): Copilot is not enabled for this account`;
  if (status === 404) return `${prefix} (HTTP 404): this GitHub account has no Copilot access`;
  return `${prefix} (HTTP ${status}): ${body}`;
}

/** 配额快照里优先用 premium 请求;缺失时退回首个带 entitlement 的快照。 */
function quotaSnapshot(snapshots: Record<string, unknown>): Record<string, unknown> | null {
  const premium = object(snapshots.premium_interactions);
  if (premium) return premium;
  for (const value of Object.values(snapshots)) {
    const snapshot = object(value);
    if (snapshot && number(snapshot.entitlement) !== null) return snapshot;
  }
  return null;
}

/** 解析 copilot_internal/user 响应:登录名、套餐与 premium 请求额度。 */
export function parseCopilotUser(body: unknown, nowMs = Date.now()): CopilotIdentity {
  const root = object(body) ?? {};
  const snapshot = quotaSnapshot(object(root.quota_snapshots) ?? {});
  const unlimited = snapshot?.unlimited === true;
  const remaining = unlimited ? null : number(snapshot?.remaining);
  const remainingPercent = unlimited ? null : percent(snapshot?.percent_remaining);
  return {
    login: text(root.login),
    quota: {
      planLabel: text(root.copilot_plan),
      remaining,
      entitlement: number(snapshot?.entitlement),
      remainingPercent,
      unlimited,
      resetAtMs: timestamp(root.quota_reset_date_utc ?? root.quota_reset_date),
      limitReached: !unlimited &&
        ((remainingPercent !== null && remainingPercent <= 0) ||
          (remaining !== null && remaining <= 0)),
      updatedAtMs: nowMs,
    },
  };
}

/** 配额耗尽的账号进入冷却,重置时间一到自动恢复可用。 */
export function quotaState(quota: AccountQuota | null, nowMs = Date.now()): ResourceState {
  if (!quota || !quota.limitReached) return { status: "ready" };
  if (quota.resetAtMs !== null && quota.resetAtMs <= nowMs) return { status: "ready" };
  return {
    status: "cooling",
    retryAtMs: quota.resetAtMs ?? nowMs + ONE_HOUR_MS,
    message: "Copilot premium requests are exhausted",
  };
}

/** 上游拒绝请求且原因是额度耗尽时的资源补丁。 */
export function quotaExhaustedPatch(data: AccountData, nowMs = Date.now()): ResourcePatch {
  const previous = data.quota;
  const resetAtMs = previous?.resetAtMs ?? null;
  const quota: AccountQuota = {
    planLabel: previous?.planLabel ?? null,
    remaining: 0,
    entitlement: previous?.entitlement ?? null,
    remainingPercent: 0,
    unlimited: false,
    resetAtMs: resetAtMs !== null && resetAtMs > nowMs ? resetAtMs : null,
    limitReached: true,
    updatedAtMs: nowMs,
  };
  return {
    privateData: { ...data, quota } as unknown as JsonValue,
    state: quotaState(quota, nowMs),
  };
}

/** GitHub 拒绝该令牌,或账号没有 Copilot 权限。 */
export class CopilotAuthError extends Error {}

function readJson(response: { body: string }, prefix: string): unknown {
  try {
    return JSON.parse(response.body);
  } catch {
    throw new Error(`${prefix} returned invalid JSON`);
  }
}

/** 读取 GitHub 登录名与 premium 配额;认证失败抛 `CopilotAuthError`。 */
export async function copilotIdentity(
  githubToken: string,
  context: PluginContext,
): Promise<CopilotIdentity> {
  const response = await context.network.fetch(USER_URL, {
    method: "GET",
    headers: githubHeaders(githubToken),
  });
  if (response.status < 200 || response.status >= 300) {
    const message = failure("Copilot account lookup failed", response.status, response.body);
    if (response.status === 401 || response.status === 403 || response.status === 404) {
      throw new CopilotAuthError(message);
    }
    throw new Error(message);
  }
  return parseCopilotUser(readJson(response, "Copilot account lookup"));
}

/** 把 GitHub OAuth token 换成短期 Copilot token;会话可缓存复用。 */
export async function copilotSession(
  data: AccountData,
  context: PluginContext,
): Promise<CopilotSession> {
  const now = Date.now();
  if (data.session !== null && data.session.expiresAt > now + EXPIRY_MARGIN_MS) {
    return data.session;
  }
  const response = await context.network.fetch(TOKEN_URL, {
    method: "GET",
    headers: githubHeaders(data.githubToken),
  });
  if (response.status < 200 || response.status >= 300) {
    const message = failure("Copilot token exchange failed", response.status, response.body);
    if (response.status === 401 || response.status === 403 || response.status === 404) {
      throw new CopilotAuthError(message);
    }
    throw new Error(message);
  }
  const body = object(readJson(response, "Copilot token exchange")) ?? {};
  const token = text(body.token);
  if (token === null) throw new Error("Copilot token response is missing token");
  const expiresAt = timestamp(body.expires_at);
  const endpoint = httpsBaseUrl(object(body.endpoints)?.api);
  return {
    token,
    apiBaseUrl: endpoint ?? DEFAULT_API_BASE_URL,
    expiresAt: expiresAt ?? now + 30 * 60 * 1000,
  };
}

export function accountData(resource: ResourceSnapshot): AccountData {
  const data = object(resource.privateData);
  const githubToken = text(data?.githubToken);
  if (!githubToken) throw new Error("Copilot account resource is missing its GitHub token");
  const session = object(data?.session);
  const token = text(session?.token);
  const auto = object(data?.autoSession);
  const autoToken = text(auto?.token);
  const autoModel = text(auto?.model);
  return {
    githubToken,
    displayName: text(data?.displayName) ?? "Copilot account",
    quota: (object(data?.quota) ?? null) as AccountQuota | null,
    session: token === null
      ? null
      : {
        token,
        apiBaseUrl: httpsBaseUrl(session?.apiBaseUrl) ?? DEFAULT_API_BASE_URL,
        expiresAt: timestamp(session?.expiresAt) ?? 0,
      },
    autoSession: autoToken === null || autoModel === null ? null : {
      token: autoToken,
      model: autoModel,
      endpoint: copilotEndpoint(auto?.endpoint),
      expiresAt: timestamp(auto?.expiresAt) ?? 0,
    },
  };
}

export async function credentialDraft(
  credential: CredentialCandidate,
  identity: CopilotIdentity | null,
): Promise<ResourceDraft> {
  const data: AccountData = {
    githubToken: credential.githubToken,
    displayName: credential.displayName ?? identity?.login ?? "GitHub Copilot",
    quota: identity?.quota ?? null,
    session: null,
    autoSession: null,
  };
  return { key: await accountKey(credential.githubToken), privateData: data as unknown as JsonValue };
}

export function presentAccount(resource: ResourceSnapshot): ResourceView {
  const data = accountData(resource);
  const quota = data.quota;
  const metrics: ResourceMetric[] = [];
  if (quota && quota.remainingPercent !== null) {
    metrics.push({
      id: "premium-requests",
      label: { "en-US": "Premium requests", "zh-CN": "高级请求" },
      unit: "percent",
      value: quota.remainingPercent,
      ...(quota.resetAtMs !== null ? { resetAtMs: quota.resetAtMs } : {}),
    });
  }
  return {
    displayName: data.displayName,
    ...(quota?.planLabel ? { description: quota.planLabel } : {}),
    ...(metrics.length > 0 ? { metrics } : {}),
  };
}

/** 用户主动刷新:重新读取登录名与配额,并顺带换取新的 Copilot token。 */
export async function refreshAccount(
  resource: ResourceSnapshot,
  context: PluginContext,
): Promise<ResourcePatch> {
  const data = accountData(resource);
  try {
    const identity = await copilotIdentity(data.githubToken, context);
    const session = await copilotSession(data, context);
    const next: AccountData = {
      ...data,
      displayName: identity.login ?? data.displayName,
      quota: identity.quota,
      session,
    };
    return {
      privateData: next as unknown as JsonValue,
      state: quotaState(identity.quota),
    };
  } catch (error) {
    if (error instanceof CopilotAuthError) {
      return { state: { status: "invalid", message: error.message } };
    }
    throw error;
  }
}

function firstText(source: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = text(source[key]);
    if (value) return value;
  }
  return null;
}

function collectCredentials(value: unknown, output: CredentialCandidate[]): void {
  if (Array.isArray(value)) {
    for (const item of value) collectCredentials(item, output);
    return;
  }
  const item = object(value);
  if (!item || item.disabled === true) return;
  for (const key of ["apps", "accounts", "credentials", "items"]) {
    if (Array.isArray(item[key])) {
      collectCredentials(item[key], output);
      return;
    }
  }
  // Copilot 的 hosts.json 格式: { "github.com": { "user": "...", "oauth_token": "..." } }
  const githubToken = firstText(item, ["oauth_token", "oauthToken", "token", "access_token"]);
  if (!githubToken) return;
  const displayName = firstText(item, ["user", "email", "display_name", "displayName", "name"]);
  output.push({ githubToken, refreshToken: null, displayName });
}

export function parseCredentialFiles(files: ResourceImportFile[]): {
  credentials: CredentialCandidate[];
  warnings: string[];
} {
  const credentials: CredentialCandidate[] = [];
  const warnings: string[] = [];
  for (const file of files) {
    let content: unknown;
    try {
      content = JSON.parse(file.content);
    } catch {
      warnings.push(`${file.name}: not valid JSON`);
      continue;
    }
    const found: CredentialCandidate[] = [];
    collectCredentials(content, found);
    if (found.length === 0) {
      warnings.push(`${file.name}: no GitHub token found`);
      continue;
    }
    credentials.push(...found);
  }
  return { credentials, warnings };
}

export const credentialImport: ResourceImportSupport = {
  displayName: {
    "en-US": "Import Copilot credentials",
    "zh-CN": "导入 Copilot 凭证",
  },
  description: {
    "en-US": "Import GitHub Copilot hosts.json credential file.",
    "zh-CN": "导入 GitHub Copilot 的 hosts.json 凭证文件。",
  },
  accept: [".json"],
  multiple: true,
  parse: async (files: ResourceImportFile[], context: PluginContext): Promise<ResourceImportResult> => {
    const { credentials, warnings } = parseCredentialFiles(files);
    if (credentials.length === 0) {
      throw new Error(warnings.join("; ") || "credential JSON does not contain a GitHub token");
    }
    const resources: ResourceDraft[] = [];
    for (const credential of credentials) {
      // 身份查询失败不阻塞导入:凭证照常入库,卡片由刷新补全。
      const identity = await copilotIdentity(credential.githubToken, context).catch(() => null);
      resources.push(await credentialDraft(credential, identity));
    }
    return {
      resources,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  },
};
