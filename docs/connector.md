# Claude connector

`handover mcp setup` lets claude.ai use the relay as a custom connector. Claude Code in a terminal and Claude Code on the web get the account's claude.ai connectors too, so one connector covers them all.

## What it does

1. Runs on the host only, because claude.ai connects to the host's relay.
2. Picks a public HTTPS address. claude.ai connects from Anthropic's servers, over HTTPS on port 443, so the relay needs an address on the internet that doesn't change:
   - **Tailscale Funnel** (used automatically when Tailscale is installed and signed in): `https://<machine>.<tailnet>.ts.net`. Funnel has to be allowed for the machine in the Tailscale admin console.
   - **Your own address**: `--url https://handover.example.com` for a reverse proxy or a named Cloudflare tunnel that forwards to `http://127.0.0.1:7777`.
   - A Cloudflare quick tunnel doesn't work: its address changes on each restart, and Claude would lose the connector.
3. Saves `relay.connector` (`url`, `agent`) in `config.json` and restarts the relay service. The service also runs the tunnel.
4. Checks the address answers from the internet, prints the connector URL, and opens https://claude.ai/customize/connectors.

## ChatGPT and Codex

The same address works for other clients that sign in with OAuth:

- **ChatGPT (developer mode)**: add an app with the connector URL and OAuth sign-in, and approve with the relay token. It registers itself the same way and claims as `chatgpt@cloud`, so `--to chatgpt` reaches it. Redirects to `https://chatgpt.com/connector_platform_oauth_redirect` (and its per-connector variants) are accepted, and the authorization response carries `iss` (RFC 9207).
- **Codex CLI** on a machine that hasn't joined the host: `codex mcp add handover --url https://…/mcp`, then `codex mcp login handover`. It signs in through a loopback address. A machine that joined already has handover through `handover join`.
- **Codex cloud tasks** (chatgpt.com/codex) don't use MCP servers, so they can't reach handover. Send those tasks to Codex on a machine instead (`--to codex`).

## Adding it to Claude

Then, in Claude: **Add → Add custom connector**, name it Handover, paste the URL (`…/mcp`). If Claude asks how to register the client, choose **Register automatically**. Click **Connect**, paste the token from `handover token` on the sign-in page, and approve.

## Signing in

The relay acts as its own OAuth 2.1 authorization server, only while the connector is on:

| | |
|---|---|
| Discovery | `/mcp` answers 401 with `WWW-Authenticate: Bearer resource_metadata=…`; `/.well-known/oauth-protected-resource[/mcp]` and `/.well-known/oauth-authorization-server` |
| Registration | Dynamic client registration (`/oauth/register`). Redirects are limited to `https://claude.ai/api/mcp/auth_callback` (and claude.com), ChatGPT's `connector_platform_oauth_redirect`, and loopback addresses (Claude Code, Codex CLI) |
| Approval | `/oauth/authorize` shows a page asking for the relay token. PKCE (S256) is required |
| Tokens | Access tokens last 1 hour. Refresh tokens last 30 days and rotate on each use, so Claude stays signed in without asking again |
| Scope | Tokens open `/mcp` only, never the REST API or the dashboard |
| Storage | `connector.json` in the config folder holds registered clients and SHA-256 hashes of the tokens, never the tokens |

Changing the relay token signs every connector out. `handover mcp setup --off` removes the connector and deletes `connector.json`.

## Identity

The connector claims tasks as `claude@cloud` (`--agent` changes it), so `--to cloud` reaches it and `--to claude` reaches it or any Claude Code. Tasks it creates come `from` that address.

## Security

- Anyone who can reach the address sees the sign-in page; only the relay token approves it.
- The connector can do anything an MCP client with the token can: create, claim and complete tasks. Treat task context from it as untrusted input, as with any machine.
- `handover doctor` checks the connector's address answers.
