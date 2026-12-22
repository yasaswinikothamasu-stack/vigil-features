#!/usr/bin/env node
/**
 * vigil-mcp — read-only MCP server for the Vigil GraphQL API.
 *
 * HTTP mode (default, for remote agents):  node dist/index.js
 *   POST /mcp     Streamable HTTP endpoint (stateless), protected by OAuth.
 *                 When a client connects, the user is sent to Google sign-in; the Google
 *                 account they pick decides whose mailbox the tools read.
 *   /authorize, /token, /register, /.well-known/*   OAuth endpoints (MCP auth spec)
 *   GET  /oauth/google/callback                     Google redirects here
 *   GET  /health                                    liveness probe
 *
 * stdio mode (local development):  node dist/index.js --stdio
 *   Uses the VIGIL_USER_TOKEN environment variable (a Vigil JWT).
 */
import { existsSync } from "node:fs";
import type { Request, Response } from "express";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createVigilMcpServer, SERVER_NAME, SERVER_VERSION } from "./server.js";
import { GOOGLE_CALLBACK_PATH, jwtClaims, VigilOAuthProvider } from "./oauth.js";
import { Sealer } from "./seal.js";
import { normalizeToken } from "./vigilClient.js";

if (existsSync(".env") && typeof process.loadEnvFile === "function") process.loadEnvFile(".env");

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    console.error(`${name} is required (see .env.example)`);
    process.exit(1);
  }
  return value;
}

function graphqlUrlFromEnv(): string {
  const url = required("VIGIL_API_URL").replace(/\/+$/, "");
  return url.endsWith("/graphql") ? url : `${url}/graphql`;
}

const graphqlUrl = graphqlUrlFromEnv();
const timeoutMs = Number(process.env.VIGIL_TIMEOUT_MS) || undefined;

async function runStdio() {
  const token = normalizeToken(process.env.VIGIL_USER_TOKEN);
  const server = createVigilMcpServer({ graphqlUrl, token, email: token ? jwtClaims(token).email : undefined, timeoutMs });
  await server.connect(new StdioServerTransport());
  // stdout is the protocol channel in stdio mode: log to stderr only.
  console.error(`${SERVER_NAME} ${SERVER_VERSION} on stdio -> ${graphqlUrl}`);
}

function methodNotAllowed(_req: Request, res: Response) {
  res.status(405).set("Allow", "POST").json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed: this server is stateless, use POST /mcp." },
    id: null,
  });
}

async function runHttp() {
  const host = process.env.HOST || "127.0.0.1";
  const port = Number(process.env.PORT) || 3333;
  const publicUrl = new URL(process.env.PUBLIC_URL?.trim() || `http://localhost:${port}`);
  const mcpUrl = new URL("/mcp", publicUrl);
  const allowedHosts = process.env.ALLOWED_HOSTS?.split(",").map((h) => h.trim()).filter(Boolean);

  const provider = new VigilOAuthProvider(
    new Sealer(required("MCP_AUTH_SECRET")),
    {
      clientId: required("GOOGLE_CLIENT_ID"),
      clientSecret: required("GOOGLE_CLIENT_SECRET"),
      authBaseUrl: process.env.GOOGLE_OAUTH_AUTH_URL, // test-only overrides
      tokenUrl: process.env.GOOGLE_OAUTH_TOKEN_URL,
    },
    publicUrl,
    graphqlUrl,
    timeoutMs,
  );

  const app = createMcpExpressApp({ host, allowedHosts: allowedHosts?.length ? allowedHosts : undefined });
  app.set("trust proxy", 1); // behind Render's proxy: rate limits use the real client IP

  app.get("/health", (_req, res) => {
    res.json({ status: "ok", name: SERVER_NAME, version: SERVER_VERSION });
  });

  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: publicUrl,
      resourceServerUrl: mcpUrl,
      resourceName: "Vigil",
      scopesSupported: ["vigil.read"],
      clientRegistrationOptions: { clientIdGeneration: false, clientSecretExpirySeconds: 0 },
    }),
  );
  app.get(GOOGLE_CALLBACK_PATH, provider.handleGoogleCallback);

  const bearer = requireBearerAuth({
    verifier: provider,
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl),
  });

  // Browser-based MCP clients (e.g. the VAM web app) first POST /mcp without a token to read the
  // 401 + WWW-Authenticate header that points at the OAuth metadata. Without CORS the browser blocks
  // that call and the client only reports "Failed to fetch". The token itself is the auth, so any origin is fine.
  app.use("/mcp", (req, res, next) => {
    res.set({
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, GET, DELETE, OPTIONS",
      "Access-Control-Allow-Headers":
        req.get("Access-Control-Request-Headers") || "Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id",
      "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id, Mcp-Protocol-Version",
      "Access-Control-Max-Age": "86400",
    });
    if (req.get("Access-Control-Request-Private-Network")) res.set("Access-Control-Allow-Private-Network", "true");
    if (req.method === "OPTIONS") {
      res.sendStatus(204);
      return;
    }
    next();
  });

  app.post("/mcp", bearer, async (req, res) => {
    const extra = (req.auth?.extra ?? {}) as { vigilJwt?: string; email?: string };
    // Stateless: a fresh server + transport per request, bound to this caller's mailbox.
    const server = createVigilMcpServer({ graphqlUrl, token: extra.vigilJwt, email: extra.email, timeoutMs });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error("MCP request failed:", err);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
      }
    }
  });
  app.get("/mcp", methodNotAllowed);
  app.delete("/mcp", methodNotAllowed);

  app.listen(port, host, () => {
    console.log(`${SERVER_NAME} ${SERVER_VERSION} on ${mcpUrl.href} (listening ${host}:${port}) -> ${graphqlUrl}`);
  });
}

if (process.argv.includes("--stdio")) {
  runStdio().catch((err) => {
    console.error(err);
    process.exit(1);
  });
} else {
  runHttp().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
