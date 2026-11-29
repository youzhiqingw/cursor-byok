import type {
  JsonValue,
  NetworkEventStream,
  NetworkResponse,
  PluginContext,
} from "cursor-byok:plugin";
import type { LlmRequest, ModelEvent } from "cursor-byok:provider";
import type { ModelSnapshot } from "cursor-byok:model";
import type { ResourceSnapshot } from "cursor-byok:resource";
import { copilotDeviceOAuth } from "./oauth.ts";
import {
  copilotAutoModel,
  copilotModelData,
  copilotModels,
  parseCopilotModels,
} from "./models.ts";
import { copilotProvider } from "./provider.ts";
import {
  type AccountData,
  type AccountQuota,
  type CopilotAutoSession,
  type CopilotIdentity,
  CopilotAuthError,
  copilotSession,
  credentialDraft,
  parseCopilotUser,
  parseCredentialFiles,
  presentAccount,
  quotaExhaustedPatch,
  quotaState,
  RESOURCE_TYPE,
} from "./resources.ts";

function assert(condition: unknown, message = "assertion failed"): asserts condition {
  if (!condition) throw new Error(message);
}

function assertEquals(actual: unknown, expected: unknown): void {
  const left = JSON.stringify(actual);
  const right = JSON.stringify(expected);
  if (left !== right) throw new Error(`expected ${right}, received ${left}`);
}

type RequestInit = { method?: string; body?: string; headers?: Record<string, string> };
type FetchHandler = (url: string, init?: RequestInit) => NetworkResponse;
type StreamHandler = (url: string, init?: RequestInit) => NetworkEventStream;

function context(handlers: { fetch?: FetchHandler; stream?: StreamHandler }): PluginContext {
  return {
    network: {
      fetch: (url, init) => {
        if (!handlers.fetch) throw new Error("fetch was not expected");
        return Promise.resolve(handlers.fetch(url, init));
      },
      stream: (url, init) => {
        if (!handlers.stream) throw new Error("stream was not expected");
        return Promise.resolve(handlers.stream(url, init));
      },
    },
    signal: new AbortController().signal,
  };
}

async function* sse(lines: string[]): AsyncGenerator<string> {
  for (const line of lines) yield line;
}

const API_BASE_URL = "https://api.githubcopilot.com";

function session(expiresAt = Date.now() + 3_600_000): NonNullable<AccountData["session"]> {
  return { token: "copilot-token", apiBaseUrl: API_BASE_URL, expiresAt };
}

function autoSession(
  overrides: Partial<CopilotAutoSession> = {},
): CopilotAutoSession {
  return {
    token: "auto-session-token",
    model: "gpt-5",
    endpoint: "chat",
    expiresAt: Date.now() + 3_600_000,
    ...overrides,
  };
}

function accountData(
  quota: AccountQuota | null,
  sessionValue = session(),
  auto: CopilotAutoSession | null = null,
): JsonValue {
  return {
    githubToken: "gho_github_token",
    displayName: "octocat",
    quota,
    session: sessionValue as unknown as JsonValue,
    autoSession: auto as unknown as JsonValue,
  } as unknown as JsonValue;
}

function snapshot(privateData: JsonValue): ResourceSnapshot {
  return {
    id: "resource-1",
    type: RESOURCE_TYPE,
    key: "copilot:abcdef0123456789",
    privateData,
    state: { status: "ready" },
  };
}

function model(id: string, privateData?: JsonValue): ModelSnapshot {
  return {
    id,
    displayName: id,
    ...(privateData === undefined ? {} : { privateData }),
  };
}

function request(overrides: Partial<LlmRequest> = {}): LlmRequest {
  return {
    instructions: "You are a coding assistant.",
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    tools: [],
    reasoning: { enabled: true, effort: "medium" },
    latency: "fast",
    maxOutputTokens: 32_000,
    cacheKey: "conversation-1",
    ...overrides,
  };
}

function quota(overrides: Partial<AccountQuota> = {}): AccountQuota {
  return {
    planLabel: "individual",
    remaining: 120,
    entitlement: 300,
    remainingPercent: 40,
    unlimited: false,
    resetAtMs: Date.parse("2026-10-01T00:00:00Z"),
    limitReached: false,
    updatedAtMs: 1_700_000_000_000,
    ...overrides,
  };
}

Deno.test("model catalog keeps picker chat models and records endpoint plus reasoning efforts", () => {
  const models = parseCopilotModels({
    data: [
      {
        id: "gpt-5",
        name: "GPT-5",
        vendor: "OpenAI",
        model_picker_enabled: true,
        capabilities: {
          type: "chat",
          limits: { max_output_tokens: 128_000, vision: { max_prompt_images: 10 } },
          supports: { vision: true, reasoning_effort: ["low", "medium", "high"] },
        },
        supported_endpoints: ["/chat/completions", "/responses"],
      },
      {
        id: "gpt-5-codex",
        name: "GPT-5 Codex",
        capabilities: {
          type: "chat",
          limits: { max_output_tokens: 64_000 },
          supports: { vision: false, reasoning_effort: ["low", "medium"] },
        },
        supported_endpoints: ["/responses", "ws:/responses"],
      },
      { id: "gpt-5", name: "GPT-5 duplicate" },
      { id: "completion", name: "Completion", model_picker_enabled: false },
      { id: "internal", name: "Internal", vendor: "Experimental" },
      { id: "embed", name: "Embedding", capabilities: { type: "embeddings" } },
    ],
  });

  assertEquals(models.map((entry) => entry.id), ["gpt-5", "gpt-5-codex"]);
  assertEquals(models[0].displayName, "GPT-5");
  assertEquals(models[0].maxOutputTokens, 128_000);
  assertEquals(models[0].capabilities, { images: true });
  assertEquals(models[0].privateData, {
    reasoningEfforts: ["low", "medium", "high"],
    endpoint: "chat",
  });
  assertEquals(models[1].capabilities, { images: false });
  assertEquals(copilotModelData(models[1]), {
    reasoningEfforts: ["low", "medium"],
    endpoint: "responses",
    auto: false,
  });
});

Deno.test("model catalog falls back when every model has the picker flag off", () => {
  // GitHub 对非官方客户端把目录里所有模型都标成 picker=false（实测 40 个全 false）。
  // 严格档为空时必须回退，否则同步模型会报 "no usable models"。
  const models = parseCopilotModels({
    data: [
      {
        id: "gpt-5.6-luna",
        name: "GPT-5.6 Luna",
        vendor: "OpenAI",
        model_picker_enabled: false,
        capabilities: {
          type: "chat",
          limits: { max_output_tokens: 128_000 },
          supports: { reasoning_effort: ["low", "medium", "high"] },
        },
        supported_endpoints: ["/responses", "ws:/responses"],
      },
      {
        id: "gpt-4o-legacy",
        name: "GPT-4o legacy",
        vendor: "Azure OpenAI",
        model_picker_enabled: false,
        capabilities: { type: "chat" },
        supported_endpoints: [], // 无端点：宽松档也要排除
      },
      {
        id: "albatross",
        name: "Albatross",
        vendor: "Experimental",
        model_picker_enabled: false,
        capabilities: { type: "chat" },
        supported_endpoints: ["/responses"],
      },
      {
        id: "embedding",
        name: "Embedding",
        vendor: "Azure OpenAI",
        model_picker_enabled: false,
        capabilities: { type: "embeddings" },
        supported_endpoints: ["/chat/completions"],
      },
    ],
  });
  assertEquals(models.map((entry) => entry.id), ["gpt-5.6-luna"]);
  assertEquals(models[0].privateData, {
    reasoningEfforts: ["low", "medium", "high"],
    endpoint: "responses",
  });
});

Deno.test("Auto stands beside the models the account lists", async () => {
  const models = await copilotModels.list(
    { resource: snapshot(accountData(null)) },
    context({
      fetch: () => ({
        status: 200,
        headers: {},
        body: JSON.stringify({
          data: [{
            id: "gpt-5",
            name: "GPT-5",
            model_picker_enabled: true,
            capabilities: { type: "chat" },
          }],
        }),
      }),
    }),
  );
  assertEquals(models.map((entry) => entry.id), ["gpt-5", "auto"]);
  assertEquals(models[1], copilotAutoModel);
});

Deno.test("model data defaults to the chat endpoint when the catalog stays silent", () => {
  assertEquals(copilotModelData(model("gpt-4o")), {
    reasoningEfforts: [],
    endpoint: "chat",
    auto: false,
  });
  assertEquals(copilotModelData(model("gpt-4o", { endpoint: "nonsense" })), {
    reasoningEfforts: [],
    endpoint: "chat",
    auto: false,
  });
  assertEquals(copilotModelData(copilotAutoModel), {
    reasoningEfforts: [],
    endpoint: "chat",
    auto: true,
  });
});

Deno.test("model discovery reports upstream failures instead of inventing a model", async () => {
  await copilotModels
    .list({ resource: null }, context({}))
    .then(() => assert(false, "model discovery without an account should fail"), () => {});

  let failure: unknown = null;
  try {
    await copilotModels.list(
      { resource: snapshot(accountData(null)) },
      context({
        fetch: () => ({ status: 403, headers: {}, body: "no seat" }),
      }),
    );
  } catch (error) {
    failure = error;
  }
  assert(failure instanceof Error, "model discovery should surface the HTTP failure");
  assert(failure.message.includes("403"), `unexpected message: ${failure.message}`);
});

Deno.test("premium quota parsing drives the resource card and cooling", () => {
  const identity = parseCopilotUser({
    login: "octocat",
    copilot_plan: "business",
    quota_reset_date: "2026-10-01T00:00:00Z",
    quota_snapshots: {
      chat: { entitlement: 0, remaining: 0, percent_remaining: 100, unlimited: true },
      premium_interactions: { entitlement: 300, remaining: 120, percent_remaining: 40 },
    },
  }, 1_700_000_000_000);

  assertEquals(identity.login, "octocat");
  assertEquals(identity.quota.planLabel, "business");
  assertEquals(identity.quota.remaining, 120);
  assertEquals(identity.quota.entitlement, 300);
  assertEquals(identity.quota.remainingPercent, 40);
  assertEquals(identity.quota.limitReached, false);
  assertEquals(identity.quota.resetAtMs, Date.parse("2026-10-01T00:00:00Z"));

  const view = presentAccount(snapshot(accountData(identity.quota)));
  assertEquals(view.displayName, "octocat");
  assertEquals(view.description, "business");
  assertEquals(view.metrics, [{
    id: "premium-requests",
    label: { "en-US": "Premium requests", "zh-CN": "高级请求" },
    unit: "percent",
    value: 40,
    resetAtMs: Date.parse("2026-10-01T00:00:00Z"),
  }]);
});

Deno.test("unlimited plans report no quota metric and exhausted plans cool until reset", () => {
  const unlimited = parseCopilotUser({
    login: "octocat",
    quota_snapshots: { premium_interactions: { entitlement: 0, unlimited: true } },
  });
  assertEquals(unlimited.quota.remainingPercent, null);
  assertEquals(unlimited.quota.limitReached, false);
  assertEquals(presentAccount(snapshot(accountData(unlimited.quota))).metrics, undefined);

  const resetAtMs = 1_900_000_000_000;
  const exhausted = parseCopilotUser({
    login: "octocat",
    quota_reset_date_utc: new Date(resetAtMs).toISOString(),
    quota_snapshots: {
      premium_interactions: { entitlement: 300, remaining: 0, percent_remaining: 0 },
    },
  }, 1_700_000_000_000);
  assertEquals(exhausted.quota.limitReached, true);
  assertEquals(quotaState(exhausted.quota, 1_700_000_000_000), {
    status: "cooling",
    retryAtMs: resetAtMs,
    message: "Copilot premium requests are exhausted",
  });
  assertEquals(quotaState(exhausted.quota, resetAtMs + 1), { status: "ready" });
  assertEquals(quotaState(null), { status: "ready" });
});

Deno.test("quota exhaustion patches the resource into cooling", () => {
  const data: AccountData = {
    githubToken: "gho_github_token",
    displayName: "octocat",
    quota: quota(),
    session: null,
    autoSession: null,
  };
  const patch = quotaExhaustedPatch(data, 1_700_000_000_000);
  assertEquals(patch.privateData, { ...data, quota: quota({ remaining: 0, remainingPercent: 0, limitReached: true }) });
  assertEquals(patch.state, {
    status: "cooling",
    retryAtMs: Date.parse("2026-10-01T00:00:00Z"),
    message: "Copilot premium requests are exhausted",
  });

  // 重置时间已过:不再冷却。
  const stale = quotaExhaustedPatch(
    { ...data, quota: quota({ resetAtMs: 1_600_000_000_000 }) },
    1_700_000_000_000,
  );
  assertEquals(stale.privateData, {
    ...data,
    quota: quota({ remaining: 0, remainingPercent: 0, resetAtMs: null, limitReached: true }),
  });
  assert(stale.state?.status === "ready", "expired reset should be ready again");
});

Deno.test("credential import reads hosts.json and never exposes the token", async () => {
  const { credentials, warnings } = parseCredentialFiles([
    {
      name: "hosts.json",
      content: JSON.stringify({
        "github.com": { user: "octocat", oauth_token: "gho_imported" },
      }),
    },
    { name: "broken.json", content: "{not json" },
    { name: "empty.json", content: JSON.stringify({ logins: [] }) },
  ]);
  assertEquals(credentials, [{
    githubToken: "gho_imported",
    refreshToken: null,
    displayName: "octocat",
  }]);
  assertEquals(warnings, ["broken.json: not valid JSON", "empty.json: no GitHub token found"]);

  const identity: CopilotIdentity = { login: "octocat", quota: quota() };
  const draft = await credentialDraft(credentials[0], identity);
  assert(draft.key.startsWith("copilot:"), `unexpected key: ${draft.key}`);
  assertEquals(
    await credentialDraft(credentials[0], identity).then((other) => other.key),
    draft.key,
  );
  const other = await credentialDraft({ ...credentials[0], githubToken: "gho_other" }, null);
  assert(other.key !== draft.key, "different tokens must not share a resource key");
  assertEquals((other.privateData as Record<string, JsonValue>).displayName, "octocat");
  const view = presentAccount(snapshot(draft.privateData));
  assert(!JSON.stringify(view).includes("gho_imported"), "resource view exposed the GitHub token");
});

Deno.test("token exchange caches the session and honours the SKU api host", async () => {
  let calls = 0;
  const exchange = context({
    fetch: (url, init) => {
      calls += 1;
      assertEquals(url, "https://api.github.com/copilot_internal/v2/token");
      assertEquals(init?.headers?.["authorization"], "token gho_github_token");
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          token: "copilot-token-new",
          expires_at: 1_900_000_000,
          endpoints: { api: "https://api.business.githubcopilot.com/" },
        }),
      };
    },
  });
  const data: AccountData = {
    githubToken: "gho_github_token",
    displayName: "octocat",
    quota: null,
    session: session(1_000),
    autoSession: null,
  };
  const exchanged = await copilotSession(data, exchange);
  assertEquals(exchanged, {
    token: "copilot-token-new",
    apiBaseUrl: "https://api.business.githubcopilot.com",
    expiresAt: 1_900_000_000_000,
  });

  const cached = await copilotSession({ ...data, session: exchanged }, context({}));
  assertEquals(cached, exchanged);
  assertEquals(calls, 1);
});

Deno.test("token exchange maps missing Copilot access to an auth error", async () => {
  const result = await copilotSession({
    githubToken: "gho_github_token",
    displayName: "octocat",
    quota: null,
    session: null,
    autoSession: null,
  }, context({
    fetch: () => ({ status: 404, headers: {}, body: "not found" }),
  })).then(() => null, (error: unknown) => error);
  assert(result instanceof CopilotAuthError, `expected CopilotAuthError, received ${result}`);
  assert(
    (result as Error).message.includes("no Copilot access"),
    `unexpected message: ${(result as Error).message}`,
  );
});

Deno.test("device sign-in rejects accounts without Copilot access", async () => {
  let requestNumber = 0;
  const flow = context({
    fetch: (url) => {
      requestNumber += 1;
      if (requestNumber === 1) {
        assertEquals(url, "https://github.com/login/device/code");
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            device_code: "device-code",
            user_code: "ABCD-EFGH",
            verification_uri: "https://github.com/login/device",
            expires_in: 900,
            interval: 5,
          }),
        };
      }
      assertEquals(url, "https://github.com/login/oauth/access_token");
      return { status: 200, headers: {}, body: JSON.stringify({ access_token: "gho_fresh" }) };
    },
  });
  const begun = await copilotDeviceOAuth.begin(flow);
  const polled = await copilotDeviceOAuth.poll(
    begun.session,
    context({
      fetch: (url) => {
        requestNumber += 1;
        assertEquals(url, "https://api.github.com/copilot_internal/user");
        return { status: 404, headers: {}, body: "not found" };
      },
    }),
  );
  assertEquals(polled, {
    status: "failed",
    message: "Copilot account lookup failed (HTTP 404): this GitHub account has no Copilot access",
  });
  assertEquals(requestNumber, 3);
});

Deno.test("device sign-in treats HTTP 200 authorization_pending as pending, not missing token", async () => {
  let requestNumber = 0;
  const flow = context({
    fetch: (url) => {
      requestNumber += 1;
      if (requestNumber === 1) {
        assertEquals(url, "https://github.com/login/device/code");
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            device_code: "device-code",
            user_code: "ABCD-EFGH",
            verification_uri: "https://github.com/login/device",
            expires_in: 900,
            interval: 5,
          }),
        };
      }
      assertEquals(url, "https://github.com/login/oauth/access_token");
      // GitHub 返回 200 + authorization_pending（真实行为），不是 400。
      if (requestNumber === 2) {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({ error: "authorization_pending" }),
        };
      }
      return { status: 200, headers: {}, body: JSON.stringify({ access_token: "gho_fresh" }) };
    },
  });
  const begun = await copilotDeviceOAuth.begin(flow);
  const pending = await copilotDeviceOAuth.poll(begun.session, flow);
  assertEquals(pending, { status: "pending" });

  // 用户在网页确认后，第二次轮询拿到 token，并成功完成 Copilot 校验。
  const flow2 = context({
    fetch: (url) => {
      if (url === "https://github.com/login/oauth/access_token") {
        return { status: 200, headers: {}, body: JSON.stringify({ access_token: "gho_fresh" }) };
      }
      assertEquals(url, "https://api.github.com/copilot_internal/user");
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ login: "octocat", access_token: "gho_fresh" }),
      };
    },
  });
  const completed = await copilotDeviceOAuth.poll(begun.session, flow2);
  assert(completed.status === "completed", `expected completed, received ${completed.status}`);
});

Deno.test("invoke streams chat completions with reasoning effort and initiator headers", async () => {
  let requestBody = "";
  let requestHeaders: Record<string, string> = {};
  const events: ModelEvent[] = [];
  const result = await copilotProvider.invoke(
    {
      model: model("gpt-5", { reasoningEfforts: ["low", "medium", "high"], endpoint: "chat" }),
      resource: snapshot(accountData(null)),
      request: request(),
    },
    { emit: (event) => events.push(event) },
    context({
      stream: (url, init) => {
        assertEquals(url, `${API_BASE_URL}/chat/completions`);
        requestBody = init?.body ?? "";
        requestHeaders = init?.headers ?? {};
        return {
          status: 200,
          headers: {},
          lines: sse([
            'data: {"choices":[{"delta":{"content":"Hel"}}]}',
            'data: {"choices":[{"delta":{"content":"lo"}}]}',
            'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2,"prompt_tokens_details":{"cached_tokens":4}}}',
            "data: [DONE]",
          ]),
        };
      },
    }),
  );

  assert(result.status === "completed", `expected completed, received ${result.status}`);
  assert(result.patch !== undefined, "a successful call should persist the refreshed session");
  const body = JSON.parse(requestBody) as Record<string, unknown>;
  assertEquals(body.model, "gpt-5");
  assertEquals(body.reasoning_effort, "medium");
  assertEquals(body.stream, true);
  assert(!("service_tier" in body), "Copilot rejects service_tier");
  assertEquals(requestHeaders["authorization"], "Bearer copilot-token");
  assertEquals(requestHeaders["Copilot-Integration-Id"], "vscode-chat");
  assertEquals(requestHeaders["x-initiator"], "user");
  assert(
    !("Copilot-Vision-Request" in requestHeaders),
    "text-only requests must not claim vision",
  );
  assertEquals(events, [
    { type: "text-start" },
    { type: "text-delta", text: "Hel" },
    { type: "text-delta", text: "lo" },
    { type: "text-end" },
    {
      type: "usage",
      usage: {
        inputTokens: 10,
        outputTokens: 2,
        totalTokens: null,
        cacheReadTokens: 4,
        cacheWriteTokens: null,
        reasoningTokens: null,
      },
    },
    { type: "done", reason: "stop" },
  ]);
});

Deno.test("invoke drops unsupported efforts and flags agent turns with images", async () => {
  let requestBody = "";
  let requestHeaders: Record<string, string> = {};
  await copilotProvider.invoke(
    {
      model: model("gpt-5-mini", { reasoningEfforts: ["low"], endpoint: "chat" }),
      resource: snapshot(accountData(null)),
      request: request({
        reasoning: { enabled: true, effort: "xhigh" },
        messages: [
          { role: "user", content: [{ type: "text", text: "look" }] },
          {
            role: "assistant",
            text: "",
            thinking: "",
            replayState: null,
            toolCalls: [{ index: 0, callId: "call-1", name: "screenshot", arguments: {} }],
          },
          {
            role: "tool",
            callId: "call-1",
            name: "screenshot",
            content: "",
            isError: false,
            parts: [{ type: "image", mediaType: "image/png", dataBase64: "AAAA" }],
          },
        ],
      }),
    },
    { emit: () => {} },
    context({
      stream: (_url, init) => {
        requestBody = init?.body ?? "";
        requestHeaders = init?.headers ?? {};
        return {
          status: 200,
          headers: {},
          lines: sse(['data: {"choices":[{"delta":{},"finish_reason":"stop"}]}', "data: [DONE]"]),
        };
      },
    }),
  );

  const body = JSON.parse(requestBody) as Record<string, unknown>;
  assert(!("reasoning_effort" in body), "unsupported efforts must not reach the upstream");
  assertEquals(requestHeaders["x-initiator"], "agent");
  assertEquals(requestHeaders["Copilot-Vision-Request"], "true");
});

Deno.test("invoke routes responses-only models to the Responses API", async () => {
  let requestBody = "";
  const events: ModelEvent[] = [];
  const result = await copilotProvider.invoke(
    {
      model: model("gpt-5-codex", { reasoningEfforts: ["low", "high"], endpoint: "responses" }),
      resource: snapshot(accountData(null)),
      request: request(),
    },
    { emit: (event) => events.push(event) },
    context({
      stream: (url, init) => {
        assertEquals(url, `${API_BASE_URL}/responses`);
        requestBody = init?.body ?? "";
        return {
          status: 200,
          headers: {},
          lines: sse([
            'data: {"type":"response.output_text.delta","delta":"hi"}',
            'data: {"type":"response.completed","response":{"usage":{"input_tokens":5,"output_tokens":1,"total_tokens":6}}}',
          ]),
        };
      },
    }),
  );

  assert(result.status === "completed", `expected completed, received ${result.status}`);
  const body = JSON.parse(requestBody) as Record<string, unknown>;
  assertEquals(body.stream, true);
  assertEquals(body.reasoning, { summary: "auto", effort: "medium" });
  assert(!("service_tier" in body), "Copilot rejects service_tier");
  assertEquals(events, [
    { type: "text-start" },
    { type: "text-delta", text: "hi" },
    {
      type: "usage",
      usage: {
        inputTokens: 5,
        outputTokens: 1,
        totalTokens: 6,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        reasoningTokens: null,
      },
    },
    { type: "text-end" },
    { type: "done", reason: "stop" },
  ]);
});

Deno.test("Auto asks Copilot for the model and spends the session token", async () => {
  const calls: string[] = [];
  let requestUrl = "";
  let requestBody = "";
  let requestHeaders: Record<string, string> = {};
  const result = await copilotProvider.invoke(
    { model: copilotAutoModel, resource: snapshot(accountData(null)), request: request() },
    { emit: () => {} },
    context({
      fetch: (url, init) => {
        calls.push(`${init?.method ?? "GET"} ${url}`);
        if (url.endsWith("/models/session")) {
          assertEquals(init?.body, JSON.stringify({ auto_mode: { model_hints: ["auto"] } }));
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              session_token: "auto-session-token",
              selected_model: { id: "gpt-5-codex" },
              expires_at: 1_900_000_000,
            }),
          };
        }
        assertEquals(url, `${API_BASE_URL}/models`);
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            data: [{
              id: "gpt-5-codex",
              capabilities: { type: "chat" },
              supported_endpoints: ["/responses", "ws:/responses"],
            }],
          }),
        };
      },
      stream: (url, init) => {
        requestUrl = url;
        requestBody = init?.body ?? "";
        requestHeaders = init?.headers ?? {};
        return {
          status: 200,
          headers: {},
          lines: sse([
            'data: {"type":"response.output_text.delta","delta":"hi"}',
            'data: {"type":"response.completed","response":{"usage":{"input_tokens":5,"output_tokens":1,"total_tokens":6}}}',
          ]),
        };
      },
    }),
  );

  assert(result.status === "completed", `expected completed, received ${result.status}`);
  assertEquals(calls, [`POST ${API_BASE_URL}/models/session`, `GET ${API_BASE_URL}/models`]);
  // 选中的模型只在 Responses 上服务:调用落到 /responses,body 换成选中的模型。
  assertEquals(requestUrl, `${API_BASE_URL}/responses`);
  assertEquals((JSON.parse(requestBody) as Record<string, unknown>).model, "gpt-5-codex");
  assertEquals(requestHeaders["Copilot-Session-Token"], "auto-session-token");
  // Auto 没有目录声明的推理强度,强度参数不落到上游。
  assertEquals((JSON.parse(requestBody) as Record<string, unknown>).reasoning, {
    summary: "auto",
  });
  assertEquals((result.patch?.privateData as Record<string, unknown>).autoSession, {
    token: "auto-session-token",
    model: "gpt-5-codex",
    endpoint: "responses",
    expiresAt: 1_900_000_000_000,
  });
});

Deno.test("a live Auto session is reused until it expires", async () => {
  let requestBody = "";
  let requestHeaders: Record<string, string> = {};
  const live = await copilotProvider.invoke(
    {
      model: copilotAutoModel,
      resource: snapshot(accountData(null, session(), autoSession())),
      request: request(),
    },
    { emit: () => {} },
    context({
      // 会话还在有效期:不该再问 Copilot(fetch 缺席即断言)。
      stream: (_url, init) => {
        requestBody = init?.body ?? "";
        requestHeaders = init?.headers ?? {};
        return {
          status: 200,
          headers: {},
          lines: sse(['data: {"choices":[{"delta":{},"finish_reason":"stop"}]}', "data: [DONE]"]),
        };
      },
    }),
  );
  assert(live.status === "completed", `expected completed, received ${live.status}`);
  assertEquals((JSON.parse(requestBody) as Record<string, unknown>).model, "gpt-5");
  assertEquals(requestHeaders["Copilot-Session-Token"], "auto-session-token");
  assertEquals((live.patch?.privateData as Record<string, unknown>).autoSession, autoSession());

  let asked = 0;
  const expired = await copilotProvider.invoke(
    {
      model: copilotAutoModel,
      resource: snapshot(accountData(null, session(), autoSession({ expiresAt: 1_000 }))),
      request: request(),
    },
    { emit: () => {} },
    context({
      fetch: (url) => {
        asked += 1;
        if (url.endsWith("/models/session")) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              session_token: "fresh-auto-token",
              selected_model: "gpt-5-codex",
              expires_at: 1_900_000_000,
            }),
          };
        }
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            data: [{
              id: "gpt-5-codex",
              capabilities: { type: "chat" },
              supported_endpoints: ["/responses"],
            }],
          }),
        };
      },
      stream: (url, init) => {
        assertEquals(url, `${API_BASE_URL}/responses`);
        requestBody = init?.body ?? "";
        requestHeaders = init?.headers ?? {};
        return {
          status: 200,
          headers: {},
          lines: sse([
            'data: {"type":"response.output_text.delta","delta":"hi"}',
            'data: {"type":"response.completed","response":{"usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}}',
          ]),
        };
      },
    }),
  );
  assert(expired.status === "completed", `expected completed, received ${expired.status}`);
  assertEquals(asked, 2);
  assertEquals(requestHeaders["Copilot-Session-Token"], "fresh-auto-token");
  assertEquals((expired.patch?.privateData as Record<string, unknown>).autoSession, {
    token: "fresh-auto-token",
    model: "gpt-5-codex",
    endpoint: "responses",
    expiresAt: 1_900_000_000_000,
  });
});

Deno.test("a refused Auto session lands on the account", async () => {
  const result = await copilotProvider.invoke(
    { model: copilotAutoModel, resource: snapshot(accountData(null)), request: request() },
    { emit: () => {} },
    context({
      fetch: () => ({ status: 401, headers: {}, body: "bad credentials" }),
    }),
  );
  assert(result.status === "resource-error", `expected resource-error, received ${result.status}`);
  assertEquals(result.patch.state, {
    status: "invalid",
    message: "Copilot Auto session failed (HTTP 401): bad credentials",
  });
});

Deno.test("invoke maps expired authorization and exhausted quota to resource errors", async () => {
  const invalid = await copilotProvider.invoke(
    {
      model: model("gpt-5"),
      resource: snapshot(accountData(null)),
      request: request(),
    },
    { emit: () => {} },
    context({
      stream: () => ({ status: 401, headers: {}, lines: sse(["unauthorized"]) }),
    }),
  );
  assert(invalid.status === "resource-error", `expected resource-error, received ${invalid.status}`);
  assertEquals(invalid.patch.state, {
    status: "invalid",
    message: "Copilot authorization expired; sign in again",
  });

  const exhausted = await copilotProvider.invoke(
    {
      model: model("gpt-5"),
      resource: snapshot(accountData(quota())),
      request: request(),
    },
    { emit: () => {} },
    context({
      stream: () => ({
        status: 429,
        headers: {},
        lines: sse(['{"error":{"message":"You have exceeded your premium request quota"}}']),
      }),
    }),
  );
  assert(
    exhausted.status === "resource-error",
    `expected resource-error, received ${exhausted.status}`,
  );
  assert(
    exhausted.patch.state?.status === "cooling",
    "quota exhaustion should cool the resource",
  );
  assertEquals(
    (exhausted.patch.privateData as { quota: AccountQuota }).quota.remainingPercent,
    0,
  );

  const rateLimited = await copilotProvider.invoke(
    {
      model: model("gpt-5"),
      resource: snapshot(accountData(quota())),
      request: request(),
    },
    { emit: () => {} },
    context({
      stream: () => ({
        status: 429,
        headers: {},
        lines: sse(['{"error":{"message":"Too many requests"}}']),
      }),
    }),
  );
  assertEquals(rateLimited, {
    status: "request-error",
    message: 'HTTP 429: {"error":{"message":"Too many requests"}}',
  });
});

Deno.test("invoke refuses to run without an account", async () => {
  const result = await copilotProvider.invoke(
    { model: model("gpt-5"), resource: null, request: request() },
    { emit: () => {} },
    context({}),
  );
  assertEquals(result, {
    status: "request-error",
    message: "add a Copilot account before calling Copilot",
  });
});
