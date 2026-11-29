import type { JsonValue, PluginContext } from "cursor-byok:plugin";
import type { OAuth2AddMethod, OAuth2Begin, OAuth2Poll } from "cursor-byok:resource";
import {
  type CredentialCandidate,
  CopilotAuthError,
  type CopilotIdentity,
  copilotIdentity,
  credentialDraft,
} from "./resources.ts";

// GitHub Copilot VS Code 拓展的公开 client_id;设备码流程不需要 secret。
const CLIENT_ID = "Iv1.b507a08c87ecfe98";
const DEVICE_CODE_URL = "https://github.com/login/device/code";
const TOKEN_URL = "https://github.com/login/oauth/access_token";
const SCOPE = "read:user";

type Session = {
  deviceCode: string;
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

function parseBody(body: string): Record<string, unknown> {
  try {
    return object(JSON.parse(body)) ?? {};
  } catch {
    return {};
  }
}

function parseSession(value: JsonValue): Session {
  const session = object(value);
  const deviceCode = text(session?.deviceCode);
  if (!deviceCode) throw new Error("Copilot OAuth session is invalid");
  return { deviceCode };
}

async function begin(context: PluginContext): Promise<OAuth2Begin> {
  const response = await context.network.fetch(DEVICE_CODE_URL, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ client_id: CLIENT_ID, scope: SCOPE }).toString(),
  });
  const body = parseBody(response.body);
  if (response.status < 200 || response.status >= 300) {
    throw new Error(
      `Failed to request GitHub device code (HTTP ${response.status}): ${response.body}`,
    );
  }
  const deviceCode = text(body.device_code);
  const userCode = text(body.user_code);
  const verificationUrl = text(body.verification_uri);
  if (!deviceCode || !userCode || !verificationUrl) {
    throw new Error("GitHub device authorization response is incomplete");
  }
  const session: Session = { deviceCode };
  return {
    session: session as unknown as JsonValue,
    userCode,
    verificationUrl,
    ...(text(body.verification_uri_complete)
      ? { verificationUrlComplete: text(body.verification_uri_complete)! }
      : {}),
    expiresAtMs: Date.now() + Math.max(1, number(body.expires_in) ?? 900) * 1000,
    pollIntervalMs: Math.max(1, number(body.interval) ?? 5) * 1000,
  };
}

async function poll(sessionValue: JsonValue, context: PluginContext): Promise<OAuth2Poll> {
  const session = parseSession(sessionValue);
  const response = await context.network.fetch(TOKEN_URL, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      client_id: CLIENT_ID,
      device_code: session.deviceCode,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    }).toString(),
  });
  const body = parseBody(response.body);
  const githubToken = text(body.access_token);
  // 拿到 token 才算成功；在此之前先按 body.error 分类。GitHub 设备码流程在
  // 「等待用户授权」时也返回 HTTP 200，只是 body 里带 error: authorization_pending。
  // 若把 2xx 一律当成功，会误报 missing access_token 并退回「开始登录」，形成循环。
  if (githubToken) {
    // 立刻校验 Copilot 权限并顺带取回登录名与配额;上游抖动不阻塞添加。
    let identity: CopilotIdentity | null;
    try {
      identity = await copilotIdentity(githubToken, context);
    } catch (error) {
      if (error instanceof CopilotAuthError) {
        return { status: "failed", message: error.message };
      }
      identity = null;
    }
    const credential: CredentialCandidate = {
      githubToken,
      refreshToken: null,
      displayName: null,
    };
    return {
      status: "completed",
      resources: [await credentialDraft(credential, identity)],
    };
  }
  const code = text(body.error) ?? "";
  const message = text(body.error_description);
  switch (code) {
    case "authorization_pending":
      return { status: "pending" };
    case "slow_down":
      return { status: "slow-down" };
    case "expired_token":
      return { status: "failed", message: message ?? "Device authorization code expired" };
    case "access_denied":
      return { status: "denied", ...(message ? { message } : {}) };
    default:
      return {
        status: "failed",
        message: message ??
          (code
            ? `OAuth error: ${code}`
            : response.status >= 200 && response.status < 300
              ? "GitHub token response is missing access_token"
              : `GitHub device authorization failed (HTTP ${response.status})`),
      };
  }
}

export const copilotDeviceOAuth: OAuth2AddMethod = {
  type: "oauth2.0",
  id: "github-device",
  displayName: {
    "en-US": "Sign in with GitHub",
    "zh-CN": "使用 GitHub 登录",
  },
  description: {
    "en-US": "Authorize this device with GitHub, then add the resulting Copilot account.",
    "zh-CN": "在 GitHub 完成设备授权后,自动添加对应的 Copilot 账号。",
  },
  begin,
  poll,
};
