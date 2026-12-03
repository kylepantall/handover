import { connectorAnswers } from './mcpsetup.ts';
import { existsSync } from 'node:fs';
import { ADAPTERS, autoKinds, autoSummary, fullAccessFor } from './agents.ts';
import { hookInstalled } from './claude.ts';
import { probe } from './client.ts';
import { agentName, DEFAULT_PORT, endpoint, loadConfig, roleOf } from './config.ts';
import { hostUrl } from './connect.ts';
import type { Paths } from './paths.ts';
import { serviceIsOurs, serviceStart, serviceState } from './service.ts';
import { AGENT_KINDS, type Config } from './types.ts';
import { compareVersions, latestVersion, resolveRef } from './update.ts';
import { VERSION } from './version.ts';

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'info';

export interface Check {
  area: string;
  status: CheckStatus;
  detail: string;
  fix?: string;
}

export async function runChecks(p: Paths, { offline = false } = {}): Promise<Check[]> {
  const checks: Check[] = [];
  const add = (area: string, status: CheckStatus, detail: string, fix?: string) => checks.push({ area, status, detail, fix });

  add('handover', 'info', `${VERSION} (${process.platform}/${process.arch}, data in ${p.dir})`);
  if (!offline) {
    try {
      const latest = await latestVersion(await resolveRef('main'));
      if (compareVersions(latest, VERSION) > 0) add('update', 'warn', `${latest} is available`, 'handover update');
    } catch {
      add('update', 'info', 'could not check GitHub for a newer version');
    }
  }

  let config: Config = {};
  if (!existsSync(p.config)) add('config', 'fail', 'not set up yet', 'handover host or handover join');
  else {
    try {
      config = await loadConfig(p);
      add('config', 'ok', p.config);
    } catch (err) {
      add('config', 'fail', (err as Error).message, `Fix ${p.config} or rerun handover setup`);
    }
  }

  const role = roleOf(config);
  const ep = endpoint(config);
  add('agent', 'info', agentName(config));
  if (!role || !ep.token) {
    add('role', 'fail', 'not set up', 'handover host (this machine is the hub) or handover join');
  } else if (role === 'host') {
    add('role', 'info', 'host: runs the relay; share access with handover link');
    const local = { url: `http://127.0.0.1:${config.relay?.port ?? DEFAULT_PORT}`, token: ep.token };
    const state = await probe(local);
    if (state === 'ok') add('relay', 'ok', `${local.url} running, token accepted`);
    else if (state === 'unauthorized') add('relay', 'fail', `${local.url} is another handover with a different token`, 'handover service restart');
    else if (['running', 'stopped'].includes(await serviceState()) && (await serviceIsOurs()))
      add('relay', 'fail', `${local.url} not answering, but the login service is installed`, `handover service restart (log: ${p.log})`);
    // Hosted on demand: not running is the normal idle state, not a failure.
    else add('relay', 'info', 'not running right now; starts with Claude Code’s MCP server, wait or worker', 'handover service install (to keep it running)');
  } else {
    const url = (await hostUrl(p, config)) ?? ep.url;
    add('role', 'info', `client of ${url}${config.discover ? ' (found on this network)' : ''}`);
    const state = await probe({ url, token: ep.token });
    if (state === 'ok') add('host', 'ok', `${url} reachable, token accepted`);
    else if (state === 'unauthorized') add('host', 'fail', `${url} rejected the token`, 'handover join (with the token from handover link on the host)');
    else
      add('host', 'fail', `${url} not answering`, 'Is the host on? A Windows host runs its relay while Claude Code is open there; handover doctor on the host');
    if (!autoKinds(config).length && ['running', 'stopped'].includes(await serviceState()) && (await serviceIsOurs()))
      add('service', 'warn', 'this client has a login service but auto-pickup is off', 'handover service uninstall');
  }

  if (role === 'host') {
    const svc = await serviceState();
    if (svc === 'legacy')
      add('service', 'fail', 'old hidden logon task from v0.5.0 (the pattern antivirus flagged)', "handover service uninstall, or delete 'handover-relay' in Task Scheduler");
    else if (svc === 'running')
      add('service', 'ok', (await serviceStart()) === 'startup' ? 'relay runs when Windows starts, before sign-in' : 'relay runs at login');
    else if (svc === 'stopped') add('service', 'warn', 'installed but not running', `handover service restart (log: ${p.log})`);
    else if (svc === 'not-installed')
      add('service', 'info', 'not installed: the relay runs inside handover (Claude Code’s MCP server, wait, worker) while one is open', 'handover service install');
    else add('service', 'info', 'no service manager here; run handover serve yourself');
    if (config.relay?.tunnel && !Bun.which(config.relay.tunnel))
      add('tunnel', 'fail', `${config.relay.tunnel} not installed`, config.relay.tunnel === 'tailscale' ? 'brew install tailscale' : 'brew install cloudflared');
    const connector = config.relay?.connector;
    if (connector) {
      const mcpUrl = `${connector.url}/mcp`;
      if (offline) add('claude.ai', 'info', `connector at ${mcpUrl}`);
      else if (await connectorAnswers(connector.url)) add('claude.ai', 'ok', `connector answers at ${mcpUrl}`);
      else add('claude.ai', 'fail', `connector not reachable at ${mcpUrl}`, 'handover service restart, then handover service log');
    }
  }

  for (const kind of AGENT_KINDS) {
    const a = ADAPTERS[kind];
    const area = a.label.toLowerCase();
    const state = await a.mcpState();
    if (state === 'registered') add(area, 'ok', 'handover MCP server registered');
    else if (state === 'missing') add(area, 'warn', 'MCP server not registered', role === 'host' ? 'handover host' : 'handover join');
    else if (state === 'outdated')
      add(area, 'warn', 'MCP server registered without its own address, so tasks sent to it are missed', role === 'host' ? 'handover host' : 'handover join');
    else add(area, 'info', `${kind} CLI not found`);
    if (kind === 'claude' && state !== 'not-installed') {
      try {
        if (await hookInstalled()) add('claude hook', 'ok', 'pending handovers shown at session start');
        else add('claude hook', 'info', 'SessionStart hook not installed', 'handover setup');
      } catch (err) {
        add('claude hook', 'warn', (err as Error).message);
      }
    }
  }

  if (role) {
    const svc = await serviceState();
    const atLogin = svc === 'running' && (await serviceIsOurs());
    const kinds = autoKinds(config);
    const missing = kinds.filter((k) => !ADAPTERS[k]?.bin());
    const full = kinds.filter((k) => fullAccessFor(config, k));
    if (!kinds.length) add('auto-pickup', 'info', 'off: tasks wait until you ask an agent', 'handover agents all on');
    else if (missing.length) add('auto-pickup', 'fail', `${missing.join(', ')} CLI not found`, `install it, or handover agents ${missing[0]} off`);
    else add('auto-pickup', full.length ? 'warn' : 'ok', autoSummary(config, atLogin), full.length ? `handover agents ${full.length > 1 ? 'all' : full[0]} default-access` : undefined);
  }
  return checks;
}

const ICONS: Record<CheckStatus, string> = { ok: '✓', warn: '!', fail: '✗', info: '·' };

export function formatChecks(checks: Check[]): string {
  const width = Math.max(...checks.map((c) => c.area.length));
  return checks
    .map((c) => `${ICONS[c.status]} ${c.area.padEnd(width)}  ${c.detail}${c.fix ? `\n  ${' '.repeat(width)}  → ${c.fix}` : ''}`)
    .join('\n');
}

export async function runDoctor(p: Paths, { json = false } = {}): Promise<number> {
  const checks = await runChecks(p);
  process.stdout.write((json ? JSON.stringify(checks, null, 2) : formatChecks(checks)) + '\n');
  return checks.some((c) => c.status === 'fail') ? 1 : 0;
}
