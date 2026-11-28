import { defineProviderPlugin } from "cursor-byok:plugin";
import { copilotDeviceOAuth } from "./oauth.ts";
import { copilotProvider } from "./provider.ts";
import { credentialImport, presentAccount, refreshAccount, RESOURCE_TYPE } from "./resources.ts";

export default defineProviderPlugin({
  providers: [copilotProvider],
  resources: [{
    type: RESOURCE_TYPE,
    displayName: { "en-US": "Copilot accounts", "zh-CN": "Copilot 账号" },
    add: [copilotDeviceOAuth],
    import: credentialImport,
    present: presentAccount,
    refresh: refreshAccount,
  }],
});
