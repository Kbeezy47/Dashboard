import { execFile } from 'child_process';
import { existsSync } from 'fs';
import path from 'path';
import { promisify } from 'util';
import { GpuClockStatus } from '../types';
import { checkIsAdmin } from './gpuPower';

// --- GPU & Memory Clock Offset service (NVML — MSI Afterburner style) ---------
//
// Reads and applies base-relative Core & Memory clock offsets (+ / - MHz from
// stock base curve) via `services/nvml_clocks.py` -> `nvml.dll`.
// Uses `child_process.execFile` with explicit argument arrays (no shell string).

const execFileAsync = promisify(execFile);

const EXEC_TIMEOUT_MS = 8_000;
const TELEMETRY_TTL_MS = 1_500;

const NVML_SCRIPT = path.join(process.cwd(), 'services', 'nvml_clocks.py');

export class GpuClockError extends Error {
  constructor(message: string, public readonly status: number = 500) {
    super(message);
    this.name = 'GpuClockError';
  }
}

interface NvmlTelemetry {
  supported: boolean;
  offsetSupported: boolean;
  pstate: number | null;
  currentGpuClockMHz: number | null;
  baseMaxGpuClockMHz: number;
  gpuOffsetMHz: number;
  minGpuOffsetMHz: number;
  maxGpuOffsetMHz: number;
  currentMemClockMHz: number | null;
  baseMaxMemClockMHz: number;
  memOffsetMHz: number;
  minMemOffsetMHz: number;
  maxMemOffsetMHz: number;
  appliedOffsetMHz?: number;
  error?: string;
  noPermission?: boolean;
}

const UNSUPPORTED_TELEMETRY: NvmlTelemetry = {
  supported: false,
  offsetSupported: false,
  pstate: null,
  currentGpuClockMHz: null,
  baseMaxGpuClockMHz: 0,
  gpuOffsetMHz: 0,
  minGpuOffsetMHz: -500,
  maxGpuOffsetMHz: 500,
  currentMemClockMHz: null,
  baseMaxMemClockMHz: 0,
  memOffsetMHz: 0,
  minMemOffsetMHz: -1000,
  maxMemOffsetMHz: 2000,
};

// --- Module state -------------------------------------------------------------
let isAdmin = false;
let resolvedPythonExe: string | null = null;
let lastTelemetry: NvmlTelemetry = { ...UNSUPPORTED_TELEMETRY };
let telemetryCache: { data: NvmlTelemetry; at: number } | null = null;
let lastAction: string | null = null;
let lastActionAt: string | null = null;

function resolvePythonCandidates(): string[] {
  const list: string[] = [];
  if (resolvedPythonExe) list.push(resolvedPythonExe);
  if (process.env.PYTHON_EXE) list.push(process.env.PYTHON_EXE);
  list.push('python');
  const defaultUserPython = 'C:\\Users\\kbgam\\AppData\\Local\\Programs\\Python\\Python314\\python.exe';
  if (existsSync(defaultUserPython)) list.push(defaultUserPython);
  return Array.from(new Set(list));
}

function formatSignedMHz(offset: number): string {
  if (offset > 0) return `+${offset} MHz`;
  if (offset < 0) return `${offset} MHz`;
  return '+0 MHz (Base)';
}

async function runNvmlHelper(args: string[]): Promise<{ data: Partial<NvmlTelemetry>; exitCode: number }> {
  const candidates = resolvePythonCandidates();
  let lastSpawnErr: unknown = null;

  for (const pythonExe of candidates) {
    try {
      const { stdout } = await execFileAsync(pythonExe, [NVML_SCRIPT, ...args], {
        windowsHide: true,
        timeout: EXEC_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
      });
      resolvedPythonExe = pythonExe;
      const line = stdout.trim().split(/\r?\n/).filter(Boolean).at(-1) ?? '{}';
      return { data: JSON.parse(line) as Partial<NvmlTelemetry>, exitCode: 0 };
    } catch (err: unknown) {
      const e = err as { code?: string | number; stdout?: string; stderr?: string; message?: string };
      if (e.code === 'ENOENT') {
        lastSpawnErr = err;
        continue;
      }
      resolvedPythonExe = pythonExe;
      const out = typeof e.stdout === 'string' ? e.stdout.trim() : '';
      if (out) {
        try {
          const line = out.split(/\r?\n/).filter(Boolean).at(-1) ?? '{}';
          return {
            data: JSON.parse(line) as Partial<NvmlTelemetry>,
            exitCode: typeof e.code === 'number' ? e.code : 1,
          };
        } catch {
          // Fall through to generic error
        }
      }
      const detail = (e.stderr ?? e.message ?? 'Unknown NVML error').trim();
      throw new GpuClockError(`NVML helper failed: ${detail}`, 500);
    }
  }

  throw new GpuClockError(
    `Python interpreter not found for NVML clock control (${lastSpawnErr instanceof Error ? lastSpawnErr.message : 'ENOENT'}).`,
    503,
  );
}

function normalizeTelemetry(raw: Partial<NvmlTelemetry>): NvmlTelemetry {
  const info: NvmlTelemetry = {
    supported: Boolean(raw.supported),
    offsetSupported: Boolean(raw.offsetSupported),
    pstate: typeof raw.pstate === 'number' ? raw.pstate : null,
    currentGpuClockMHz: typeof raw.currentGpuClockMHz === 'number' ? raw.currentGpuClockMHz : null,
    baseMaxGpuClockMHz: typeof raw.baseMaxGpuClockMHz === 'number' ? raw.baseMaxGpuClockMHz : 0,
    gpuOffsetMHz: typeof raw.gpuOffsetMHz === 'number' ? raw.gpuOffsetMHz : 0,
    minGpuOffsetMHz: typeof raw.minGpuOffsetMHz === 'number' ? raw.minGpuOffsetMHz : -500,
    maxGpuOffsetMHz: typeof raw.maxGpuOffsetMHz === 'number' ? raw.maxGpuOffsetMHz : 500,
    currentMemClockMHz: typeof raw.currentMemClockMHz === 'number' ? raw.currentMemClockMHz : null,
    baseMaxMemClockMHz: typeof raw.baseMaxMemClockMHz === 'number' ? raw.baseMaxMemClockMHz : 0,
    memOffsetMHz: typeof raw.memOffsetMHz === 'number' ? raw.memOffsetMHz : 0,
    minMemOffsetMHz: typeof raw.minMemOffsetMHz === 'number' ? raw.minMemOffsetMHz : -1000,
    maxMemOffsetMHz: typeof raw.maxMemOffsetMHz === 'number' ? raw.maxMemOffsetMHz : 2000,
  };
  if (info.supported) {
    lastTelemetry = info;
  }
  return info;
}

async function readTelemetry(forceRefresh = false): Promise<NvmlTelemetry> {
  if (!forceRefresh && telemetryCache && Date.now() - telemetryCache.at < TELEMETRY_TTL_MS) {
    return telemetryCache.data;
  }
  try {
    const { data, exitCode } = await runNvmlHelper(['status']);
    if (exitCode !== 0 || !data.supported) {
      return { ...lastTelemetry, supported: false, offsetSupported: false };
    }
    const normalized = normalizeTelemetry(data);
    telemetryCache = { data: normalized, at: Date.now() };
    return normalized;
  } catch {
    return { ...lastTelemetry, supported: false, offsetSupported: false };
  }
}

async function clearLegacyClockLock(flag: '-rgc' | '-rmc'): Promise<void> {
  try {
    await execFileAsync('nvidia-smi', [flag], {
      windowsHide: true,
      timeout: EXEC_TIMEOUT_MS,
    });
  } catch {
    // Non-fatal: clearing any legacy nvidia-smi clock lock is best-effort.
  }
}

function buildStatus(telemetry: NvmlTelemetry): GpuClockStatus {
  return {
    supported: telemetry.supported,
    offsetSupported: telemetry.offsetSupported,
    isAdmin,
    pstate: telemetry.pstate,
    currentGpuClockMHz: telemetry.currentGpuClockMHz,
    baseMaxGpuClockMHz: telemetry.baseMaxGpuClockMHz,
    gpuOffsetMHz: telemetry.gpuOffsetMHz,
    minGpuOffsetMHz: telemetry.minGpuOffsetMHz,
    maxGpuOffsetMHz: telemetry.maxGpuOffsetMHz,
    currentMemClockMHz: telemetry.currentMemClockMHz,
    baseMaxMemClockMHz: telemetry.baseMaxMemClockMHz,
    memOffsetMHz: telemetry.memOffsetMHz,
    minMemOffsetMHz: telemetry.minMemOffsetMHz,
    maxMemOffsetMHz: telemetry.maxMemOffsetMHz,
    lastAction,
    lastActionAt,
  };
}

function handleApplyFailure(data: Partial<NvmlTelemetry>, exitCode: number, actionLabel: string): never {
  if (data.noPermission || exitCode === 2) {
    isAdmin = false;
    throw new GpuClockError(
      `Changing GPU clock offsets requires Administrator privileges. Start the server as Administrator.${
        data.error ? ` (${data.error})` : ''
      }`,
      403,
    );
  }
  throw new GpuClockError(
    `Failed to ${actionLabel}.${data.error ? ` (${data.error})` : ''}`,
    500,
  );
}

export async function getGpuClockStatus(): Promise<GpuClockStatus> {
  const telemetry = await readTelemetry();
  return buildStatus(telemetry);
}

export async function setGpuClockOffset(offsetMHz: number): Promise<GpuClockStatus> {
  if (typeof offsetMHz !== 'number' || !Number.isFinite(offsetMHz)) {
    throw new GpuClockError('A finite "offsetMHz" value is required.', 400);
  }
  const rounded = Math.round(offsetMHz);
  const { data, exitCode } = await runNvmlHelper(['set-gpu', String(rounded)]);
  if (exitCode !== 0) {
    handleApplyFailure(data, exitCode, `set Core clock offset to ${formatSignedMHz(rounded)}`);
  }

  isAdmin = true;
  const applied = typeof data.appliedOffsetMHz === 'number' ? data.appliedOffsetMHz : rounded;
  const telemetry = normalizeTelemetry(data);
  telemetryCache = { data: telemetry, at: Date.now() };
  lastAction = `Core clock offset set to ${formatSignedMHz(applied)}`;
  lastActionAt = new Date().toISOString();
  return buildStatus(telemetry);
}

export async function resetGpuClockOffset(): Promise<GpuClockStatus> {
  await clearLegacyClockLock('-rgc');
  const { data, exitCode } = await runNvmlHelper(['set-gpu', '0']);
  if (exitCode !== 0) {
    handleApplyFailure(data, exitCode, 'reset Core clock offset to Base');
  }
  isAdmin = true;
  const telemetry = normalizeTelemetry(data);
  telemetryCache = { data: telemetry, at: Date.now() };
  lastAction = 'Core clock reset to Base (+0 MHz)';
  lastActionAt = new Date().toISOString();
  return buildStatus(telemetry);
}

export async function setMemoryClockOffset(offsetMHz: number): Promise<GpuClockStatus> {
  if (typeof offsetMHz !== 'number' || !Number.isFinite(offsetMHz)) {
    throw new GpuClockError('A finite "offsetMHz" value is required.', 400);
  }
  const rounded = Math.round(offsetMHz);
  const { data, exitCode } = await runNvmlHelper(['set-mem', String(rounded)]);
  if (exitCode !== 0) {
    handleApplyFailure(data, exitCode, `set Memory clock offset to ${formatSignedMHz(rounded)}`);
  }

  isAdmin = true;
  const applied = typeof data.appliedOffsetMHz === 'number' ? data.appliedOffsetMHz : rounded;
  const telemetry = normalizeTelemetry(data);
  telemetryCache = { data: telemetry, at: Date.now() };
  lastAction = `Memory clock offset set to ${formatSignedMHz(applied)}`;
  lastActionAt = new Date().toISOString();
  return buildStatus(telemetry);
}

export async function resetMemoryClockOffset(): Promise<GpuClockStatus> {
  await clearLegacyClockLock('-rmc');
  const { data, exitCode } = await runNvmlHelper(['set-mem', '0']);
  if (exitCode !== 0) {
    handleApplyFailure(data, exitCode, 'reset Memory clock offset to Base');
  }
  isAdmin = true;
  const telemetry = normalizeTelemetry(data);
  telemetryCache = { data: telemetry, at: Date.now() };
  lastAction = 'Memory clock reset to Base (+0 MHz)';
  lastActionAt = new Date().toISOString();
  return buildStatus(telemetry);
}

export async function resetAllClockOffsets(): Promise<GpuClockStatus> {
  await clearLegacyClockLock('-rgc');
  await clearLegacyClockLock('-rmc');
  const { data, exitCode } = await runNvmlHelper(['reset-all']);
  if (exitCode !== 0) {
    handleApplyFailure(data, exitCode, 'reset GPU & Memory clock offsets to Base');
  }
  isAdmin = true;
  const telemetry = normalizeTelemetry(data);
  telemetryCache = { data: telemetry, at: Date.now() };
  lastAction = 'Core & Memory clocks reset to Base (+0 MHz)';
  lastActionAt = new Date().toISOString();
  return buildStatus(telemetry);
}

export async function initGpuClocks(): Promise<void> {
  isAdmin = await checkIsAdmin();
  await readTelemetry(true);
}