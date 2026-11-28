import type { JsonValue, PluginContext } from "cursor-byok:plugin";
import type {
  LlmRequest,
  ProviderInvokeInput,
  ProviderOutput,
  ProviderResult,
  ProviderSupport,
} from "cursor-byok:provider";
import { HttpError, streamOpenAiChat } from "cursor-byok:protocol/openai-chat";
import {
  HttpError as ResponsesHttpError,
  streamOpenAiResponses,
} from "cursor-byok:protocol/openai-responses";
import { copilotModelData, copilotModels, resolveCopilotAutoSession } from "./models.ts";
import {
  type AccountData,
  accountData,
  CopilotAuthError,
  type CopilotAutoSession,
  copilotApiHeaders,
  type CopilotEndpoint,
  type CopilotSession,
  copilotSession,
  quotaExhaustedPatch,
  RESOURCE_TYPE,
} from "./resources.ts";

function invalidResult(message: string): ProviderResult {
  return {
    status: "resource-error",
    message,
    patch: { state: { status: "invalid", message } },
  };
}

/** Copilot 按最后一条消息的角色区分用户请求与代理续跑,影响分发与计费归属。 */
function initiator(request: LlmRequest): "user" | "agent" {
  const last = request.messages.at(-1);
  return last !== undefined && (last.role === "assistant" || last.role === "tool")
    ? "agent"
    : "user";
}

/** 请求里带图片时必须显式声明,否则上游按纯文本处理。 */
function hasImages(request: LlmRequest): boolean {
  return request.messages.some((message) => {
    if (message.role === "assistant") return false;
    const parts = message.role === "tool" ? message.parts : message.content;
    return parts.some((part) => part.type === "image");
  });
}

/** 额度耗尽的失败;与授权失效区分开,避免把配额问题误判成登录过期。 */
function isQuotaExhausted(text: string): boolean {
  const message = text.toLowerCase();
  return message.includes("quota") || message.includes("premium request");
}

function httpFailure(error: unknown): HttpError | ResponsesHttpError | null {
  return error instanceof HttpError || error instanceof ResponsesHttpError ? error : null;
}

function failure(error: unknown, data: AccountData): ProviderResult {
  const http = httpFailure(error);
  if (http !== null) {
    if (http.status === 401) {
      return invalidResult("Copilot authorization expired; sign in again");
    }
    if (isQuotaExhausted(http.body)) {
      return { status: "resource-error", message: http.message, patch: quotaExhaustedPatch(data) };
    }
    // 403 表示该账号不能使用这个模型或没有坐席;归到资源上便于换账号。
    if (http.status === 403) return invalidResult(http.message);
    return { status: "request-error", message: http.message };
  }
  const message = error instanceof Error ? error.message : String(error);
  if (isQuotaExhausted(message)) {
    return { status: "resource-error", message, patch: quotaExhaustedPatch(data) };
  }
  return { status: "request-error", message };
}

async function invoke(
  input: ProviderInvokeInput,
  output: ProviderOutput,
  context: PluginContext,
): Promise<ProviderResult> {
  if (!input.resource) {
    return { status: "request-error", message: "add a Copilot account before calling Copilot" };
  }
  let data: AccountData;
  try {
    data = accountData(input.resource);
  } catch (error) {
    return invalidResult(error instanceof Error ? error.message : String(error));
  }

  let session: CopilotSession;
  try {
    session = await copilotSession(data, context);
  } catch (error) {
    if (error instanceof CopilotAuthError) return invalidResult(error.message);
    return {
      status: "request-error",
      message: error instanceof Error ? error.message : String(error),
    };
  }

  // 只透传模型目录声明支持的推理强度;目录没声明开发推理强度的模型不带该参数。
  const { reasoningEfforts, endpoint, auto } = copilotModelData(input.model);
  const requestedEffort = input.request.reasoning.effort;
  const request: LlmRequest = {
    ...input.request,
    reasoning: {
      enabled: input.request.reasoning.enabled,
      effort: requestedEffort !== null && reasoningEfforts.includes(requestedEffort)
        ? requestedEffort
        : null,
    },
    // Copilot 不接受 service_tier(GPT 的 priority 档);fast 档位在这里落地为默认档。
    latency: "standard",
  };

  try {
    // Auto 的模型与端点由 Copilot 决定;这次调用按会话选中的模型记账。
    const resolved: CopilotAutoSession | null = auto
      ? await resolveCopilotAutoSession(data, session, context)
      : null;
    const model = resolved === null ? input.model.id : resolved.model;
    const target: CopilotEndpoint = resolved === null ? endpoint : resolved.endpoint;
    const headers: Record<string, string> = {
      ...copilotApiHeaders(session.token),
      "x-initiator": initiator(request),
      ...(resolved === null ? {} : { "Copilot-Session-Token": resolved.token }),
      ...(hasImages(request) ? { "Copilot-Vision-Request": "true" } : {}),
    };
    if (target === "responses") {
      await streamOpenAiResponses(
        { url: `${session.apiBaseUrl}/responses`, model, request, headers },
        output,
        context,
      );
    } else {
      await streamOpenAiChat(
        { url: `${session.apiBaseUrl}/chat/completions`, model, request, headers },
        output,
        context,
      );
    }
    // 回写缓存下来的 Copilot token 与 Auto 会话,后续调用省一次 token 交换与模型解析。
    return {
      status: "completed",
      patch: {
        privateData: {
          ...data,
          session,
          autoSession: resolved ?? data.autoSession,
        } as unknown as JsonValue,
      },
    };
  } catch (error) {
    if (error instanceof CopilotAuthError) return invalidResult(error.message);
    return failure(error, data);
  }
}

export const copilotProvider: ProviderSupport = {
  id: "copilot",
  displayName: "GitHub Copilot",
  description: {
    "en-US": "GitHub Copilot subscription access through the official Copilot API.",
    "zh-CN": "通过官方 Copilot API 使用 GitHub Copilot 订阅。",
  },
  providerType: "github",
  resourceType: RESOURCE_TYPE,
  models: copilotModels,
  invoke,
};
