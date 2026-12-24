// End-to-end: fake Google + fake Vigil API <- vigil-mcp (HTTP, OAuth) <- official MCP client.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const MCP_PORT = 3399;
const MCP = `http://127.0.0.1:${MCP_PORT}`;
const PUBLIC_URL = `http://localhost:${MCP_PORT}`;
const CLIENT_REDIRECT = "http://localhost:9999/callback";

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const fakeJwt = (claims) => `${b64({ alg: "HS256" })}.${b64(claims)}.sig`;
const ALICE_JWT = fakeJwt({ id: "u1", email: "alice@gmail.com", exp: Math.floor(Date.now() / 1000) + 30 * 86400 });

// Google "code" -> Google ID token -> Vigil account
const GOOGLE_CODES = { "code-alice": "idtoken-alice", "code-stranger": "idtoken-stranger", "code-no-gmail": "idtoken-alice" };
const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";

const graphqlCalls = [];
let wakeCalls = 0;
let gatewayErrors = 0; // how many GraphQL calls to answer like a sleeping Render instance
let fake;
let mcpProc;

function startFakes() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        if (req.url === "/google/token") {
          const code = new URLSearchParams(raw).get("code");
          const id = GOOGLE_CODES[code];
          if (!id) {
            res.statusCode = 400;
            return res.end(JSON.stringify({ error: "invalid_grant" }));
          }
          return res.end(JSON.stringify({ access_token: "g", id_token: id, refresh_token: "refresh-" + code,
            scope: code === "code-no-gmail" ? "openid email profile" : `openid email profile ${GMAIL_SCOPE}`,
            expires_in: 3600, token_type: "Bearer" }));
        }
        if (req.url === "/health") {
          wakeCalls++;
          return res.end("{}");
        }
        if (gatewayErrors > 0) {
          gatewayErrors--;
          res.statusCode = 502;
          res.setHeader("content-type", "text/html");
          return res.end("<html>Bad Gateway</html>");
        }
        // Vigil GraphQL
        const body = JSON.parse(raw);
        graphqlCalls.push({ url: req.url, auth: req.headers.authorization, body });
        const q = body.query;
        if (q.includes("signInWithGoogle")) {
          if (body.variables.input.idToken === "idtoken-alice") {
            return res.end(JSON.stringify({ data: { signInWithGoogle: { token: ALICE_JWT } } }));
          }
          return res.end(JSON.stringify({ errors: [{ message: "No Vigil account for stranger@gmail.com. Sign up in Vigil with this email first." }] }));
        }
        if (req.headers.authorization !== ALICE_JWT) {
          res.statusCode = 500;
          return res.end(JSON.stringify({ errors: [{ message: "Invalid Session!!" }] }));
        }
        let data;
        if (q.includes("getImportantNotifications")) {
          data = { getImportantNotifications: importantNotifications };
        } else if (q.includes("getUniquegmails")) {
          data = { getUniquegmails: uniqueSenders };
        }
        res.end(JSON.stringify({ data }));
      });
    });
    srv.listen(0, "127.0.0.1", () => resolve(srv));
  });
}

// 30 senders in no useful order, one without a count; the API returns null when its query fails.
const SENDERS = Array.from({ length: 30 }, (_, i) => ({
  senderEmail: `s${i}@example.com`, senderName: `Sender ${i}`, emailCount: i === 4 ? null : (i * 7) % 30,
}));
let uniqueSenders = SENDERS;
const NOTIFICATIONS = { count: 1, notifications: [
  { senderEmail: "boss@corp.com", senderName: "Boss", subject: "Urgent", priorityScore: 90 },
] };
let importantNotifications = NOTIFICATIONS;

async function waitForHealth() {
  for (let i = 0; i < 300; i++) {
    try {
      if ((await fetch(`${MCP}/health`)).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("MCP server did not start");
}

const pkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};

async function register() {
  const r = await fetch(`${MCP}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "test", redirect_uris: [CLIENT_REDIRECT], token_endpoint_auth_method: "none" }),
  });
  assert.equal(r.status, 201);
  return (await r.json()).client_id;
}

const links = (html) => [...html.matchAll(/<a [^>]*href="([^"]+)"[^>]*>([^<]+)</g)]
  .map(([, href, text]) => ({ text, url: new URL(href.replaceAll("&amp;", "&").replaceAll("&#39;", "'")) }));
const linkTo = (html, text) => links(html).find((l) => l.text === text)?.url;

/** Runs /authorize and returns the page that explains what Vigil reads. */
async function openConsentPage(clientId, challenge) {
  const u = new URL(`${MCP}/authorize`);
  Object.entries({
    response_type: "code", client_id: clientId, redirect_uri: CLIENT_REDIRECT,
    code_challenge: challenge, code_challenge_method: "S256", state: "client-state",
  }).forEach(([k, v]) => u.searchParams.set(k, v));
  const r = await fetch(u, { redirect: "manual" });
  assert.equal(r.status, 200);
  return r.text();
}

/** Continues from that page: returns the Google sign-in URL behind its button. */
const startAuthorize = async (clientId, challenge) =>
  linkTo(await openConsentPage(clientId, challenge), "Continue to Google");

/** Simulates Google redirecting the browser back to vigil-mcp. */
const googleCallback = (googleUrl, params) =>
  fetch(`${MCP}/oauth/google/callback?${new URLSearchParams({ state: googleUrl.searchParams.get("state"), ...params })}`,
    { redirect: "manual" });

const tokenRequest = (params) =>
  fetch(`${MCP}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  });

/** Full "connect + sign in with Google" flow; returns the MCP access token. */
async function signInAs(googleCode) {
  const clientId = await register();
  const { verifier, challenge } = pkce();
  const googleUrl = await startAuthorize(clientId, challenge);
  const back = new URL((await googleCallback(googleUrl, { code: googleCode })).headers.get("location"));
  const code = back.searchParams.get("code");
  const r = await tokenRequest({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId, redirect_uri: CLIENT_REDIRECT });
  assert.equal(r.status, 200, await r.clone().text());
  return { ...(await r.json()), clientId, code, verifier };
}

async function connect(accessToken) {
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${MCP}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
  }));
  return client;
}

before(async () => {
  fake = await startFakes();
  const base = `http://127.0.0.1:${fake.address().port}`;
  mcpProc = spawn(process.execPath, [fileURLToPath(new URL("../dist/index.js", import.meta.url))], {
    env: {
      ...process.env,
      VIGIL_API_URL: base, // no /graphql: server must append it
      PORT: String(MCP_PORT), HOST: "127.0.0.1", PUBLIC_URL,
      MCP_AUTH_SECRET: "test-secret-test-secret-test-secret-1234",
      GOOGLE_CLIENT_ID: "google-client-id", GOOGLE_CLIENT_SECRET: "google-secret",
      GOOGLE_OAUTH_AUTH_URL: `${base}/google/auth`, GOOGLE_OAUTH_TOKEN_URL: `${base}/google/token`,
    },
    stdio: ["ignore", "inherit", "inherit"],
  });
  await waitForHealth();
});

after(() => {
  mcpProc?.kill();
  fake?.close();
});

test("unauthenticated /mcp returns 401 pointing to OAuth metadata", async () => {
  const r = await fetch(`${MCP}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(r.status, 401);
  assert.match(r.headers.get("www-authenticate"), /resource_metadata=".*oauth-protected-resource\/mcp"/);
  const meta = await (await fetch(`${MCP}/.well-known/oauth-protected-resource/mcp`)).json();
  assert.deepEqual(meta.authorization_servers.map((s) => s.replace(/\/$/, "")), [PUBLIC_URL]);
  const as = await (await fetch(`${MCP}/.well-known/oauth-authorization-server`)).json();
  assert.equal(as.authorization_endpoint, `${PUBLIC_URL}/authorize`);
});

test("/authorize sends the user to Google sign-in with account picker", async () => {
  const googleUrl = await startAuthorize(await register(), pkce().challenge);
  assert.equal(googleUrl.pathname, "/google/auth");
  assert.equal(googleUrl.searchParams.get("client_id"), "google-client-id");
  assert.equal(googleUrl.searchParams.get("redirect_uri"), `${PUBLIC_URL}/oauth/google/callback`);
  assert.equal(googleUrl.searchParams.get("scope"), `openid email profile ${GMAIL_SCOPE}`);
  assert.equal(googleUrl.searchParams.get("access_type"), "offline");
  assert.equal(googleUrl.searchParams.get("prompt"), "select_account consent");
});

test("before Google, a page says what Vigil reads, why, and which app receives it", async () => {
  const html = await openConsentPage(await register(), pkce().challenge);
  for (const text of ["Sender name", "Subject", "Date and time", "read or unread", "which ones are important", "content (body)"]) {
    assert.ok(html.includes(text), text);
  }
  assert.ok(html.includes(`<strong>${new URL(CLIENT_REDIRECT).host}</strong>`), "names the app being connected");
  const cancel = linkTo(html, "Cancel");
  assert.equal(cancel.origin + cancel.pathname, CLIENT_REDIRECT);
  assert.equal(cancel.searchParams.get("error"), "access_denied");
  assert.equal(cancel.searchParams.get("state"), "client-state");
});

test("after Google sign-in the tools read that user's mailbox", async () => {
  const { access_token, token_type, expires_in } = await signInAs("code-alice");
  assert.equal(token_type, "Bearer");
  assert.ok(expires_in > 29 * 86400);
  assert.ok(!access_token.includes(ALICE_JWT), "Vigil JWT must not be readable in the access token");

  const signIn = graphqlCalls.find((c) => c.body.query.includes("signInWithGoogle"));
  assert.equal(signIn.body.variables.input.idToken, "idtoken-alice");
  assert.equal(signIn.body.variables.input.gmailRefreshToken, "refresh-code-alice", "Gmail access is handed to Vigil");
  assert.equal(signIn.auth, undefined, "signInWithGoogle is public");

  const client = await connect(access_token);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(),
    ["get_connected_mailbox", "get_important_notifications", "get_unique_senders"]);
  for (const t of tools) assert.equal(t.annotations?.readOnlyHint, true);

  const who = await client.callTool({ name: "get_connected_mailbox", arguments: {} });
  assert.equal(JSON.parse(who.content[0].text).email, "alice@gmail.com");

  const n = await client.callTool({ name: "get_important_notifications", arguments: { limit: 5, minPriority: 50 } });
  assert.equal(JSON.parse(n.content[0].text).notifications[0].senderEmail, "boss@corp.com");
  const last = graphqlCalls.at(-1);
  assert.equal(last.url, "/graphql");
  assert.equal(last.auth, ALICE_JWT, "Vigil receives the bare JWT of the signed-in user");
  assert.deepEqual(last.body.variables, { input: { limit: 5, minPriority: 50 } });

  const s = await client.callTool({ name: "get_unique_senders", arguments: {} });
  assert.equal(JSON.parse(s.content[0].text).senders[0].emailCount, 29);
  assert.deepEqual(graphqlCalls.at(-1).body.variables, { input: { isEmail: true } });

  await client.close();
});

test("authorization code is single-use", async () => {
  const { code, verifier, clientId } = await signInAs("code-alice");
  const again = await tokenRequest({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId, redirect_uri: CLIENT_REDIRECT });
  assert.equal(again.status, 400);
  assert.equal((await again.json()).error, "invalid_grant");
});

test("wrong PKCE verifier is rejected", async () => {
  const clientId = await register();
  const { challenge } = pkce();
  const googleUrl = await startAuthorize(clientId, challenge);
  const code = new URL((await googleCallback(googleUrl, { code: "code-alice" })).headers.get("location")).searchParams.get("code");
  const r = await tokenRequest({ grant_type: "authorization_code", code, code_verifier: pkce().verifier, client_id: clientId, redirect_uri: CLIENT_REDIRECT });
  assert.equal(r.status, 400);
});

test("Google account with no Vigil user gets a clear error page", async () => {
  const googleUrl = await startAuthorize(await register(), pkce().challenge);
  const r = await googleCallback(googleUrl, { code: "code-stranger" });
  assert.equal(r.status, 403);
  assert.match(await r.text(), /No Vigil account for stranger@gmail\.com/);
});

test("cancelling Google sign-in returns access_denied to the client", async () => {
  const googleUrl = await startAuthorize(await register(), pkce().challenge);
  const back = new URL((await googleCallback(googleUrl, { error: "access_denied" })).headers.get("location"));
  assert.equal(back.origin + back.pathname, CLIENT_REDIRECT);
  assert.equal(back.searchParams.get("error"), "access_denied");
  assert.equal(back.searchParams.get("state"), "client-state");
});

test("forged or tampered tokens are rejected", async () => {
  const { access_token } = await signInAs("code-alice");
  const tampered = access_token.slice(0, -2) + (access_token.endsWith("AA") ? "BB" : "AA");
  for (const token of [tampered, ALICE_JWT]) {
    const r = await fetch(`${MCP}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(r.status, 401);
  }
  const bad = await fetch(`${MCP}/oauth/google/callback?state=forged&code=code-alice`, { redirect: "manual" });
  assert.equal(bad.status, 400);
});

test("GET /mcp is rejected (stateless server)", async () => {
  assert.equal((await fetch(`${MCP}/mcp`)).status, 405);
});

test("a standard MCP client discovers and completes the Google sign-in by itself", async () => {
  const { UnauthorizedError } = await import("@modelcontextprotocol/sdk/client/auth.js");
  const store = {};
  let authUrl;
  const authProvider = {
    get redirectUrl() { return CLIENT_REDIRECT; },
    get clientMetadata() {
      return { client_name: "sdk-client", redirect_uris: [CLIENT_REDIRECT], token_endpoint_auth_method: "none",
        grant_types: ["authorization_code"], response_types: ["code"] };
    },
    clientInformation: () => store.client,
    saveClientInformation: (c) => { store.client = c; },
    tokens: () => store.tokens,
    saveTokens: (t) => { store.tokens = t; },
    redirectToAuthorization: (url) => { authUrl = url; },
    saveCodeVerifier: (v) => { store.verifier = v; },
    codeVerifier: () => store.verifier,
  };
  const url = new URL(`${PUBLIC_URL}/mcp`); // as a real client would use it
  const transport = new StreamableHTTPClientTransport(url, { authProvider });
  await assert.rejects(new Client({ name: "sdk", version: "0" }).connect(transport), UnauthorizedError);

  // The "browser": client's authorize URL -> Google -> back to vigil-mcp -> client redirect
  const toGoogle = await fetch(authUrl.href.replace(PUBLIC_URL, MCP), { redirect: "manual" });
  const googleUrl = linkTo(await toGoogle.text(), "Continue to Google");
  assert.equal(googleUrl.pathname, "/google/auth");
  const back = new URL((await googleCallback(googleUrl, { code: "code-alice" })).headers.get("location"));
  await transport.finishAuth(back.searchParams.get("code"));

  const client = new Client({ name: "sdk", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(url, { authProvider }));
  const who = await client.callTool({ name: "get_connected_mailbox", arguments: {} });
  assert.equal(JSON.parse(who.content[0].text).email, "alice@gmail.com");
  await client.close();
});

test("unticking Gmail on Google's consent screen explains what is missing", async () => {
  const before = graphqlCalls.length;
  const r = await googleCallback(await startAuthorize(await register(), pkce().challenge), { code: "code-no-gmail" });
  assert.equal(r.status, 403);
  assert.match(await r.text(), /Gmail access is needed/);
  assert.equal(graphqlCalls.length, before, "nothing is sent to Vigil");
});

test("client ids are short enough for clients that limit their length", async () => {
  const r = await fetch(`${MCP}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Squrell VAM", redirect_uris: ["https://app.squrell.ai/oauth/callback"],
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none",
    }),
  });
  const { client_id, client_name } = await r.json();
  assert.ok(client_id.length <= 128, `client_id is ${client_id.length} characters`);
  assert.equal(client_name, "Squrell VAM", "the response still echoes the registration");
});

test("a client registered with a secret must present it", async () => {
  const r = await fetch(`${MCP}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "confidential", redirect_uris: [CLIENT_REDIRECT] }),
  });
  const { client_id, client_secret } = await r.json();
  assert.ok(client_secret);
  assert.ok(client_id.length <= 255, `client_id is ${client_id.length} characters`);
  const { verifier, challenge } = pkce();
  const back = new URL((await googleCallback(await startAuthorize(client_id, challenge), { code: "code-alice" })).headers.get("location"));
  const params = {
    grant_type: "authorization_code", code: back.searchParams.get("code"), code_verifier: verifier,
    client_id, redirect_uri: CLIENT_REDIRECT,
  };
  assert.equal((await tokenRequest(params)).status, 400, "missing secret");
  assert.equal((await tokenRequest({ ...params, client_secret: "wrong" })).status, 400, "wrong secret");
  assert.equal((await tokenRequest({ ...params, client_secret })).status, 200);
});

test("client ids issued before they were shortened still work", async () => {
  const { Sealer } = await import("../dist/seal.js");
  const oldId = new Sealer("test-secret-test-secret-test-secret-1234").seal("client", {
    client_name: "old", redirect_uris: [CLIENT_REDIRECT], token_endpoint_auth_method: "none", client_id_issued_at: 1,
  });
  const { verifier, challenge } = pkce();
  const back = new URL((await googleCallback(await startAuthorize(oldId, challenge), { code: "code-alice" })).headers.get("location"));
  const r = await tokenRequest({
    grant_type: "authorization_code", code: back.searchParams.get("code"), code_verifier: verifier,
    client_id: oldId, redirect_uri: CLIENT_REDIRECT,
  });
  assert.equal(r.status, 200);
});

test("a sleeping Vigil API is woken during sign-in and waited for", async () => {
  const wakesBefore = wakeCalls;
  gatewayErrors = 2;
  const { access_token } = await signInAs("code-alice");
  assert.ok(access_token);
  assert.equal(gatewayErrors, 0, "both 502 answers were retried");
  assert.ok(wakeCalls > wakesBefore, "/authorize wakes the API");
});

test("authorization codes are short enough for clients that limit their length", async () => {
  const { code } = await signInAs("code-alice");
  assert.ok(code.length <= 128, `code is ${code.length} characters`);
});

test("an authorization code only works for the client it was issued to", async () => {
  const { verifier, challenge } = pkce();
  const back = new URL((await googleCallback(await startAuthorize(await register(), challenge), { code: "code-alice" })).headers.get("location"));
  // Ids are encrypted with a random IV, so registering again gives another client.
  const r = await tokenRequest({
    grant_type: "authorization_code", code: back.searchParams.get("code"), code_verifier: verifier,
    client_id: await register(), redirect_uri: CLIENT_REDIRECT,
  });
  assert.equal(r.status, 400);
});

test("sign-in returns a refresh token that gets a working access token", async () => {
  const { refresh_token, clientId } = await signInAs("code-alice");
  assert.ok(refresh_token, "clients such as Squrell require one");
  const r = await tokenRequest({ grant_type: "refresh_token", refresh_token, client_id: clientId });
  assert.equal(r.status, 200, await r.clone().text());
  const fresh = await r.json();
  assert.ok(fresh.refresh_token);
  assert.ok(fresh.expires_in > 0);
  const client = await connect(fresh.access_token);
  const result = await client.callTool({ name: "get_unique_senders", arguments: {} });
  assert.ok(!result.isError);
  await client.close();
});

test("a refresh token cannot be misused", async () => {
  const { refresh_token, access_token, clientId } = await signInAs("code-alice");
  const status = async (params) => (await tokenRequest({ grant_type: "refresh_token", client_id: clientId, ...params })).status;
  assert.equal(await status({ refresh_token, client_id: await register() }), 400, "another client");
  assert.equal(await status({ refresh_token: access_token }), 400, "an access token is not a refresh token");
  assert.equal(await status({ refresh_token: refresh_token.slice(0, -4) + "AAAA" }), 400, "tampered");
  assert.equal(await status({ refresh_token, scope: "vigil.admin" }), 400, "more scopes");
  const r = await fetch(`${MCP}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${refresh_token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(r.status, 401, "a refresh token does not open /mcp");
});

// One sign-in for the tests below: the server allows 20 client registrations an hour.
let aliceSession;
const aliceToken = async () => (await (aliceSession ??= signInAs("code-alice"))).access_token;

test("unique senders are sorted and shortened, with totals for the whole mailbox", async () => {
  const client = await connect(await aliceToken());
  const call = (args) => client.callTool({ name: "get_unique_senders", arguments: args });
  const read = async (args) => JSON.parse((await call(args)).content[0].text);
  const counts = (r) => r.senders.map((s) => s.emailCount ?? 0);
  const emails = SENDERS.reduce((sum, s) => sum + (s.emailCount ?? 0), 0);

  const top = await read({});
  assert.equal(top.senders.length, 25);
  assert.equal(top.totalSenders, 30);
  assert.equal(top.totalEmails, emails);
  assert.deepEqual(counts(top), [...counts(top)].sort((a, b) => b - a));
  assert.equal(top.senders[0].emailCount, 29);

  const three = await read({ limit: 3 });
  assert.deepEqual(counts(three), [29, 27, 26]);
  assert.equal(three.totalSenders, 30);

  const all = await read({ limit: 1000 });
  assert.equal(all.senders.length, 30, "the full list is still available");
  assert.equal((await call({ limit: 0 })).isError, true);
  await client.close();
});

test("unique senders: an empty mailbox and a failed lookup are told apart", async () => {
  const client = await connect(await aliceToken());
  const call = () => client.callTool({ name: "get_unique_senders", arguments: {} });
  try {
    uniqueSenders = [];
    assert.deepEqual(JSON.parse((await call()).content[0].text), { totalSenders: 0, totalEmails: 0, senders: [] });
    uniqueSenders = null;
    const failed = await call();
    assert.equal(failed.isError, true);
    assert.match(failed.content[0].text, /could not load the senders/);
  } finally {
    uniqueSenders = SENDERS;
    await client.close();
  }
});

test("notifications are kept short and ask Vigil for 10 by default", async () => {
  const client = await connect(await aliceToken());
  const call = (args) => client.callTool({ name: "get_important_notifications", arguments: args });
  const sent = () => graphqlCalls.filter((c) => c.body.query.includes("getImportantNotifications")).at(-1).body.variables.input;
  const item = (subject) => ({ senderEmail: "a@b.com", senderName: "A", subject, priorityScore: 5 });
  try {
    importantNotifications = { count: 3, notifications: [item("🎉".repeat(300)), item("Hello\n   there"), item(null)] };
    const text = (await call({})).content[0].text;
    const subjects = JSON.parse(text).notifications.map((n) => n.subject);
    assert.equal([...subjects[0]].length, 120);
    assert.ok(subjects[0].endsWith("🎉…"), "emoji are not cut in half");
    assert.deepEqual(subjects.slice(1), ["Hello there", null]);
    assert.ok(!text.includes("\n"), "no indentation");
    assert.equal(sent().limit, 10);
    await call({ limit: 3, minPriority: 50 });
    assert.deepEqual(sent(), { limit: 3, minPriority: 50 });
    importantNotifications = null;
    assert.equal((await call({})).isError, true);
  } finally {
    importantNotifications = NOTIFICATIONS;
    await client.close();
  }
});
