# FormChat: Phase 0 prototype

A chat-to-form demo built from the PRD *Conversational Form Platform*. You describe a form in Claude, get a live link, and ask Claude what the responses say. There is no form vendor involved, and all data stays in this app.

## What's in it

| Part | Where | Notes |
|---|---|---|
| REST API `/api/v1` | `src/api.js` | Holds all business rules. Every query is scoped to the caller's workspace, with role checks (owner/editor/viewer), versioned schemas, idempotency keys, cursor paging (max 100), and an audit log of every write |
| Schema validation | `src/schema.js` | Strict: unknown field types or keys are rejected. 11 field types; required, min/max, regex, options, file accept/size |
| Public forms | `src/public.js` | Server-rendered, mobile-first, labelled for screen readers, dark mode, CSP with nonce. Honeypot + rate limits, file uploads with type/size/magic-byte checks, IP stored only as a hash |
| Dashboard | `public/dashboard.html` | List forms, create from template, publish/close/archive, preview, embed code, summary, responses table with search, CSV, JSON schema editor (each save makes a new version) |
| MCP tools | `mcp/tools.js` | 10 tools from the PRD. Each tool is a thin wrapper over the REST API, and `delete_form` is marked destructive and needs `confirmed_by_user: true` |
| MCP over HTTP | `src/mcp-http.js` → `POST /mcp` | Streamable HTTP, stateless, accepts an OAuth token or an API key, rate-limited, logs each tool call with its latency |
| OAuth 2.1 | `src/oauth.js`, `src/auth.js` | Follows the MCP auth spec: discovery metadata, dynamic client registration, sign-in + consent page, PKCE (S256 only), tokens tied to `/mcp`, 1 h access tokens, 30-day rotating refresh tokens, revocation, code-replay protection. Scopes `forms:read` / `forms:write` (a read-only token can't change anything) |
| MCP over stdio | `mcp/server.js` | Same tools, for local Claude Desktop use |
| Smoke test | `scripts/smoke.mjs` | Runs the full journey through a real MCP client over both transports (`npm run smoke`) |

## Run

```powershell
npm install
npm start
```

The first run creates `data/` (SQLite DB, uploads, secret) and writes a dev API key to `data/dev-credentials.txt`. Open http://localhost:4000/dashboard and sign in with that key.

```powershell
npm run smoke
```

## Beta deployment

See [deploy/DEPLOY.md](deploy/DEPLOY.md): one AWS Lightsail server (~$14/month) with automatic HTTPS, set up with `sudo bash deploy/setup.sh <domain>`. Tester accounts are managed with `scripts/admin.mjs` (`formchat-admin` on the server).

## Connect over HTTP (remote MCP)

The endpoint is `<PUBLIC_BASE_URL>/mcp`. The first run writes the owner's sign-in details (`OWNER_EMAIL`, `OWNER_PASSWORD`) to `data/dev-credentials.txt`.

### claude.ai (custom connector) or ChatGPT (app)

1. Make the app reachable over HTTPS and tell it its public address. For a demo, use a tunnel:
   ```powershell
   cloudflared tunnel --url http://localhost:4000
   ```
   ```powershell
   $env:PUBLIC_BASE_URL = "https://<your-tunnel>.trycloudflare.com"; npm start
   ```
   `PUBLIC_BASE_URL` must match the address the connector uses, because it is the OAuth issuer and the token audience.
2. In claude.ai, go to **Settings → Connectors → Add custom connector**, enter `<PUBLIC_BASE_URL>/mcp` and leave the client ID/secret empty. Claude registers itself automatically.
3. A FormChat sign-in page opens. Sign in, check what access is being asked for, and click **Allow**.

### Claude Code

```powershell
claude mcp add --transport http formchat http://localhost:4000/mcp
```

Then run `/mcp` in Claude Code to sign in through the browser. Scripts can still send `Authorization: Bearer <API key>` instead.

## Connect Claude Desktop over stdio (local)

Add this to `%APPDATA%\Claude\claude_desktop_config.json`, then restart Claude Desktop:

```json
{
  "mcpServers": {
    "formchat": {
      "command": "node",
      "args": ["D:\\formchat\\mcp\\server.js"],
      "env": {
        "FORMCHAT_API_URL": "http://localhost:4000",
        "FORMCHAT_API_KEY": "<key from data/dev-credentials.txt>"
      }
    }
  }
}
```

Claude Code: `claude mcp add formchat -e FORMCHAT_API_KEY=<key> -- node D:\formchat\mcp\server.js`

Then try: *"Make a job application form for a sales role with resume upload"*, *"make phone optional and add a LinkedIn field"*, *"publish it"*, *"how many applied this week and who has 5+ years?"*.

## Prototype shortcuts to replace before the internal MVP

| Prototype | PRD target |
|---|---|
| SQLite (`node:sqlite`) | PostgreSQL (tables already mirror the PRD data model) |
| Local `data/uploads` | S3 / R2 / MinIO with signed upload URLs; add virus scan (ClamAV) |
| Dashboard signs in with an API key; OAuth consent page uses email + password; one seeded workspace and user | Google SSO / Keycloak behind the same OAuth server, user invites, a "connected apps" page to see and revoke connector access |
| OAuth codes and tokens in SQLite, in-memory login rate limits | Postgres + Redis; periodic cleanup of expired rows |
| In-memory rate limiter | Redis |
| Submission filtering in app memory | SQL/JSONB queries with indexes |
| No notifications/webhooks | P1: queue + workers (BullMQ) for email and webhooks |
| Not built: conditional logic, multi-page, quiz, theming UI, Sheets sync | P1/P2 per the PRD |
