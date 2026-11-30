import { OAuthProvider, type OAuthProviderOptions } from "@cloudflare/workers-oauth-provider";

import { verifyToken } from "./auth/token";
import { authorize } from "./http/authorize";
import { html, page } from "./http/layout";
import { SignalMcp } from "./mcp/agent";
import { canonicalResource } from "./signal/schedule";

const mcpHandler = SignalMcp.serve("/mcp", { binding: "MCP_OBJECT" });

const providers = new Map<string, OAuthProvider<Env>>();

export function oauthProvider(request: Request, env: Env): OAuthProvider<Env> {
  const resource = canonicalResource(request.url, env.PUBLIC_BASE_URL);
  const cached = providers.get(resource);
  if (cached) return cached;
  const options: OAuthProviderOptions<Env> = {
    apiHandlers: { "/mcp": mcpHandler },
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/token",
    clientRegistrationEndpoint: "/register",
    scopesSupported: ["signal", "offline_access"],
    requiredScopes: ["signal"],
    clientIdMetadataDocumentEnabled: true,
    allowPrivateUseRedirectUris: true,
    resourceMetadata: {
      resource,
      resource_name: "Signal MCP",
    },
    resolveExternalToken: async ({ token, env: tokenEnv, request: tokenRequest }) => {
      if (!(await verifyToken(token, tokenEnv.API_TOKEN ?? ""))) return null;
      return {
        props: { userId: "owner", auth: "bearer" },
        audience: canonicalResource(tokenRequest.url, tokenEnv.PUBLIC_BASE_URL),
      };
    },
    defaultHandler: {
      async fetch(incoming, handlerEnv) {
        const url = new URL(incoming.url);
        if (url.pathname === "/authorize") return authorize(incoming, handlerEnv);
        if (url.pathname === "/") {
          return html(
            page(
              "Signal MCP",
              `<h1>Signal MCP</h1>
               <p>Remote MCP endpoint: <span class="uri">/mcp</span></p>
               <p>Link a device at <span class="uri">/link</span> after you set the access token.</p>`,
            ),
          );
        }
        return new Response("Not found", { status: 404 });
      },
    },
  };
  const provider = new OAuthProvider(options);
  providers.set(resource, provider);
  return provider;
}
