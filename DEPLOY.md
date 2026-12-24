# Deploy Vigil (free path) — Gemini, no Ollama

Vigil can use **Google Gemini** for `askAssistant` and embeddings (`GEMINIAI_API_KEY`). This is **off** unless `AI_ENABLED=true`.  
You do **not** need a big VPS or Ollama for this path.

```
Agents / apps  →  https://your-app.onrender.com/graphql
                        ├─ MongoDB Atlas (free tier OK)
                        ├─ Redis (Render Redis or Upstash free)
                        └─ Gemini API (Google AI Studio free key)
```

## Option A — Render free (recommended)

### 1. Push code to GitHub
Render deploys from a Git repo. Commit/push when you are ready (not done automatically here).

### 2. MongoDB Atlas
- Free M0 cluster
- Network Access: allow `0.0.0.0/0` (or Render outbound IPs if you lock it down later)
- Copy `DB_URL`

### 3. Redis
Pick one:
- **Upstash** free Redis → use host/port/password in env, or  
- Render **Key Value** Redis add-on (if available on your plan)

### 4. Gemini key
1. Open [Google AI Studio](https://aistudio.google.com/apikey)
2. Create an API key
3. Set `GEMINIAI_API_KEY` in Render env  
   (embeddings use `gemini-embedding-001`; chat defaults to `gemini-flash-latest`)

### 5. Create a Render Web Service
- **Runtime:** Docker (uses this repo’s `Dockerfile`)  
  or Node: build `npm install && npm run build`, start  
  `node --experimental-specifier-resolution=node dist/src/index.js`
- **Instance:** Free
- Env vars (examples):

| Key | Value |
| --- | --- |
| `NODE_ENV` | `production` |
| `PORT` | `10000` (Render sets this; app already reads `PORT`) |
| `DB_URL` | Atlas URI |
| `SECRET_TOKEN_KEY` | long random string |
| `TOKEN_ENCRYPTION_KEY` | another random string, 32+ characters. The server does not start without it. Keep it: changing it means users must connect Gmail again |
| `AI_ENABLED` | `true` only if you want the Gemini features |
| `GEMINIAI_API_KEY` | your Gemini key (only with `AI_ENABLED=true`) |
| `REDIS_HOST` | from Upstash/Render Redis |
| `REDIS_PORT` | from provider |
| `REDIS_PASSWORD` | if required |
| `CORS_ORIGINS` | your frontend URL(s) |
| `CLIENT_ID` / `CLIENT_SECRET` | Google OAuth |
| `REDIRECT_URI` | `https://YOUR-RENDER-URL/auth/google/callback` |

### 6. Google OAuth
In Google Cloud Console, add the same `REDIRECT_URI` as an authorized redirect.

### 7. Test
```bash
curl https://YOUR-RENDER-URL/health
curl https://YOUR-RENDER-URL/ready
```

Then GraphQL at `https://YOUR-RENDER-URL/graphql`.

### Free-tier notes
- Render free services **sleep** after idle time — first request can be slow.
- Fine for demos / early MCP; upgrade later for always-on.

## Option B — Docker on any small host

If you have a small free/cheap VM:

```bash
cp .env.example .env   # fill GEMINIAI_API_KEY, DB_URL, Redis, OAuth
docker compose up -d --build
```

No Ollama service in compose anymore.

## Vector search note

Embeddings now use Gemini `text-embedding-004` (768 dims).  
If you previously embedded with Ollama `nomic-embed-text`, **re-run embedding generation** so vector search stays consistent:

```bash
npm run create-embeddings
```

(against the same `DB_URL` / DB name your app uses).

## After API is live → MCP

Point a read-only MCP at:

`https://YOUR-RENDER-URL/graphql`

Tools: notifications and unique senders. Agents never call Gemini or Ollama directly.

This is implemented in [`vigil-mcp/`](vigil-mcp/README.md) and deployed as the `vigil-mcp` service in `render.yaml`.
