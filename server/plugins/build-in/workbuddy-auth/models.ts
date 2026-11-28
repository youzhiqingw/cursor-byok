import type { ModelDefinition, ModelSupport } from "cursor-byok:model";
import { accountHeaders, call, number, object, text } from "./api.ts";
import { credentialWithFreshToken } from "./resources.ts";
import { CLI_AGENT, WORKBUDDY_CONFIG_USER_AGENT, type WorkBuddySite } from "./sites.ts";

/** 产品配置:agents 里 cli 那个的模型表才是 WorkBuddy 的选择器。 */
const CONFIG_PATH = "/v3/config";

/**
 * 配置里同名不同 id 的模型要分开:WorkBuddy AI 把国内版与新加坡版的
 * deepseek-v4.1-flash 都叫 "Deepseek-V4.1-Flash"。后出现的按 id 多出来的
 * 那截命名("… (SG)"),否则用它自己的 id。
 */
function distinctNames(models: ModelDefinition[]): ModelDefinition[] {
  const owner = new Map<string, string>();
  return models.map((model) => {
    const first = owner.get(model.displayName);
    if (first === undefined) {
      owner.set(model.displayName, model.id);
      return model;
    }
    const rest = model.id.startsWith(`${first}-`) ? model.id.slice(first.length + 1) : "";
    return { ...model, displayName: `${model.displayName} (${rest ? rest.toUpperCase() : model.id})` };
  });
}

export function parseConfigModels(data: unknown): ModelDefinition[] {
  const config = object(data);
  const details = new Map<string, Record<string, unknown>>();
  for (const raw of Array.isArray(config?.models) ? config.models : []) {
    const detail = object(raw);
    const id = text(detail?.id);
    if (detail && id) details.set(id, detail);
  }
  const models: ModelDefinition[] = [];
  const seen = new Set<string>();
  for (const raw of Array.isArray(config?.agents) ? config.agents : []) {
    const agent = object(raw);
    if (text(agent?.name) !== CLI_AGENT) continue;
    for (const entry of Array.isArray(agent?.models) ? agent.models : []) {
      const id = text(entry);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const detail = details.get(id);
      const maxOutputTokens = number(detail?.maxOutputTokens);
      models.push({
        id,
        displayName: text(detail?.name) ?? id,
        ...(maxOutputTokens !== null && maxOutputTokens > 0
          ? { maxOutputTokens: Math.floor(maxOutputTokens) }
          : {}),
        capabilities: { images: detail?.supportsImages === true },
      });
    }
  }
  return distinctNames(models);
}

export function workBuddyModels(site: WorkBuddySite): ModelSupport {
  return {
    list: async ({ resource }, context): Promise<ModelDefinition[]> => {
      if (!resource) throw new Error("add a WorkBuddy account before syncing models");
      const { credential } = await credentialWithFreshToken(site, resource, context);
      let data: unknown;
      try {
        data = await call(site, context, "GET", CONFIG_PATH, {
          ...accountHeaders(site, credential),
          "user-agent": WORKBUDDY_CONFIG_USER_AGENT,
          "x-requested-with": "XMLHttpRequest",
        });
      } catch {
        // 产品配置拿不到时留一份可用清单,胜过空目录。
        return site.fallbackModels;
      }
      const models = parseConfigModels(data);
      return models.length > 0 ? models : site.fallbackModels;
    },
  };
}
