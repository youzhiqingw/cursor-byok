import type { LocalizedText } from "cursor-byok:plugin";
import type { ModelDefinition } from "cursor-byok:model";

/**
 * WorkBuddy 是国内版与 WorkBuddy AI(国际版)两个独立订阅:协议完全相同,
 * 各自有自己的认证端点、账号与模型表,所以一个站点是这个插件的一条装配线。
 */
export type WorkBuddySite = {
  /** Provider id。 */
  id: string;
  /** 插件资源类型名,每个站点一个。 */
  resourceType: string;
  /** 产品身份,用于界面归类。 */
  providerType: string;
  providerName: LocalizedText;
  resourceName: LocalizedText;
  /** 官网,展示用。 */
  website: string;
  /** API 根:认证、计费、对话都挂在它下面。厂商换域名时只改这一处。 */
  api: string;
  /** 登录页向服务端申报的产品身份。 */
  platform: string;
  /** /v3/config 拿不到模型时的回退清单。 */
  fallbackModels: ModelDefinition[];
};

/** 登录页被告知的插件版本。 */
export const APP_VERSION = "2.0.0";
/** 请求的 User-Agent 版本;网关按它认客户端,不认识的版本会被拒。 */
export const DESKTOP_VERSION = "5.5.6";
/** 一次登录流程的存活时长。 */
export const SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000;
/** 登录轮询间隔。 */
export const POLL_INTERVAL_MS = 1000;
/** 国内版 WorkBuddy AI 的站点 id,客户端头的分界。 */
export const WORKBUDDY_AI_ID = "workbuddy-ai";

/** 对话与计费请求的 User-Agent:网关只认这个客户端身份。 */
export const WORKBUDDY_USER_AGENT = `WorkBuddy/${DESKTOP_VERSION}`;
/** 产品配置请求的 User-Agent:只有 CLI 身份才拿得到 CLI agent 的模型表。 */
export const WORKBUDDY_CONFIG_USER_AGENT = `CLI/${APP_VERSION} ${WORKBUDDY_USER_AGENT}`;
/** 产品配置里 CLI agent 的名字;模型表挂在它下面。 */
export const CLI_AGENT = "cli";
/** 对话没有系统指令时补的一句:WorkBuddy 拒绝首条不是 system 的对话。 */
export const DEFAULT_SYSTEM_PROMPT = "You are a helpful assistant.";

/** 站点展示名在某个语言下的文本。 */
export function siteName(site: WorkBuddySite, locale: string): string {
  const name = site.providerName;
  return typeof name === "string" ? name : name[locale] ?? site.id;
}

export const WORKBUDDY_SITES: WorkBuddySite[] = [
  {
    id: "workbuddy",
    resourceType: "workbuddy-account",
    providerType: "workbuddy",
    providerName: { "en-US": "WorkBuddy", "zh-CN": "腾讯 WorkBuddy" },
    resourceName: { "en-US": "WorkBuddy accounts", "zh-CN": "腾讯 WorkBuddy 账号" },
    website: "https://www.codebuddy.cn",
    api: "https://copilot.tencent.com",
    platform: "workbuddy",
    fallbackModels: [
      { id: "auto", displayName: "Auto" },
      { id: "hy4-preview-f", displayName: "Hy4 preview" },
      { id: "hy3", displayName: "Hy3" },
      { id: "hy3-x", displayName: "Hy3-X" },
      { id: "deepseek-v4.1-flash", displayName: "Deepseek-V4.1-Flash" },
      { id: "glm-5.3", displayName: "GLM-5.3" },
      { id: "glm-5.3-flash", displayName: "GLM-5.3-Flash" },
      { id: "glm-5.2", displayName: "GLM-5.2" },
      { id: "glm-5.1", displayName: "GLM-5.1" },
      { id: "glm-5v-turbo", displayName: "GLM-5v-Turbo" },
      { id: "minimax-m3", displayName: "MiniMax-M3" },
      { id: "kimi-k3-1", displayName: "Kimi-K3" },
      { id: "kimi-k2.7", displayName: "Kimi-K2.7-Code" },
      { id: "kimi-k2.6", displayName: "Kimi-K2.6" },
      { id: "deepseek-v4-pro", displayName: "Deepseek-V4-Pro" },
    ],
  },
  {
    id: WORKBUDDY_AI_ID,
    resourceType: "workbuddy-ai-account",
    providerType: WORKBUDDY_AI_ID,
    providerName: { "en-US": "WorkBuddy AI", "zh-CN": "WorkBuddy AI(国际版)" },
    resourceName: { "en-US": "WorkBuddy AI accounts", "zh-CN": "WorkBuddy AI 账号" },
    website: "https://www.workbuddy.ai",
    api: "https://www.workbuddy.ai",
    platform: WORKBUDDY_AI_ID,
    fallbackModels: [
      { id: "default-model", displayName: "Default" },
      { id: "fast-model", displayName: "Fast" },
      { id: "balanced-model", displayName: "Balanced" },
      { id: "primary-model", displayName: "Primary" },
      { id: "deep-model", displayName: "Deep" },
      { id: "gpt-5.5", displayName: "GPT-5.5" },
      { id: "gpt-5.4", displayName: "GPT-5.4" },
      { id: "gpt-5.3-codex", displayName: "GPT-5.3-Codex" },
      { id: "gemini-3.1-pro", displayName: "Gemini-3.1-Pro" },
      { id: "gemini-3.5-flash", displayName: "Gemini-3.5-Flash" },
      { id: "glm-5.3", displayName: "GLM-5.3" },
      { id: "glm-5.2", displayName: "GLM-5.2" },
      { id: "hy3", displayName: "Hy3" },
      { id: "kimi-k3", displayName: "Kimi-K3" },
      { id: "kimi-k2.6", displayName: "Kimi-K2.6" },
      { id: "minimax-m3", displayName: "MiniMax-M3" },
    ],
  },
];
