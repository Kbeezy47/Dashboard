import { execFile } from 'child_process';
import { existsSync } from 'fs';
import { access, mkdir, readFile } from 'fs/promises';
import path from 'path';
import { promisify } from 'util';
import { BridgeStatus } from '../types';

// --- Coding Agent API Bridge Control service ----------------------------------
//
// Starts and stops the local Coding Agent API Bridge
// (`<BRIDGE_DIR>\.venv\Scripts\python.exe agent_bridge.py`)
// plus Tailscale Funnel (`tailscale funnel --bg <port>` / `tailscale funnel off`).
//
// Note: We spawn `.venv\Scripts\python.exe agent_bridge.py` directly instead of
// running `start_bridge.ps1` hidden, because `start_bridge.ps1` uses an
// interactive `try { Get-Content -Wait } finally { Stop-Process }` loop that
// immediately kills `agent_bridge.py` when run detached without a console.

const execFileAsync = promisify(execFile);

const BRIDGE_SCRIPT_PATH = process.env.BRIDGE_SCRIPT_PATH || '';
const BRIDGE_DIR = BRIDGE_SCRIPT_PATH ? path.dirname(BRIDGE_SCRIPT_PATH) : '';
const BRIDGE_ENTRY = BRIDGE_DIR ? path.join(BRIDGE_DIR, 'agent_bridge.py') : '';
const BRIDGE_VENV_PYTHON = BRIDGE_DIR ? path.join(BRIDGE_DIR, '.venv', 'Scripts', 'python.exe') : '';
const DEFAULT_BRIDGE_PORT = Number(process.env.BRIDGE_PORT) || 8787;

const TAILSCALE_CANDIDATES = [
  'C:\\Program Files\\Tailscale\\tailscale.exe',
  'tailscale',
];

const STATUS_CACHE_MS = 1_500;

let inFlightAction: 'start' | 'stop' | null = null;
let cachedStatus: { value: BridgeStatus; at: number } | null = null;
let configuredPort = DEFAULT_BRIDGE_PORT;

function psEscape(value: string): string {
  return value.replace(/'/g, "''");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runPowerShell(command: string, timeout = 12_000): Promise<string> {
  try {
    const encoded = Buffer.from(command, 'utf16le').toString('base64');
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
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

async function runTailscale(args: string[]): Promise<void> {
  for (const exe of TAILSCALE_CANDIDATES) {
    if (exe.includes('\\') && !existsSync(exe)) continue;
    try {
      await execFileAsync(exe, args, {
        windowsHide: true,
        timeout: 10_000,
      });
      return;
    } catch (err: unknown) {
      const code = (err as { code?: string })?.code;
      if (code === 'ENOENT') continue;
      // Non-fatal: e.g. Tailscale not logged in or already in target state.
      return;
    }
  }
}

interface BridgeEnvSettings {
  port: number;
  logDir: string;
}

async function readBridgeEnvSettings(): Promise<BridgeEnvSettings> {
  let port = DEFAULT_BRIDGE_PORT;
  if (!BRIDGE_DIR) {
    configuredPort = port;
    return { port, logDir: path.join(process.cwd(), 'logs') };
  }
  let logDir = path.join(BRIDGE_DIR, 'logs');
  const envFile = path.join(BRIDGE_DIR, '.env');

  try {
    const raw = await readFile(envFile, 'utf-8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) continue;
      const idx = trimmed.indexOf('=');
      const k = trimmed.slice(0, idx).trim();
      const v = trimmed.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
      if (k === 'AGENT_PORT' && v) {
        const parsed = Number(v);
        if (Number.isFinite(parsed) && parsed > 0) port = parsed;
      }
      if (k === 'AGENT_LOG_DIR' && v) {
        logDir = path.isAbsolute(v) ? v : path.resolve(BRIDGE_DIR, v);
      }
    }
  } catch {
    // .env is optional; keep defaults.
  }

  configuredPort = port;
  return { port, logDir };
}

interface BridgeProcessSnapshot {
  running: boolean;
  pid: number | null;
  wrapperPid: number | null;
  startedAt: string | null;
}

async function queryBridgeProcess(): Promise<BridgeProcessSnapshot> {
  const command = [
    `$ErrorActionPreference = 'SilentlyContinue'`,
    `$py = Get-CimInstance Win32_Process -Filter "Name = 'python.exe'" |`,
    `  Where-Object { $_.CommandLine -and ($_.CommandLine -like '*agent_bridge.py*') } |`,
    `  Select-Object -First 1`,
    `$ps = Get-CimInstance Win32_Process |`,
    `  Where-Object { $_.ProcessId -ne $PID -and ($_.Name -ieq 'powershell.exe' -or $_.Name -ieq 'pwsh.exe') -and $_.CommandLine -and ($_.CommandLine -like '*start_bridge.ps1*') } |`,
    `  Select-Object -First 1`,
    `$wrapperPid = if ($ps) { [int]$ps.ProcessId } else { $null }`,
    `if ($py) {`,
    `  $started = if ($py.CreationDate) { $py.CreationDate.ToUniversalTime().ToString('o') } else { $null }`,
    `  @{ running = $true; pid = [int]$py.ProcessId; wrapperPid = $wrapperPid; startedAt = $started } | ConvertTo-Json -Compress`,
    `} else {`,
    `  @{ running = $false; pid = $null; wrapperPid = $wrapperPid; startedAt = $null } | ConvertTo-Json -Compress`,
    `}`,
  ].join('\n');

  const out = await runPowerShell(command);
  const lastLine = out.split(/\r?\n/).filter(Boolean).at(-1) ?? '{}';
  const parsed = JSON.parse(lastLine) as Partial<BridgeProcessSnapshot>;

  return {
    running: Boolean(parsed.running),
    pid: typeof parsed.pid === 'number' ? parsed.pid : null,
    wrapperPid: typeof parsed.wrapperPid === 'number' ? parsed.wrapperPid : null,
    startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : null,
  };
}

function buildStatus(snap: BridgeProcessSnapshot, error?: string | null): BridgeStatus {
  let uptimeSeconds: number | null = null;
  if (snap.running && snap.startedAt) {
    const diff = Math.floor((Date.now() - Date.parse(snap.startedAt)) / 1000);
    if (Number.isFinite(diff) && diff >= 0) {
      uptimeSeconds = diff;
    }
  }

  const state: BridgeStatus['state'] =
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
    wrapperPid: snap.wrapperPid,
    port: configuredPort,
    startedAt: snap.startedAt,
    uptimeSeconds,
    error: error ?? null,
  };
}

export async function getBridgeStatus(forceRefresh = false): Promise<BridgeStatus> {
  if (!forceRefresh && cachedStatus && Date.now() - cachedStatus.at < STATUS_CACHE_MS) {
    return buildStatus(
      {
        running: cachedStatus.value.running,
        pid: cachedStatus.value.pid,
        wrapperPid: cachedStatus.value.wrapperPid,
        startedAt: cachedStatus.value.startedAt,
      },
      cachedStatus.value.error,
    );
  }

  try {
    const snap = await queryBridgeProcess();
    const status = buildStatus(snap);
    cachedStatus = { value: status, at: Date.now() };
    return status;
  } catch (err) {
    if (cachedStatus) {
      return cachedStatus.value;
    }
    throw err;
  }
}

export async function startBridge(): Promise<BridgeStatus> {
  if (inFlightAction) {
    throw new Error(`API Bridge is currently ${inFlightAction === 'start' ? 'starting' : 'stopping'}.`);
  }

  inFlightAction = 'start';
  cachedStatus = null;

  try {
    const existing = await queryBridgeProcess();
    if (existing.running) {
      inFlightAction = null;
      const status = buildStatus(existing);
      cachedStatus = { value: status, at: Date.now() };
      return status;
    }

    if (!BRIDGE_SCRIPT_PATH || !BRIDGE_ENTRY) {
      throw new Error('BRIDGE_SCRIPT_PATH is not configured in .env.');
    }
    await access(BRIDGE_ENTRY).catch(() => {
      throw new Error(`agent_bridge.py not found at ${BRIDGE_ENTRY}`);
    });

    const { port, logDir } = await readBridgeEnvSettings();
    await mkdir(logDir, { recursive: true }).catch(() => undefined);

    const pythonExe = existsSync(BRIDGE_VENV_PYTHON) ? BRIDGE_VENV_PYTHON : 'python';
    const escapedPy = psEscape(pythonExe);
    const escapedDir = psEscape(BRIDGE_DIR);
    const launchCmd = [
      `$ErrorActionPreference = 'Stop'`,
      `Start-Process -FilePath '${escapedPy}' -ArgumentList 'agent_bridge.py' -WorkingDirectory '${escapedDir}' -WindowStyle Hidden`,
    ].join('\n');

    await runPowerShell(launchCmd);

    // Poll until agent_bridge.py is running and stays alive (up to 12s).
    const deadline = Date.now() + 12_000;
    let snap: BridgeProcessSnapshot = { running: false, pid: null, wrapperPid: null, startedAt: null };
    while (Date.now() < deadline) {
      await sleep(500);
      try {
        const candidate = await queryBridgeProcess();
        if (candidate.running) {
          await sleep(600);
          const confirm = await queryBridgeProcess();
          if (confirm.running) {
            snap = confirm;
            break;
          }
        }
      } catch {
        // Ignore transient query errors while polling startup.
      }
    }

    if (!snap.running) {
      throw new Error('agent_bridge.py did not stay running within 12 seconds.');
    }

    // Enable Tailscale Funnel in the background (best-effort, matching start_bridge.ps1).
    await runTailscale(['funnel', '--bg', String(port)]);

    inFlightAction = null;
    const status = buildStatus(snap);
    cachedStatus = { value: status, at: Date.now() };
    return status;
  } finally {
    inFlightAction = null;
  }
}

export async function stopBridge(): Promise<BridgeStatus> {
  if (inFlightAction) {
    throw new Error(`API Bridge is currently ${inFlightAction === 'start' ? 'starting' : 'stopping'}.`);
  }

  inFlightAction = 'stop';
  cachedStatus = null;

  try {
    // 1. Stop any start_bridge.ps1 PowerShell wrappers AND agent_bridge.py Python processes.
    const stopCmd = [
      `$ErrorActionPreference = 'SilentlyContinue'`,
      `$wrappers = Get-CimInstance Win32_Process |`,
      `  Where-Object { $_.ProcessId -ne $PID -and ($_.Name -ieq 'powershell.exe' -or $_.Name -ieq 'pwsh.exe') -and $_.CommandLine -and ($_.CommandLine -like '*start_bridge.ps1*') }`,
      `foreach ($w in $wrappers) { Stop-Process -Id $w.ProcessId -Force }`,
      `$bridges = Get-CimInstance Win32_Process -Filter "Name = 'python.exe'" |`,
      `  Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and ($_.CommandLine -like '*agent_bridge.py*') }`,
      `foreach ($b in $bridges) { Stop-Process -Id $b.ProcessId -Force }`,
    ].join('\n');

    await runPowerShell(stopCmd);

    // 2. Tear down Tailscale Funnel just like start_bridge.ps1's finally block.
    await runTailscale(['funnel', 'off']);

    // 3. Confirm process exit.
    let snap: BridgeProcessSnapshot = { running: false, pid: null, wrapperPid: null, startedAt: null };
    for (let i = 0; i < 12; i++) {
      await sleep(400);
      snap = await queryBridgeProcess();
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
