/**
 * k9o-zendesk — Zendesk OAuth 2.0 helpers.
 *
 * Zendesk uses per-subdomain OAuth 2.0 authorization-code flow against:
 *   GET  https://{subdomain}.zendesk.com/oauth/authorizations/new
 *   POST https://{subdomain}.zendesk.com/oauth/tokens
 *
 * Tokens are long-lived (no expiry, no refresh token). Scopes are
 * space-separated on the wire (e.g. "read write").
 *
 * Error responses use HTTP 4xx with JSON body { error, description }.
 */

import type { ExtensionClient } from "@k9o/extension-runtime";

export type OAuthConfig = {
  /** Zendesk OAuth client_id from Admin > Apps and Integrations > APIs > Zendesk API */
  clientId: string;
  /** Zendesk OAuth client_secret */
  clientSecret: string;
  /** K9O-side redirect URI registered in the Zendesk OAuth client */
  redirectUri: string;
  /** Scopes list, e.g. ["read", "write"]; space-separated on the wire */
  scopes: string[];
  /** Zendesk account subdomain, e.g. "acme" for acme.zendesk.com */
  subdomain: string;
};

export type OAuthTokens = {
  /** Long-lived Zendesk OAuth access token */
  accessToken: string;
  /** Token type — "Bearer" */
  tokenType: string;
  /** Granted scopes string from Zendesk (may differ from requested) */
  scope: string;
  /** Subdomain associated with this token — stored for outbound API calls */
  subdomain: string;
};

/**
 * authorizationUrl — build the per-subdomain Zendesk OAuth authorize redirect URL.
 *
 * `state` is caller-supplied for CSRF protection.
 */
export function authorizationUrl(config: OAuthConfig, state: string): string {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    scope: config.scopes.join(" "),
    state,
  });
  return `https://${config.subdomain}.zendesk.com/oauth/authorizations/new?${params.toString()}`;
}

/**
 * exchangeCode — exchange authorization code for an access token.
 *
 * Zendesk returns HTTP 4xx with { error, description } on failure (NOT 200+body.error).
 * Zendesk does NOT issue refresh tokens — tokens are long-lived.
 */
export async function exchangeCode(
  config: OAuthConfig,
  code: string,
  k9o: ExtensionClient,
): Promise<OAuthTokens> {
  const tokenUrl = `https://${config.subdomain}.zendesk.com/oauth/tokens`;

  const params = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: config.clientId,
    client_secret: config.clientSecret,
    code,
    redirect_uri: config.redirectUri,
    scope: config.scopes.join(" "),
  });

  const response = await k9o.fetch(tokenUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: params.toString(),
  });

  if (!response.ok) {
    let errMsg = `Zendesk OAuth token exchange HTTP failed (${response.status})`;
    try {
      const errBody = (await response.json()) as Record<string, unknown>;
      const err = String(errBody["error"] ?? "");
      const desc = String(errBody["description"] ?? "");
      if (err) errMsg += `: ${err}${desc ? ` — ${desc}` : ""}`;
    } catch {
      // body unreadable — use plain status
    }
    throw new Error(errMsg);
  }

  const raw = (await response.json()) as Record<string, unknown>;
  return parseTokenResponse(raw, config.subdomain);
}

function parseTokenResponse(raw: Record<string, unknown>, subdomain: string): OAuthTokens {
  const accessToken = String(raw["access_token"] ?? "");
  if (!accessToken) {
    throw new Error("Zendesk OAuth response missing access_token.");
  }
  return {
    accessToken,
    tokenType: String(raw["token_type"] ?? "Bearer"),
    scope: String(raw["scope"] ?? ""),
    subdomain,
  };
}
