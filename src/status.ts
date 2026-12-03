/**
 * `handover status`: what this machine is and what it's connected to, in one
 * screen. Read-only: unlike `devices`, it never starts a relay to answer.
 */

import { autoSummary } from './agents.ts';
import { probe } from './client.ts';
import { agentName, DEFAULT_PORT, endpoint, loadConfig, roleOf } from './config.ts';
import { connect } from './connect.ts';
import { groupDevices } from './devices.ts';
import type { Paths } from './paths.ts';
import { lanAddresses } from './server.ts';
import { serviceIsOurs, serviceStart, serviceState, type ServiceState } from './service.ts';
import { STATUS, type Device, type Role } from './types.ts';
import { VERSION } from './version.ts';

export interface StatusReport {
  version: string;
  machine: string;
  role: Role | null;
  /** The relay this machine uses: its own on a host, the host's on a client. */
  relay: { url: string; state: 'ok' | 'unreachable' | 'unauthorized' } | null;
  /** Host only: where other machines and claude.ai reach it. */
  addresses?: string[];
  tunnel?: string;
  connector?: { url: string; agent: string };
  service: string;
  autoPickup: string;
  devices?: Device[];
  tasks?: { pending: number; running: number };
}

const SERVICE: Record<ServiceState, string> = {
  running: 'runs at login',
  stopped: 'installed, not running (handover service restart)',
  'not-installed': 'not installed (handover service install)',
  unsupported: 'no service manager here',
  legacy: 'old v0.5.0 logon task (handover service uninstall)',
};

export async function statusReport(p: Paths): Promise<StatusReport> {
  const config = await loadConfig(p);
  const role = roleOf(config) ?? null;
  const svc = await serviceState();
  const ours = ['running', 'stopped'].includes(svc) ? await serviceIsOurs() : true;
  const atLogin = svc === 'running' && ours;
  const report: StatusReport = {
    version: VERSION,
    machine: agentName(config),
    role,
    relay: null,
    service: !ours
      ? `${SERVICE[svc]} (another handover install)`
      : svc === 'running' && (await serviceStart()) === 'startup'
        ? 'runs when Windows starts, before sign-in'
        : SERVICE[svc],
    autoPickup: role ? autoSummary(config, atLogin) : 'off',
  };
  if (!role || !endpoint(config).token) return report;

  if (role === 'host') {
    const port = config.relay?.port ?? DEFAULT_PORT;
    report.addresses = [`http://127.0.0.1:${port}`, ...lanAddresses().map((ip) => `http://${ip}:${port}`)];
    if (config.relay?.tunnel) report.tunnel = config.relay.tunnel;
    const c = config.relay?.connector;
    if (c) report.connector = { url: `${c.url}/mcp`, agent: c.agent ?? 'claude@cloud' };
  }

  const { api, label } = await connect(p, config);
  const url = label.replace(/^this host \((.*)\)$/, '$1');
  const state = await probe({ url, token: endpoint(config).token });
  report.relay = { url, state };
  if (state !== 'ok') return report;
  const [presence, tasks] = await Promise.all([api.agents({ all: true }), api.list()]);
  report.devices = groupDevices(presence);
  report.tasks = {
    pending: tasks.filter((t) => t.status === STATUS.PENDING).length,
    running: tasks.filter((t) => t.status === STATUS.CLAIMED).length,
  };
  return report;
}

const RELAY_STATE = {
  ok: 'reachable, token accepted',
  unreachable: 'not answering',
  unauthorized: 'rejects this machine’s token',
} as const;

export function formatStatus(r: StatusReport): string {
  const lines: Array<[string, string]> = [['handover', r.version], ['machine', r.machine]];
  if (!r.role) {
    lines.push(['role', 'not set up: run handover host (the hub) or handover join']);
  } else {
    lines.push(['role', r.role === 'host' ? 'host (runs the relay other machines join)' : 'client (joined a host)']);
    if (r.relay) {
      // A host's relay starts on demand (Claude Code, wait, worker), so idle isn't a fault.
      const idle = r.role === 'host' && r.relay.state === 'unreachable';
      lines.push([r.role === 'host' ? 'relay' : 'host', `${r.relay.url}  ${idle ? 'not running right now (starts on demand)' : RELAY_STATE[r.relay.state]}`]);
    }
    for (const a of r.addresses?.slice(1) ?? []) lines.push(['lan', a]);
    if (r.tunnel) lines.push(['tunnel', r.tunnel]);
    if (r.role === 'host') lines.push(['claude.ai', r.connector ? `${r.connector.url}  as ${r.connector.agent}` : 'off (handover mcp setup)']);
  }
  lines.push(['service', r.service], ['auto-pickup', r.autoPickup]);
  if (r.tasks) lines.push(['tasks', `${r.tasks.pending} waiting, ${r.tasks.running} running`]);
  if (r.devices) {
    const online = r.devices.filter((d) => d.online).map((d) => d.machine);
    const offline = r.devices.filter((d) => !d.online).map((d) => d.machine);
    lines.push(['machines', `${online.length ? online.join(', ') : 'none'} online${offline.length ? `; ${offline.join(', ')} offline` : ''}`]);
  }
  const width = Math.max(...lines.map(([k]) => k.length));
  return lines.map(([k, v]) => `${k.padEnd(width)}  ${v}`).join('\n');
}

export async function runStatus(p: Paths, { json = false } = {}): Promise<number> {
  const report = await statusReport(p);
  console.log(json ? JSON.stringify(report, null, 2) : formatStatus(report));
  // Exit 1 when this machine can't work: not set up, or a client that can't reach its host.
  if (!report.role || !report.relay) return 1;
  return report.role === 'client' && report.relay.state !== 'ok' ? 1 : 0;
}
