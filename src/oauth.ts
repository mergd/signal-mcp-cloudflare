import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { tokenMatches } from "./auth";
import { OWNER_ACCOUNT, resourceUrl } from "./config";
import { handleMcp, readProps } from "./mcp";
import { handleDefault } from "./routes";

const apiHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handleMcp(request, env, ctx, readProps(ctx));
  },
};

const defaultHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    return handleDefault(request, env);
  },
};

export function oauthProvider(env: Env): OAuthProvider<Env> {
  const resource = resourceUrl(env);
  return new OAuthProvider({
    apiRoute: "/mcp",
    apiHandler,
    defaultHandler,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    scopesSupported: ["mcp:read", "mcp:write", "offline_access"],
    requiredScopes: ["mcp:read"],
    allowPrivateUseRedirectUris: true,
    clientIdMetadataDocumentEnabled: true,
    resourceMetadata: {
      resource,
      resource_name: "Signal & WhatsApp MCP",
    },
    resolveExternalToken: async ({ token }) => {
      if (!env.MCP_AUTH_TOKEN || !(await tokenMatches(token, env.MCP_AUTH_TOKEN))) return null;
      return {
        audience: resource,
        props: { userId: OWNER_ACCOUNT, scope: ["mcp:read", "mcp:write", "offline_access"] },
      };
    },
  });
}
