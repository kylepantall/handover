/**
 * Claude connector: lets claude.ai (and, through it, Claude Code on the web and
 * the CLI), ChatGPT developer mode and the Codex CLI sign in to the relay's MCP endpoint with OAuth instead of a pasted
 * bearer token. Claude registers itself (RFC 7591), sends the user here to
 * approve with the relay token once, then keeps itself signed in with refresh
 * tokens. Only `/mcp` accepts the tokens issued here.
 *
 * Enabled by `handover mcp setup` (config.relay.connector); docs/connector.md.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { writePrivate } from './paths.ts';

export const DEFAULT_CONNECTOR_AGENT = 'claude@cloud';
/** ChatGPT (developer mode) claims as this, so tasks can tell it from Claude. */
export const CHATGPT_AGENT = 'chatgpt@cloud';

const isChatGpt = (uris: string[]) => uris.length > 0 && uris.every((u) => new URL(u).hostname === 'chatgpt.com');
const SCOPE = 'handover';
const CODE_MS = 5 * 60_000;
const ACCESS_SECONDS = 60 * 60;
const REFRESH_MS = 30 * 24 * 60 * 60_000;
const MAX_CLIENTS = 64;
const MAX_GRANTS = 256;

/**
 * Where the client sends the user back: claude.ai / claude.com, ChatGPT
 * (its stable redirect, or one with a per-connector callback id), and the
 * loopback listener of Claude Code or the Codex CLI.
 */
export function allowedRedirect(uri: string): boolean {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.username || u.password || u.hash) return false;
  if (u.protocol === 'https:' && ['claude.ai', 'claude.com'].includes(u.hostname) && !u.port)
    return u.pathname === '/api/mcp/auth_callback';
  if (u.protocol === 'https:' && u.hostname === 'chatgpt.com' && !u.port)
    return /^\/connector_platform_oauth_redirect(\/[A-Za-z0-9._~-]+)*\/?$/.test(u.pathname);
  return u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname);
}

interface Client {
  name: string;
  redirectUris: string[];
  createdAt: number;
}
interface Grant {
  clientId: string;
  /** Fingerprint of the relay token it was approved with: a new relay token signs every connector out. */
  relay: string;
  expiresAt: number;
}
interface PendingCode {
  clientId: string;
  redirectUri: string;
  challenge: string;
  expiresAt: number;
}
interface State {
  clients: Record<string, Client>;
  /** sha256(refresh token) → grant. */
  refresh: Record<string, Grant>;
  /** sha256(access token) → grant. */
  access: Record<string, Grant>;
}

const hash = (s: string) => createHash('sha256').update(s).digest('base64url');
const secret = () => randomBytes(32).toString('base64url');
const same = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export class OAuthError extends Error {
  constructor(readonly error: string, message: string, readonly status = 400) {
    super(message);
  }
}

export interface ConnectorOptions {
  /** The relay token: approving takes it, and grants are bound to it. */
  token: string;
  /** Public HTTPS origin Claude reaches (e.g. https://mac.tailnet.ts.net). Falls back to the request's forwarded host. */
  url?: string;
  /** Agent address the connector claims as. */
  agent?: string;
  /** Where clients and grants are kept; null: in memory only (tests). */
  file?: string | null;
  now?: () => number;
}

export class Connector {
  readonly agent: string;
  #token: string;
  #url?: string;
  #file: string | null;
  #now: () => number;
  #state: State = { clients: {}, refresh: {}, access: {} };
  #codes = new Map<string, PendingCode>();

  constructor(o: ConnectorOptions) {
    this.agent = o.agent ?? DEFAULT_CONNECTOR_AGENT;
    this.#token = o.token;
    this.#url = o.url?.replace(/\/+$/, '');
    this.#file = o.file ?? null;
    this.#now = o.now ?? Date.now;
    if (this.#file) {
      try {
        const saved = JSON.parse(readFileSync(this.#file, 'utf8')) as Partial<State>;
        this.#state = { clients: saved.clients ?? {}, refresh: saved.refresh ?? {}, access: saved.access ?? {} };
      } catch {
        // none yet, or unreadable: Claude registers again
      }
    }
  }

  get #relay() {
    return hash(this.#token).slice(0, 16);
  }

  /** The origin Claude used to reach us. */
  origin(req: IncomingMessage): string {
    if (this.#url) return this.#url;
    const proto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0]!.trim() || 'http';
    const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? 'localhost').split(',')[0]!.trim();
    return `${proto}://${host}`;
  }

  /** The agent for a bearer token issued here, or null. */
  verify(bearer: string): string | null {
    const grant = this.#state.access[hash(bearer)];
    if (!grant || grant.expiresAt <= this.#now() || grant.relay !== this.#relay) return null;
    const client = this.#state.clients[grant.clientId];
    if (!client) return null;
    return isChatGpt(client.redirectUris) ? CHATGPT_AGENT : this.agent;
  }

  /** Sent with a 401 from /mcp, so Claude knows where to sign in. */
  challenge(req: IncomingMessage): string {
    return `Bearer resource_metadata="${this.origin(req)}/.well-known/oauth-protected-resource/mcp", scope="${SCOPE}"`;
  }

  /** Handles the OAuth routes; false when the path isn't one. */
  async handle(req: IncomingMessage, res: ServerResponse, url: URL, readBody: () => Promise<string>): Promise<boolean> {
    const path = url.pathname;
    const m = req.method;
    try {
      if (m === 'GET' && (path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp')) {
        const origin = this.origin(req);
        json(res, 200, {
          resource: `${origin}/mcp`,
          authorization_servers: [origin],
          scopes_supported: [SCOPE],
          bearer_methods_supported: ['header'],
          resource_name: 'Handover',
        });
        return true;
      }
      if (m === 'GET' && (path === '/.well-known/oauth-authorization-server' || path === '/.well-known/openid-configuration')) {
        const origin = this.origin(req);
        json(res, 200, {
          issuer: origin,
          authorization_endpoint: `${origin}/oauth/authorize`,
          token_endpoint: `${origin}/oauth/token`,
          registration_endpoint: `${origin}/oauth/register`,
          revocation_endpoint: `${origin}/oauth/revoke`,
          scopes_supported: [SCOPE],
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
          authorization_response_iss_parameter_supported: true,
        });
        return true;
      }
      if (path === '/oauth/register' && m === 'POST') {
        json(res, 201, this.register(parseJson(await readBody())));
        return true;
      }
      if (path === '/oauth/authorize' && m === 'GET') {
        const p = this.#authorizeParams(url.searchParams);
        page(res, 200, approvePage(p, this.#state.clients[p.client_id]!.name));
        return true;
      }
      if (path === '/oauth/authorize' && m === 'POST') {
        const form = new URLSearchParams(await readBody());
        const p = this.#authorizeParams(form);
        if (form.get('action') === 'deny') {
          redirect(res, p.redirect_uri, { error: 'access_denied', state: p.state, iss: this.origin(req) });
          return true;
        }
        if (!same(hash(form.get('token') ?? ''), hash(this.#token))) {
          page(res, 401, approvePage(p, this.#state.clients[p.client_id]!.name, 'That token did not match this relay. Run handover token on the host.'));
          return true;
        }
        const code = secret();
        this.#sweep();
        this.#codes.set(hash(code), { clientId: p.client_id, redirectUri: p.redirect_uri, challenge: p.code_challenge, expiresAt: this.#now() + CODE_MS });
        redirect(res, p.redirect_uri, { code, state: p.state, iss: this.origin(req) });
        return true;
      }
      if (path === '/oauth/token' && m === 'POST') {
        json(res, 200, this.token(new URLSearchParams(await readBody())));
        return true;
      }
      if (path === '/oauth/revoke' && m === 'POST') {
        const t = new URLSearchParams(await readBody()).get('token') ?? '';
        delete this.#state.refresh[hash(t)];
        delete this.#state.access[hash(t)];
        this.#save();
        res.writeHead(200, { 'cache-control': 'no-store' }).end();
        return true;
      }
    } catch (err) {
      if (!(err instanceof OAuthError)) throw err;
      if (path === '/oauth/authorize') page(res, err.status, errorPage(err.message));
      else json(res, err.status, { error: err.error, error_description: err.message });
      return true;
    }
    return false;
  }

  register(body: Record<string, unknown>): Record<string, unknown> {
    const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [];
    if (!uris.length) throw new OAuthError('invalid_redirect_uri', 'redirect_uris is required');
    const bad = uris.find((u) => !allowedRedirect(u));
    if (bad) throw new OAuthError('invalid_redirect_uri', `only Claude's, ChatGPT's and loopback redirect URIs are accepted, not ${bad}`);
    const name = String(body.client_name ?? 'Claude').slice(0, 100);
    const id = `hc_${randomBytes(16).toString('base64url')}`;
    const clients = Object.entries(this.#state.clients).sort(([, a], [, b]) => a.createdAt - b.createdAt);
    while (clients.length >= MAX_CLIENTS) delete this.#state.clients[clients.shift()![0]];
    this.#state.clients[id] = { name, redirectUris: uris, createdAt: this.#now() };
    this.#save();
    return {
      client_id: id,
      client_id_issued_at: Math.floor(this.#now() / 1000),
      client_name: name,
      redirect_uris: uris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }

  token(form: URLSearchParams): Record<string, unknown> {
    const grantType = form.get('grant_type');
    const clientId = form.get('client_id') ?? '';
    if (grantType === 'authorization_code') {
      const key = hash(form.get('code') ?? '');
      const pending = this.#codes.get(key);
      this.#codes.delete(key); // single use, even when the exchange fails
      if (!pending || pending.expiresAt <= this.#now()) throw new OAuthError('invalid_grant', 'the code is invalid or expired');
      if (pending.clientId !== clientId) throw new OAuthError('invalid_grant', 'the code was issued to another client');
      if (pending.redirectUri !== form.get('redirect_uri')) throw new OAuthError('invalid_grant', 'redirect_uri does not match');
      const verifier = form.get('code_verifier') ?? '';
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !same(createHash('sha256').update(verifier).digest('base64url'), pending.challenge))
        throw new OAuthError('invalid_grant', 'code_verifier does not match');
      return this.#issue(clientId);
    }
    if (grantType === 'refresh_token') {
      const key = hash(form.get('refresh_token') ?? '');
      const grant = this.#state.refresh[key];
      delete this.#state.refresh[key]; // rotated
      if (!grant || grant.expiresAt <= this.#now() || grant.relay !== this.#relay || grant.clientId !== clientId) {
        this.#save();
        throw new OAuthError('invalid_grant', 'sign in again');
      }
      return this.#issue(clientId);
    }
    throw new OAuthError('unsupported_grant_type', 'use authorization_code or refresh_token');
  }

  #issue(clientId: string): Record<string, unknown> {
    if (!this.#state.clients[clientId]) throw new OAuthError('invalid_client', 'unknown client', 401);
    this.#sweep();
    const access = secret();
    const refresh = secret();
    const now = this.#now();
    this.#state.access[hash(access)] = { clientId, relay: this.#relay, expiresAt: now + ACCESS_SECONDS * 1000 };
    this.#state.refresh[hash(refresh)] = { clientId, relay: this.#relay, expiresAt: now + REFRESH_MS };
    this.#save();
    return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_SECONDS, refresh_token: refresh, scope: SCOPE };
  }

  #authorizeParams(q: URLSearchParams) {
    const p = {
      client_id: q.get('client_id') ?? '',
      redirect_uri: q.get('redirect_uri') ?? '',
      state: q.get('state') ?? '',
      code_challenge: q.get('code_challenge') ?? '',
      code_challenge_method: q.get('code_challenge_method') ?? '',
      response_type: q.get('response_type') ?? '',
      scope: q.get('scope') ?? '',
      resource: q.get('resource') ?? '',
    };
    const client = this.#state.clients[p.client_id];
    // Never redirect to a URI we haven't checked: these errors show here instead.
    if (!client) throw new OAuthError('invalid_client', 'This sign-in link is from a client the relay doesn’t know. Remove the connector in Claude and add it again.');
    if (!client.redirectUris.includes(p.redirect_uri)) throw new OAuthError('invalid_request', 'The redirect address doesn’t match the one Claude registered.');
    if (p.response_type !== 'code') throw new OAuthError('unsupported_response_type', 'Only response_type=code is supported.');
    if (p.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(p.code_challenge))
      throw new OAuthError('invalid_request', 'PKCE with S256 is required.');
    return p;
  }

  #sweep(): void {
    const now = this.#now();
    for (const [k, c] of this.#codes) if (c.expiresAt <= now) this.#codes.delete(k);
    for (const bucket of [this.#state.access, this.#state.refresh]) {
      for (const [k, g] of Object.entries(bucket)) if (g.expiresAt <= now || g.relay !== this.#relay) delete bucket[k];
      const keys = Object.entries(bucket).sort(([, a], [, b]) => a.expiresAt - b.expiresAt).map(([k]) => k);
      while (keys.length > MAX_GRANTS) delete bucket[keys.shift()!];
    }
  }

  #save(): void {
    if (!this.#file) return;
    writePrivate(this.#file, JSON.stringify(this.#state, null, 2) + '\n').catch((err: Error) =>
      console.error('[handover] could not save connector sign-ins', { error: err.message })
    );
  }
}

function parseJson(text: string): Record<string, unknown> {
  try {
    const v = JSON.parse(text || '{}');
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  } catch {
    // fall through
  }
  throw new OAuthError('invalid_client_metadata', 'the body must be a JSON object');
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'access-control-allow-origin': '*',
  });
  res.end(JSON.stringify(body));
}

function redirect(res: ServerResponse, to: string, params: Record<string, string>): void {
  const u = new URL(to);
  for (const [k, v] of Object.entries(params)) if (v) u.searchParams.set(k, v);
  res.writeHead(302, { location: u.toString(), 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
  res.end();
}

const CSS = `body{font:16px/1.5 -apple-system,system-ui,sans-serif;background:#f6f5f2;color:#1f1e1b;display:grid;place-items:center;min-height:100vh;margin:0}
main{background:#fff;border:1px solid #e4e1da;border-radius:14px;padding:28px;max-width:380px;width:calc(100% - 40px)}
h1{font-size:20px;margin:0 0 8px}p{margin:0 0 16px;color:#57534b}input{width:100%;box-sizing:border-box;font:inherit;padding:10px 12px;border:1px solid #cfcac0;border-radius:8px;margin-bottom:16px}
.row{display:flex;flex-direction:row-reverse;gap:8px}button{flex:1;font:inherit;padding:10px;border-radius:8px;border:1px solid #cfcac0;background:#fff;cursor:pointer}
button[value=approve]{background:#1f1e1b;color:#fff;border-color:#1f1e1b}.err{color:#b42318}code{font-size:14px}`;

function page(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://claude.ai https://claude.com https://chatgpt.com http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'; base-uri 'none'",
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
  });
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Handover</title><style>${CSS}</style></head><body><main>${body}</main></body></html>`);
}

function approvePage(p: Record<string, string>, client: string, error?: string): string {
  const hidden = Object.entries(p).map(([k, v]) => `<input type="hidden" name="${k}" value="${esc(v)}">`).join('');
  return `<h1>Connect ${esc(client)} to Handover</h1>
<p>It will be able to create, pick up and complete handovers on this relay. Paste the token that <code>handover token</code> prints on the host.</p>
${error ? `<p class="err">${esc(error)}</p>` : ''}
<form method="post" action="/oauth/authorize">${hidden}
<input type="password" name="token" autocomplete="current-password" placeholder="Relay token" aria-label="Relay token" autofocus>
<div class="row"><button name="action" value="approve">Connect</button><button name="action" value="deny">Cancel</button></div></form>`;
}

const errorPage = (message: string) => `<h1>Can’t connect</h1><p>${esc(message)}</p>`;
