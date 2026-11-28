import { execFile } from 'child_process';
import { promisify } from 'util';
import { ClockLockMode, ClockLockState, GpuClockStatus } from '../types';
import { checkIsAdmin } from './gpuPower';

// --- GPU & Memory Clock Control service (nvidia-smi) --------------------------
//
// Queries live graphics & memory clocks via `nvidia-smi`, and applies/resets
// clock limits with:
//   nvidia-smi -lgc <min,max>   /  nvidia-smi -rgc
//   nvidia-smi -lmc <min,max>   /  nvidia-smi -rmc
//
// Uses `child_process.execFile` with an argument array (never a shell string)
// for safety and compatibility with the bundled CJS production build.

const execFileAsync = promisify(execFile);

const EXEC_TIMEOUT_MS = 8_000;
const TELEMETRY_TTL_MS = 1_500;

const MIN_GPU_CLOCK_MHZ = 210;
const MIN_MEM_CLOCK_MHZ = 405;

const CLOCK_QUERY_ARGS = [
  '--query-gpu=clocks.current.graphics,clocks.max.graphics,clocks.current.memory,clocks.max.memory',
  '--format=csv,noheader,nounits',
];

export class GpuClockError extends Error {
  constructor(message: string, public readonly status: number = 500) {
    super(message);
    this.name = 'GpuClockError';
  }
}

interface ClockTelemetry {
  supported: boolean;
  currentGpuClockMHz: number | null;
  maxGpuClockMHz: number;
  currentMemClockMHz: number | null;
  maxMemClockMHz: number;
}

const UNSUPPORTED_CLOCKS: ClockTelemetry = {
  supported: false,
  currentGpuClockMHz: null,
  maxGpuClockMHz: 0,
  currentMemClockMHz: null,
  maxMemClockMHz: 0,
};

// --- Module state -------------------------------------------------------------
let isAdmin = false;
let lastTelemetry: ClockTelemetry = { ...UNSUPPORTED_CLOCKS };
let telemetryCache: { data: ClockTelemetry; at: number } | null = null;
let gpuClockLock: ClockLockState | null = null;
let memClockLock: ClockLockState | null = null;
let lastAction: string | null = null;
let lastActionAt: string | null = null;

function toFinite(raw: string): number | null {
  const value = parseFloat(raw.trim());
  return Number.isFinite(value) ? value : null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function normalizeMode(raw: unknown): ClockLockMode {
  return raw === 'lock' ? 'lock' : 'cap';
}

export async function getNvidiaClockInfo(): Promise<ClockTelemetry> {
  let stdout: string;
  try {
    const result = await execFileAsync('nvidia-smi', CLOCK_QUERY_ARGS, {
      windowsHide: true,
      timeout: EXEC_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    });
    stdout = result.stdout;
  } catch {
    return { ...lastTelemetry, supported: false };
  }

  const line = stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  if (!line) return { ...lastTelemetry, supported: false };

  const cols = line.split(',').map((c) => c.trim());
  if (cols.length < 4) return { ...lastTelemetry, supported: false };

  const [curGpuRaw, maxGpuRaw, curMemRaw, maxMemRaw] = cols;
  const currentGpuClockMHz = toFinite(curGpuRaw);
  const rawMaxGpu = toFinite(maxGpuRaw);
  const currentMemClockMHz = toFinite(curMemRaw);
  const rawMaxMem = toFinite(maxMemRaw);

  if (rawMaxGpu === null || rawMaxMem === null) {
    return { ...lastTelemetry, supported: false };
  }

  // Some cards (e.g. overclocked memory) report a live clock above nvidia-smi's
  // nominal max clock; expand the ceiling so sliders stay accurate.
  const maxGpuClockMHz = Math.round(Math.max(rawMaxGpu, currentGpuClockMHz ?? 0));
  const maxMemClockMHz = Math.round(Math.max(rawMaxMem, currentMemClockMHz ?? 0));

  const info: ClockTelemetry = {
    supported: true,
    currentGpuClockMHz: currentGpuClockMHz !== null ? Math.round(currentGpuClockMHz) : null,
    maxGpuClockMHz,
    currentMemClockMHz: currentMemClockMHz !== null ? Math.round(currentMemClockMHz) : null,
    maxMemClockMHz,
  };
  lastTelemetry = info;
  return info;
}

async function readTelemetry(): Promise<ClockTelemetry> {
  if (telemetryCache && Date.now() - telemetryCache.at < TELEMETRY_TTL_MS) {
    return telemetryCache.data;
  }
  const data = await getNvidiaClockInfo();
  telemetryCache = { data, at: Date.now() };
  return data;
}

async function runNvidiaSmi(args: string[], actionLabel: string): Promise<void> {
  let stdout = '';
  let stderr = '';
  let failed = false;
  try {
    const result = await execFileAsync('nvidia-smi', args, {
      windowsHide: true,
      timeout: EXEC_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    });
    stdout = result.stdout;
    stderr = result.stderr;
  } catch (err) {
    failed = true;
    const e = err as { stdout?: string; stderr?: string; message?: string };
    stdout = e.stdout ?? '';
    stderr = e.stderr ?? (e.message ?? '');
  }

  const combined = `${stdout}\n${stderr}`.trim();
  if (/insufficient permissions/i.test(combined)) {
    isAdmin = false;
    throw new GpuClockError(
      `Changing GPU clocks requires Administrator privileges. Start the server as Administrator.` +
        (combined ? ` (nvidia-smi: ${combined})` : ''),
      403,
    );
  }

  if (failed) {
    throw new GpuClockError(
      `Failed to ${actionLabel}.${combined ? ` (${combined})` : ''}`,
      500,
    );
  }

  isAdmin = true;
  telemetryCache = null;
}

export async function getGpuClockStatus(): Promise<GpuClockStatus> {
  const telemetry = await readTelemetry();
  return {
    supported: telemetry.supported,
    isAdmin,
    currentGpuClockMHz: telemetry.currentGpuClockMHz,
    maxGpuClockMHz: telemetry.maxGpuClockMHz,
    minGpuClockMHz: MIN_GPU_CLOCK_MHZ,
    currentMemClockMHz: telemetry.currentMemClockMHz,
    maxMemClockMHz: telemetry.maxMemClockMHz,
    minMemClockMHz: MIN_MEM_CLOCK_MHZ,
    gpuClockLock: gpuClockLock ? { ...gpuClockLock } : null,
    memClockLock: memClockLock ? { ...memClockLock } : null,
    lastAction,
    lastActionAt,
  };
}

export async function setGpuClock(
  targetMHz: number,
  rawMode: unknown = 'cap',
): Promise<GpuClockStatus> {
  if (typeof targetMHz !== 'number' || !Number.isFinite(targetMHz)) {
    throw new GpuClockError('A finite "mhz" value is required.', 400);
  }
  const info = await getNvidiaClockInfo();
  if (!info.supported || info.maxGpuClockMHz <= 0) {
    throw new GpuClockError('NVIDIA GPU clock control is unavailable.', 503);
  }

  const mode = normalizeMode(rawMode);
  const clamped = clamp(Math.round(targetMHz), MIN_GPU_CLOCK_MHZ, info.maxGpuClockMHz);
  const minVal = mode === 'lock' ? clamped : 0;
  const rangeArg = `${minVal},${clamped}`;

  await runNvidiaSmi(['-lgc', rangeArg], `set GPU clock to ${clamped} MHz`);

  gpuClockLock = { mode, minMHz: minVal, maxMHz: clamped };
  lastAction = mode === 'lock'
    ? `GPU clock locked at ${clamped} MHz`
    : `GPU clock capped at ${clamped} MHz`;
  lastActionAt = new Date().toISOString();

  return getGpuClockStatus();
}

export async function resetGpuClock(): Promise<GpuClockStatus> {
  await runNvidiaSmi(['-rgc'], 'reset GPU clock');
  gpuClockLock = null;
  lastAction = 'GPU clock reset to Auto';
  lastActionAt = new Date().toISOString();
  return getGpuClockStatus();
}

export async function setMemoryClock(
  targetMHz: number,
  rawMode: unknown = 'cap',
): Promise<GpuClockStatus> {
  if (typeof targetMHz !== 'number' || !Number.isFinite(targetMHz)) {
    throw new GpuClockError('A finite "mhz" value is required.', 400);
  }
  const info = await getNvidiaClockInfo();
  if (!info.supported || info.maxMemClockMHz <= 0) {
    throw new GpuClockError('NVIDIA memory clock control is unavailable.', 503);
  }

  const mode = normalizeMode(rawMode);
  const clamped = clamp(Math.round(targetMHz), MIN_MEM_CLOCK_MHZ, info.maxMemClockMHz);
  const minVal = mode === 'lock' ? clamped : 0;
  const rangeArg = `${minVal},${clamped}`;

  await runNvidiaSmi(['-lmc', rangeArg], `set memory clock to ${clamped} MHz`);

  memClockLock = { mode, minMHz: minVal, maxMHz: clamped };
  lastAction = mode === 'lock'
    ? `Memory clock locked at ${clamped} MHz`
    : `Memory clock capped at ${clamped} MHz`;
  lastActionAt = new Date().toISOString();

  return getGpuClockStatus();
}

export async function resetMemoryClock(): Promise<GpuClockStatus> {
  await runNvidiaSmi(['-rmc'], 'reset memory clock');
  memClockLock = null;
  lastAction = 'Memory clock reset to Auto';
  lastActionAt = new Date().toISOString();
  return getGpuClockStatus();
}

export async function initGpuClocks(): Promise<void> {
  isAdmin = await checkIsAdmin();
  await getNvidiaClockInfo();
}
