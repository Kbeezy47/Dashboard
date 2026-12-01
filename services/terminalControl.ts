import { execFile } from 'child_process';
import { existsSync } from 'fs';
import { access } from 'fs/promises';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { TerminalStatus, TerminalUrls } from '../types';

// --- PowerShell Terminal PWA Process Control Service -------------------------
//
// Starts, stops, and inspects the local PowerShell Terminal PWA server
// (`../powershell-terminal-pwa/server.js`, bound to 0.0.0.0:8765 by default).
// Uses live `/api/health` probing plus Windows WMI process lookup so UI state
// stays accurate across dashboard refreshes and avoids orphaned processes.

const execFileAsync = promisify(execFile);

const TERMINAL_DIR = process.env.TERMINAL_PWA_DIR
  ? path.resolve(process.env.TERMINAL_PWA_DIR)
  : path.resolve(process.cwd(), '..', 'powershell-terminal-pwa');
const TERMINAL_ENTRY = path.join(TERMINAL_DIR, 'server.js');
const TERMINAL_HOST = process.env.TERMINAL_PWA_HOST || '0.0.0.0';
const TERMINAL_PORT = Number(process.env.TERMINAL_PWA_PORT) || 8765;

const STATUS_CACHE_MS = 1_500;

let inFlightAction: 'start' | 'stop' | null = null;
let cachedStatus: { value: TerminalStatus; at: number } | null = null;

function psEscape(value: string): string {
  return value.replace(/'/g, "''");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getNetworkUrls(port: number): TerminalUrls {
  const urls: TerminalUrls = {
    local: `http://localhost:${port}`,
    lan: null,
    tailscale: null,
  };
  const nets = os.networkInterfaces();
  for (const entries of Object.values(nets)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family !== 'IPv4' || info.internal) continue;
      const octets = info.address.split('.').map(Number);
      if (octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127) {
        if (!urls.tailscale) urls.tailscale = `http://${info.address}:${port}`;
      } else if (!urls.lan) {
        urls.lan = `http://${info.address}:${port}`;
      }
    }
  }
  return urls;
}

async function runPowerShell(command: string, timeout = 12_000): Promise<string> {
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', command],
      { windowsHide: true, timeout, maxBuffer: 1024 * 1024 },
    );
    return stdout.trim();
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const out = typeof e?.stdout === 'string' ? e.stdout.trim() : '';
    if (out) return out;
    const detail =
      (typeof e?.stderr === 'string' &&
        e.stderr.trim().split(/\r?\n/).filter(Boolean).at(-1)) ||
      (e?.message ? e.message.split(/\r?\n/)[0] : String(err));
    throw new Error(detail || 'PowerShell execution failed');
  }
}

interface HealthPayload {
  ok?: boolean;
  service?: string;
  pid?: number;
  port?: number;
  startedAt?: string;
  uptimeSec?: number;
  urls?: TerminalUrls;
}

async function probeHealth(timeoutMs = 1_200): Promise<HealthPayload | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${TERMINAL_PORT}/api/health`, {
      signal: controller.signal,
      cache: 'no-store',
    });
    if (!res.ok) return null;
    const data = (await res.json()) as HealthPayload;
    if (data && data.ok && data.service === 'powershell-terminal-pwa') {
      return data;
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

interface ProcessSnapshot {
  running: boolean;
  pid: number | null;
  startedAt: string | null;
  urls: TerminalUrls;
}

async function queryTerminalProcess(): Promise<ProcessSnapshot> {
  const health = await probeHealth();
  if (health) {
    return {
      running: true,
      pid: typeof health.pid === 'number' ? health.pid : null,
      startedAt: typeof health.startedAt === 'string' ? health.startedAt : null,
      urls: health.urls ?? getNetworkUrls(TERMINAL_PORT),
    };
  }

  // Fallback WMI check in case the process is still binding or unhealthy
  const cmd = [
    `$ErrorActionPreference = 'SilentlyContinue'`,
    `$p = Get-CimInstance Win32_Process |`,
    `  Where-Object { ($_.Name -ieq 'bun.exe' -or $_.Name -ieq 'node.exe') -and $_.CommandLine -and ($_.CommandLine -like '*powershell-terminal-pwa*server.js*') } |`,
    `  Select-Object -First 1`,
    `if ($p) {`,
    `  $started = if ($p.CreationDate) { $p.CreationDate.ToUniversalTime().ToString('o') } else { $null }`,
    `  @{ running = $true; pid = [int]$p.ProcessId; startedAt = $started } | ConvertTo-Json -Compress`,
    `} else {`,
    `  @{ running = $false; pid = $null; startedAt = $null } | ConvertTo-Json -Compress`,
    `}`,
  ].join('\n');

  try {
    const out = await runPowerShell(cmd);
    const lastLine = out.split(/\r?\n/).filter(Boolean).at(-1) ?? '{}';
    const parsed = JSON.parse(lastLine) as Partial<ProcessSnapshot>;
    return {
      running: Boolean(parsed.running),
      pid: typeof parsed.pid === 'number' ? parsed.pid : null,
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : null,
      urls: getNetworkUrls(TERMINAL_PORT),
    };
  } catch {
    return {
      running: false,
      pid: null,
      startedAt: null,
      urls: getNetworkUrls(TERMINAL_PORT),
    };
  }
}

function buildStatus(snap: ProcessSnapshot, error?: string | null): TerminalStatus {
  let uptimeSeconds: number | null = null;
  if (snap.running && snap.startedAt) {
    const diff = Math.floor((Date.now() - Date.parse(snap.startedAt)) / 1000);
    if (Number.isFinite(diff) && diff >= 0) {
      uptimeSeconds = diff;
    }
  }

  const state: TerminalStatus['state'] =
    inFlightAction === 'start'
      ? 'starting'
      : inFlightAction === 'stop'
        ? 'stopping'
        : snap.running
          ? 'running'
          : 'stopped';

  return {
    state,
    running: snap.running,
    pid: snap.pid,
    port: TERMINAL_PORT,
    startedAt: snap.startedAt,
    uptimeSeconds,
    urls: snap.urls,
    error: error ?? null,
  };
}

function resolveRuntimeExe(): string {
  const candidates = [
    path.join(os.homedir(), '.bun', 'bin', 'bun.exe'),
    'bun.exe',
    'node.exe',
  ];
  for (const c of candidates) {
    if (c.includes('\\') && existsSync(c)) return c;
  }
  return 'bun';
}

export async function getTerminalStatus(forceRefresh = false): Promise<TerminalStatus> {
  if (!forceRefresh && cachedStatus && Date.now() - cachedStatus.at < STATUS_CACHE_MS) {
    return buildStatus(
      {
        running: cachedStatus.value.running,
        pid: cachedStatus.value.pid,
        startedAt: cachedStatus.value.startedAt,
        urls: cachedStatus.value.urls,
      },
      cachedStatus.value.error,
    );
  }

  const snap = await queryTerminalProcess();
  const status = buildStatus(snap);
  cachedStatus = { value: status, at: Date.now() };
  return status;
}

export async function startTerminal(): Promise<TerminalStatus> {
  if (inFlightAction) {
    throw new Error(
      `PowerShell Terminal PWA is currently ${inFlightAction === 'start' ? 'starting' : 'stopping'}.`,
    );
  }

  inFlightAction = 'start';
  cachedStatus = null;

  try {
    const existing = await queryTerminalProcess();
    if (existing.running) {
      inFlightAction = null;
      const status = buildStatus(existing);
      cachedStatus = { value: status, at: Date.now() };
      return status;
    }

    await access(TERMINAL_ENTRY).catch(() => {
      throw new Error(`PowerShell Terminal PWA server.js not found at ${TERMINAL_ENTRY}`);
    });

    const runtimeExe = resolveRuntimeExe();
    const escapedRuntime = psEscape(runtimeExe);
    const escapedEntry = psEscape(TERMINAL_ENTRY);
    const escapedDir = psEscape(TERMINAL_DIR);

    const launchCmd = [
      `$ErrorActionPreference = 'Stop'`,
      `$env:TERMINAL_PWA_HOST = '${psEscape(TERMINAL_HOST)}'`,
      `$env:TERMINAL_PWA_PORT = '${TERMINAL_PORT}'`,
      `Start-Process -FilePath '${escapedRuntime}' -ArgumentList @('${escapedEntry}') -WorkingDirectory '${escapedDir}' -WindowStyle Hidden`,
    ].join('\n');

    await runPowerShell(launchCmd);

    // Poll until /api/health responds (up to 10s)
    const deadline = Date.now() + 10_000;
    let snap: ProcessSnapshot = {
      running: false,
      pid: null,
      startedAt: null,
      urls: getNetworkUrls(TERMINAL_PORT),
    };

    while (Date.now() < deadline) {
      await sleep(350);
      const health = await probeHealth(600);
      if (health) {
        snap = {
          running: true,
          pid: typeof health.pid === 'number' ? health.pid : null,
          startedAt: typeof health.startedAt === 'string' ? health.startedAt : new Date().toISOString(),
          urls: health.urls ?? getNetworkUrls(TERMINAL_PORT),
        };
        break;
      }
    }

    if (!snap.running) {
      throw new Error(`PowerShell Terminal PWA did not respond on port ${TERMINAL_PORT} within 10 seconds.`);
    }

    inFlightAction = null;
    const status = buildStatus(snap);
    cachedStatus = { value: status, at: Date.now() };
    return status;
  } finally {
    inFlightAction = null;
  }
}

export async function stopTerminal(): Promise<TerminalStatus> {
  if (inFlightAction) {
    throw new Error(
      `PowerShell Terminal PWA is currently ${inFlightAction === 'start' ? 'starting' : 'stopping'}.`,
    );
  }

  inFlightAction = 'stop';
  cachedStatus = null;

  try {
    // Capture PID from live health endpoint if available, plus any WMI matches
    const health = await probeHealth(600);
    const pidList = health?.pid ? [health.pid] : [];

    const stopCmd = [
      `$ErrorActionPreference = 'SilentlyContinue'`,
      `$pids = New-Object System.Collections.Generic.HashSet[int]`,
      ...pidList.map((p) => `[void]$pids.Add(${p})`),
      `$procs = Get-CimInstance Win32_Process |`,
      `  Where-Object { ($_.Name -ieq 'bun.exe' -or $_.Name -ieq 'node.exe') -and $_.CommandLine -and ($_.CommandLine -like '*powershell-terminal-pwa*server.js*') }`,
      `foreach ($p in $procs) { [void]$pids.Add([int]$p.ProcessId) }`,
      `foreach ($id in $pids) {`,
      `  & taskkill.exe /F /T /PID $id 2>$null | Out-Null`,
      `  Stop-Process -Id $id -Force -ErrorAction SilentlyContinue`,
      `}`,
      `exit 0`,
    ].join('\n');

    await runPowerShell(stopCmd);

    // Wait up to 4.5s for clean exit
    let snap: ProcessSnapshot = {
      running: false,
      pid: null,
      startedAt: null,
      urls: getNetworkUrls(TERMINAL_PORT),
    };
    for (let i = 0; i < 12; i++) {
      await sleep(350);
      snap = await queryTerminalProcess();
      if (!snap.running) break;
    }

    inFlightAction = null;
    const status = buildStatus(snap);
    cachedStatus = { value: status, at: Date.now() };
    return status;
  } finally {
    inFlightAction = null;
  }
}
