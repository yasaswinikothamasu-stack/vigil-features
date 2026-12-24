# vigil-mcp

Read-only [MCP](https://modelcontextprotocol.io) server that lets external agents read a Vigil user's mailbox.
When someone connects it in Claude, Cursor or any MCP client, a **Google sign-in page** opens; the Google
account they pick decides **whose mail the tools return**.

| MCP tool | Vigil GraphQL | Inputs |
| --- | --- | --- |
| `get_connected_mailbox` | — (from the sign-in) | — |
| `get_important_notifications` | `getImportantNotifications` | `limit?` (1–50, default 10), `minPriority?`. Long subjects are shortened |
| `get_unique_senders` | `getUniquegmails` | `limit?` (1–1000, default 25). Most emails first, with totals for the whole mailbox |

Every tool maps to one fixed query; the model never sends raw GraphQL.

## How connecting works

```
MCP client ──POST /mcp──> 401 + OAuth metadata
           ──/register, /authorize──> vigil-mcp: page saying what Vigil reads and why ──> Google sign-in (pick account)
Google ──/oauth/google/callback?code──> vigil-mcp ──signInWithGoogle(idToken)──> Vigil API
                                         (finds the Vigil user with that Gmail, returns their JWT)
vigil-mcp ──302 code──> MCP client ──/token──> access token ──POST /mcp──> tools act as that user
```

- The Google link is built like the API's `getGmailConsentUrl`: account picker, then a consent screen for
  `openid email profile` and Gmail headers and labels (`gmail.metadata`, which gives no access to the email body).
- The MCP passes the Gmail refresh token to Vigil, which checks with Google that it belongs to the same account,
  stores it in `UserOAuthTokens` and queues a mail sync. New users see results once the first sync finishes.
- The MCP must use the **same Google OAuth client** as the API (`GOOGLE_CLIENT_ID` = the API's `CLIENT_ID`), or
  the API cannot use the refresh token.
- The Google account's **verified email must equal the Vigil account's email** (`User.email`). Otherwise the
  user sees "No Vigil account for …".
- No database: client ids and tokens are encrypted with `MCP_AUTH_SECRET`, so restarts don't
  log anyone out. The Vigil JWT inside an access token is not readable by the client. Access and refresh
  tokens last as long as the Vigil JWT (30 days); after that the client asks the user to sign in again.

The Vigil API side is the public mutation `signInWithGoogle(input: { idToken, gmailRefreshToken })` in
`src/elastic-search/Search.Resolvers.ts`. It verifies the Google ID token (audience `GOOGLE_SIGNIN_CLIENT_IDS`,
default `CLIENT_ID`) and returns the same session `signIn` does.

## Setup

1. **Google Cloud Console** → the OAuth client you use for Vigil → *Authorized redirect URIs* → add
   `https://<your-vigil-mcp>/oauth/google/callback` (and `http://localhost:3333/oauth/google/callback` for local testing).
   If the OAuth consent screen is in *Testing* mode, only listed test users can sign in.
2. **Env** — copy `.env.example` to `.env` and fill in `VIGIL_API_URL`, `PUBLIC_URL`, `GOOGLE_CLIENT_ID`,
   `GOOGLE_CLIENT_SECRET`, `MCP_AUTH_SECRET`.
3. **Google consent screen**: add the `gmail.metadata` scope. It is a restricted scope, so a public app needs
   Google verification. In *Testing* mode only listed test users can connect.
4. **Deploy the Vigil API first**, then this server: an older API rejects `gmailRefreshToken`.

```powershell
cd vigil-mcp
npm install
npm run build
npm start                # http://localhost:3333/mcp
```

`npm test` runs the whole flow end to end against a fake Google and a fake Vigil API.

### Render

`render.yaml` at the repo root defines the `vigil-mcp` service (Docker, free plan, health check `/health`,
`MCP_AUTH_SECRET` generated). Set `VIGIL_API_URL`, `PUBLIC_URL` (the service's own `https://…onrender.com`),
`GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.

## Connect a client

Users only need the URL — no token or password:

```
https://<your-vigil-mcp>.onrender.com/mcp
```

- **Claude (web/desktop):** Settings → Connectors → Add custom connector → paste the URL → Connect → Google sign-in.
- **Claude Code:** `claude mcp add --transport http vigil https://<your-vigil-mcp>.onrender.com/mcp`, then `/mcp` → Authenticate.
- **Cursor / others:** `{ "mcpServers": { "vigil": { "url": "https://<your-vigil-mcp>.onrender.com/mcp" } } }`

**Local stdio (development only):** `node dist/index.js --stdio` with `VIGIL_API_URL` and `VIGIL_USER_TOKEN`
(a Vigil JWT from `signIn`).

## Notes

- Stateless: `POST /mcp` only; `GET`/`DELETE /mcp` return 405.
- Vigil resolvers swallow some errors (e.g. `getImportantNotifications` returns `count: 0` on a DB error), so an
  empty result is not always "nothing there".
- Out of scope for v1: mutations, socket notifications.
