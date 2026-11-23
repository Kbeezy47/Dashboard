import { execFile } from 'child_process';
import { promisify } from 'util';
import { readFile, writeFile } from 'fs/promises';
import path from 'path';
import { AutoThermalConfig, GpuPowerStatus } from '../types';

// --- GPU Power Control service ------------------------------------------------
//
// Queries live power limits / core temperature via `nvidia-smi`, reads the GPU
// Hot Spot temperature from HWiNFO64's registry VSB output,
// applies power limits with `nvidia-smi -pl`, and runs an optional background
// Auto-Thermal Guard with hysteresis and cooldowns.
//
// All subprocesses are spawned with an argument array (never a shell string),
// so user-supplied wattage can never be interpolated into a command. The module
// uses Node's `child_process.execFile` (promisified) rather than `Bun.spawn`
// because the production build is bundled to CJS and executed with plain Node.

const execFileAsync = promisify(execFile);

const VSB_KEY = 'HKCU\\Software\\HWiNFO64\\VSB';
const CONFIG_FILE = path.join(process.cwd(), 'gpu-power-config.json');
const AUTO_THERMAL_POLL_MS = 5_000;
const TELEMETRY_TTL_MS = 1_500;
const EXEC_TIMEOUT_MS = 8_000;

// Single query returns: draw, limit, default, min, max, core temp (GPU 0).
const POWER_QUERY_ARGS = [
  '--query-gpu=power.draw,power.limit,power.default_limit,power.min_limit,power.max_limit,temperature.gpu',
  '--format=csv,noheader,nounits',
];

// Validation ranges for the Auto-Thermal config exposed by the API.
export const AUTO_THERMAL_LIMITS = {
  maxTempC: { min: 60, max: 95 },
  hysteresisC: { min: 2, max: 15 },
  stepWatts: { min: 1, max: 20 },
  cooldownSec: { min: 10, max: 300 },
} as const;

const DEFAULT_AUTO_THERMAL: AutoThermalConfig = {
  enabled: false,
  maxTempC: 90,
  hysteresisC: 5,
  stepWatts: 5,
  minWatts: 0, // 0 = unset; seeded from the hardware envelope on startup
  maxWatts: 0,
  cooldownSec: 45,
};

/** Error carrying an HTTP status so server.ts can map failures to 4xx/5xx. */
export class GpuPowerError extends Error {
  constructor(message: string, public readonly status: number = 500) {
    super(message);
    this.name = 'GpuPowerError';
  }
}

interface PowerInfo {
  supported: boolean;
  currentDrawWatts: number | null;
  currentLimitWatts: number;
  defaultLimitWatts: number;
  minLimitWatts: number;
  maxLimitWatts: number;
  coreTempC: number | null;
}

interface Telemetry extends PowerInfo {
  hotSpotTempC: number | null;
}

const UNSUPPORTED_POWER: PowerInfo = {
  supported: false,
  currentDrawWatts: null,
  currentLimitWatts: 0,
  defaultLimitWatts: 0,
  minLimitWatts: 0,
  maxLimitWatts: 0,
  coreTempC: null,
};

// --- Module state -------------------------------------------------------------
let isAdmin = false;
let autoThermal: AutoThermalConfig = { ...DEFAULT_AUTO_THERMAL };
let lastAction: string | null = null;
let lastActionAt: string | null = null;
let lastSwitchMs = 0; // 0 => no automatic switch has happened yet
let lastPowerInfo: PowerInfo = { ...UNSUPPORTED_POWER };
let telemetryCache: { data: Telemetry; at: number } | null = null;
let loopStarted = false;

// --- Helpers ------------------------------------------------------------------
function toFinite(raw: string): number | null {
  const value = parseFloat(raw.trim());
  return Number.isFinite(value) ? value : null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function validateRange(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new GpuPowerError(`"${field}" must be a finite number.`, 400);
  }
  if (value < min || value > max) {
    throw new GpuPowerError(`"${field}" must be between ${min} and ${max}.`, 400);
  }
  return value;
}

function validateFinite(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new GpuPowerError(`"${field}" must be a finite number.`, 400);
  }
  return value;
}

// --- 1. Query GPU power & core temp ------------------------------------------
export async function getNvidiaPowerInfo(): Promise<PowerInfo> {
  let stdout: string;
  try {
    const result = await execFileAsync('nvidia-smi', POWER_QUERY_ARGS, {
      windowsHide: true,
      timeout: EXEC_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    });
    stdout = result.stdout;
  } catch {
    // nvidia-smi missing or failed: keep the last good reading so the UI does
    // not blank out on a transient failure.
    return { ...lastPowerInfo, supported: false };
  }

  // One CSV line per GPU; this dashboard targets a single dGPU (GPU 0).
  const line = stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  if (!line) return { ...lastPowerInfo, supported: false };

  const cols = line.split(',').map((c) => c.trim());
  if (cols.length < 6) return { ...lastPowerInfo, supported: false };

  const [draw, limit, def, min, max, temp] = cols;
  const currentLimitWatts = toFinite(limit);
  const minLimitWatts = toFinite(min);
  const maxLimitWatts = toFinite(max);
  if (
    currentLimitWatts === null ||
    minLimitWatts === null ||
    maxLimitWatts === null
  ) {
    return { ...lastPowerInfo, supported: false };
  }

  // `power.default_limit` is occasionally reported as N/A on some drivers;
  // fall back to the hardware max so the % of TDP display still works.
  const defaultLimitWatts = toFinite(def) ?? maxLimitWatts;

  const info: PowerInfo = {
    supported: true,
    currentDrawWatts: toFinite(draw),
    currentLimitWatts,
    defaultLimitWatts,
    minLimitWatts,
    maxLimitWatts,
    coreTempC: toFinite(temp),
  };
  lastPowerInfo = info;
  return info;
}

// --- 2. Read GPU Hot Spot temp from HWiNFO64 VSB ------------------------------
export async function getHotSpotTempC(): Promise<number | null> {
  let stdout: string;
  try {
    const result = await execFileAsync('reg', ['query', VSB_KEY], {
      windowsHide: true,
      timeout: EXEC_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    });
    stdout = result.stdout;
  } catch {
    // HWiNFO64 Gadget / Shared Memory reporting is not enabled (or reg is
    // unavailable on this OS). The caller falls back to the core temp.
    return null;
  }

  const values = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const match = line.match(/^\s+(\S+)\s+REG_SZ\s+(.*)$/);
    if (match) values.set(match[1], match[2].trim());
  }

  for (const [key, label] of values) {
    const m = key.match(/^Label(\d+)$/);
    if (!m || !/hot spot/i.test(label)) continue;
    const raw = values.get(`ValueRaw${m[1]}`);
    if (raw === undefined) continue;
    const value = parseFloat(raw.replace(/,/g, ''));
    if (Number.isFinite(value)) return value;
  }
  return null;
}

// Cached telemetry so a GET and an auto-thermal tick that land close together
// do not each spawn a fresh nvidia-smi / reg query.
async function readTelemetry(): Promise<Telemetry> {
  if (telemetryCache && Date.now() - telemetryCache.at < TELEMETRY_TTL_MS) {
    return telemetryCache.data;
  }
  const [power, hotSpotTempC] = await Promise.all([
    getNvidiaPowerInfo(),
    getHotSpotTempC(),
  ]);
  const data: Telemetry = { ...power, hotSpotTempC };
  telemetryCache = { data, at: Date.now() };
  return data;
}

// --- 4. Admin check -----------------------------------------------------------
export async function checkIsAdmin(): Promise<boolean> {
  try {
    // `net session` exits 0 only for an elevated (Administrator) token.
    await execFileAsync('net', ['session'], {
      windowsHide: true,
      timeout: EXEC_TIMEOUT_MS,
    });
    return true;
  } catch {
    return false;
  }
}

// --- 3. Apply a power limit ---------------------------------------------------
// Internal: clamps to the hardware envelope, runs `nvidia-smi -pl`, and maps any
// permission failure to a 403. Returns the wattage that was actually applied.
async function applyPowerLimit(watts: number): Promise<number> {
  const info = await getNvidiaPowerInfo();
  const min = Math.ceil(info.minLimitWatts);
  const max = Math.floor(info.maxLimitWatts);
  const clamped = clamp(Math.round(watts), min, max);

  let stdout = '';
  let stderr = '';
  let failed = false;
  try {
    const result = await execFileAsync('nvidia-smi', ['-pl', String(clamped)], {
      windowsHide: true,
      timeout: EXEC_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    });
    stdout = result.stdout;
    stderr = result.stderr;
  } catch (err) {
    failed = true;
    const e = err as { stdout?: string; stderr?: string };
    stdout = e.stdout ?? '';
    stderr = e.stderr ?? '';
  }

  const combined = `${stdout}\n${stderr}`.trim();
  // A non-zero exit OR an "Insufficient Permissions" message means the server
  // is not elevated. Mark it so the UI immediately disables the slider.
  if (failed || /insufficient permissions/i.test(combined)) {
    isAdmin = false;
    throw new GpuPowerError(
      'Applying a GPU power limit requires Administrator privileges. Start the server as Administrator.' +
        (combined ? ` (nvidia-smi: ${combined})` : ''),
      403,
    );
  }

  // A successful `-pl` proves we are elevated (covers a false-negative from
  // `net session`). Reflect the new limit in the cached telemetry immediately.
  isAdmin = true;
  lastPowerInfo = { ...info, currentLimitWatts: clamped };
  telemetryCache = null;
  return clamped;
}

/** Public: validate, apply, handle manual override, return fresh status. */
export async function setPowerLimitWatts(watts: number): Promise<GpuPowerStatus> {
  if (typeof watts !== 'number' || !Number.isFinite(watts)) {
    throw new GpuPowerError('A finite "watts" value is required.', 400);
  }

  const applied = await applyPowerLimit(watts);

  // Manual override: while Auto-Thermal is enabled, a manual slider change
  // becomes the new ceiling for auto-scaling and resets the cooldown so the
  // loop does not immediately undo the user's choice.
  if (autoThermal.enabled) {
    autoThermal = { ...autoThermal, maxWatts: applied };
    lastSwitchMs = Date.now();
    await persistConfig();
  }

  return getStatus();
}

// --- Config persistence ------------------------------------------------------
function sanitizeConfig(input: Partial<AutoThermalConfig>): AutoThermalConfig {
  const merged = { ...DEFAULT_AUTO_THERMAL, ...input };
  return {
    enabled: typeof merged.enabled === 'boolean' ? merged.enabled : false,
    maxTempC: clamp(Number(merged.maxTempC) || 90, 60, 95),
    hysteresisC: clamp(Number(merged.hysteresisC) || 5, 2, 15),
    stepWatts: clamp(Number(merged.stepWatts) || 5, 1, 20),
    cooldownSec: clamp(Number(merged.cooldownSec) || 45, 10, 300),
    minWatts: Number.isFinite(merged.minWatts) ? Number(merged.minWatts) : 0,
    maxWatts: Number.isFinite(merged.maxWatts) ? Number(merged.maxWatts) : 0,
  };
}

async function loadConfig(): Promise<void> {
  try {
    const raw = await readFile(CONFIG_FILE, 'utf8');
    autoThermal = sanitizeConfig(JSON.parse(raw) as Partial<AutoThermalConfig>);
  } catch {
    autoThermal = { ...DEFAULT_AUTO_THERMAL };
  }
}

async function persistConfig(): Promise<void> {
  try {
    await writeFile(CONFIG_FILE, JSON.stringify(autoThermal, null, 2), 'utf8');
  } catch (err) {
    console.error('[gpu-power] failed to persist config:', err);
  }
}

// --- Status / config API ------------------------------------------------------
export async function getStatus(): Promise<GpuPowerStatus> {
  const telemetry = await readTelemetry();
  return {
    supported: telemetry.supported,
    isAdmin,
    currentDrawWatts: telemetry.currentDrawWatts,
    currentLimitWatts: telemetry.currentLimitWatts,
    defaultLimitWatts: telemetry.defaultLimitWatts,
    minLimitWatts: telemetry.minLimitWatts,
    maxLimitWatts: telemetry.maxLimitWatts,
    coreTempC: telemetry.coreTempC,
    hotSpotTempC: telemetry.hotSpotTempC,
    autoThermal: { ...autoThermal },
    lastAction,
    lastActionAt,
  };
}

export async function updateAutoThermal(
  patch: Partial<AutoThermalConfig>,
): Promise<GpuPowerStatus> {
  const next: AutoThermalConfig = { ...autoThermal };

  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== 'boolean') {
      throw new GpuPowerError('"enabled" must be a boolean.', 400);
    }
    next.enabled = patch.enabled;
  }
  if (patch.maxTempC !== undefined) {
    next.maxTempC = validateRange(patch.maxTempC, 'maxTempC', 60, 95);
  }
  if (patch.hysteresisC !== undefined) {
    next.hysteresisC = validateRange(patch.hysteresisC, 'hysteresisC', 2, 15);
  }
  if (patch.stepWatts !== undefined) {
    next.stepWatts = validateRange(patch.stepWatts, 'stepWatts', 1, 20);
  }
  if (patch.cooldownSec !== undefined) {
    next.cooldownSec = validateRange(patch.cooldownSec, 'cooldownSec', 10, 300);
  }
  if (patch.minWatts !== undefined) {
    next.minWatts = validateFinite(patch.minWatts, 'minWatts');
  }
  if (patch.maxWatts !== undefined) {
    next.maxWatts = validateFinite(patch.maxWatts, 'maxWatts');
  }

  // Clamp min/max into the hardware envelope so the loop never targets an
  // out-of-range wattage, and keep them ordered.
  const info = await getNvidiaPowerInfo();
  const hwMin = Math.ceil(info.minLimitWatts);
  const hwMax = Math.floor(info.maxLimitWatts);
  if (hwMax >= hwMin) {
    next.minWatts = clamp(Math.round(next.minWatts), hwMin, hwMax);
    next.maxWatts = clamp(Math.round(next.maxWatts), hwMin, hwMax);
    if (next.minWatts > next.maxWatts) {
      const swap = next.minWatts;
      next.minWatts = next.maxWatts;
      next.maxWatts = swap;
    }
  }

  autoThermal = next;
  await persistConfig();
  return getStatus();
}

// --- 5. Auto-Thermal control loop ---------------------------------------------
async function autoThermalTick(): Promise<void> {
  if (!autoThermal.enabled || !isAdmin) return;
  if (Date.now() - lastSwitchMs < autoThermal.cooldownSec * 1000) return;

  const telemetry = await readTelemetry();
  // Prefer the GPU Hot Spot sensor; fall back to the GPU core temp.
  const activeTemp = telemetry.hotSpotTempC ?? telemetry.coreTempC;
  if (activeTemp === null || !telemetry.supported) return;

  const hwMin = Math.ceil(telemetry.minLimitWatts);
  const hwMax = Math.floor(telemetry.maxLimitWatts);
  const floor = clamp(Math.round(autoThermal.minWatts), hwMin, hwMax);
  const ceiling = clamp(Math.round(autoThermal.maxWatts), hwMin, hwMax);

  let target: number | null = null;
  let direction: 'down' | 'up' | null = null;

  if (activeTemp >= autoThermal.maxTempC && telemetry.currentLimitWatts > floor) {
    target = Math.max(floor, telemetry.currentLimitWatts - autoThermal.stepWatts);
    direction = 'down';
  } else if (
    activeTemp <= autoThermal.maxTempC - autoThermal.hysteresisC &&
    telemetry.currentLimitWatts < ceiling
  ) {
    target = Math.min(ceiling, telemetry.currentLimitWatts + autoThermal.stepWatts);
    direction = 'up';
  }

  if (target === null || direction === null || target === telemetry.currentLimitWatts) {
    return;
  }

  try {
    await applyPowerLimit(target);
  } catch (err) {
    console.error('[gpu-power] auto-thermal step failed:', err);
    return;
  }

  lastSwitchMs = Date.now();
  const sensor = telemetry.hotSpotTempC !== null ? 'Hot Spot' : 'Core';
  lastAction = `Stepped ${direction} to ${target}W (${sensor} ${Math.round(activeTemp)}°C)`;
  lastActionAt = new Date().toISOString();
}

/** Initialize state, seed config from hardware, and start the background loop. */
export async function initGpuPower(): Promise<void> {
  await loadConfig();
  isAdmin = await checkIsAdmin();

  const info = await getNvidiaPowerInfo();
  if (info.supported) {
    const hwMin = Math.ceil(info.minLimitWatts);
    const hwMax = Math.floor(info.maxLimitWatts);
    let changed = false;

    // Seed unset (0) bounds from the hardware envelope.
    if (autoThermal.minWatts <= 0) {
      autoThermal = { ...autoThermal, minWatts: hwMin };
      changed = true;
    }
    if (autoThermal.maxWatts <= 0) {
      autoThermal = { ...autoThermal, maxWatts: hwMax };
      changed = true;
    }

    // Clamp persisted bounds into the current hardware envelope.
    const clampedMin = clamp(Math.round(autoThermal.minWatts), hwMin, hwMax);
    const clampedMax = clamp(Math.round(autoThermal.maxWatts), hwMin, hwMax);
    if (clampedMin !== autoThermal.minWatts || clampedMax !== autoThermal.maxWatts) {
      autoThermal = { ...autoThermal, minWatts: clampedMin, maxWatts: clampedMax };
      changed = true;
    }
    if (changed) await persistConfig();
  }

  if (!loopStarted) {
    loopStarted = true;
    setInterval(() => {
      void autoThermalTick();
    }, AUTO_THERMAL_POLL_MS);
  }
}
