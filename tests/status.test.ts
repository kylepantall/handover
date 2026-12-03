import { afterEach, beforeEach, expect, test } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { saveConfig } from '../src/config.ts';
import { paths } from '../src/paths.ts';
import { startServer } from '../src/server.ts';
import { formatStatus, statusReport } from '../src/status.ts';

const token = 'status-test-token';
let dir: string;
const saved = { url: process.env.HANDOVER_URL, token: process.env.HANDOVER_TOKEN, agent: process.env.HANDOVER_AGENT };

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'handover-status-'));
  delete process.env.HANDOVER_URL;
  delete process.env.HANDOVER_TOKEN;
  delete process.env.HANDOVER_AGENT;
});
afterEach(async () => {
  for (const [k, v] of [['HANDOVER_URL', saved.url], ['HANDOVER_TOKEN', saved.token], ['HANDOVER_AGENT', saved.agent]] as const)
    if (v != null) process.env[k] = v;
  await fs.rm(dir, { recursive: true, force: true });
});

async function relay() {
  const { server, store } = await startServer({ port: 0, host: '127.0.0.1', token });
  const port = (server.address() as { port: number }).port;
  return { port, store, close: () => server.close() };
}

test('a machine that is not set up says so', async () => {
  const r = await statusReport(paths(dir));
  expect(r.role).toBeNull();
  expect(formatStatus(r)).toContain('not set up');
});

test('a host shows its relay, the claude.ai connector, tasks and machines', async () => {
  const app = await relay();
  try {
    const p = paths(dir);
    await saveConfig(p, {
      role: 'host',
      agent: 'mac',
      token,
      url: `http://127.0.0.1:${app.port}`,
      relay: { port: app.port, tunnel: 'tailscale', connector: { url: 'https://mac.tail1.ts.net', agent: 'claude@cloud' } },
    });
    app.store.pair('codex@pc');
    app.store.create({ objective: 'waiting' });
    const r = await statusReport(p);
    expect(r.role).toBe('host');
    expect(r.relay).toEqual({ url: `http://127.0.0.1:${app.port}`, state: 'ok' });
    expect(r.connector).toEqual({ url: 'https://mac.tail1.ts.net/mcp', agent: 'claude@cloud' });
    expect(r.tasks).toEqual({ pending: 1, running: 0 });
    expect(r.devices?.map((d) => d.machine)).toContain('pc');
    const text = formatStatus(r);
    expect(text).toContain('host (runs the relay other machines join)');
    expect(text).toContain('https://mac.tail1.ts.net/mcp  as claude@cloud');
    expect(text).not.toContain(token);
  } finally {
    app.close();
  }
});

test('a client shows its host, and says when the host does not answer', async () => {
  const app = await relay();
  const p = paths(dir);
  try {
    await saveConfig(p, { role: 'client', agent: 'pc', token, url: `http://127.0.0.1:${app.port}` });
    const r = await statusReport(p);
    expect(r.role).toBe('client');
    expect(r.relay?.state).toBe('ok');
    expect(formatStatus(r)).toContain('client (joined a host)');
  } finally {
    app.close();
  }
  await saveConfig(p, { role: 'client', agent: 'pc', token: 'wrong', url: 'http://127.0.0.1:9' });
  const down = await statusReport(p);
  expect(down.relay?.state).toBe('unreachable');
  expect(formatStatus(down)).toContain('not answering');
});
