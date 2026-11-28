import { defineProviderPlugin } from "cursor-byok:plugin";
import { signInMethod } from "./oauth.ts";
import { workBuddyProvider } from "./provider.ts";
import { credentialImport, presentAccount, refreshAccount } from "./resources.ts";
import { WORKBUDDY_SITES } from "./sites.ts";

// 两个站点各是一条装配线:提供方与资源同名同源,只差端点与账号表。
export default defineProviderPlugin({
  providers: WORKBUDDY_SITES.map(workBuddyProvider),
  resources: WORKBUDDY_SITES.map((site) => ({
    type: site.resourceType,
    displayName: site.resourceName,
    add: [signInMethod(site)],
    import: credentialImport(site),
    present: (resource) => presentAccount(site, resource),
    refresh: (resource, context) => refreshAccount(site, resource, context),
  })),
});
