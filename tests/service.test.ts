import { afterEach, expect, test } from 'bun:test';
import { plist, taskXml, unit } from '../src/service.ts';

const saved = process.env.HANDOVER_HOME;
afterEach(() => {
  if (saved === undefined) delete process.env.HANDOVER_HOME;
  else process.env.HANDOVER_HOME = saved;
});

test('service definitions carry a custom HANDOVER_HOME so the relay reads the same config', () => {
  process.env.HANDOVER_HOME = '/tmp/hand over & co';
  expect(plist()).toContain('<key>HANDOVER_HOME</key><string>/tmp/hand over &amp; co</string>');
  expect(unit()).toContain('Environment="HANDOVER_HOME=/tmp/hand over & co"');
  expect(plist()).toContain('<string>serve</string>');
});

test('without HANDOVER_HOME the service uses the default folder', () => {
  delete process.env.HANDOVER_HOME;
  expect(plist()).not.toContain('HANDOVER_HOME');
  expect(unit()).not.toContain('HANDOVER_HOME');
  expect(plist()).toContain('<key>PATH</key>');
});

test('the Windows logon task passes the data folder and log, is not hidden, and has no time limit', () => {
  process.env.HANDOVER_HOME = '/tmp/hand over';
  const xml = taskXml();
  // Hidden tasks launched through conhost --headless are what antivirus flags as persistence.
  expect(xml).not.toContain('conhost');
  expect(xml).not.toContain('--headless');
  expect(xml).not.toContain('<Hidden>');
  expect(xml).toMatch(/<Arguments>[^<]*serve --home "\/tmp\/hand over" --log /);
  expect(xml).toContain('<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>');
  expect(xml).toContain('<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>');
  expect(xml).toContain('<LogonTrigger>');
});

test('v0.5.0 hidden conhost tasks are recognised as legacy; the current task is not', async () => {
  const { isLegacyTaskXml } = await import('../src/service.ts');
  const legacy = '<Settings><Hidden>true</Hidden></Settings><Exec><Command>C:\\Windows\\System32\\conhost.exe</Command><Arguments>--headless "C:\\x\\handover.exe" serve</Arguments></Exec>';
  expect(isLegacyTaskXml(legacy)).toBe(true);
  expect(isLegacyTaskXml('<Exec><Command>C:\\Windows\\System32\\conhost.exe</Command></Exec>')).toBe(true);
  expect(isLegacyTaskXml(taskXml())).toBe(false);
});

test('the logon task runs as the user’s SID, never WORKGROUP\\user', async () => {
  const { sidFromWhoami } = await import('../src/service.ts');
  expect(sidFromWhoami('"desktop-1\\kylep","S-1-5-21-1004336348-1177238915-682003330-1001"\r\n')).toBe('S-1-5-21-1004336348-1177238915-682003330-1001');
  expect(sidFromWhoami('')).toBeNull();
  const sid = 'S-1-5-21-1-2-3-1001';
  expect(taskXml(sid)).toContain(`<UserId>${sid}</UserId>`);
  const saved = { domain: process.env.USERDOMAIN, user: process.env.USERNAME };
  process.env.USERDOMAIN = 'WORKGROUP';
  process.env.USERNAME = 'kylep';
  try {
    // The fallback is the bare name, which Task Scheduler resolves on the local machine.
    expect(taskXml()).toContain('<UserId>kylep</UserId>');
    expect(taskXml()).not.toContain('WORKGROUP');
  } finally {
    for (const [k, v] of [['USERDOMAIN', saved.domain], ['USERNAME', saved.user]] as const)
      if (v == null) delete process.env[k];
      else process.env[k] = v;
  }
});

test.skipIf(process.platform !== 'win32')('on Windows the logon task user is this account’s SID', async () => {
  const { windowsUserId } = await import('../src/service.ts');
  expect(await windowsUserId()).toMatch(/^S-1-5-/);
});

test('an administrator’s startup task starts at boot, logs on with the password, and lets the user run it', async () => {
  const { taskStart, isLegacyTaskXml } = await import('../src/service.ts');
  const account = { sid: 'S-1-5-21-1-2-3-1001', name: 'KYLES_PC\\kylep' };
  const xml = taskXml(account, 'startup');
  expect(xml).toContain('<BootTrigger>');
  expect(xml).not.toContain('<LogonTrigger>');
  expect(xml).toContain('<UserId>KYLES_PC\\kylep</UserId>');
  expect(xml).toContain('<LogonType>Password</LogonType>');
  // Never elevated, even though an administrator registered it.
  expect(xml).toContain('<RunLevel>LeastPrivilege</RunLevel>');
  // The user can read and run it from a normal terminal (status, restart).
  expect(xml).toContain(`<SecurityDescriptor>D:(A;;FA;;;SY)(A;;FA;;;BA)(A;;GRGX;;;${account.sid})</SecurityDescriptor>`);
  expect(xml).not.toContain('conhost');
  expect(taskStart(xml)).toBe('startup');
  expect(isLegacyTaskXml(xml)).toBe(false);
  // The login task is unchanged.
  const login = taskXml(account.sid);
  expect(taskStart(login)).toBe('login');
  expect(login).toContain('<LogonType>InteractiveToken</LogonType>');
  expect(login).not.toContain('SecurityDescriptor');
});

test('whoami output gives the logon name and whether this terminal is elevated', async () => {
  const { nameFromWhoami, elevatedFromWhoami } = await import('../src/service.ts');
  expect(nameFromWhoami('"kyles_pc\\kylep","S-1-5-21-1-2-3-1001"\r\n')).toBe('kyles_pc\\kylep');
  expect(nameFromWhoami('')).toBeNull();
  expect(elevatedFromWhoami('"Mandatory Label\\High Mandatory Level","Label","S-1-16-12288",""')).toBe(true);
  expect(elevatedFromWhoami('"Mandatory Label\\Medium Mandatory Level","Label","S-1-16-8192",""')).toBe(false);
});
