/**
 * Keeps `handover serve` running at login: launchd on macOS, a systemd user
 * unit on Linux, a Task Scheduler task on Windows. On Windows, an
 * administrator install runs it when the PC starts, before anyone signs in.
 */

import * as ui from '@clack/prompts';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { selfCommand } from './claude.ts';
import { DEFAULT_PORT, loadConfig } from './config.ts';
import { isWindows, paths, windowsSystem } from './paths.ts';
import { runProcess } from './process.ts';

/** 'legacy': the hidden conhost logon task v0.5.0 created (the pattern antivirus flagged). */
export type ServiceState = 'running' | 'stopped' | 'not-installed' | 'unsupported' | 'legacy';

/** True for v0.5.0's task: hidden, run through conhost --headless. */
export const isLegacyTaskXml = (xml: string): boolean => /conhost|<Hidden>\s*true\s*<\/Hidden>/i.test(xml);

const LABEL = 'com.kylepantall.handover';
/** Absolute, like the Windows system tools: never whatever `launchctl` PATH finds first. */
const LAUNCHCTL = '/bin/launchctl';
const UNIT = 'handover.service';
const TASK = 'handover-relay';

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const plistPath = () => join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
const unitPath = () => join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'systemd', 'user', UNIT);
const domain = () => `gui/${userInfo().uid}`;

/** Env the service needs: PATH (so --tunnel finds tailscale/cloudflared) and a custom HANDOVER_HOME. */
function serviceEnv(): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    ...(process.env.HANDOVER_HOME ? { HANDOVER_HOME: process.env.HANDOVER_HOME } : {}),
  };
}

export function serviceSupported(): boolean {
  return process.platform === 'darwin' || isWindows || (process.platform === 'linux' && Bun.which('systemctl') != null);
}

/**
 * Whether setup turns the login service on unless told otherwise. Not on
 * Windows: there the relay runs inside handover's MCP server instead, and a
 * logon task is what antivirus behaviour engines score as persistence.
 */
export const serviceByDefault = (): boolean => serviceSupported() && !isWindows;

/** Windows quoting for one argument of a command line (CommandLineToArgvW rules). */
const winArg = (a: string) => (/^[^\s"]+$/.test(a) ? a : `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`);

/**
 * When the Windows task starts. 'login': when this user signs in; any user
 * can install it. 'startup': when the PC starts, before anyone signs in, like
 * a service; it needs an administrator and the account's password.
 */
export type WindowsStart = 'login' | 'startup';

/** The account a startup task runs as: its SID (for the task's permissions) and DOMAIN\\user (to log on). */
export interface WindowsAccount {
  sid: string;
  name: string;
}

/**
 * Task Scheduler definition (opt-in on Windows; by default the relay runs
 * inside handover's MCP server while Claude Code is open). It is deliberately
 * not hidden: a hidden logon task launched through conhost --headless is what
 * antivirus behaviour engines flag as malware persistence. Task actions can't
 * set environment variables, so the data folder is passed as `--home`. No
 * battery or 72-hour limits, and it restarts if it crashes.
 *
 * The startup task logs on with the stored password, so it has the user's
 * profile, Credential Manager and DPAPI (git, gh, Codex and Claude Code
 * sign-ins all work), and runs without admin rights. An administrator
 * registers it, so its security descriptor lets the user read, run and stop
 * it from a normal terminal (`handover status`, `handover service restart`).
 */
export function taskXml(user: string | WindowsAccount = process.env.USERNAME ?? userInfo().username, start: WindowsStart = 'login'): string {
  const [exe, ...args] = selfCommand('serve', '--home', paths().dir, '--log', paths().log);
  const commandLine = args.map(winArg).join(' ');
  const account = typeof user === 'string' ? { sid: user, name: user } : user;
  const startup = start === 'startup';
  const sddl = startup && /^S-1-/.test(account.sid) ? `D:(A;;FA;;;SY)(A;;FA;;;BA)(A;;GRGX;;;${account.sid})` : '';
  const trigger = startup
    ? '<BootTrigger><Enabled>true</Enabled><Delay>PT30S</Delay></BootTrigger>'
    : `<LogonTrigger><Enabled>true</Enabled><UserId>${xml(account.sid)}</UserId></LogonTrigger>`;
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Handover relay (handover serve)</Description>${sddl ? `<SecurityDescriptor>${sddl}</SecurityDescriptor>` : ''}</RegistrationInfo>
  <Triggers>${trigger}</Triggers>
  <Principals><Principal id="Author"><UserId>${xml(startup ? account.name : account.sid)}</UserId><LogonType>${startup ? 'Password' : 'InteractiveToken'}</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>
    <StartWhenAvailable>true</StartWhenAvailable>
  </Settings>
  <Actions Context="Author"><Exec><Command>${xml(exe!)}</Command><Arguments>${xml(commandLine)}</Arguments></Exec></Actions>
</Task>
`;
}

/** The SID in `whoami /user /fo csv /nh` output: "pc\kyle","S-1-5-21-…". */
export function sidFromWhoami(out: string): string | null {
  return /\bS-1(?:-\d+){2,}\b/.exec(out)?.[0] ?? null;
}

/** The DOMAIN\user in the same output, which a password logon needs. */
export function nameFromWhoami(out: string): string | null {
  return /^"([^"]+)"/.exec(out.trim())?.[1] ?? null;
}

/** Whether `whoami /groups` shows an elevated (high or system integrity) token. */
export const elevatedFromWhoami = (out: string): boolean => /\bS-1-16-(?:12288|16384)\b/.test(out);

/** True when this process runs as administrator (an elevated terminal). */
export async function isElevated(): Promise<boolean> {
  if (!isWindows) return false;
  const r = await runProcess(windowsSystem('whoami.exe'), ['/groups', '/fo', 'csv', '/nh'], { timeoutMs: 10_000 }).catch(() => null);
  return r?.code === 0 && elevatedFromWhoami(r.stdout);
}

/** Which kind of Windows task a definition is. */
export const taskStart = (definition: string): WindowsStart => (/<BootTrigger/i.test(definition) ? 'startup' : 'login');

/**
 * Who the logon task runs as. The SID always resolves; DOMAIN\user does not
 * when USERDOMAIN is something like WORKGROUP, which Task Scheduler refuses
 * with "No mapping between account names and security IDs was done".
 */
export async function windowsUserId(): Promise<string> {
  const r = await runProcess(windowsSystem('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { timeoutMs: 10_000 }).catch(() => null);
  return (r?.code === 0 && sidFromWhoami(r.stdout)) || (process.env.USERNAME ?? userInfo().username);
}

async function windowsAccount(): Promise<WindowsAccount> {
  const r = await runProcess(windowsSystem('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { timeoutMs: 10_000 });
  const sid = sidFromWhoami(r.stdout);
  const name = nameFromWhoami(r.stdout);
  if (r.code !== 0 || !sid || !name) throw new Error(`whoami /user failed: ${r.stderr.trim() || r.stdout.trim()}`);
  return { sid, name };
}

const queryTask = async (): Promise<string | null> => {
  const r = await runProcess(windowsSystem('schtasks.exe'), ['/Query', '/TN', TASK, '/XML']);
  return r.code === 0 ? r.stdout : null;
};

/** Writes the task XML where schtasks and PowerShell read it: UTF-16 with a byte-order mark. */
async function withTaskFile<T>(definition: string, use: (file: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'handover-task-'));
  try {
    const file = join(dir, 'task.xml');
    await writeFile(file, Buffer.from('\ufeff' + definition, 'utf16le'));
    return await use(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Registers the startup task. schtasks can only take the password on its
 * command line, where other processes can read it, so PowerShell's
 * Register-ScheduledTask gets it through the environment instead. Returns
 * Windows' reason on failure (a wrong password, or an account that can only
 * sign in with Windows Hello).
 */
async function registerStartupTask(account: WindowsAccount, password: string): Promise<string | null> {
  return withTaskFile(taskXml(account, 'startup'), async (file) => {
    const script =
      "$ErrorActionPreference = 'Stop'; try { Register-ScheduledTask -TaskName $env:HANDOVER_TASK_NAME " +
      '-Xml ([IO.File]::ReadAllText($env:HANDOVER_TASK_XML)) -User $env:HANDOVER_TASK_USER ' +
      '-Password $env:HANDOVER_TASK_PASSWORD -Force | Out-Null } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }';
    const r = await runProcess(windowsSystem('WindowsPowerShell\\v1.0\\powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script], {
      timeoutMs: 60_000,
      env: { HANDOVER_TASK_NAME: TASK, HANDOVER_TASK_XML: file, HANDOVER_TASK_USER: account.name, HANDOVER_TASK_PASSWORD: password },
    });
    return r.code === 0 ? null : r.stderr.trim().split(/\r?\n/)[0] || r.stdout.trim() || `exit ${r.code}`;
  });
}

/**
 * Stops the task's relay and waits (up to 5 s) for its port to close. Done
 * before replacing the task too: a replaced task's instance outlives /End, and
 * the new one then only stands by, taking over up to 30 s later.
 */
async function stopTask(): Promise<void> {
  await runProcess(windowsSystem('schtasks.exe'), ['/End', '/TN', TASK]); // fine if it wasn't running
  const end = Date.now() + 5000;
  while (Date.now() < end && (await localRelayUp())) await Bun.sleep(250);
}

async function restartTask(start: WindowsStart): Promise<void> {
  await stopTask();
  const r = await runProcess(windowsSystem('schtasks.exe'), ['/Run', '/TN', TASK]);
  if (r.code === 0) return;
  const hint = start === 'startup' ? ' (an administrator installed it: try again from an administrator terminal)' : '';
  throw new Error(`schtasks /Run /TN ${TASK} failed: ${r.stderr.trim() || r.stdout.trim()}${hint}`);
}

/**
 * Asks for the Windows password a startup task needs, or undefined when
 * nobody can answer (not Windows, or no terminal). `retry` is why the last
 * one was refused. An empty answer means "just run it at login".
 */
export function windowsPasswordPrompt(): ((retry?: string) => Promise<string | null>) | undefined {
  if (!isWindows || !process.stdin.isTTY) return undefined;
  return async (retry) => {
    if (retry) ui.log.warn(`Windows refused that password: ${retry}`);
    const answer = await ui.password({
      message: `Your Windows password for ${process.env.USERNAME ?? 'this account'}, so handover starts with the PC before anyone signs in (Enter to run it at login instead)`,
    });
    return ui.isCancel(answer) || !answer ? null : answer;
  };
}

/** Reads a password from stdin (`--password-stdin`, for scripts): the first line. */
export async function passwordFromStdin(): Promise<string | null> {
  const text = await new Response(Bun.stdin.stream()).text();
  return text.split(/\r?\n/)[0] || null;
}

export interface InstallOptions {
  /** Register the task again even if a startup task is installed (handover service install). */
  fresh?: boolean;
  /**
   * Windows: asks for the account's password. With it, an administrator
   * install becomes a startup task; null (or no prompt) keeps the login task.
   */
  password?: (retry?: string) => Promise<string | null>;
}

async function localRelayUp(): Promise<boolean> {
  const config = await loadConfig(paths()).catch(() => ({}) as Awaited<ReturnType<typeof loadConfig>>);
  const port = config.relay?.port ?? DEFAULT_PORT;
  try {
    return (await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) })).ok;
  } catch {
    return false;
  }
}

export function plist(): string {
  const args = selfCommand('serve').map((a) => `    <string>${xml(a)}</string>`).join('\n');
  const log = xml(paths().log);
  const env = Object.entries(serviceEnv())
    .map(([k, v]) => `<key>${xml(k)}</key><string>${xml(v)}</string>`)
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict>${env}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${log}</string>
  <key>StandardErrorPath</key><string>${log}</string>
</dict>
</plist>
`;
}

export function unit(): string {
  const exec = selfCommand('serve').map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
  return `[Unit]
Description=Handover relay

[Service]
ExecStart=${exec}
${Object.entries(serviceEnv())
  .map(([k, v]) => `Environment="${k}=${v.replace(/(["\\])/g, '\\$1')}"`)
  .join('\n')}
Restart=on-failure

[Install]
WantedBy=default.target
`;
}

async function must(cmd: string, args: string[]): Promise<void> {
  const r = await runProcess(cmd, args);
  if (r.code !== 0) throw new Error(`${cmd} ${args.join(' ')} failed: ${r.stderr.trim() || r.stdout.trim()}`);
}

/**
 * Unloads the job and waits until launchd has finished: bootout returns before
 * the job is gone, and loading it again meanwhile fails with
 * "Bootstrap failed: 5: Input/output error".
 */
async function unloadLaunchd(): Promise<void> {
  const target = `${domain()}/${LABEL}`;
  await runProcess(LAUNCHCTL, ['bootout', target]); // fine if it was not loaded
  const end = Date.now() + 10_000;
  while (Date.now() < end && (await runProcess(LAUNCHCTL, ['print', target])).code === 0) await Bun.sleep(200);
}

/**
 * Installs (or restarts) the service and says when it starts: 'startup' only
 * for a Windows task an administrator installed with the password.
 */
export async function installService(o: InstallOptions = {}): Promise<WindowsStart> {
  if (isWindows) return installWindowsTask(o);
  if (process.platform === 'darwin') {
    const file = plistPath();
    await mkdir(dirname(file), { recursive: true });
    await mkdir(paths().dir, { recursive: true, mode: 0o700 });
    await writeFile(file, plist());
    await unloadLaunchd();
    // Even after unloading, launchd can briefly refuse the same label (error 5).
    for (let attempt = 1; ; attempt++) {
      const r = await runProcess(LAUNCHCTL, ['bootstrap', domain(), file]);
      if (r.code === 0) break;
      if (attempt >= 5) throw new Error(`launchctl bootstrap ${domain()} ${file} failed: ${r.stderr.trim() || r.stdout.trim()}`);
      await Bun.sleep(1000);
    }
    return 'login';
  }
  if (serviceSupported()) {
    const file = unitPath();
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, unit());
    await must('systemctl', ['--user', 'daemon-reload']);
    await must('systemctl', ['--user', 'enable', '--now', UNIT]);
    await must('systemctl', ['--user', 'restart', UNIT]);
    return 'login';
  }
  throw new Error('no supported service manager (launchd, systemd --user or Task Scheduler); run `handover serve` yourself');
}

async function installWindowsTask(o: InstallOptions): Promise<WindowsStart> {
  await mkdir(paths().dir, { recursive: true });
  const existing = await queryTask();
  const elevated = o.password != null && (await isElevated());
  // Only an administrator who chose again replaces a startup task; anything else (setup,
  // handover agents, an update, a normal terminal) restarts it: re-registering needs the password.
  if (!(o.fresh && elevated) && existing && taskStart(existing) === 'startup' && !isLegacyTaskXml(existing) && (await serviceIsOurs())) {
    await restartTask('startup');
    return 'startup';
  }
  if (o.password && elevated) {
    const account = await windowsAccount();
    if (existing) await stopTask();
    let refused: string | undefined;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const password = await o.password(refused);
      if (!password) break;
      refused = (await registerStartupTask(account, password)) ?? undefined;
      if (!refused) {
        await restartTask('startup');
        return 'startup';
      }
    }
    if (refused) throw new Error(`could not register the startup task: ${refused}`);
  }
  // A startup task from another install: replacing it needs an administrator, like removing it.
  if (existing && taskStart(existing) === 'startup') await removeWindowsTask();
  else if (existing) await stopTask();
  await withTaskFile(taskXml(await windowsUserId()), (file) => must(windowsSystem('schtasks.exe'), ['/Create', '/TN', TASK, '/XML', file, '/F']));
  await restartTask('login');
  return 'login';
}

/** Removes the task; throws if it is still there (a startup task needs an administrator). */
async function removeWindowsTask(): Promise<void> {
  const schtasks = windowsSystem('schtasks.exe');
  await runProcess(schtasks, ['/End', '/TN', TASK]);
  const r = await runProcess(schtasks, ['/Delete', '/TN', TASK, '/F']);
  if (r.code === 0 || (await queryTask()) == null) return;
  throw new Error(`could not remove the '${TASK}' task (${r.stderr.trim() || r.stdout.trim()}): an administrator installed it, so run this from an administrator terminal`);
}

export async function uninstallService(): Promise<void> {
  if (isWindows) {
    if ((await queryTask()) != null) await removeWindowsTask();
  } else if (process.platform === 'darwin') {
    await unloadLaunchd();
    await rm(plistPath(), { force: true });
  } else if (serviceSupported()) {
    await runProcess('systemctl', ['--user', 'disable', '--now', UNIT]);
    await rm(unitPath(), { force: true });
    await runProcess('systemctl', ['--user', 'daemon-reload']);
  }
}

export async function serviceState(): Promise<ServiceState> {
  if (isWindows) {
    const definition = await queryTask();
    if (definition == null) return 'not-installed';
    if (isLegacyTaskXml(definition)) return 'legacy';
    // schtasks' status column is localized; ask the relay instead.
    return (await localRelayUp()) ? 'running' : 'stopped';
  }
  if (process.platform === 'darwin') {
    if (!existsSync(plistPath())) return 'not-installed';
    const r = await runProcess(LAUNCHCTL, ['print', `${domain()}/${LABEL}`]);
    return r.code === 0 && /state = running/.test(r.stdout) ? 'running' : 'stopped';
  }
  if (!serviceSupported()) return 'unsupported';
  if (!existsSync(unitPath())) return 'not-installed';
  const r = await runProcess('systemctl', ['--user', 'is-active', UNIT]);
  return r.stdout.trim() === 'active' ? 'running' : 'stopped';
}

/**
 * Whether the installed login service runs this install (its executable or
 * launcher). The service label is machine-wide, so a test checkout or a second
 * install must never remove or replace the user's real one.
 */
export async function serviceIsOurs(): Promise<boolean> {
  const [exe] = selfCommand();
  let definition = '';
  if (isWindows) {
    const xml = await queryTask();
    if (xml == null) return false;
    definition = xml;
  } else {
    const file = process.platform === 'darwin' ? plistPath() : unitPath();
    if (!existsSync(file)) return false;
    definition = await Bun.file(file).text();
  }
  return definition.includes(exe!) || (isWindows && definition.includes(exe!.replace(/\//g, '\\')));
}

/** When the installed service starts: 'startup' only for a Windows startup task. */
export async function serviceStart(): Promise<WindowsStart> {
  if (!isWindows) return 'login';
  const definition = await queryTask();
  return definition != null && taskStart(definition) === 'startup' ? 'startup' : 'login';
}
