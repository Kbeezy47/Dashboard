import { execFile } from 'child_process';
import { access, writeFile } from 'fs/promises';
import path from 'path';
import { promisify } from 'util';
import { MinerStatus, MinerThermalShutdownEvent } from '../types';
import { getHotSpotTempC } from './gpuPower';

const execFileAsync = promisify(execFile);

const MINER_EXE = process.env.MINER_EXE || '';
const MINER_PARSER_SCRIPT = process.env.MINER_PARSER_SCRIPT || '';
const MINER_WORK_DIR = MINER_EXE ? path.dirname(MINER_EXE) : process.cwd();
const HASHRATE_FILE = path.join(process.cwd(), 'hashrate.txt');

const STATUS_CACHE_MS = 1_500;

// Hard safety cutoff: shut down the miner completely (leaving the dashboard
// running) whenever the GPU Hot Spot temperature strictly exceeds 90°C (e.g. 91°C).
export const MINER_THERMAL_SHUTDOWN_TEMP_C = 90;
const MINER_THERMAL_POLL_MS = 1_000;

let inFlightAction: 'start' | 'stop' | null = null;
let cachedStatus: { value: MinerStatus; at: number } | null = null;
let lastThermalShutdown: MinerThermalShutdownEvent | null = null;
let thermalGuardStarted = false;
let thermalGuardInFlight = false;
let onThermalShutdownCallback: (() => Promise<void> | void) | null = null;

function psEscape(value: string): string {
  return value.replace(/'/g, "''");
}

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
  } catch (err: any) {
    // If PowerShell wrote valid JSON to stdout before exiting non-zero, use it.
    const out = typeof err?.stdout === 'string' ? err.stdout.trim() : '';
    if (out) return out;
    const detail =
      (typeof err?.stderr === 'string' && err.stderr.trim().split(/\r?\n/).filter(Boolean).at(-1)) ||
      (err instanceof Error ? err.message.split(/\r?\n/)[0] : String(err));
    throw new Error(detail || 'PowerShell execution failed');
  }
}

interface ProcessSnapshot {
  running: boolean;
  pid: number | null;
  startedAt: string | null;
}

async function queryMinerProcess(): Promise<ProcessSnapshot> {
  if (!MINER_EXE) {
    return { running: false, pid: null, startedAt: null };
  }
  const escapedExe = psEscape(MINER_EXE);
  const command = [
    `$ErrorActionPreference = 'SilentlyContinue'`,
    `$p = '${escapedExe}'`,
    `$hit = Get-CimInstance Win32_Process -Filter "Name = 'krig-miner.exe'" |`,
    `  Where-Object { (-not $_.ExecutablePath) -or ($_.ExecutablePath -ieq $p) } |`,
    `  Select-Object -First 1`,
    `if ($hit) {`,
    `  $started = if ($hit.CreationDate) { $hit.CreationDate.ToUniversalTime().ToString('o') } else { $null }`,
    `  @{ running = $true; pid = [int]$hit.ProcessId; startedAt = $started } | ConvertTo-Json -Compress`,
    `} else {`,
    `  '{"running":false,"pid":null,"startedAt":null}'`,
    `}`,
  ].join('\n');

  const out = await runPowerShell(command);
  const lastLine = out.split(/\r?\n/).filter(Boolean).at(-1) ?? '{}';
  const parsed = JSON.parse(lastLine) as Partial<ProcessSnapshot>;

  return {
    running: Boolean(parsed.running),
    pid: typeof parsed.pid === 'number' ? parsed.pid : null,
    startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : null,
  };
}

function buildStatus(snap: ProcessSnapshot, error?: string | null): MinerStatus {
  let uptimeSeconds: number | null = null;
  if (snap.running && snap.startedAt) {
    const diff = Math.floor((Date.now() - Date.parse(snap.startedAt)) / 1000);
    if (Number.isFinite(diff) && diff >= 0) {
      uptimeSeconds = diff;
    }
  }

  const state: MinerStatus['state'] =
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
    startedAt: snap.startedAt,
    uptimeSeconds,
    error: error ?? null,
    thermalShutdownThresholdC: MINER_THERMAL_SHUTDOWN_TEMP_C,
    lastThermalShutdown,
  };
}

export async function getMinerStatus(forceRefresh = false): Promise<MinerStatus> {
  if (!forceRefresh && cachedStatus && Date.now() - cachedStatus.at < STATUS_CACHE_MS) {
    return buildStatus(
      {
        running: cachedStatus.value.running,
        pid: cachedStatus.value.pid,
        startedAt: cachedStatus.value.startedAt,
      },
      cachedStatus.value.error,
    );
  }

  try {
    const snap = await queryMinerProcess();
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

async function killParserProcesses(): Promise<void> {
  const command = [
    `$ErrorActionPreference = 'SilentlyContinue'`,
    `$parsers = Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" |`,
    `  Where-Object { ($_.ProcessId -ne $PID) -and $_.CommandLine -and ($_.CommandLine -like '*miner_parser.ps1*') }`,
    `foreach ($ps in $parsers) {`,
    `  Stop-Process -Id $ps.ProcessId -Force`,
    `}`,
  ].join('\n');

  await runPowerShell(command).catch(() => undefined);
}

export async function startMiner(): Promise<MinerStatus> {
  if (inFlightAction) {
    throw new Error(`Miner is currently ${inFlightAction === 'start' ? 'starting' : 'stopping'}.`);
  }

  inFlightAction = 'start';
  cachedStatus = null;

  try {
    const existing = await queryMinerProcess();
    if (existing.running) {
      inFlightAction = null;
      const status = buildStatus(existing);
      cachedStatus = { value: status, at: Date.now() };
      return status;
    }

    if (!MINER_EXE || !MINER_PARSER_SCRIPT) {
      throw new Error('MINER_EXE and MINER_PARSER_SCRIPT must be configured in .env.');
    }
    await access(MINER_PARSER_SCRIPT).catch(() => {
      throw new Error(`Miner parser script not found at ${MINER_PARSER_SCRIPT}`);
    });

    await killParserProcesses();

    const escapedScript = psEscape(MINER_PARSER_SCRIPT);
    const escapedDir = psEscape(MINER_WORK_DIR);
    const launchCmd = [
      `$ErrorActionPreference = 'SilentlyContinue'`,
      `$argsList = @('-NoProfile', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', '${escapedScript}')`,
      `Start-Process -FilePath 'powershell.exe' -ArgumentList $argsList -WorkingDirectory '${escapedDir}' -WindowStyle Hidden`,
    ].join('\n');

    await runPowerShell(launchCmd);

    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      await sleep(500);
      try {
        const snap = await queryMinerProcess();
        if (snap.running) {
          await sleep(600);
          const confirm = await queryMinerProcess();
          if (confirm.running) {
            lastThermalShutdown = null;
            inFlightAction = null;
            const status = buildStatus(confirm);
            cachedStatus = { value: status, at: Date.now() };
            return status;
          }
        }
      } catch {
        // Ignore transient query errors while polling startup.
      }
    }

    throw new Error('krig-miner.exe did not start within 12 seconds. Check miner_parser.ps1.');
  } finally {
    inFlightAction = null;
  }
}

export async function stopMiner(): Promise<MinerStatus> {
  if (inFlightAction) {
    throw new Error(`Miner is currently ${inFlightAction === 'start' ? 'starting' : 'stopping'}.`);
  }

  inFlightAction = 'stop';
  cachedStatus = null;

  try {
    const escapedExe = psEscape(MINER_EXE);
    // Stop miner_parser.ps1 and cmd.exe wrappers first (excluding our own $PID so
    // this PowerShell command never terminates itself before killing krig-miner.exe).
    const killCmd = [
      `$ErrorActionPreference = 'SilentlyContinue'`,
      `$parsers = Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" |`,
      `  Where-Object { ($_.ProcessId -ne $PID) -and $_.CommandLine -and ($_.CommandLine -like '*miner_parser.ps1*') }`,
      `foreach ($ps in $parsers) {`,
      `  Stop-Process -Id $ps.ProcessId -Force`,
      `}`,
      `$shells = Get-CimInstance Win32_Process -Filter "Name = 'cmd.exe'" |`,
      `  Where-Object { $_.CommandLine -and ($_.CommandLine -like '*krig-miner.exe*') }`,
      `foreach ($sh in $shells) {`,
      `  Stop-Process -Id $sh.ProcessId -Force`,
      `}`,
      `$p = '${escapedExe}'`,
      `$miners = Get-CimInstance Win32_Process -Filter "Name = 'krig-miner.exe'" |`,
      `  Where-Object { (-not $_.ExecutablePath) -or ($_.ExecutablePath -ieq $p) }`,
      `foreach ($m in $miners) {`,
      `  Stop-Process -Id $m.ProcessId -Force`,
      `}`,
    ].join('\n');

    await runPowerShell(killCmd).catch(() => undefined);

    // Fallback: ensure no krig-miner.exe process survives.
    await execFileAsync('taskkill', ['/F', '/T', '/IM', 'krig-miner.exe'], {
      windowsHide: true,
      timeout: 5_000,
    }).catch(() => undefined);

    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      await sleep(400);
      try {
        const snap = await queryMinerProcess();
        if (!snap.running) {
          await writeFile(HASHRATE_FILE, '0 TH/s', 'utf8').catch(() => undefined);
          inFlightAction = null;
          const status = buildStatus(snap);
          cachedStatus = { value: status, at: Date.now() };
          return status;
        }
      } catch {
        // Ignore transient CIM errors while confirming process exit.
      }
    }

    // One final check: if no process is found on the last check, treat as stopped.
    const finalSnap = await queryMinerProcess().catch(() => ({
      running: false,
      pid: null,
      startedAt: null,
    }));
    if (!finalSnap.running) {
      await writeFile(HASHRATE_FILE, '0 TH/s', 'utf8').catch(() => undefined);
      inFlightAction = null;
      const status = buildStatus(finalSnap);
      cachedStatus = { value: status, at: Date.now() };
      return status;
    }

    throw new Error('krig-miner.exe is still running after stop attempt.');
  } finally {
    inFlightAction = null;
  }
}

/**
 * Checks GPU Hot Spot temperature and shuts down the miner completely
 * (without affecting the dashboard) whenever hotspot > MINER_THERMAL_SHUTDOWN_TEMP_C (90°C).
 */
export async function checkMinerThermalSafety(hotSpotTempC?: number | null): Promise<void> {
  if (thermalGuardInFlight) return;

  const temp = hotSpotTempC !== undefined ? hotSpotTempC : await getHotSpotTempC();
  if (temp === null || !Number.isFinite(temp) || temp <= MINER_THERMAL_SHUTDOWN_TEMP_C) {
    return;
  }

  thermalGuardInFlight = true;
  try {
    // If a start is currently in flight, wait briefly for it to finish so we can
    // cleanly terminate the miner instead of colliding with inFlightAction.
    const waitDeadline = Date.now() + 5_000;
    while (inFlightAction === 'start' && Date.now() < waitDeadline) {
      await sleep(250);
    }
    if (inFlightAction === 'stop') return;

    const snap = await queryMinerProcess();
    if (!snap.running) return;

    console.warn(
      `[miner-thermal-guard] GPU Hot Spot ${temp.toFixed(1)}°C exceeded ${MINER_THERMAL_SHUTDOWN_TEMP_C}°C — shutting down miner completely.`,
    );

    await stopMiner();
    lastThermalShutdown = {
      triggeredAt: new Date().toISOString(),
      hotSpotTempC: +temp.toFixed(1),
      thresholdC: MINER_THERMAL_SHUTDOWN_TEMP_C,
      error: null,
    };
    cachedStatus = null;

    if (onThermalShutdownCallback) {
      await Promise.resolve(onThermalShutdownCallback()).catch(() => undefined);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[miner-thermal-guard] Failed to shut down miner on overheat:', message);
    lastThermalShutdown = {
      triggeredAt: new Date().toISOString(),
      hotSpotTempC: +temp.toFixed(1),
      thresholdC: MINER_THERMAL_SHUTDOWN_TEMP_C,
      error: message,
    };
    cachedStatus = null;
  } finally {
    thermalGuardInFlight = false;
  }
}

/**
 * Starts the always-on background GPU Hot Spot watchdog for the miner.
 * Runs independently of browser clients and of GPU Auto-Thermal power throttling.
 */
export function initMinerThermalGuard(onShutdown?: () => Promise<void> | void): void {
  onThermalShutdownCallback = onShutdown ?? null;
  if (thermalGuardStarted) return;
  thermalGuardStarted = true;

  console.log(
    `[miner-thermal-guard] Active: miner will shut down automatically if GPU Hot Spot > ${MINER_THERMAL_SHUTDOWN_TEMP_C}°C.`,
  );

  void checkMinerThermalSafety();
  setInterval(() => {
    void checkMinerThermalSafety();
  }, MINER_THERMAL_POLL_MS);
}