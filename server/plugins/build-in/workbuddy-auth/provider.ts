import type { PluginContext } from "cursor-byok:plugin";
import type { ResourcePatch } from "cursor-byok:resource";
import type {
  ProviderInvokeInput,
  ProviderOutput,
  ProviderResult,
  ProviderSupport,
} from "cursor-byok:provider";
import { HttpError, streamOpenAiChat } from "cursor-byok:protocol/openai-chat";
import { messageOf, signedHeaders } from "./api.ts";
import { workBuddyModels } from "./models.ts";
import {
  accountData,
  credentialWithFreshToken,
  quotaExhaustedPatch,
  type WorkBuddyCredential,
} from "./resources.ts";
import { DEFAULT_SYSTEM_PROMPT, siteName, type WorkBuddySite } from "./sites.ts";

/** 对话端点:WorkBuddy 在 /v2 下说 OpenAI Chat。 */
const CHAT_PATH = "/v2/chat/completions";

/** 流内错误只有文本可用,按额度关键词分类(中英文两种回话都有)。 */
export function isQuotaError(error: string): boolean {
  const message = error.toLowerCase();
  return message.includes("credit") || message.includes("quota") ||
    message.includes("insufficient") || message.includes("额度") ||
    message.includes("积分") || message.includes("余额") || message.includes("耗尽");
}

function invalidResult(message: string): ProviderResult {
  return {
    status: "resource-error",
    message,
    patch: {
      state: { status: "invalid", message: "WorkBuddy authorization expired; sign in again" },
    },
  };
}

function requestError(message: string, patch: ResourcePatch | null): ProviderResult {
  return patch ? { status: "request-error", message, patch } : { status: "request-error", message };
}

async function invoke(
  site: WorkBuddySite,
  input: ProviderInvokeInput,
  output: ProviderOutput,
  context: PluginContext,
): Promise<ProviderResult> {
  if (!input.resource) {
    return {
      status: "request-error",
      message: `add a ${siteName(site, "en-US")} account before calling it`,
    };
  }
  let credential: WorkBuddyCredential;
  try {
    credential = accountData(input.resource);
  } catch (error) {
    return invalidResult(messageOf(error));
  }
  // 临期的令牌在这里换新,换来的令牌随本次结果写回资源。
  let patch: ResourcePatch | null;
  try {
    const fresh = await credentialWithFreshToken(site, input.resource, context);
    credential = fresh.credential;
    patch = fresh.patch;
  } catch (error) {
    return invalidResult(messageOf(error));
  }
  try {
    await streamOpenAiChat(
      {
        url: site.api + CHAT_PATH,
        model: input.model.id,
        request: {
          ...input.request,
          // 首条不是 system 的对话 WorkBuddy 直接拒绝,没有系统指令就补一句。
          instructions: input.request.instructions || DEFAULT_SYSTEM_PROMPT,
          // 上游没有前缀缓存的路由契约,本机生成的缓存键不外发。
          cacheKey: null,
        },
        headers: signedHeaders(site, credential),
      },
      output,
      context,
    );
    return patch ? { status: "completed", patch } : { status: "completed" };
  } catch (error) {
    if (error instanceof HttpError) {
      if (error.status === 401) return invalidResult(error.message);
      if (isQuotaError(error.body)) {
        return {
          status: "resource-error",
          message: error.message,
          patch: quotaExhaustedPatch(credential),
        };
      }
      return requestError(error.message, patch);
    }
    const message = messageOf(error);
    if (isQuotaError(message)) {
      return { status: "resource-error", message, patch: quotaExhaustedPatch(credential) };
    }
    return requestError(message, patch);
  }
}

export function workBuddyProvider(site: WorkBuddySite): ProviderSupport {
  return {
    id: site.id,
    displayName: site.providerName,
    description: {
      "en-US": "WorkBuddy subscription access through its own chat endpoint.",
      "zh-CN": "通过 WorkBuddy 自己的对话端点使用其订阅。",
    },
    providerType: site.providerType,
    resourceType: site.resourceType,
    models: workBuddyModels(site),
    invoke: (input, output, context) => invoke(site, input, output, context),
  };
}
