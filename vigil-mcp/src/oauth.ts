/**
 * "Sign in with Google" for MCP clients.
 *
 * vigil-mcp is the OAuth 2.1 authorization server that MCP clients (Claude, Cursor, ...)
 * talk to. Its /authorize step sends the user to Google — built the same way as the
 * Vigil API's getGmailConsentUrl (OAuth2 client + generateAuthUrl) — and the Google
 * account the user picks decides whose mailbox the tools read:
 *
 *   client -> /authorize -> Google sign-in -> /oauth/google/callback
 *          -> Vigil signInWithGoogle(idToken) -> Vigil JWT (sealed into the MCP code/token)
 *          -> client redirect_uri?code=... -> /token -> access token -> POST /mcp
 */
import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import { OAuth2Client } from "google-auth-library";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import {
  InvalidGrantError,
  InvalidTokenError,
  UnsupportedGrantTypeError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthClientInformationFull, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { Sealer, shortHash } from "./seal.js";
import { VigilApiError, VigilClient } from "./vigilClient.js";

export const GOOGLE_CALLBACK_PATH = "/oauth/google/callback";
const PENDING_TTL = 10 * 60; // user has 10 minutes to finish Google sign-in
const CODE_TTL = 5 * 60;
const DEFAULT_TOKEN_TTL = 7 * 24 * 3600;

export interface GoogleOAuthConfig {
  clientId: string;
  clientSecret: string;
  /** Test-only overrides of Google's endpoints. */
  authBaseUrl?: string;
  tokenUrl?: string;
}

interface PendingSignIn {
  cid: string; // hash of the MCP client_id
  redirectUri: string;
  codeChallenge: string;
  state?: string;
  scopes?: string[];
  resource?: string;
}

interface CodePayload extends Omit<PendingSignIn, "state"> {
  exp?: number;
  jti: string;
  vigilJwt: string;
  email?: string;
}

interface AccessPayload {
  cid: string;
  vigilJwt: string;
  email?: string;
  scopes?: string[];
  resource?: string;
}

/** Reads the claims of a JWT without verifying it (the Vigil API verifies it on every call). */
export function jwtClaims(jwt: string): { exp?: number; email?: string } {
  try {
    return JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString("utf8"));
  } catch {
    return {};
  }
}

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export class VigilOAuthProvider implements OAuthServerProvider {
  private readonly usedCodes = new Map<string, number>();

  constructor(
    private readonly sealer: Sealer,
    private readonly google: GoogleOAuthConfig,
    private readonly publicUrl: URL,
    private readonly graphqlUrl: string,
  ) {}

  private googleClient(): OAuth2Client {
    return new OAuth2Client({
      clientId: this.google.clientId,
      clientSecret: this.google.clientSecret,
      redirectUri: new URL(GOOGLE_CALLBACK_PATH, this.publicUrl).href,
      endpoints: {
        ...(this.google.authBaseUrl ? { oauth2AuthBaseUrl: this.google.authBaseUrl } : {}),
        ...(this.google.tokenUrl ? { oauth2TokenUrl: this.google.tokenUrl } : {}),
      },
    });
  }

  // Registered clients live inside their own (sealed) client_id, so nothing is stored.
  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      getClient: (clientId) => {
        const data = this.sealer.unseal<Omit<OAuthClientInformationFull, "client_id">>("client", clientId);
        return data ? ({ ...data, client_id: clientId } as OAuthClientInformationFull) : undefined;
      },
      registerClient: (client) => {
        const issuedAt = Math.floor(Date.now() / 1000);
        const info = { ...client, client_id_issued_at: issuedAt };
        return { ...info, client_id: this.sealer.seal("client", info) } as OAuthClientInformationFull;
      },
    };
  }

  /** Step 1: the MCP client sent the user here; forward them to Google sign-in. */
  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const pending: PendingSignIn = {
      cid: shortHash(client.client_id),
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      state: params.state,
      scopes: params.scopes,
      resource: params.resource?.href,
    };
    const url = this.googleClient().generateAuthUrl({
      scope: ["openid", "email", "profile"],
      prompt: "select_account", // let the user choose which Gmail account
      state: this.sealer.seal("pending", pending, PENDING_TTL),
    });
    res.redirect(302, url);
  }

  /** Step 2: Google redirects back here after the user signs in. */
  handleGoogleCallback = async (req: Request, res: Response): Promise<void> => {
    const pending = this.sealer.unseal<PendingSignIn>("pending", String(req.query.state ?? ""));
    if (!pending) {
      res.status(400).type("html").send(page("Sign-in expired", "Please go back to your app and connect again."));
      return;
    }
    const back = (params: Record<string, string>) => {
      const url = new URL(pending.redirectUri);
      for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
      if (pending.state) url.searchParams.set("state", pending.state);
      res.redirect(302, url.href);
    };

    if (req.query.error || !req.query.code) {
      back({ error: "access_denied", error_description: "Google sign-in was cancelled" });
      return;
    }

    let idToken: string | undefined;
    try {
      const { tokens } = await this.googleClient().getToken(String(req.query.code));
      idToken = tokens.id_token ?? undefined;
    } catch (err) {
      console.error("Google token exchange failed:", (err as Error).message);
    }
    if (!idToken) {
      res.status(502).type("html").send(page("Google sign-in failed", "Please go back to your app and try again."));
      return;
    }

    let vigilJwt: string;
    try {
      vigilJwt = await new VigilClient(this.graphqlUrl, "").signInWithGoogle(idToken);
    } catch (err) {
      const msg = err instanceof VigilApiError ? err.message : "Could not reach Vigil.";
      res.status(403).type("html").send(page("Could not connect Vigil", msg));
      return;
    }

    const code: CodePayload = {
      jti: randomUUID(),
      cid: pending.cid,
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      scopes: pending.scopes,
      resource: pending.resource,
      vigilJwt,
      email: jwtClaims(vigilJwt).email,
    };
    back({ code: this.sealer.seal("code", code, CODE_TTL) });
  };

  private readCode(client: OAuthClientInformationFull, authorizationCode: string): CodePayload {
    const code = this.sealer.unseal<CodePayload>("code", authorizationCode);
    if (!code || code.cid !== shortHash(client.client_id)) {
      throw new InvalidGrantError("Invalid or expired authorization code");
    }
    return code;
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string) {
    return this.readCode(client, authorizationCode).codeChallenge;
  }

  /** Step 3: the client swaps the code (+ PKCE verifier, checked by the SDK) for an access token. */
  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
  ): Promise<OAuthTokens> {
    const code = this.readCode(client, authorizationCode);
    if (redirectUri && redirectUri !== code.redirectUri) {
      throw new InvalidGrantError("redirect_uri does not match the authorization request");
    }
    this.markUsed(code.jti, code.exp ?? 0);

    const now = Math.floor(Date.now() / 1000);
    const jwtExp = jwtClaims(code.vigilJwt).exp ?? now + DEFAULT_TOKEN_TTL;
    const ttl = Math.max(60, jwtExp - now);
    const access: AccessPayload = {
      cid: code.cid,
      vigilJwt: code.vigilJwt,
      email: code.email,
      scopes: code.scopes,
      resource: code.resource,
    };
    return {
      access_token: this.sealer.seal("access", access, ttl),
      token_type: "Bearer",
      expires_in: ttl,
      scope: code.scopes?.join(" "),
    };
  }

  async exchangeRefreshToken(): Promise<OAuthTokens> {
    throw new UnsupportedGrantTypeError("Refresh tokens are not issued; sign in with Google again.");
  }

  /** Every POST /mcp: turn the bearer token back into the user's Vigil JWT. */
  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const access = this.sealer.unseal<AccessPayload>("access", token);
    if (!access) throw new InvalidTokenError("Invalid or expired access token");
    return {
      token,
      clientId: access.cid,
      scopes: access.scopes ?? [],
      expiresAt: access.exp,
      resource: access.resource ? new URL(access.resource) : undefined,
      extra: { vigilJwt: access.vigilJwt, email: access.email },
    };
  }

  /** Codes are single-use within their 5-minute life (per process). */
  private markUsed(jti: string, exp: number) {
    const now = Date.now() / 1000;
    for (const [id, e] of this.usedCodes) if (e < now) this.usedCodes.delete(id);
    if (this.usedCodes.has(jti)) throw new InvalidGrantError("Authorization code already used");
    this.usedCodes.set(jti, exp);
  }
}

function page(title: string, message: string) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.5rem;color:#222}
h1{font-size:1.3rem}p{line-height:1.5;color:#444}</style></head>
<body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></body></html>`;
}
