import type { JsonValue, PluginContext } from "cursor-byok:plugin";
import type { ModelDefinition, ModelSnapshot, ModelSupport } from "cursor-byok:model";
import {
  type AccountData,
  accountData,
  CopilotAuthError,
  copilotApiHeaders,
  type CopilotAutoSession,
  copilotEndpoint,
  type CopilotEndpoint,
  type CopilotSession,
  copilotSession,
} from "./resources.ts";

/** 从模型目录带入调用阶段的私有信息。 */
export type CopilotModelData = {
  reasoningEfforts: string[];
  endpoint: CopilotEndpoint;
  /** Auto:调用前先问 Copilot 这次用哪个模型。 */
  auto: boolean;
};

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function array(value: unknown): unknown[] | null {
  return Array.isArray(value) ? value : null;
}

function number(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function strings(value: unknown): string[] {
  const items = array(value);
  if (items === null) return [];
  return items.flatMap((item) => (typeof item === "string" && item.trim() ? [item.trim()] : []));
}

/** Copilot 用 capabilities.supports.reasoning_effort 列出模型接受的推理强度。 */
function reasoningEfforts(model: Record<string, unknown>): string[] {
  const supports = object(object(model.capabilities)?.supports);
  return [...new Set(strings(supports?.reasoning_effort))];
}

/**
 * 目录里的模型可能只支持 Responses 协议(如 Codex 系列);
 * 未声明端点的老目录按 Chat 处理。
 */
function endpoint(model: Record<string, unknown>): CopilotEndpoint {
  const declared = array(model.supported_endpoints);
  if (declared === null) return "chat";
  const endpoints = strings(declared);
  if (endpoints.includes("/chat/completions")) return "chat";
  return endpoints.includes("/responses") || endpoints.includes("ws:/responses")
    ? "responses"
    : "chat";
}

/** 只有目录显式声明不支持时才判定为纯文本,缺字段时不妨碍发图。 */
function supportsImages(caps: Record<string, unknown> | null): boolean {
  const supports = object(caps?.supports);
  if (typeof supports?.vision === "boolean") return supports.vision;
  if (object(object(caps?.limits)?.vision) !== null) return true;
  const declared = strings(caps?.input ?? caps?.inputs);
  return declared.length === 0 || declared.includes("image");
}

/** 目录响应可能是 `{ data }`、`{ models }` 或裸数组。 */
function modelEntries(body: unknown): Record<string, unknown>[] {
  const root = object(body);
  const source = root?.data ?? root?.models ?? body;
  if (!Array.isArray(source)) {
    throw new Error("Copilot model discovery response does not contain a model list");
  }
  return source.flatMap((raw) => {
    const model = object(raw);
    return model === null ? [] : [model];
  });
}

function collectModels(body: unknown, lenient: boolean): ModelDefinition[] {
  const seen = new Set<string>();
  const models: ModelDefinition[] = [];
  for (const model of modelEntries(body)) {
    const id = text(model.id ?? model.name);
    if (!id || seen.has(id)) continue;
    // 严格档：目录同时包含补全与内部模型，只保留模型选择器启用的对话模型。
    if (!lenient && model.model_picker_enabled === false) continue;
    if (text(model.vendor) === "Experimental") continue;
    const caps = object(model.capabilities);
    const type = text(caps?.type);
    if (type !== null && type !== "chat") continue;
    // 宽松档还要求端点声明，避免把目录里遗留的、无可用端点的老模型当成可用模型。
    if (lenient) {
      const endpoints = strings(model.supported_endpoints);
      if (
        !endpoints.includes("/chat/completions") &&
        !endpoints.includes("/responses") &&
        !endpoints.includes("ws:/responses")
      ) continue;
    }
    seen.add(id);
    const maxOutputTokens = number(object(caps?.limits)?.max_output_tokens);
    models.push({
      id,
      displayName: text(model.name) ?? id,
      ...(maxOutputTokens !== null && maxOutputTokens > 0
        ? { maxOutputTokens: Math.floor(maxOutputTokens) }
        : {}),
      capabilities: { images: supportsImages(caps) },
      privateData: {
        reasoningEfforts: reasoningEfforts(model),
        endpoint: endpoint(model),
      } as unknown as JsonValue,
    });
  }
  return models;
}

export function parseCopilotModels(body: unknown): ModelDefinition[] {
  const strict = collectModels(body, false);
  // GitHub 对非官方客户端会把目录里所有模型都标成 model_picker_enabled=false，
  // 严格档因此一个都留不下。此时回退到宽松档：仍排除实验模型、非 chat 类型与
  // 无端点的遗留模型，只是不再看 picker 标记。
  return strict.length > 0 ? strict : collectModels(body, true);
}

/**
 * Auto 不在 Copilot 的目录里,由客户端补上:它挑中的模型与端点要调用前
 * 才由 `/models/session` 定下(见 `resolveCopilotAutoSession`)。
 */
export const copilotAutoModel: ModelDefinition = {
  id: "auto",
  displayName: "Auto",
  // endpoint 只是占位:Auto 的调用换成会话选中模型的端点。
  privateData: {
    reasoningEfforts: [],
    endpoint: "chat",
    auto: true,
  } as unknown as JsonValue,
};

/** 调用阶段读回目录里记录的推理强度与协议端点。 */
export function copilotModelData(model: ModelSnapshot): CopilotModelData {
  const data = object(model.privateData);
  return {
    reasoningEfforts: strings(data?.reasoningEfforts),
    endpoint: copilotEndpoint(data?.endpoint),
    auto: data?.auto === true,
  };
}

/** Auto 会话在到期前复用;提前量避免请求途中过期。 */
const AUTO_EXPIRY_MARGIN_MS = 120_000;

function parseJson(body: string, prefix: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    throw new Error(`${prefix} returned invalid JSON`);
  }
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

/** 认证被拒的 Auto 会话归到资源上,其余失败交给调用方分类。 */
function autoFailure(status: number, body: string): Error {
  const message = `Copilot Auto session failed (HTTP ${status}): ${body}`;
  return status === 401 || status === 403 || status === 404
    ? new CopilotAuthError(message)
    : new Error(message);
}

/**
 * Auto 选中的模型可能只在 Responses 上服务(GPT 的新模型如此),端点按
 * 目录里该模型的声明决定;目录读不到时按 Chat 处理。
 */
async function autoEndpoint(
  session: CopilotSession,
  model: string,
  context: PluginContext,
): Promise<CopilotEndpoint> {
  const response = await context.network.fetch(`${session.apiBaseUrl}/models`, {
    method: "GET",
    headers: { ...copilotApiHeaders(session.token), accept: "application/json" },
  });
  if (response.status < 200 || response.status >= 300) return "chat";
  try {
    for (const entry of modelEntries(parseJson(response.body, "Copilot model discovery"))) {
      if (text(entry.id ?? entry.name) === model) return endpoint(entry);
    }
  } catch {
    // 目录读不到不妨碍这次调用:端点按 Chat 试。
  }
  return "chat";
}

/**
 * Auto 的调用准备:问 Copilot 这次用哪个模型,并读出该模型的端点。
 * 结果由调用方随资源回写,到期前不再问。
 */
export async function resolveCopilotAutoSession(
  data: AccountData,
  session: CopilotSession,
  context: PluginContext,
): Promise<CopilotAutoSession> {
  const cached = data.autoSession;
  if (cached !== null && cached.expiresAt > Date.now() + AUTO_EXPIRY_MARGIN_MS) return cached;
  const response = await context.network.fetch(`${session.apiBaseUrl}/models/session`, {
    method: "POST",
    headers: {
      ...copilotApiHeaders(session.token),
      accept: "application/json",
      "content-type": "application/json",
    },
    body: JSON.stringify({ auto_mode: { model_hints: ["auto"] } }),
  });
  if (response.status < 200 || response.status >= 300) {
    throw autoFailure(response.status, response.body);
  }
  const body = object(parseJson(response.body, "Copilot Auto session"));
  const token = text(body?.session_token);
  // selected_model 是模型 id,新版本给的是模型对象。
  const model = text(body?.selected_model) ?? text(object(body?.selected_model)?.id);
  if (token === null || model === null) {
    throw new Error("Copilot Auto session response is incomplete");
  }
  return {
    token,
    model,
    endpoint: await autoEndpoint(session, model, context),
    expiresAt: timestamp(body?.expires_at) ?? Date.now() + 30 * 60 * 1000,
  };
}

export const copilotModels: ModelSupport = {
  list: async ({ resource }, context): Promise<ModelDefinition[]> => {
    if (!resource) throw new Error("add a Copilot account before syncing Copilot models");
    const data: AccountData = accountData(resource);
    const session = await copilotSession(data, context);
    const response = await context.network.fetch(`${session.apiBaseUrl}/models`, {
      method: "GET",
      headers: { ...copilotApiHeaders(session.token), accept: "application/json" },
    });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`Copilot model discovery failed (HTTP ${response.status}): ${response.body}`);
    }
    let body: unknown;
    try {
      body = JSON.parse(response.body);
    } catch {
      throw new Error("Copilot model discovery returned invalid JSON");
    }
    const models = parseCopilotModels(body);
    if (models.length === 0) {
      throw new Error("Copilot model discovery returned no usable models");
    }
    // Auto 与目录里的模型并列:任何有 Copilot 订阅的账号都能用它。
    return [...models, copilotAutoModel];
  },
};
