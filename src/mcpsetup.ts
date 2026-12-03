/**
 * `handover mcp setup`: turns on the Claude connector on the host, so
 * claude.ai (and Claude Code on the web and in a terminal, which get the
 * account's connectors) can use handover. Claude signs in with OAuth once;
 * docs/connector.md.
 */

import { rm } from 'node:fs/promises';
import { DEFAULT_CONNECTOR_AGENT } from './connector.ts';
import { loadConfig, roleOf, saveConfig } from './config.ts';
import type { Paths } from './paths.ts';
import { isWindows } from './paths.ts';
import { runProcess } from './process.ts';
import { installService, serviceIsOurs, serviceState, serviceSupported } from './service.ts';
import { validateAgent } from './store.ts';
import type { Config } from './types.ts';

export const CONNECTORS_PAGE = 'https://claude.ai/customize/connectors';

export interface McpSetupOptions {
  url?: string;
  agent?: string;
  off?: boolean;
  /** Open the claude.ai connectors page (default: in a terminal). */
  open?: boolean;
  /** Tests: where Tailscale's name comes from, and whether the relay is (re)started. */
  tailscaleName?: () => Promise<string | null>;
  restart?: () => Promise<string>;
  probe?: (url: string) => Promise<boolean>;
}

const say = (m: string) => console.log(m);

/** https origin claude.ai can reach: HTTPS on the standard port, no path. */
export function connectorOrigin(input: string): string {
  let u: URL;
  try {
    u = new URL(input.trim());
  } catch {
    throw new Error(`--url must be a full https:// address, not "${input}"`);
  }
  if (u.protocol !== 'https:') throw new Error('--url must start with https:// (claude.ai only connects over HTTPS)');
  if (u.port && u.port !== '443') throw new Error('--url must use the standard HTTPS port: claude.ai doesn’t connect to other ports');
  if (u.username || u.password || u.search) throw new Error('--url must not carry a user name, password or query (the token never goes in a URL)');
  return u.origin;
}

/** This machine's Tailscale name, e.g. mac.tailnet.ts.net, when Tailscale is installed and up. */
async function tailscaleName(): Promise<string | null> {
  const cli = Bun.which('tailscale');
  if (!cli) return null;
  const r = await runProcess(cli, ['status', '--json'], { timeoutMs: 10_000 }).catch(() => null);
  if (r?.code !== 0) return null;
  try {
    const name = String((JSON.parse(r.stdout) as { Self?: { DNSName?: string } }).Self?.DNSName ?? '').replace(/\.$/, '');
    return name || null;
  } catch {
    return null;
  }
}

/** Restarts the relay so it picks up the change; returns what happened. */
async function restartRelay(): Promise<string> {
  if (!serviceSupported()) return 'Restart the relay to apply this (handover serve).';
  const state = await serviceState();
  if (['running', 'stopped'].includes(state) && !(await serviceIsOurs()))
    return 'A login service from another handover install runs the relay: restart it to apply this.';
  // The service also runs the tunnel, and claude.ai needs the relay up whenever you use it.
  await installService();
  return 'Relay restarted; it runs at login.';
}

/** The connector's public address serves its sign-in metadata. */
export async function connectorAnswers(origin: string): Promise<boolean> {
  try {
    const r = await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`, { signal: AbortSignal.timeout(5_000) });
    if (!r.ok) return false;
    return ((await r.json()) as { resource?: string }).resource === `${origin}/mcp`;
  } catch {
    return false;
  }
}

async function reachable(origin: string, probe: (url: string) => Promise<boolean>): Promise<boolean> {
  for (let i = 0; i < 10; i++) {
    if (await probe(origin)) return true;
    await Bun.sleep(2_000);
  }
  return false;
}

function openPage(url: string): void {
  const [cmd, ...args] =
    process.platform === 'darwin' ? ['open', url] : isWindows ? ['explorer.exe', url] : ['xdg-open', url];
  try {
    Bun.spawn([cmd!, ...args], { stdio: ['ignore', 'ignore', 'ignore'] }).unref();
  } catch {
    // no browser here: the page is printed anyway
  }
}

export async function runMcpSetup(p: Paths, o: McpSetupOptions = {}): Promise<number> {
  const config = await loadConfig(p);
  if (roleOf(config) !== 'host')
    throw new Error(
      roleOf(config) === 'client'
        ? 'run handover mcp setup on the host: claude.ai connects to the host’s relay, and this machine joined one'
        : 'not set up: run handover host first'
    );
  const restart = o.restart ?? restartRelay;

  if (o.off) {
    const { connector: _off, ...relay } = config.relay ?? {};
    await saveConfig(p, { ...config, relay });
    await rm(p.connector, { force: true });
    say('Claude connector off; every Claude sign-in to this relay is revoked.');
    say(await restart());
    say(`Remove “Handover” at ${CONNECTORS_PAGE} too.`);
    return 0;
  }

  const relay = config.relay ?? {};
  let tunnel = relay.tunnel;
  let origin = o.url ? connectorOrigin(o.url) : relay.connector?.url;
  if (!origin) {
    const name = await (o.tailscaleName ?? tailscaleName)();
    if (name && tunnel !== 'cloudflared') {
      origin = `https://${name}`;
      tunnel = 'tailscale';
    }
  }
  if (!origin)
    throw new Error(
      [
        'claude.ai reaches the relay from the internet, over HTTPS on port 443, at an address that doesn’t change. Either:',
        '  • install Tailscale and turn on Funnel for this machine, then run handover mcp setup again (it uses https://<machine>.<tailnet>.ts.net), or',
        '  • put the relay (http://127.0.0.1:' + (relay.port ?? 7777) + ') behind your own HTTPS address and run handover mcp setup --url https://…',
        tunnel === 'cloudflared' ? 'A Cloudflare quick tunnel gets a new address each restart, so Claude would lose the connector: use a named tunnel with --url.' : '',
      ].filter(Boolean).join('\n')
    );
  const agent = o.agent ?? relay.connector?.agent ?? DEFAULT_CONNECTOR_AGENT;
  validateAgent(agent, 'agent name');

  const next: Config = { ...config, relay: { ...relay, ...(tunnel ? { tunnel } : {}), connector: { url: origin, agent } } };
  await saveConfig(p, next);
  say(`Saved ${p.config}`);
  say(await restart());

  const mcpUrl = `${origin}/mcp`;
  if (await reachable(origin, o.probe ?? connectorAnswers)) say(`✓ ${mcpUrl} answers from the internet`);
  else
    say(
      `⚠️ ${mcpUrl} doesn’t answer yet. ${tunnel === 'tailscale' ? 'Check Funnel is allowed for this machine in the Tailscale admin console, then ' : 'Check your HTTPS proxy forwards to the relay, then '}see handover service log.`
    );

  say(`
Claude connector
  URL:    ${mcpUrl}
  Agent:  ${agent}${agent.includes('@') ? ` (send it tasks with --to ${agent.slice(agent.indexOf('@') + 1)})` : ''}

Add it to Claude once. It then works in claude.ai projects, the Claude apps, and Claude Code on the web and in your terminal:
  1. Open ${CONNECTORS_PAGE} → Add → Add custom connector
  2. Name: Handover    URL: ${mcpUrl}
     If Claude asks how to register, choose “Register automatically”.
  3. Click Connect, paste the token from handover token, and approve.
Claude stays signed in from then on.

The same URL works for:
  • ChatGPT (developer mode): add it as an app with OAuth sign-in. It claims as chatgpt@cloud (--to chatgpt).
  • Codex CLI on a machine that hasn't joined: codex mcp add handover --url ${mcpUrl}, then codex mcp login handover.
Undo: handover mcp setup --off`);

  if (o.open ?? process.stdout.isTTY) openPage(CONNECTORS_PAGE);
  return 0;
}
