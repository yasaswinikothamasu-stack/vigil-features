/**
 * "Sign in with Google" for MCP clients.
 *
 * vigil-mcp is the OAuth 2.1 authorization server that MCP clients (Claude, Cursor, ...)
 * talk to. Its /authorize step sends the user to Google — built the same way as the
 * Vigil API's getGmailConsentUrl (OAuth2 client + generateAuthUrl) — and the Google
 * account the user picks decides whose mailbox the tools read:
 *
 *   client -> /authorize (what Vigil reads and why) -> Google sign-in -> /oauth/google/callback
 *          -> Vigil signInWithGoogle(idToken) -> Vigil JWT (sealed into the MCP access token)
 *          -> client redirect_uri?code=... -> /token -> access token -> POST /mcp
 */
import { randomBytes } from "node:crypto";
import type { Request, Response } from "express";
import { OAuth2Client } from "google-auth-library";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import {
  InvalidGrantError,
  InvalidTokenError,
  InvalidScopeError,
  InvalidTargetError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthClientInformationFull, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { sendConsentPage } from "./consentPage.js";
import { sendMessagePage } from "./messagePage.js";
import { Sealer, shortHash } from "./seal.js";
import { VigilApiError, VigilClient } from "./vigilClient.js";

export const GOOGLE_CALLBACK_PATH = "/oauth/google/callback";
const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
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
  expiresAt: number; // ms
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

/** What a client_id carries. Short keys and only what is checked later: some clients reject long ids. */
interface SealedClient {
  r: string[]; // redirect_uris
  s?: string; // client_secret
  e?: number; // client_secret_expires_at
}

/** The client's own address, carrying the result of the sign-in. */
function clientUrl({ redirectUri, state }: PendingSignIn, params: Record<string, string>): string {
  const url = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  if (state) url.searchParams.set("state", state);
  return url.href;
}

/** Reads the claims of a JWT without verifying it (the Vigil API verifies it on every call). */
export function jwtClaims(jwt: string): { exp?: number; email?: string } {
  try {
    return JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString("utf8"));
  } catch {
    return {};
  }
}

export class VigilOAuthProvider implements OAuthServerProvider {
  /**
   * Codes waiting to be exchanged. They are kept in memory, not sealed like everything else, because
   * some clients reject long codes. A restart in the seconds before the exchange means signing in again.
   */
  private readonly codes = new Map<string, CodePayload>();

  constructor(
    private readonly sealer: Sealer,
    private readonly google: GoogleOAuthConfig,
    private readonly publicUrl: URL,
    private readonly graphqlUrl: string,
    private readonly timeoutMs?: number,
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
        const data = this.sealer.unseal<SealedClient | Omit<OAuthClientInformationFull, "client_id">>("client", clientId);
        if (!data) return undefined;
        // Ids issued before SealedClient hold the full registration; they stay valid.
        if (!("r" in data)) return { ...data, client_id: clientId };
        return {
          client_id: clientId,
          redirect_uris: data.r,
          client_secret: data.s,
          client_secret_expires_at: data.e,
        };
      },
      registerClient: (client) => {
        const sealed: SealedClient = {
          r: client.redirect_uris,
          s: client.client_secret,
          e: client.client_secret_expires_at,
        };
        return {
          ...client,
          client_id_issued_at: Math.floor(Date.now() / 1000),
          client_id: this.sealer.seal("client", sealed),
        };
      },
    };
  }

  /** Step 1: the MCP client sent the user here; explain what Vigil reads, then on to Google sign-in. */
  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const pending: PendingSignIn = {
      cid: shortHash(client.client_id),
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      state: params.state,
      scopes: params.scopes,
      resource: params.resource?.href,
    };
    // Reading this and Google's screens takes the user a while: use that time to wake the API.
    new VigilClient(this.graphqlUrl, "", this.timeoutMs).wake();
    const app = new URL(params.redirectUri);
    sendConsentPage(res, {
      appName: app.host || app.protocol.replace(":", ""),
      continueUrl: this.googleSignInUrl(this.sealer.seal("pending", pending, PENDING_TTL)),
      cancelUrl: clientUrl(pending, { error: "access_denied", error_description: "The user cancelled" }),
    });
  }

  private googleSignInUrl(state: string): string {
    return this.googleClient().generateAuthUrl({
      scope: ["openid", "email", "profile", GMAIL_SCOPE],
      access_type: "offline", // Vigil keeps syncing the mailbox after this sign-in
      prompt: "select_account consent", // pick the Gmail account; consent makes Google return a refresh token
      state,
    });
  }

  /** Google code -> ID token -> Vigil JWT. On failure sends the error page and returns undefined. */
  private async vigilSession(googleCode: string, res: Response): Promise<string | undefined> {
    let idToken: string | undefined;
    let refreshToken: string | undefined;
    let gmailGranted = false;
    try {
      const { tokens } = await this.googleClient().getToken(googleCode);
      idToken = tokens.id_token ?? undefined;
      refreshToken = tokens.refresh_token ?? undefined;
      gmailGranted = (tokens.scope ?? "").split(" ").includes(GMAIL_SCOPE);
    } catch (err) {
      console.error("Google token exchange failed:", (err as Error).message);
    }
    // Google lets the user untick Gmail on the consent screen and still continue.
    if (idToken && !gmailGranted) {
      sendMessagePage(res, 403, "Gmail access is needed", "Vigil can't read your mail without it. Connect again and tick the Gmail permission on Google's screen.");
      return undefined;
    }
    if (!idToken || !refreshToken) {
      sendMessagePage(res, 502, "Google sign-in failed", "Please go back to your app and try again.");
      return undefined;
    }
    try {
      return await new VigilClient(this.graphqlUrl, "", this.timeoutMs).signInWithGoogle(idToken, refreshToken);
    } catch (err) {
      const msg = err instanceof VigilApiError ? err.message : "Could not reach Vigil.";
      sendMessagePage(res, 403, "Could not connect Vigil", msg);
      return undefined;
    }
  }

  /**
   * Both tokens live as long as the Vigil JWT inside them: a refresh cannot outlast the Vigil session.
   * The refresh token is issued because some clients refuse a sign-in without one.
   */
  private issueTokens(access: AccessPayload): OAuthTokens {
    const now = Math.floor(Date.now() / 1000);
    const jwtExp = jwtClaims(access.vigilJwt).exp ?? now + DEFAULT_TOKEN_TTL;
    const ttl = jwtExp - now;
    if (ttl <= 0) throw new InvalidGrantError("The Vigil session has expired. Sign in with Google again.");
    return {
      access_token: this.sealer.seal("access", access, ttl),
      refresh_token: this.sealer.seal("refresh", access, ttl),
      token_type: "Bearer",
      expires_in: ttl,
      scope: access.scopes?.join(" "),
    };
  }

  /** Step 2: Google redirects back here after the user signs in. */
  handleGoogleCallback = async (req: Request, res: Response): Promise<void> => {
    const state = String(req.query.state ?? "");
    const pending = this.sealer.unseal<PendingSignIn>("pending", state);
    if (!pending) {
      sendMessagePage(res, 400, "Sign-in expired", "Please go back to your app and connect again.");
      return;
    }
    const back = (params: Record<string, string>) => res.redirect(302, clientUrl(pending, params));

    if (req.query.error || !req.query.code) {
      back({ error: "access_denied", error_description: "Google sign-in was cancelled" });
      return;
    }

    const vigilJwt = await this.vigilSession(String(req.query.code), res);
    if (!vigilJwt) return;

    const now = Date.now();
    for (const [key, { expiresAt }] of this.codes) if (expiresAt < now) this.codes.delete(key);
    const code = randomBytes(32).toString("base64url");
    this.codes.set(code, {
      expiresAt: now + CODE_TTL * 1000,
      cid: pending.cid,
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      scopes: pending.scopes,
      resource: pending.resource,
      vigilJwt,
      email: jwtClaims(vigilJwt).email,
    });
    back({ code });
  };

  private readCode(client: OAuthClientInformationFull, authorizationCode: string): CodePayload {
    const code = this.codes.get(authorizationCode);
    if (!code || code.expiresAt < Date.now() || code.cid !== shortHash(client.client_id)) {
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
    this.codes.delete(authorizationCode); // single use

    return this.issueTokens({
      cid: code.cid,
      vigilJwt: code.vigilJwt,
      email: code.email,
      scopes: code.scopes,
      resource: code.resource,
    });
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    const session = this.sealer.unseal<AccessPayload>("refresh", refreshToken);
    if (!session || session.cid !== shortHash(client.client_id)) {
      throw new InvalidGrantError("Invalid or expired refresh token");
    }
    if (scopes?.some((scope) => !session.scopes?.includes(scope))) {
      throw new InvalidScopeError("Cannot request more scopes than were granted");
    }
    if (resource && session.resource && resource.href !== session.resource) {
      throw new InvalidTargetError("resource does not match the original sign-in");
    }
    return this.issueTokens({
      cid: session.cid,
      vigilJwt: session.vigilJwt,
      email: session.email,
      scopes: scopes ?? session.scopes,
      resource: session.resource,
    });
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
}
