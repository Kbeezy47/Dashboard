import { execFile, spawn } from 'child_process';
import { access } from 'fs/promises';
import path from 'path';
import { promisify } from 'util';
import { BridgeStatus } from '../types';

// --- Coding Agent API Bridge Control service ----------------------------------
//
// Starts and stops the local Coding Agent API Bridge (`start_bridge.ps1` ->
// `.venv\Scripts\python.exe agent_bridge.py` + Tailscale Funnel).

const execFileAsync = promisify(execFile);

const BRIDGE_SCRIPT_PATH =
  process.env.BRIDGE_SCRIPT_PATH ||
  'C:\\Users\\kbgam\\Documents\\dev\\coding-agent\\start_bridge.ps1';
const BRIDGE_DIR = path.dirname(BRIDGE_SCRIPT_PATH);
const BRIDGE_PORT = Number(process.env.BRIDGE_PORT) || 8787;

const STATUS_CACHE_MS = 1_500;

let inFlightAction: 'start' | 'stop' | null = null;
let cachedStatus: { value: BridgeStatus; at: number } | null = null;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
    `  Where-Object { ($_.Name -ieq 'powershell.exe' -or $_.Name -ieq 'pwsh.exe') -and $_.CommandLine -and ($_.CommandLine -like '*start_bridge.ps1*') } |`,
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
    port: BRIDGE_PORT,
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

    await access(BRIDGE_SCRIPT_PATH).catch(() => {
      throw new Error(`Bridge script not found at ${BRIDGE_SCRIPT_PATH}`);
    });

    // Launch start_bridge.ps1 detached so it survives dashboard restarts and
    // sets up both agent_bridge.py and Tailscale Funnel cleanly.
    const child = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-WindowStyle',
        'Hidden',
        '-File',
        BRIDGE_SCRIPT_PATH,
      ],
      {
        cwd: BRIDGE_DIR,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      },
    );
    child.unref();

    // Poll until agent_bridge.py appears (up to 10s).
    let snap: BridgeProcessSnapshot = { running: false, pid: null, wrapperPid: null, startedAt: null };
    for (let i = 0; i < 20; i++) {
      await sleep(500);
      snap = await queryBridgeProcess();
      if (snap.running) break;
    }

    inFlightAction = null;
    if (!snap.running) {
      throw new Error('start_bridge.ps1 was launched, but agent_bridge.py did not start within 10 seconds.');
    }

    const status = buildStatus(snap);
    cachedStatus = { value: status, at: Date.now() };
    return status;
  } catch (err) {
    inFlightAction = null;
    throw err;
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
      `  Where-Object { ($_.Name -ieq 'powershell.exe' -or $_.Name -ieq 'pwsh.exe') -and $_.CommandLine -and ($_.CommandLine -like '*start_bridge.ps1*') }`,
      `foreach ($w in $wrappers) { Stop-Process -Id $w.ProcessId -Force }`,
      `$bridges = Get-CimInstance Win32_Process -Filter "Name = 'python.exe'" |`,
      `  Where-Object { $_.CommandLine -and ($_.CommandLine -like '*agent_bridge.py*') }`,
      `foreach ($b in $bridges) { Stop-Process -Id $b.ProcessId -Force }`,
    ].join('\n');

    await runPowerShell(stopCmd);

    // 2. Tear down Tailscale Funnel just like start_bridge.ps1's finally block.
    try {
      await execFileAsync('tailscale', ['funnel', 'off'], {
        windowsHide: true,
        timeout: 8_000,
      });
    } catch {
      // Non-fatal if tailscale is unavailable or funnel was already off.
    }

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
  } catch (err) {
    inFlightAction = null;
    throw err;
  }
}
