import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { allowedRedirect, Connector } from '../src/connector.ts';
import { loadConfig, saveConfig } from '../src/config.ts';
import { connectorOrigin, runMcpSetup } from '../src/mcpsetup.ts';
import { paths } from '../src/paths.ts';
import { startServer } from '../src/server.ts';

const token = 'relay-token-for-connector-tests';
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'handover-connector-'));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

async function relay(connector: Connector) {
  const { server, store } = await startServer({ port: 0, host: '127.0.0.1', token, connector });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { base, store, close: () => server.close() };
}

const form = (body: Record<string, string>) => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(body).toString(),
  redirect: 'manual' as const,
});

/** Claude's side of the flow: discover, register, approve with the relay token, exchange the code. */
async function signIn(base: string, relayToken = token, callback = CALLBACK) {
  const challenge = await fetch(base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  expect(challenge.status).toBe(401);
  const metadataUrl = /resource_metadata="([^"]+)"/.exec(challenge.headers.get('www-authenticate') ?? '')![1]!;
  const resource = (await (await fetch(metadataUrl)).json()) as { resource: string; authorization_servers: string[] };
  expect(resource.resource).toBe(base + '/mcp');
  const as = (await (await fetch(resource.authorization_servers[0] + '/.well-known/oauth-authorization-server')).json()) as Record<string, any>;
  expect(as.code_challenge_methods_supported).toEqual(['S256']);

  const reg = await fetch(as.registration_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude', redirect_uris: [callback], token_endpoint_auth_method: 'none' }),
  });
  expect(reg.status).toBe(201);
  const { client_id } = (await reg.json()) as { client_id: string };

  const verifier = randomBytes(32).toString('base64url');
  const params = {
    response_type: 'code',
    client_id,
    redirect_uri: callback,
    state: 'st4te',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    scope: 'handover',
  };
  const approve = await fetch(`${as.authorization_endpoint}?${new URLSearchParams(params)}`);
  expect(approve.status).toBe(200);
  const html = await approve.text();
  expect(html).toContain('Connect Claude to Handover');
  expect(html).not.toContain(token);

  const wrong = await fetch(as.authorization_endpoint, form({ ...params, token: 'nope', action: 'approve' }));
  expect(wrong.status).toBe(401);
  const ok = await fetch(as.authorization_endpoint, form({ ...params, token: relayToken, action: 'approve' }));
  expect(ok.status).toBe(302);
  const back = new URL(ok.headers.get('location')!);
  expect(back.origin + back.pathname).toBe(callback);
  expect(back.searchParams.get('state')).toBe('st4te');
  expect(back.searchParams.get('iss')).toBe(as.issuer);
  const code = back.searchParams.get('code')!;

  const exchange = { grant_type: 'authorization_code', code, client_id, redirect_uri: callback };
  expect((await fetch(as.token_endpoint, form({ ...exchange, code_verifier: randomBytes(32).toString('base64url') }))).status).toBe(400);
  // The failed attempt used the code up.
  expect((await fetch(as.token_endpoint, form({ ...exchange, code_verifier: verifier }))).status).toBe(400);
  return { as, client_id, params, verifier };
}

async function fullSignIn(base: string, callback = CALLBACK) {
  const { as, client_id, params, verifier } = await signIn(base, token, callback);
  const ok = await fetch(as.authorization_endpoint, form({ ...params, token, action: 'approve' }));
  const code = new URL(ok.headers.get('location')!).searchParams.get('code')!;
  const res = await fetch(as.token_endpoint, form({ grant_type: 'authorization_code', code, client_id, redirect_uri: callback, code_verifier: verifier }));
  expect(res.status).toBe(200);
  return { as, client_id, tokens: (await res.json()) as { access_token: string; refresh_token: string; expires_in: number } };
}

test('Claude signs in with OAuth, uses /mcp as the connector agent and refreshes with rotation', async () => {
  const file = path.join(dir, 'connector.json');
  const app = await relay(new Connector({ token, file }));
  const mcp = new Client({ name: 'claude-ai', version: '1' });
  try {
    const { as, client_id, tokens } = await fullSignIn(app.base);
    expect(tokens.expires_in).toBe(3600);

    // OAuth tokens open /mcp only, never the REST API.
    expect((await fetch(app.base + '/tasks', { headers: { authorization: `Bearer ${tokens.access_token}` } })).status).toBe(401);

    app.store.pair('claude@pc');
    await mcp.connect(new StreamableHTTPClientTransport(new URL(app.base + '/mcp'), {
      requestInit: { headers: { authorization: `Bearer ${tokens.access_token}` } },
    }));
    await mcp.callTool({ name: 'handover_create', arguments: { objective: 'From a claude.ai project', to: 'claude@pc' } });
    expect(app.store.list().find((t) => t.objective === 'From a claude.ai project')?.from).toBe('claude@cloud');

    const refresh = { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id };
    const renewed = await fetch(as.token_endpoint, form(refresh));
    expect(renewed.status).toBe(200);
    const again = (await renewed.json()) as { refresh_token: string };
    expect(again.refresh_token).not.toBe(tokens.refresh_token);
    const reused = await fetch(as.token_endpoint, form(refresh));
    expect(reused.status).toBe(400);
    expect(((await reused.json()) as { error: string }).error).toBe('invalid_grant');

    // The relay's plain token still works on /mcp.
    const plain = await fetch(app.base + '/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(plain.status).toBe(200);
    await Bun.sleep(50);
    expect(await fs.readFile(file, 'utf8')).not.toContain(tokens.access_token);
  } finally {
    await mcp.close();
    app.close();
  }
});

test('sign-ins survive a relay restart, and end when the relay token changes', async () => {
  const file = path.join(dir, 'connector.json');
  const first = await relay(new Connector({ token, file }));
  const { tokens } = await fullSignIn(first.base);
  first.close();
  await Bun.sleep(50);
  expect(new Connector({ token, file }).verify(tokens.access_token)).toBe('claude@cloud');
  expect(new Connector({ token: 'a-new-relay-token', file }).verify(tokens.access_token)).toBeNull();
});

test('ChatGPT signs in the same way and claims as chatgpt@cloud', async () => {
  const connector = new Connector({ token });
  const app = await relay(connector);
  try {
    const { tokens } = await fullSignIn(app.base, 'https://chatgpt.com/connector_platform_oauth_redirect');
    expect(connector.verify(tokens.access_token)).toBe('chatgpt@cloud');
  } finally {
    app.close();
  }
});

test('only Claude’s, ChatGPT’s and loopback redirect addresses are accepted', async () => {
  expect(allowedRedirect(CALLBACK)).toBe(true);
  expect(allowedRedirect('https://chatgpt.com/connector_platform_oauth_redirect')).toBe(true);
  expect(allowedRedirect('https://chatgpt.com/connector_platform_oauth_redirect/cb_123')).toBe(true);
  expect(allowedRedirect('https://chatgpt.com/elsewhere')).toBe(false);
  expect(allowedRedirect('http://127.0.0.1:51234/callback')).toBe(true);
  expect(allowedRedirect('https://claude.com/api/mcp/auth_callback')).toBe(true);
  expect(allowedRedirect('http://localhost:3118/callback')).toBe(true);
  expect(allowedRedirect('https://evil.example/api/mcp/auth_callback')).toBe(false);
  expect(allowedRedirect('https://claude.ai.evil.example/api/mcp/auth_callback')).toBe(false);
  expect(allowedRedirect('https://claude.ai/elsewhere')).toBe(false);
  const app = await relay(new Connector({ token }));
  try {
    const reg = await fetch(app.base + '/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['https://evil.example/cb'] }),
    });
    expect(reg.status).toBe(400);
    // An unknown client gets an error page, never a redirect.
    const r = await fetch(`${app.base}/oauth/authorize?client_id=x&redirect_uri=${encodeURIComponent('https://evil.example/cb')}`, { redirect: 'manual' });
    expect(r.status).toBe(400);
  } finally {
    app.close();
  }
});

test('without the connector the relay exposes no OAuth routes', async () => {
  const { server } = await startServer({ port: 0, host: '127.0.0.1', token });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    expect((await fetch(base + '/.well-known/oauth-authorization-server')).status).toBe(401);
    expect((await fetch(base + '/mcp', { method: 'POST' })).headers.get('www-authenticate')).toBeNull();
  } finally {
    server.close();
  }
});

test('connectorOrigin wants https on the standard port', () => {
  expect(connectorOrigin('https://mac.tail1.ts.net/mcp')).toBe('https://mac.tail1.ts.net');
  expect(() => connectorOrigin('http://mac.local:7777')).toThrow('https://');
  expect(() => connectorOrigin('https://mac.example:8443')).toThrow('standard HTTPS port');
  expect(() => connectorOrigin('https://mac.example/?token=x')).toThrow('query');
});

test('mcp setup saves the connector on the host, and --off revokes it', async () => {
  const p = paths(dir);
  const quiet = { restart: async () => 'restarted', probe: async () => true, open: false };
  await saveConfig(p, { role: 'client', url: 'http://host:7777', token });
  await expect(runMcpSetup(p, { ...quiet, tailscaleName: async () => 'mac.tail1.ts.net' })).rejects.toThrow('on the host');

  await saveConfig(p, { role: 'host', token, relay: { port: 7777 } });
  await expect(runMcpSetup(p, { ...quiet, tailscaleName: async () => null })).rejects.toThrow('Tailscale');

  expect(await runMcpSetup(p, { ...quiet, tailscaleName: async () => 'mac.tail1.ts.net' })).toBe(0);
  expect((await loadConfig(p)).relay).toEqual({ port: 7777, tunnel: 'tailscale', connector: { url: 'https://mac.tail1.ts.net', agent: 'claude@cloud' } });

  expect(await runMcpSetup(p, { ...quiet, url: 'https://relay.example.com', agent: 'claude@web' })).toBe(0);
  expect((await loadConfig(p)).relay?.connector).toEqual({ url: 'https://relay.example.com', agent: 'claude@web' });

  await fs.writeFile(p.connector, '{}');
  expect(await runMcpSetup(p, { ...quiet, off: true })).toBe(0);
  expect((await loadConfig(p)).relay?.connector).toBeUndefined();
  expect(await Bun.file(p.connector).exists()).toBe(false);
});
