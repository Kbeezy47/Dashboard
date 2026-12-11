import { execFile } from 'child_process';
import os from 'os';
import { promisify } from 'util';
import {
  ProcessInfo,
  ProcessKillResult,
  ProcessListResponse,
  ProcessPriority,
  ProcessPriorityResult,
} from '../types';

const execFileAsync = promisify(execFile);

const CACHE_TTL_MS = 1_500;
const LOGICAL_CPUS = Math.max(1, os.cpus().length);

const VALID_PRIORITIES: ProcessPriority[] = [
  'Idle',
  'BelowNormal',
  'Normal',
  'AboveNormal',
  'High',
];

// Critical Windows kernel/session processes that must never be killed from the UI.
const PROTECTED_PROCESS_NAMES = new Set([
  'system',
  'idle',
  'registry',
  'memory compression',
  'smss',
  'smss.exe',
  'csrss',
  'csrss.exe',
  'wininit',
  'wininit.exe',
  'winlogon',
  'winlogon.exe',
  'services',
  'services.exe',
  'lsass',
  'lsass.exe',
  'lsaiso',
  'lsaiso.exe',
  'dwm',
  'dwm.exe',
  'fontdrvhost',
  'fontdrvhost.exe',
]);

export class ProcessExplorerError extends Error {
  status: number;
  constructor(message: string, status = 500) {
    super(message);
    this.name = 'ProcessExplorerError';
    this.status = status;
  }
}

interface RawProcessRow {
  pid: number;
  parentPid: number | null;
  name: string;
  cpuSeconds: number;
  workingSetBytes: number;
  privateBytes: number;
  threads: number;
  handles: number;
  priority: string | null;
  responding: boolean;
  windowTitle: string | null;
  executablePath: string | null;
  commandLine: string | null;
  startedAt: string | null;
}

// Tracks previous TotalProcessorTime per PID so we can compute real delta CPU%.
let prevCpuSample: { atMs: number; map: Map<number, number> } | null = null;
let cachedSnapshot: { data: ProcessListResponse; atMs: number } | null = null;

async function runPowerShell(script: string, timeout = 15_000): Promise<string> {
  // Encode as UTF-16LE Base64 so command lines never leak filter strings or quoting issues.
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { windowsHide: true, timeout, maxBuffer: 16 * 1024 * 1024 },
    );
    return stdout.trim();
  } catch (err: any) {
    const out = typeof err?.stdout === 'string' ? err.stdout.trim() : '';
    if (out) return out;
    const detail =
      (typeof err?.stderr === 'string' &&
        err.stderr.trim().split(/\r?\n/).filter(Boolean).at(-1)) ||
      (err instanceof Error ? err.message.split(/\r?\n/)[0] : String(err));
    throw new ProcessExplorerError(detail || 'PowerShell execution failed', 500);
  }
}

function normalizePriority(raw: string | null | undefined): ProcessPriority {
  if (!raw) return 'Unknown';
  switch (raw.toLowerCase()) {
    case 'idle':
      return 'Idle';
    case 'belownormal':
      return 'BelowNormal';
    case 'normal':
      return 'Normal';
    case 'abovenormal':
      return 'AboveNormal';
    case 'high':
      return 'High';
    case 'realtime':
      return 'RealTime';
    default:
      return 'Unknown';
  }
}

function getProtectionInfo(
  pid: number,
  name: string,
  commandLine: string | null,
): { isProtected: boolean; protectedReason: string | null } {
  if (pid === 0 || pid === 4) {
    return { isProtected: true, protectedReason: 'Windows Kernel' };
  }
  if (pid === process.pid) {
    return { isProtected: true, protectedReason: 'Dashboard Server (use Kill Switch)' };
  }
  const lower = name.toLowerCase();
  if (PROTECTED_PROCESS_NAMES.has(lower)) {
    return { isProtected: true, protectedReason: 'Critical Windows System Process' };
  }
  if (commandLine && /agent_bridge\.py/i.test(commandLine)) {
    return { isProtected: true, protectedReason: 'Coding Agent Bridge (use Controls tab)' };
  }
  return { isProtected: false, protectedReason: null };
}

export function isValidProcessPriority(value: unknown): value is ProcessPriority {
  return typeof value === 'string' && VALID_PRIORITIES.includes(value as ProcessPriority);
}

export async function listProcesses(forceRefresh = false): Promise<ProcessListResponse> {
  const nowMs = Date.now();
  if (!forceRefresh && cachedSnapshot && nowMs - cachedSnapshot.atMs < CACHE_TTL_MS) {
    return cachedSnapshot.data;
  }

  const script = `
$ErrorActionPreference = 'SilentlyContinue'
$cimMap = @{}
foreach ($c in (Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,ExecutablePath,CommandLine,CreationDate)) {
  $cimMap[[int]$c.ProcessId] = $c
}
$rows = foreach ($p in (Get-Process)) {
  $procId = [int]$p.Id
  $c = $cimMap[$procId]
  $cpuSec = 0.0
  try {
    if ($null -ne $p.TotalProcessorTime) { $cpuSec = [math]::Round($p.TotalProcessorTime.TotalSeconds, 3) }
  } catch {}
  $prio = $null
  try { $prio = [string]$p.PriorityClass } catch {}
  $resp = $true
  try { $resp = [bool]$p.Responding } catch {}
  $winTitle = $null
  try {
    if (-not [string]::IsNullOrWhiteSpace($p.MainWindowTitle)) { $winTitle = $p.MainWindowTitle }
  } catch {}
  $started = $null
  if ($c -and $c.CreationDate) {
    try { $started = $c.CreationDate.ToUniversalTime().ToString('o') } catch {}
  }
  $exePath = if ($c -and $c.ExecutablePath) { [string]$c.ExecutablePath } else { $null }
  $cmdLine = if ($c -and $c.CommandLine) { [string]$c.CommandLine } else { $null }
  $ppid = if ($c -and $null -ne $c.ParentProcessId) { [int]$c.ParentProcessId } else { $null }
  [PSCustomObject]@{
    pid = $procId
    parentPid = $ppid
    name = [string]$p.ProcessName
    cpuSeconds = $cpuSec
    workingSetBytes = [int64]$p.WorkingSet64
    privateBytes = [int64]$p.PrivateMemorySize64
    threads = if ($p.Threads) { [int]$p.Threads.Count } else { 0 }
    handles = [int]$p.HandleCount
    priority = $prio
    responding = $resp
    windowTitle = $winTitle
    executablePath = $exePath
    commandLine = $cmdLine
    startedAt = $started
  }
}
@($rows) | ConvertTo-Json -Compress -Depth 3
`;

  const out = await runPowerShell(script, 20_000);
  const sampleAtMs = Date.now();
  let rawRows: RawProcessRow[] = [];
  if (out) {
    const parsed = JSON.parse(out);
    rawRows = Array.isArray(parsed) ? parsed : [parsed];
  }

  const nextCpuMap = new Map<number, number>();
  const elapsedSec = prevCpuSample ? (sampleAtMs - prevCpuSample.atMs) / 1000 : 0;

  let totalThreads = 0;
  let totalHandles = 0;
  let totalMemoryMb = 0;
  let totalCpuPercent = 0;
  let notRespondingCount = 0;

  const processes: ProcessInfo[] = rawRows.map((row) => {
    const cpuSec = Number.isFinite(row.cpuSeconds) ? row.cpuSeconds : 0;
    nextCpuMap.set(row.pid, cpuSec);

    let cpuPercent = 0;
    if (prevCpuSample && elapsedSec > 0.15) {
      const prevSec = prevCpuSample.map.get(row.pid);
      if (prevSec !== undefined && cpuSec >= prevSec) {
        const deltaCpu = cpuSec - prevSec;
        cpuPercent = Number(
          Math.min(100, (deltaCpu / (elapsedSec * LOGICAL_CPUS)) * 100).toFixed(1),
        );
      }
    }

    const memoryMb = Number(((row.workingSetBytes || 0) / (1024 * 1024)).toFixed(1));
    const privateMemoryMb = Number(((row.privateBytes || 0) / (1024 * 1024)).toFixed(1));
    const threads = Math.max(0, Number(row.threads) || 0);
    const handles = Math.max(0, Number(row.handles) || 0);
    const responding = row.responding !== false;

    let uptimeSeconds: number | null = null;
    if (row.startedAt) {
      const diff = Math.floor((sampleAtMs - Date.parse(row.startedAt)) / 1000);
      if (Number.isFinite(diff) && diff >= 0) uptimeSeconds = diff;
    }

    const { isProtected, protectedReason } = getProtectionInfo(
      row.pid,
      row.name || '',
      row.commandLine ?? null,
    );

    totalThreads += threads;
    totalHandles += handles;
    totalMemoryMb += memoryMb;
    if (row.pid !== 0) {
      totalCpuPercent += cpuPercent;
    }
    if (!responding) {
      notRespondingCount++;
    }

    return {
      pid: row.pid,
      parentPid: row.parentPid ?? null,
      name: row.name || `PID ${row.pid}`,
      cpuPercent,
      cpuTimeSeconds: cpuSec,
      memoryMb,
      privateMemoryMb,
      threads,
      handles,
      priority: normalizePriority(row.priority),
      responding,
      windowTitle: row.windowTitle || null,
      executablePath: row.executablePath || null,
      commandLine: row.commandLine || null,
      startedAt: row.startedAt || null,
      uptimeSeconds,
      isProtected,
      protectedReason,
    };
  });

  prevCpuSample = { atMs: sampleAtMs, map: nextCpuMap };

  const response: ProcessListResponse = {
    processes,
    summary: {
      totalProcesses: processes.length,
      totalThreads,
      totalHandles,
      totalMemoryMb: Number(totalMemoryMb.toFixed(1)),
      totalCpuPercent: Number(Math.min(100, totalCpuPercent).toFixed(1)),
      logicalCpus: LOGICAL_CPUS,
      notRespondingCount,
    },
    selfPid: process.pid,
    timestamp: new Date(sampleAtMs).toISOString(),
  };

  cachedSnapshot = { data: response, atMs: sampleAtMs };
  return response;
}

async function inspectSingleProcess(
  pid: number,
): Promise<{ name: string; commandLine: string | null } | null> {
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
$c = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" | Select-Object -First 1
if ($c) {
  @{ name = [string]$c.Name; commandLine = if ($c.CommandLine) { [string]$c.CommandLine } else { $null } } | ConvertTo-Json -Compress
} else {
  $p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue
  if ($p) {
    @{ name = [string]$p.ProcessName; commandLine = $null } | ConvertTo-Json -Compress
  } else {
    'null'
  }
}
`;
  const out = await runPowerShell(script, 8_000);
  if (!out || out === 'null') return null;
  return JSON.parse(out) as { name: string; commandLine: string | null };
}

export async function killProcessByPid(
  pid: number,
  options: { tree?: boolean } = {},
): Promise<ProcessKillResult> {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new ProcessExplorerError('A valid positive integer PID is required.', 400);
  }
  if (pid === process.pid) {
    throw new ProcessExplorerError(
      'Cannot terminate the Dashboard server from Process Explorer. Use the App Kill Switch instead.',
      403,
    );
  }

  const target = await inspectSingleProcess(pid);
  if (!target) {
    throw new ProcessExplorerError(`Process ${pid} was not found or already exited.`, 404);
  }

  const { isProtected, protectedReason } = getProtectionInfo(pid, target.name, target.commandLine);
  if (isProtected) {
    throw new ProcessExplorerError(
      `Refused to terminate protected process "${target.name}" (PID ${pid}): ${protectedReason}.`,
      403,
    );
  }

  const killTree = Boolean(options.tree);
  if (killTree) {
    try {
      await execFileAsync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 10_000,
      });
    } catch (err: any) {
      const detail =
        (typeof err?.stderr === 'string' && err.stderr.trim()) ||
        (typeof err?.stdout === 'string' && err.stdout.trim()) ||
        (err instanceof Error ? err.message : String(err));
      throw new ProcessExplorerError(
        `Failed to terminate process tree for PID ${pid}: ${detail}`,
        500,
      );
    }
  } else {
    const script = `
$ErrorActionPreference = 'Stop'
Stop-Process -Id ${pid} -Force
`;
    await runPowerShell(script, 10_000);
  }

  cachedSnapshot = null;

  return {
    ok: true,
    pid,
    tree: killTree,
    message: killTree
      ? `Terminated "${target.name}" (PID ${pid}) and its child processes.`
      : `Terminated "${target.name}" (PID ${pid}).`,
    timestamp: new Date().toISOString(),
  };
}

export async function setProcessPriority(
  pid: number,
  priority: ProcessPriority,
): Promise<ProcessPriorityResult> {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new ProcessExplorerError('A valid positive integer PID is required.', 400);
  }
  if (!isValidProcessPriority(priority)) {
    throw new ProcessExplorerError(
      `Invalid priority "${priority}". Allowed: ${VALID_PRIORITIES.join(', ')}.`,
      400,
    );
  }

  const script = `
$ErrorActionPreference = 'Stop'
$p = Get-Process -Id ${pid}
$p.PriorityClass = '${priority}'
`;
  await runPowerShell(script, 10_000);
  cachedSnapshot = null;

  return {
    ok: true,
    pid,
    priority,
    message: `Set PID ${pid} priority to ${priority}.`,
    timestamp: new Date().toISOString(),
  };
}
